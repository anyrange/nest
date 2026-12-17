// Pi (https://pi.dev) over its RPC mode: one `pi --mode rpc` process per session, JSON records
// on stdin and stdout. Modelled on t3code's `packages/provider-pi` (`rpc.ts` and `adapter.ts`),
// cut to what Nest needs: a session per thread, a prompt that waits for `agent_settled`, a
// steer into the running turn, abort, and the session file as the ID a later process resumes
// with `--session`.
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Access from "@nest/core/Access";
import {
  bounded,
  classifyFailure,
  HarnessError,
  define,
  isAllowed,
  turn,
} from "@nest/core/Harness";
import type {
  Build,
  Definition,
  Discovery,
  Harness,
  Input,
  ModelInfo,
  Reply,
  Session,
  SessionEvent,
  SessionOptions,
  Turn,
} from "@nest/core/Harness";
import { debugTopics } from "@nest/core/JsonLines";
import * as JsonLines from "@nest/core/JsonLines";

export interface PiOptions {
  /** Default `pi`. */
  readonly command?: string | undefined;
  /** Before Nest's own arguments, such as `["--thinking", "low"]`. */
  readonly args?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** For messages. Default `Pi`. */
  readonly label?: string | undefined;
}

/** The extension that registers Nest's MCP server with Pi. */
const EXTENSION = fileURLToPath(new URL("pi-extension.js", import.meta.url));

/** Pi's read-only tools. */
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
/** Pi's tools that change files, which take any path: they are not confined to a directory. */
const WRITE_TOOLS = ["edit", "write"];
/**
 * Nest's tools, named by pattern: `--tools` is an allowlist, and one with an entry that starts
 * with `mcp__` keeps no other MCP tool.
 */
const NEST_TOOLS = "mcp__nest__*";

/**
 * Pi's access table. Pi has no OS sandbox and asks nothing of its own: it holds `none` and `read`
 * by its tool list (`--tools`), and `full` with the network open by running as it is. A shell
 * cannot be confined by a tool list, so it cannot hold `workspace`; and with its shell it cannot
 * close the network or ask. Its tools at `read` have no shell, so `read` holds without one.
 */
export const access: Access.Table = ({ level, permissions, network, shell }) => {
  switch (level) {
    case "none":
    case "read":
      // Its read tools have no shell: with or without one asked for, it has none.
      return network
        ? Access.notHeld(
            "Its tools at this level do not reach the network; under best, it runs without it.",
          )
        : Access.held(
            "tools",
            level === "read" && shell ? "Its read tools have no shell." : undefined,
          );
    case "workspace":
      return Access.notHeld(
        "Pi has no sandbox, and a shell cannot be confined to the workspace; under best, it gets its read tools, edit and write (which take any path), and no shell.",
      );
    default:
      if (!shell) {
        return Access.notHeld(
          "At full access Pi's tools, extensions and context files are the machine's; without a shell, ask for read. Under best, it runs with its shell.",
        );
      }
      if (permissions === "ask") {
        return Access.notHeld("Pi asks nothing of its own; under best, it runs without asking.");
      }
      return network
        ? Access.held("none")
        : Access.notHeld("Pi has no sandbox to close the network; under best, it stays open.");
  }
};

/**
 * Pi's arguments for an access, by the same table: its tool list, and below `full` nothing a
 * checkout or the machine's Pi setup controls (extensions, context files, project-local files;
 * MCP servers other than Nest's, by the tool list, or all of them when Nest serves none).
 */
export const accessArgs = (
  settings: Access.Settings,
  nestTools: boolean,
): ReadonlyArray<string> => {
  if (settings.level === "full") {
    return [];
  }
  const own =
    settings.level === "none"
      ? []
      : settings.level === "read"
        ? READ_ONLY_TOOLS
        : [...READ_ONLY_TOOLS, ...WRITE_TOOLS];
  const tools = nestTools ? [...own, NEST_TOOLS] : own;
  return [
    ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
    "--no-extensions",
    "--no-context-files",
    "--no-approve",
    ...(nestTools ? [] : ["--no-mcp"]),
  ];
};

const REQUEST_TIMEOUT = Duration.seconds(30);

const Response = Schema.Struct({
  type: Schema.Literal("response"),
  id: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  success: Schema.Boolean,
  data: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});

const State = Schema.Struct({
  sessionFile: Schema.optional(Schema.NullOr(Schema.String)),
  sessionId: Schema.optional(Schema.String),
  model: Schema.optional(
    Schema.NullOr(Schema.Struct({ provider: Schema.String, id: Schema.String })),
  ),
  /** The thinking level the session starts at: Pi's default. */
  thinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * What `get_available_models` answers: the models of the providers Pi has credentials for, each
 * named by its provider and id, with whether it reasons and which thinking levels it maps.
 */
const AvailableModels = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      id: Schema.String,
      name: Schema.optional(Schema.String),
      reasoning: Schema.optional(Schema.Boolean),
      /** A level the model has is mapped to its own name; one it has not is `null`. */
      thinkingLevelMap: Schema.optional(
        Schema.Record(Schema.String, Schema.NullOr(Schema.Unknown)),
      ),
    }),
  ),
});
type AvailableModel = (typeof AvailableModels.Type)["models"][number];

/** What `prompt` and `steer` answer: `started`, `queued`, or `handled` by an extension. */
const PromptAccepted = Schema.Struct({
  disposition: Schema.optional(Schema.String),
});

const Content = Schema.Array(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
);

const Count = Schema.optional(Schema.Number);

/** The tokens of one assistant message, as Pi reports them. */
const Usage = Schema.Struct({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  totalTokens: Count,
  cost: Schema.optional(Schema.Struct({ total: Schema.optional(Schema.Number) })),
});

/** The session events Nest reads; everything else is ignored. */
const Event = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message_update"),
    assistantMessageEvent: Schema.Struct({
      type: Schema.String,
      delta: Schema.optional(Schema.String),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("message_end"),
    message: Schema.Struct({
      role: Schema.String,
      content: Schema.optional(Schema.Union([Schema.String, Content])),
      stopReason: Schema.optional(Schema.String),
      errorMessage: Schema.optional(Schema.String),
      usage: Schema.optional(Usage),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("tool_execution_start"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    args: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("tool_execution_end"),
    toolCallId: Schema.String,
    toolName: Schema.String,
    result: Schema.optional(Schema.Unknown),
    isError: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("auto_retry_end"),
    success: Schema.Boolean,
    finalError: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("agent_settled"),
    aborted: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("extension_ui_request"),
    id: Schema.String,
    method: Schema.String,
    title: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
]);
type Event = typeof Event.Type;

const decodeEvent = Schema.decodeUnknownOption(Event);
const decodeResponse = Schema.decodeUnknownOption(Response);
const decodeState = Schema.decodeUnknownEffect(State);
const decodePromptAccepted = Schema.decodeUnknownEffect(PromptAccepted);
const decodeAvailableModels = Schema.decodeUnknownEffect(AvailableModels);

/** A command Nest sends Pi. */
type Command =
  | { readonly type: "get_state" }
  | { readonly type: "get_available_models" }
  | { readonly type: "abort" }
  | { readonly type: "clear_queue" }
  | { readonly type: "prompt"; readonly message: string }
  | { readonly type: "steer"; readonly message: string };

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

const textOf = (content: string | typeof Content.Type | undefined) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");

/** The ACP-style kind of one of Pi's built-in tools; others (Nest's, an extension's) are `other`. */
const TOOL_KINDS: Readonly<Record<string, string>> = {
  read: "read",
  edit: "edit",
  write: "edit",
  bash: "execute",
  grep: "search",
  find: "search",
  ls: "search",
};

/** Pi's thinking levels, which `--thinking` takes. */
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const THINKING_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/**
 * The thinking levels a model has, as t3code's provider-pi reads them: none for a model that does
 * not reason; otherwise every level its map does not set to `null`, where `xhigh` and `max` are
 * there only when the map names them.
 */
export const thinkingLevels = (model: AvailableModel): ReadonlyArray<string> => {
  if (model.reasoning !== true) {
    return [];
  }
  const map = model.thinkingLevelMap ?? {};
  return THINKING.filter((level) => {
    const mapped = map[level];
    if (mapped === null) {
      return false;
    }
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
};

const sum = (a: number | undefined, b: number | undefined) =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

/** Pi reports each message's usage: a turn's is the sum of its messages'. */
const addUsage = (
  total: typeof Usage.Type | undefined,
  usage: typeof Usage.Type,
): typeof Usage.Type => {
  if (total === undefined) {
    return usage;
  }
  const cost = sum(total.cost?.total, usage.cost?.total);
  return {
    input: sum(total.input, usage.input),
    output: sum(total.output, usage.output),
    cacheRead: sum(total.cacheRead, usage.cacheRead),
    cacheWrite: sum(total.cacheWrite, usage.cacheWrite),
    totalTokens: sum(total.totalTokens, usage.totalTokens),
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  };
};

const usageOf = (usage: typeof Usage.Type): SessionEvent => {
  const tokens = {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cachedReadTokens: usage.cacheRead,
    cachedWriteTokens: usage.cacheWrite,
    totalTokens: usage.totalTokens,
  };
  return {
    type: "usage",
    ...Object.fromEntries(Object.entries(tokens).filter((entry) => entry[1] !== undefined)),
    ...(usage.cost?.total === undefined
      ? {}
      : { cost: { amount: usage.cost.total, currency: "USD" } }),
  };
};

const saidOf = (error: unknown) =>
  typeof error === "string" ? error : (JSON.stringify(error) ?? "unknown error");

const make: (options?: PiOptions) => Build = Effect.fnUntraced(function* (options: PiOptions = {}) {
  const label = options.label ?? "Pi";
  const command = options.command ?? "pi";
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const debug = (yield* debugTopics).includes("pi");

  /** What Pi or its provider said failed, read for its kind and kept as the cause. */
  const failed = (said: string) =>
    new HarnessError({
      kind: classifyFailure(said),
      harness: label,
      reason: "failed",
      cause: new Error(said),
    });

  const open = Effect.fn("Pi.open")(function* (session: SessionOptions) {
    // A session file that is gone (or never written: Pi writes one only once a message is
    // in it) means a new session.
    const resume =
      session.resume !== undefined &&
      (yield* fs.exists(session.resume).pipe(Effect.orElseSucceed(() => false)))
        ? session.resume
        : undefined;

    /** A command's answer, and how many runs Pi had settled when it answered. */
    interface Answer {
      readonly data: unknown;
      readonly settles: number;
    }
    const pending = new Map<string, Deferred.Deferred<Answer, HarnessError>>();
    let settles = 0;
    let onEvent: ((event: Event) => Effect.Effect<void>) | undefined;
    let current: Turn | undefined;
    /** The turn in progress's end: done once Pi said `agent_settled`. */
    let settling: Deferred.Deferred<Reply, HarnessError> | undefined;
    let next = 0;
    let lines: JsonLines.JsonLines | undefined;

    /**
     * A permission extension asks with a `confirm` dialog: it is asked in the turn in
     * progress, in a fiber of its own so that Pi's other records are still read. Every other
     * dialog, and one with no turn to ask in, is cancelled.
     */
    const answerDialog = Effect.fnUntraced(function* (
      dialog: Extract<Event, { type: "extension_ui_request" }>,
    ) {
      const turn = current;
      const send = (answer: { readonly cancelled: true } | { readonly confirmed: boolean }) =>
        (
          lines?.send({ type: "extension_ui_response", id: dialog.id, ...answer }) ?? Effect.void
        ).pipe(Effect.ignore);
      if (dialog.method !== "confirm" || turn === undefined) {
        yield* send({ cancelled: true });
        return;
      }
      yield* turn
        .ask(session.permit, {
          kind: "other",
          title: dialog.title ?? "",
          ...(dialog.message === undefined ? {} : { input: { message: dialog.message } }),
          allowAlways: false,
        })
        .pipe(
          Effect.flatMap((decision) =>
            send(decision === undefined ? { cancelled: true } : { confirmed: isAllowed(decision) }),
          ),
          Effect.forkIn(processScope),
        );
    });

    const onRecord = Effect.fnUntraced(function* (record: unknown) {
      if (debug) {
        process.stderr.write(`[pi] ${JSON.stringify(record).slice(0, 400)}\n`);
      }
      const response = decodeResponse(record);
      if (response._tag === "Some") {
        const waiting =
          response.value.id === undefined ? undefined : pending.get(response.value.id);
        if (waiting === undefined || response.value.id === undefined) {
          return;
        }
        pending.delete(response.value.id);
        if (response.value.success) {
          yield* Deferred.succeed(waiting, { data: response.value.data ?? null, settles });
        } else {
          yield* Deferred.fail(waiting, failed(saidOf(response.value.error)));
        }
        return;
      }
      const event = decodeEvent(record);
      if (event._tag === "None") {
        return;
      }
      if (event.value.type === "agent_settled") {
        settles++;
      }
      if (event.value.type === "extension_ui_request") {
        if (DIALOGS.has(event.value.method)) {
          yield* answerDialog(event.value);
        }
        return;
      }
      if (onEvent !== undefined) {
        yield* onEvent(event.value);
      }
    });

    const processScope = yield* Scope.fork(yield* Effect.scope);
    // Pi reaches Nest's tools over MCP, through its extension: served for the session's scope.
    const endpoint = yield* session.mountMcp;
    const thinking =
      session.effort === undefined || !THINKING.includes(session.effort)
        ? undefined
        : session.effort;
    // Told on the first turn: the effort set, or why it is not.
    const told: Array<SessionEvent> =
      session.effort === undefined
        ? []
        : [
            thinking === undefined
              ? {
                  type: "session.updated",
                  notice: `${label} has no thinking level ${session.effort} (it has ${THINKING.join(", ")}): it is not set.`,
                }
              : { type: "session.updated", effort: thinking },
          ];
    const args = [
      ...(options.args ?? []),
      "--mode",
      "rpc",
      ...(resume === undefined ? [] : ["--session", resume]),
      ...(session.model === undefined ? [] : ["--model", session.model]),
      ...(thinking === undefined ? [] : ["--thinking", thinking]),
      ...session.skills.flatMap((skill) => ["--skill", skill.path]),
      ...(session.instructions === "" ? [] : ["--append-system-prompt", session.instructions]),
      ...accessArgs(session.access, endpoint !== undefined),
      ...(endpoint === undefined ? [] : ["--extension", EXTENSION]),
    ];
    const proc = yield* JsonLines.spawn({
      label,
      command,
      args,
      cwd: session.cwd,
      env: {
        ...options.env,
        NEST_MCP_URL: endpoint?.url,
        NEST_MCP_HEADERS: endpoint === undefined ? undefined : JSON.stringify(endpoint.headers),
      },
      onRecord,
      debug,
      endStdinOnStop: false,
    }).pipe(
      Scope.provide(processScope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    lines = proc;

    /** Sends a command and waits for its answer. */
    const exchange = Effect.fn("Pi.request")(function* (record: Command) {
      const id = `nest-${++next}`;
      const waiting = yield* Deferred.make<Answer, HarnessError>();
      pending.set(id, waiting);
      return yield* proc.send({ ...record, id }).pipe(
        Effect.andThen(Effect.raceFirst(Deferred.await(waiting), proc.closed)),
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HarnessError({
                kind: "provider",
                harness: label,
                reason: "no_answer",
                operation: String(record["type"]),
              }),
            ),
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    });
    const request = (record: Command) => Effect.map(exchange(record), (answer) => answer.data);

    const state = yield* request({ type: "get_state" }).pipe(
      Effect.flatMap((data) =>
        decodeState(data).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessError({
                kind: "provider",
                harness: label,
                reason: "unreadable",
                operation: "get_state",
                cause,
              }),
          ),
        ),
      ),
      Effect.tapError(() => Scope.close(processScope, Exit.void)),
    );
    const id = state.sessionFile ?? state.sessionId;
    if (id === undefined || id === null) {
      yield* Scope.close(processScope, Exit.void);
      return yield* new HarnessError({
        kind: "provider",
        harness: label,
        reason: "no_session",
      });
    }

    // Pi's `abort` goes on with steers still queued, outside any turn: they are cleared first.
    const cancel = request({ type: "clear_queue" }).pipe(
      Effect.ignore,
      Effect.andThen(request({ type: "abort" })),
      Effect.ignore,
    );

    const model = Predicate.isNullish(state.model)
      ? undefined
      : `${state.model.provider}/${state.model.id}`;

    // Pi takes images as bytes only, not references: Nest puts attachments in the text.
    const prompt = ({ text }: Input) =>
      turn(
        { session: id, model },
        Effect.fnUntraced(
          function* (current_) {
            const settled = yield* Deferred.make<Reply, HarnessError>();
            let last = "";
            let error: string | undefined;
            let usage: typeof Usage.Type | undefined;
            current = current_;
            for (const event of told.splice(0)) {
              current_.emit(event);
            }

            onEvent = (event) => {
              switch (event.type) {
                case "message_update": {
                  const { type, delta } = event.assistantMessageEvent;
                  if (delta !== undefined && (type === "text_delta" || type === "thinking_delta")) {
                    current_.text(type === "text_delta" ? "message" : "reasoning", delta);
                  }
                  return Effect.void;
                }
                case "message_end": {
                  if (event.message.role !== "assistant") {
                    return Effect.void;
                  }
                  current_.endText();
                  if (event.message.usage !== undefined) {
                    usage = addUsage(usage, event.message.usage);
                    current_.emit(usageOf(usage));
                  }
                  if (event.message.stopReason === "error") {
                    error = event.message.errorMessage ?? "Pi reported a model error.";
                  } else if (event.message.stopReason !== "aborted") {
                    error = undefined;
                    last = textOf(event.message.content);
                  }
                  return Effect.void;
                }
                case "tool_execution_start":
                  current_.endText();
                  current_.emit({
                    type: "tool.started",
                    item: event.toolCallId,
                    title: event.toolName,
                    kind: TOOL_KINDS[event.toolName] ?? "other",
                    tool: event.toolName,
                    ...(event.args === undefined ? {} : { input: bounded(event.args) }),
                  });
                  return Effect.void;
                case "tool_execution_end":
                  current_.emit({
                    type: "tool.completed",
                    item: event.toolCallId,
                    title: event.toolName,
                    kind: TOOL_KINDS[event.toolName] ?? "other",
                    status: event.isError === true ? "failed" : "completed",
                    ...(event.result === undefined ? {} : { output: bounded(event.result) }),
                  });
                  return Effect.void;
                case "auto_retry_end":
                  if (!event.success) {
                    error = event.finalError ?? error ?? "Pi gave up retrying.";
                  }
                  return Effect.void;
                case "agent_settled":
                  return Deferred.done(
                    settled,
                    event.aborted === true
                      ? Exit.fail(
                          new HarnessError({
                            kind: "cancelled",
                            harness: label,
                            reason: "cancelled",
                          }),
                        )
                      : error !== undefined
                        ? Exit.fail(failed(error))
                        : Exit.succeed({ text: last.trim() }),
                  ).pipe(Effect.asVoid);
                default:
                  return Effect.void;
              }
            };

            const accepted = yield* request({ type: "prompt", message: text }).pipe(
              Effect.flatMap((data) =>
                decodePromptAccepted(data).pipe(Effect.orElseSucceed(() => ({}))),
              ),
            );
            // An extension command took the prompt: no run follows it.
            if ("disposition" in accepted && accepted.disposition === "handled") {
              return { text: "" };
            }
            // From here until it settles, the run can be steered.
            settling = settled;
            return yield* Effect.raceFirst(Deferred.await(settled), proc.closed);
          },
          // Interrupting the turn tells Pi to abort it.
          Effect.onInterrupt(() => cancel),
          Effect.ensuring(
            Effect.sync(() => {
              onEvent = undefined;
              current = undefined;
              settling = undefined;
            }),
          ),
        ),
      );

    /**
     * Pi's `steer`: queued into the running turn, read after its current tool calls and before
     * its next model call; Pi settles only once it has read it. A steer Pi answers after the turn
     * settled waits in Pi's queue for a later prompt, which is not this turn's: it is taken back
     * out (`clear_queue`) and declined. With no answer (Pi ended first, or took too long), or one
     * that could not be taken back, Pi may have it.
     */
    const steer = ({ text }: Input) =>
      Effect.gen(function* () {
        const settled = settling;
        if (settled === undefined || (yield* Deferred.isDone(settled)) || (yield* proc.isClosed)) {
          return "declined" as const;
        }
        const before = settles;
        const answered = yield* exchange({ type: "steer", message: text }).pipe(Effect.result);
        if (answered._tag === "Failure") {
          // `failed` is Pi's own answer: it did not take it.
          return answered.failure.reason === "failed"
            ? ("declined" as const)
            : ("uncertain" as const);
        }
        // Pi's records come in order: a run that settled before the answer did not read it.
        if (answered.success.settles > before) {
          return yield* request({ type: "clear_queue" }).pipe(
            Effect.as("declined" as const),
            Effect.orElseSucceed(() => "uncertain" as const),
          );
        }
        return "accepted" as const;
      });

    return {
      id,
      resumed: resume !== undefined,
      model,
      capabilities: { resume: true, steer: true, attachments: false },
      prompt,
      steer,
      cancel,
      close: Scope.close(processScope, Exit.void),
    } satisfies Session;
  });

  /**
   * Asks a process started for nothing else, with no session and no startup network, in the
   * system's temporary directory, for its state (the default model and thinking level) and the
   * models of the providers it has credentials for.
   */
  const inventory = Effect.gen(function* () {
    const answers = new Map<string, Deferred.Deferred<unknown, HarnessError>>([
      ["get_state", yield* Deferred.make<unknown, HarnessError>()],
      ["get_available_models", yield* Deferred.make<unknown, HarnessError>()],
    ]);
    const proc = yield* JsonLines.spawn({
      label,
      command,
      args: [...(options.args ?? []), "--mode", "rpc", "--no-session", "--offline"],
      cwd: tmpdir(),
      env: { ...options.env },
      onRecord: (record) => {
        const response = decodeResponse(record);
        const waiting =
          response._tag === "None" || response.value.id === undefined
            ? undefined
            : answers.get(response.value.id);
        if (response._tag === "None" || waiting === undefined) {
          return Effect.void;
        }
        return response.value.success
          ? Deferred.succeed(waiting, response.value.data ?? null)
          : Deferred.fail(waiting, failed(saidOf(response.value.error)));
      },
      debug,
      endStdinOnStop: false,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const ask = (type: "get_state" | "get_available_models") =>
      proc.send({ type, id: type }).pipe(
        Effect.andThen(
          Effect.raceFirst(
            Effect.suspend(() => {
              const waiting = answers.get(type);
              return waiting === undefined ? Effect.never : Deferred.await(waiting);
            }),
            proc.closed,
          ),
        ),
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HarnessError({
                kind: "provider",
                harness: label,
                reason: "no_answer",
                operation: type,
              }),
            ),
        }),
      );
    const unreadable = (operation: string) => (cause: unknown) =>
      new HarnessError({
        kind: "provider",
        harness: label,
        reason: "unreadable",
        operation,
        cause,
      });
    const state = yield* ask("get_state").pipe(
      Effect.flatMap((data) => decodeState(data).pipe(Effect.mapError(unreadable("get_state")))),
    );
    const available = yield* ask("get_available_models").pipe(
      Effect.flatMap((data) =>
        decodeAvailableModels(data).pipe(Effect.mapError(unreadable("get_available_models"))),
      ),
    );
    return { state, models: available.models };
  }).pipe(Effect.scoped);

  /**
   * What Pi says of itself: its version (`--version`), and its models from its RPC mode, each as
   * `provider/id` with its thinking levels. Pi lists only the models of providers it has
   * credentials for, so none means it is signed in to none.
   */
  const discover: Effect.Effect<Discovery> = Effect.gen(function* () {
    const version = yield* JsonLines.output({
      command,
      args: [...(options.args ?? []), "--version"],
      env: options.env,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    if (version === undefined) {
      return {
        installed: false,
        auth: "unknown",
        unavailable: {
          reason: "not_installed",
          message: `${label} could not be started: Nest runs \`${command}\`, which is not on this machine's PATH.`,
        },
        models: [],
        source: "none",
      } satisfies Discovery;
    }
    const found = yield* Effect.result(inventory);
    const installed = { installed: true, version: JsonLines.versionOf(version) ?? version };
    if (found._tag === "Failure") {
      return {
        ...installed,
        auth: "unknown",
        unavailable: { reason: "failed", message: found.failure.message },
        models: [],
        source: "none",
      } satisfies Discovery;
    }
    const { state, models } = found.success;
    const current = Predicate.isNullish(state.model)
      ? undefined
      : `${state.model.provider}/${state.model.id}`;
    const seen = new Set<string>();
    const infos: Array<ModelInfo> = [];
    for (const model of models) {
      const id = `${model.provider}/${model.id}`;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const levels = thinkingLevels(model);
      const thinking = state.thinkingLevel ?? undefined;
      infos.push({
        id,
        label: model.name ?? model.id,
        options:
          levels.length === 0
            ? []
            : [
                {
                  id: "effort",
                  label: "Thinking",
                  values: levels.map((level) => ({
                    id: level,
                    label: THINKING_LABELS[level] ?? level,
                  })),
                  ...(id === current && thinking !== undefined && levels.includes(thinking)
                    ? { default: thinking }
                    : {}),
                },
              ],
      });
    }
    return {
      ...installed,
      auth: infos.length === 0 ? "signed_out" : "signed_in",
      ...(infos.length === 0
        ? {
            unavailable: {
              reason: "signed_out",
              message: `${label} has no model of a provider it is signed in to: run \`pi auth login <provider>\`, or set a provider's API key.`,
            },
          }
        : {}),
      models: infos,
      ...(current !== undefined && seen.has(current) ? { defaultModel: current } : {}),
      source: "listing",
    } satisfies Discovery;
  });

  return {
    label,
    capabilities: {
      structuredOutput: false,
      // Pi reads skills itself, from `--skill`: they are not listed in the instructions.
      nativeSkills: true,
      // Its tools reach Nest's over MCP.
      inProcessTools: false,
      // Every session resumes and steers; Pi takes images as bytes, not references.
      resume: true,
      steer: true,
      attachments: false,
    },
    open,
    access,
    discover,
  } satisfies Harness;
});

/** Pi in RPC mode, signed in as `pi` is on this machine. */
export const pi = (options: PiOptions = {}): Definition => define(make(options));
