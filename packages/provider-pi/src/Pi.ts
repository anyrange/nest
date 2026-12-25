// Pi (https://pi.dev) over its RPC mode: one `pi --mode rpc` process per session, JSON records
// on stdin and stdout. Modelled on t3code's `packages/provider-pi` (`rpc.ts` and `adapter.ts`),
// cut to what Nest needs: a session per thread, a prompt that waits for `agent_settled`, a
// steer into the running turn, abort, compaction, and the session file as the ID a later process
// resumes with `--session` or copies with `--fork`.
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as Config from "effect/Config";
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
  attachmentLines,
  bounded,
  classifyFailure,
  ContentBlock,
  contentText,
  HarnessError,
  define,
  isAllowed,
  turn,
} from "@nest/core/Harness";
import type {
  Build,
  CompactionResult,
  Definition,
  Discovery,
  Harness,
  Input,
  McpServerConfig,
  ModelInfo,
  QuestionAnswer,
  QuestionRequest,
  Reply,
  Session,
  SessionEvent,
  SessionOptions,
  Turn,
} from "@nest/core/Harness";
import * as JsonLines from "@nest/core/JsonLines";
import * as Stderr from "@nest/core/Stderr";

export interface PiOptions {
  /** Default `pi`. */
  readonly command?: string | undefined;
  /** Before Nest's own arguments, such as `["--thinking", "low"]`. */
  readonly args?: ReadonlyArray<string> | undefined;
  /**
   * Pi's own directory, with its sign-ins, settings, models and sessions
   * (`PI_CODING_AGENT_DIR`), from Nest's working directory when relative. Default: what the
   * environment says, or `~/.pi/agent`. One of its own for each `pi()` keeps accounts apart.
   */
  readonly agentDir?: string | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** For messages, to tell one `pi()` from another. Default `Pi`. */
  readonly label?: string | undefined;
}

/**
 * The extension that registers the session's MCP servers with Pi. At `full` Pi's own MCP support
 * (`builtin:mcp`) connects them, as the machine has it; below, `--no-extensions` turns that off,
 * and the extension starts a copy of its own that reads no `mcp.json` (`NEST_MCP_ISOLATED`).
 */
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

/** An MCP server's tools, as Pi names them: every character but a letter, digit or `_` is `_`. */
const toolsOf = (server: string) => `mcp__${server.replaceAll(/[^A-Za-z0-9_]/g, "_")}__*`;

/**
 * The host's MCP servers under names Pi takes (letters, digits, `_` and `-`), and tells apart: it
 * takes `a-b` and `a_b` for one.
 */
const namedForPi = (servers: ReadonlyArray<McpServerConfig>): ReadonlyArray<McpServerConfig> => {
  const taken = new Set([NEST_TOOLS]);
  return servers.map((server) => {
    let name = server.name.replaceAll(/[^A-Za-z0-9_-]/g, "_");
    while (taken.has(toolsOf(name))) {
      name += "_";
    }
    taken.add(toolsOf(name));
    return { ...server, name };
  });
};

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
 * MCP servers other than Nest's and the host's `servers`, by the tool list, or all of them when
 * there are neither).
 */
export const accessArgs = (
  settings: Access.Settings,
  nestTools: boolean,
  servers: ReadonlyArray<string> = [],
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
  const mcp = [...(nestTools ? [NEST_TOOLS] : []), ...servers.map(toolsOf)];
  const tools = [...own, ...mcp];
  return [
    ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
    "--no-extensions",
    "--no-context-files",
    "--no-approve",
    ...(mcp.length === 0 ? ["--no-mcp"] : []),
  ];
};

/** A Pi with no tools, and nothing of the checkout's or the machine's. */
const BARE = accessArgs(Access.settings({ level: "none", permissions: "auto" }), false);

/**
 * How long a command waits for Pi's answer: `NEST_PI_REQUEST_TIMEOUT` (a duration, such as
 * `30 seconds`), 30 seconds by default. A prompt's does not count the time a dialog of Pi's waits
 * for the user.
 */
const requestTimeout = Config.Duration("NEST_PI_REQUEST_TIMEOUT").pipe(
  Config.withDefault(Duration.seconds(30)),
  Effect.orElseSucceed(() => Duration.seconds(30)),
);
/**
 * How long Pi's first answer may take: it answers once its extensions have loaded (Nest's MCP
 * extension and, at `full`, the machine's), which can be slower than any later command.
 */
const STARTUP_TIMEOUT = Duration.minutes(1);
/** How often a wait that a dialog pauses looks whether one is open. */
const PAUSE_STEP = Duration.millis(50);
/** A compaction is a model's summary of the whole session. */
const COMPACT_TIMEOUT = Duration.minutes(10);

const Response = Schema.Struct({
  type: Schema.Literal("response"),
  id: Schema.optional(Schema.String),
  success: Schema.Boolean,
  data: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});

const Count = Schema.optional(Schema.Number);

const State = Schema.Struct({
  sessionFile: Schema.optional(Schema.NullOr(Schema.String)),
  sessionId: Schema.optional(Schema.String),
  model: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        provider: Schema.String,
        id: Schema.String,
        name: Schema.optional(Schema.String),
        reasoning: Schema.optional(Schema.Boolean),
        /** The tokens its context window holds. */
        contextWindow: Count,
      }),
    ),
  ),
  /** The thinking level the session is at: the one asked for, as far as its model has it. */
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

/** The tokens of one assistant message, as Pi reports them. */
const Usage = Schema.Struct({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  /** Counted in `output` too. */
  reasoning: Count,
  totalTokens: Count,
  cost: Schema.optional(Schema.Struct({ total: Schema.optional(Schema.Number) })),
});

/** What a compaction came to; the tokens after are Pi's estimate. */
const Compaction = Schema.Struct({
  summary: Schema.optional(Schema.String),
  tokensBefore: Count,
  estimatedTokensAfter: Count,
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
    type: Schema.Literal("tool_execution_update"),
    toolCallId: Schema.String,
    args: Schema.optional(Schema.Unknown),
    /** The tool's result so far, whole: what it has printed, or its state now. */
    partialResult: Schema.optional(Schema.Unknown),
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
    type: Schema.Literal("compaction_end"),
    /** Left out when it failed or was aborted. */
    result: Schema.optional(Schema.NullOr(Compaction)),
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
    /** What a `select` offers: strings. */
    options: Schema.optional(Schema.Array(Schema.Unknown)),
    /** Of an `input`. */
    placeholder: Schema.optional(Schema.String),
    /** The text an `editor` opens with. */
    prefill: Schema.optional(Schema.String),
  }),
]);
type Event = typeof Event.Type;
type Dialog = Extract<Event, { type: "extension_ui_request" }>;

const decodeEvent = Schema.decodeUnknownOption(Event);
const decodeResponse = Schema.decodeUnknownOption(Response);
const decodeState = Schema.decodeUnknownEffect(State);
const decodePromptAccepted = Schema.decodeUnknownEffect(PromptAccepted);
const decodeAvailableModels = Schema.decodeUnknownEffect(AvailableModels);
const decodeCompaction = Schema.decodeUnknownEffect(Compaction);
const decodePartial = Schema.decodeUnknownOption(
  Schema.Struct({ content: Schema.Array(ContentBlock) }),
);
/** A shell's partial result once its output is too long: `content` is its end alone. */
const decodeTruncated = Schema.decodeUnknownOption(
  Schema.Struct({
    details: Schema.Struct({ truncation: Schema.Struct({ totalBytes: Schema.Number }) }),
  }),
);

/** An image as Pi takes it: its bytes, in base64. */
interface Image {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

/** A message for Pi: its text, and its images. */
interface Message {
  readonly message: string;
  readonly images?: ReadonlyArray<Image>;
}

/** A command Nest sends Pi. */
type Command =
  | { readonly type: "get_state" }
  | { readonly type: "get_available_models" }
  | { readonly type: "abort" }
  | { readonly type: "clear_queue" }
  | { readonly type: "compact"; readonly customInstructions?: string }
  | ({ readonly type: "prompt" } & Message)
  | ({ readonly type: "steer" } & Message);

/** Text and attachments as Pi takes them: image bytes as they are, the rest named in the text. */
const messageOf = ({ text, attachments }: Input): Message => {
  const images: Array<Image> = [];
  const rest = attachments.filter((attachment) => {
    if (!("data" in attachment) || !attachment.mediaType.startsWith("image/")) {
      return true;
    }
    images.push({ type: "image", data: attachment.data, mimeType: attachment.mediaType });
    return false;
  });
  return {
    message: [text, attachmentLines(rest)].filter((part) => part !== "").join("\n\n"),
    ...(images.length === 0 ? {} : { images }),
  };
};

/**
 * A message with what the host knows of the moment: before it, or after a `/command`, which Pi
 * reads only at the start.
 */
const withContext = (message: Message, context: string | undefined): Message => {
  if (context === undefined || context.trim() === "") {
    return message;
  }
  const block = `<context>\n${context}\n</context>`;
  const parts = message.message.startsWith("/")
    ? [message.message, block]
    : [block, message.message];
  return { ...message, message: parts.filter((part) => part !== "").join("\n\n") };
};

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

/** The one question of a dialog's request. */
const QUESTION = "answer";

/** A `select`, `input` or `editor` dialog as a question. */
const questionOf = (dialog: Dialog): Omit<QuestionRequest, "id"> => {
  const options = [...new Set((dialog.options ?? []).filter(Predicate.isString))];
  // Nothing shows a text to edit but the question's placeholder.
  const placeholder = dialog.method === "editor" ? dialog.prefill : dialog.placeholder;
  return {
    questions: [
      {
        id: QUESTION,
        prompt: dialog.title ?? dialog.message ?? "",
        // Pi is answered with the option itself.
        ...(dialog.method === "select"
          ? { options: options.map((option) => ({ id: option, label: option })) }
          : {}),
        ...(placeholder === undefined || placeholder.trim() === "" ? {} : { placeholder }),
      },
    ],
  };
};

/** The text Pi gives the extension that asked; none when the user declined. */
const answerOf = (answer: QuestionAnswer | undefined): string | undefined => {
  if (answer === undefined || answer.cancelled === true) {
    return undefined;
  }
  const given = answer.answers[QUESTION];
  return Predicate.isString(given) ? given : given?.[0];
};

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
const thinkingLevels = (model: AvailableModel): ReadonlyArray<string> => {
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

/** What a tool call has printed: the text its last update had, and the bytes there were in all. */
interface Printed {
  readonly text: string;
  readonly bytes: number;
}

const NOTHING_PRINTED: Printed = { text: "", bytes: 0 };

/**
 * What a tool printed since its last update, each of which has the whole of it, or, for a shell's
 * long output, its end and the bytes there are in all (`total`). None when the text is not the
 * last one with more after it: the tool replaced it.
 */
const printedSince = (
  before: Printed,
  text: string,
  total: number | undefined,
): string | undefined => {
  if (total === undefined) {
    return text.startsWith(before.text) ? text.slice(before.text.length) : undefined;
  }
  const end = Buffer.from(text);
  let start = Math.max(0, end.length - Math.max(0, total - before.bytes));
  // Not from the middle of a character.
  while (start < end.length && ((end[start] ?? 0) & 0xc0) === 0x80) {
    start++;
  }
  return end.subarray(start).toString();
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
    reasoning: sum(total.reasoning, usage.reasoning),
    totalTokens: sum(total.totalTokens, usage.totalTokens),
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  };
};

/**
 * The tokens in the context window after a message, as Pi counts them: what the model read and
 * wrote for it. None where the provider reported nothing.
 */
const contextOf = (usage: typeof Usage.Type): number | undefined => {
  const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const tokens = usage.totalTokens || parts.reduce<number>((all, part) => all + (part ?? 0), 0);
  return tokens > 0 ? tokens : undefined;
};

/** A turn's usage so far, with the context window now. */
const usageOf = (
  usage: typeof Usage.Type,
  context: { readonly used: number | undefined; readonly size: number | undefined },
): SessionEvent => {
  const tokens = {
    inputTokens: usage.input,
    outputTokens: usage.output,
    cachedReadTokens: usage.cacheRead,
    cachedWriteTokens: usage.cacheWrite,
    reasoningTokens: usage.reasoning,
    totalTokens: usage.totalTokens,
    contextUsed: context.used,
    contextSize: context.size,
  };
  return {
    type: "usage",
    ...Object.fromEntries(Object.entries(tokens).filter((entry) => entry[1] !== undefined)),
    ...(usage.cost?.total === undefined
      ? {}
      : { cost: { amount: usage.cost.total, currency: "USD" } }),
  };
};

const compactionOf = (compaction: typeof Compaction.Type): CompactionResult => ({
  ...(compaction.tokensBefore === undefined ? {} : { beforeTokens: compaction.tokensBefore }),
  ...(compaction.estimatedTokensAfter === undefined
    ? {}
    : { afterTokens: compaction.estimatedTokensAfter }),
  ...(compaction.summary === undefined ? {} : { summary: compaction.summary }),
});

/**
 * The thinking level a session asks for, by its `effort` or the same in `modelOptions` (where
 * `thinking: false` is `off`), and the options Pi has no setting for.
 */
const settingsOf = ({ effort, modelOptions }: SessionOptions) => {
  const { effort: level, thinking, ...others } = modelOptions ?? {};
  const named = [effort, level, thinking].find(
    (value) => value !== undefined && !Predicate.isBoolean(value),
  );
  return {
    effort: thinking === false ? "off" : named === undefined ? undefined : String(named),
    // Off is what a setting Pi does not have already is.
    unknown: Object.keys(others).filter((id) => others[id] !== false),
  };
};

const saidOf = (error: unknown) =>
  typeof error === "string" ? error : (JSON.stringify(error) ?? "unknown error");

const make: (options?: PiOptions) => Build = Effect.fnUntraced(function* (options: PiOptions = {}) {
  const label = options.label ?? "Pi";
  const command = options.command ?? "pi";
  const env = {
    ...options.env,
    ...(options.agentDir === undefined
      ? {}
      : {
          // Pi runs in other directories than Nest; `~` it reads itself.
          PI_CODING_AGENT_DIR: options.agentDir.startsWith("~")
            ? options.agentDir
            : resolve(options.agentDir),
        }),
  };
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const debug = (yield* JsonLines.debugTopics).includes("pi");
  const REQUEST_TIMEOUT = yield* requestTimeout;

  /** What Pi or its provider said failed, read for its kind and kept as the cause. */
  const failed = (said: string) =>
    new HarnessError({
      kind: classifyFailure(said),
      harness: label,
      reason: "failed",
      cause: new Error(said),
    });

  const unreadable = (operation: string) => (cause: unknown) =>
    new HarnessError({
      kind: "provider",
      harness: label,
      reason: "unreadable",
      operation,
      cause,
    });

  const noSession = () =>
    new HarnessError({ kind: "provider", harness: label, reason: "no_session" });

  /** A command's answer, and how many runs Pi had settled when it answered. */
  interface Answer {
    readonly data: unknown;
    readonly settles: number;
  }

  /** Starts a Pi in RPC mode, in the caller's scope, to send commands to and hear events from. */
  const connect = Effect.fnUntraced(function* (start: {
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly onEvent?: (event: Event) => Effect.Effect<void>;
  }) {
    const pending = new Map<string, Deferred.Deferred<Answer, HarnessError>>();
    let settles = 0;
    let next = 0;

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
      if (start.onEvent !== undefined) {
        yield* start.onEvent(event.value);
      }
    });

    const spawned = yield* JsonLines.spawn({
      label,
      command,
      args: [...(options.args ?? []), "--mode", "rpc", ...start.args],
      cwd: start.cwd,
      env: { ...env, ...start.env },
      onRecord,
      debug,
      endStdinOnStop: false,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    /** Why Pi ended, with its exit code and the end of what it wrote to stderr. */
    const diagnosed = Stderr.diagnosed(spawned.stderr);
    const proc: JsonLines.JsonLines = {
      ...spawned,
      send: (record) => diagnosed(spawned.send(record)),
      closed: diagnosed(spawned.closed),
    };

    /**
     * Fails with `no_answer` once `timeout` has passed, not counting the time `paused` says
     * there was something else to wait for.
     */
    const outOfTime = (operation: string, timeout: Duration.Duration, paused: () => boolean) =>
      Effect.gen(function* () {
        let left = Duration.toMillis(timeout);
        while (left > 0) {
          yield* Effect.sleep(PAUSE_STEP);
          if (!paused()) {
            left -= Duration.toMillis(PAUSE_STEP);
          }
        }
        return yield* new HarnessError({
          kind: "provider",
          harness: label,
          reason: "no_answer",
          operation,
        });
      });

    /**
     * Sends a command and waits for its answer, for `timeout`, not counting the time `paused`
     * says it waits for something else (the user, at a dialog).
     */
    const exchange = Effect.fn("Pi.request")(function* (
      record: Command,
      timeout: Duration.Duration = REQUEST_TIMEOUT,
      paused: () => boolean = () => false,
    ) {
      const id = `nest-${++next}`;
      const waiting = yield* Deferred.make<Answer, HarnessError>();
      pending.set(id, waiting);
      return yield* proc
        .send({ ...record, id })
        .pipe(
          Effect.andThen(
            Effect.raceFirst(
              Effect.raceFirst(Deferred.await(waiting), proc.closed),
              outOfTime(record.type, timeout, paused),
            ),
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        );
    });
    const request = (record: Command, timeout?: Duration.Duration, paused?: () => boolean) =>
      Effect.map(exchange(record, timeout, paused), (answer) => answer.data);
    // Only asked first, right after the process starts.
    const state = request(
      { type: "get_state" },
      Duration.max(REQUEST_TIMEOUT, STARTUP_TIMEOUT),
    ).pipe(
      Effect.flatMap((data) => decodeState(data).pipe(Effect.mapError(unreadable("get_state")))),
    );

    return { proc, exchange, request, state, settles: () => settles };
  });

  const open = Effect.fn("Pi.open")(function* (session: SessionOptions) {
    // A session file that is gone (or never written: Pi writes one only once a message is
    // in it) means a new session.
    const resume =
      session.resume !== undefined &&
      (yield* fs.exists(session.resume).pipe(Effect.orElseSucceed(() => false)))
        ? session.resume
        : undefined;

    let onEvent: ((event: Event) => Effect.Effect<void>) | undefined;
    let current: Turn | undefined;
    /** The turn in progress's end: done once Pi said `agent_settled`. */
    let settling: Deferred.Deferred<Reply, HarnessError> | undefined;
    /** Whether the turn in progress was asked to end where it is (`interrupt`). */
    let interrupted = false;
    let lines: JsonLines.JsonLines | undefined;
    /** The dialogs Pi waits on an answer to, by their IDs. */
    const asking = new Set<string>();

    /**
     * A permission extension asks with a `confirm` dialog, and the others are questions for the
     * user: each is asked in the turn in progress, in a fiber of its own so that Pi's other
     * records are still read. A question with nobody to ask, and any dialog with no turn to ask
     * in, is cancelled.
     */
    const answerDialog = Effect.fnUntraced(function* (dialog: Dialog) {
      const turn = current;
      const send = (
        answer:
          | { readonly cancelled: true }
          | { readonly confirmed: boolean }
          | { readonly value: string },
      ) =>
        (
          lines?.send({ type: "extension_ui_response", id: dialog.id, ...answer }) ?? Effect.void
        ).pipe(Effect.ignore);
      if (
        turn === undefined ||
        interrupted ||
        (dialog.method !== "confirm" && session.ask === undefined)
      ) {
        yield* send({ cancelled: true });
        return;
      }
      // Until it is answered, Pi waits on the user, not on itself.
      asking.add(dialog.id);
      const done = Effect.sync(() => asking.delete(dialog.id));
      if (dialog.method !== "confirm" && session.ask !== undefined) {
        yield* turn.question(session.ask, questionOf(dialog)).pipe(
          Effect.flatMap((answer) => {
            const value = answerOf(answer);
            return send(value === undefined ? { cancelled: true } : { value });
          }),
          Effect.ensuring(done),
          Effect.forkIn(processScope),
        );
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
          Effect.ensuring(done),
          Effect.forkIn(processScope),
        );
    });

    const hear = (event: Event): Effect.Effect<void> => {
      if (event.type === "extension_ui_request") {
        return DIALOGS.has(event.method) ? answerDialog(event) : Effect.void;
      }
      return onEvent?.(event) ?? Effect.void;
    };

    const processScope = yield* Scope.fork(yield* Effect.scope);
    // Pi reaches Nest's tools over MCP, through its extension: served for the session's scope.
    const endpoint = yield* session.mountMcp;
    const servers = namedForPi(session.mcpServers ?? []);
    const full = session.access.level === "full";
    const mcp = endpoint !== undefined || servers.length > 0;
    /**
     * The instructions, in a file of the session's own that only this user can read, removed with
     * the process: Pi reads `--system-prompt` and `--append-system-prompt` as a file wherever they
     * name one, so text given there as it is could have Pi read any file it names.
     */
    const instructions =
      session.instructions === ""
        ? undefined
        : yield* Effect.gen(function* () {
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "nest-pi-" });
            const path = join(directory, "instructions.md");
            yield* fs.writeFileString(path, session.instructions, { flag: "wx", mode: 0o600 });
            return path;
          }).pipe(
            Scope.provide(processScope),
            Effect.mapError(
              (cause) =>
                new HarnessError({
                  kind: "provider",
                  harness: label,
                  reason: "start_failed",
                  cause,
                }),
            ),
          );
    const asked = settingsOf(session);
    const thinking =
      asked.effort === undefined || !THINKING.includes(asked.effort) ? undefined : asked.effort;
    const replace = session.instructionsMode === "replace";
    /** Told on the next turn: what could not be set, what the session runs on, a compaction. */
    const told: Array<SessionEvent> = [];
    const notice = (text: string) => told.push({ type: "session.updated", notice: text });
    if (asked.effort !== undefined && thinking === undefined) {
      notice(
        `${label} has no thinking level ${asked.effort} (it has ${THINKING.join(", ")}): it is not set.`,
      );
    }
    for (const setting of asked.unknown) {
      notice(`${label} has no model setting ${setting}: it is not set.`);
    }
    const connection = yield* connect({
      args: [
        ...(resume === undefined ? [] : ["--session", resume]),
        ...(session.model === undefined ? [] : ["--model", session.model]),
        ...(thinking === undefined ? [] : ["--thinking", thinking]),
        ...session.skills.flatMap((skill) => ["--skill", skill.path]),
        ...(instructions === undefined
          ? []
          : [replace ? "--system-prompt" : "--append-system-prompt", instructions]),
        ...accessArgs(
          session.access,
          endpoint !== undefined,
          servers.map((server) => server.name),
        ),
        // Below full the extension brings Pi's MCP support itself, without the machine's
        // `mcp.json`: Pi's own would start every server there, and let one named as Nest's (or
        // as one of the host's) take its place.
        ...(mcp ? ["--extension", EXTENSION] : []),
      ],
      cwd: session.cwd,
      // The extension takes them out of its environment before a command can read them.
      env: {
        NEST_MCP_URL: endpoint?.url,
        NEST_MCP_HEADERS: endpoint === undefined ? undefined : JSON.stringify(endpoint.headers),
        NEST_EXTRA_MCP_SERVERS: servers.length === 0 ? undefined : JSON.stringify(servers),
        NEST_MCP_ISOLATED: mcp && !full ? "1" : undefined,
      },
      onEvent: hear,
    }).pipe(Scope.provide(processScope));
    const { proc, exchange, request } = connection;
    lines = proc;

    const state = yield* connection.state.pipe(
      Effect.tapError(() => Scope.close(processScope, Exit.void)),
    );
    const id = state.sessionFile ?? state.sessionId;
    if (id === undefined || id === null) {
      yield* Scope.close(processScope, Exit.void);
      return yield* noSession();
    }

    /**
     * Stops the run, and answers once it has. Pi's `abort` waits for an extension that waits for
     * a dialog, so those are released first, and goes on with steers still queued, outside any
     * turn, so they are cleared.
     */
    const abort = Effect.suspend(() => current?.release ?? Effect.void).pipe(
      Effect.andThen(Effect.ignore(request({ type: "clear_queue" }))),
      Effect.andThen(request({ type: "abort" })),
      Effect.asVoid,
    );
    const cancel = Effect.suspend(() => {
      interrupted = false;
      return Effect.ignore(abort);
    });

    const model = Predicate.isNullish(state.model)
      ? undefined
      : `${state.model.provider}/${state.model.id}`;
    const contextSize = state.model?.contextWindow || undefined;
    const level = state.thinkingLevel ?? undefined;
    if (thinking !== undefined && level !== undefined && level !== thinking) {
      notice(`${label} runs ${model ?? "its model"} at thinking level ${level}, not ${thinking}.`);
    }
    // A model that does not reason has no effort setting.
    const effort = state.model?.reasoning === false ? undefined : (level ?? thinking);
    if (model !== undefined || effort !== undefined) {
      told.push({
        type: "session.updated",
        ...(model === undefined ? {} : { model }),
        ...(state.model?.name === undefined ? {} : { modelName: state.model.name }),
        ...(effort === undefined ? {} : { effort, effortName: THINKING_LABELS[effort] ?? effort }),
      });
    }
    /** What the host knows of the moment, until a prompt has carried it. */
    let context = session.context;

    const prompt = (input: Input) =>
      turn(
        { session: id, model },
        Effect.fnUntraced(
          function* (current_) {
            const settled = yield* Deferred.make<Reply, HarnessError>();
            let last = "";
            let error: string | undefined;
            let usage: typeof Usage.Type | undefined;
            const printed = new Map<string, Printed>();
            current = current_;
            interrupted = false;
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
                  const { stopReason } = event.message;
                  const whole = stopReason !== "error" && stopReason !== "aborted";
                  if (event.message.usage !== undefined) {
                    usage = addUsage(usage, event.message.usage);
                    const used = whole ? contextOf(event.message.usage) : undefined;
                    current_.emit(usageOf(usage, { used, size: contextSize }));
                  }
                  if (stopReason === "error") {
                    error = event.message.errorMessage ?? "Pi reported a model error.";
                  } else if (whole) {
                    error = undefined;
                    last = textOf(event.message.content);
                  } else {
                    // What an interrupted turn has so far.
                    last = textOf(event.message.content) || last;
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
                case "tool_execution_update": {
                  const item = event.toolCallId;
                  const before = printed.get(item);
                  const partial = decodePartial(event.partialResult);
                  const content = partial._tag === "Some" ? partial.value.content : [];
                  const texts = content.filter((block) => block.type === "text");
                  const truncated = decodeTruncated(event.partialResult);
                  const total =
                    truncated._tag === "Some"
                      ? truncated.value.details.truncation.totalBytes
                      : undefined;
                  const text = contentText(texts);
                  const more =
                    content.length === 0
                      ? ""
                      : printedSince(before ?? NOTHING_PRINTED, text, total);
                  if (content.length > 0 || before === undefined) {
                    printed.set(item, { text, bytes: total ?? Buffer.byteLength(text) });
                  }
                  // Output that only grew is told by its deltas: Pi sends all of it again each
                  // time, which a run's log would keep.
                  const replaced = more === undefined || texts.length < content.length;
                  if (before === undefined || replaced) {
                    current_.emit({
                      type: "tool.updated",
                      item,
                      ...(before !== undefined || event.args === undefined
                        ? {}
                        : { input: bounded(event.args) }),
                      ...(replaced ? { content } : {}),
                    });
                  }
                  if (more !== undefined && more !== "") {
                    current_.emit({ type: "tool.output.delta", item, text: more });
                  }
                  return Effect.void;
                }
                case "tool_execution_end":
                  printed.delete(event.toolCallId);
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
                case "compaction_end": {
                  if (Predicate.isNullish(event.result)) {
                    return Effect.void;
                  }
                  const compacted = compactionOf(event.result);
                  current_.emit({ type: "compaction.completed", ...compacted });
                  if (compacted.afterTokens !== undefined) {
                    current_.emit(usageOf({}, { used: compacted.afterTokens, size: contextSize }));
                  }
                  return Effect.void;
                }
                case "agent_settled":
                  if (interrupted && event.aborted === true) {
                    return Effect.asVoid(Deferred.succeed(settled, { text: last.trim() }));
                  }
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

            // Pi answers once its extensions have seen the prompt, which may ask the user
            // first: the time a dialog waits on them is not Pi's.
            const accepted = yield* request(
              {
                type: "prompt",
                ...withContext(messageOf(input), context),
              },
              undefined,
              () => asking.size > 0,
            ).pipe(
              Effect.flatMap((data) =>
                decodePromptAccepted(data).pipe(Effect.orElseSucceed(() => ({}))),
              ),
            );
            context = undefined;
            // An extension command took the prompt: no run follows it.
            if ("disposition" in accepted && accepted.disposition === "handled") {
              return { text: "" };
            }
            // From here until it settles, the run can be steered.
            settling = settled;
            if (interrupted) {
              yield* abort;
            }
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
    const steer = (input: Input) =>
      Effect.gen(function* () {
        const settled = settling;
        if (settled === undefined || (yield* Deferred.isDone(settled)) || (yield* proc.isClosed)) {
          return "declined" as const;
        }
        const before = connection.settles();
        const answered = yield* exchange({ type: "steer", ...messageOf(input) }).pipe(
          Effect.result,
        );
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

    /**
     * Ends the turn with what it has so far. One Pi has not accepted yet is stopped once it has.
     * The dialogs it waits on are answered `cancelled` at once, and any it opens after: Pi goes
     * on only once they are answered, even before it accepts the prompt.
     */
    const interrupt = () =>
      Effect.suspend(() => {
        const turn_ = current;
        if (turn_ === undefined) {
          return Effect.void;
        }
        interrupted = true;
        return turn_.release.pipe(Effect.andThen(settling === undefined ? Effect.void : abort));
      });

    /** Between turns: in one, Pi would abort it first. The next turn tells of it. */
    const compact = (options_?: { readonly instructions?: string }) =>
      Effect.gen(function* () {
        if (current !== undefined) {
          return yield* failed("A turn is in progress: its session cannot be compacted.");
        }
        const instructions = options_?.instructions;
        return yield* request(
          {
            type: "compact",
            ...(instructions === undefined ? {} : { customInstructions: instructions }),
          },
          COMPACT_TIMEOUT,
        ).pipe(
          Effect.onInterrupt(() => cancel),
          Effect.tapError((error) => (error.reason === "no_answer" ? cancel : Effect.void)),
          Effect.flatMap((data) =>
            decodeCompaction(data).pipe(Effect.mapError(unreadable("compact"))),
          ),
          Effect.map(compactionOf),
        );
      });

    const file = state.sessionFile ?? undefined;
    /**
     * Copied by a Pi started for nothing else (`--fork`), as t3code does: the RPC `fork` and
     * `clone` would move this session to the copy. Pi writes a session's file with its first
     * reply; before it there is nothing to copy.
     */
    const fork = () =>
      Effect.gen(function* () {
        if (
          file === undefined ||
          !(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
        ) {
          return yield* noSession();
        }
        const copy = yield* connect({
          args: ["--fork", file, "--offline", "--no-skills", ...BARE],
          cwd: session.cwd,
        });
        const { sessionFile } = yield* copy.state;
        if (Predicate.isNullish(sessionFile) || sessionFile === file) {
          return yield* noSession();
        }
        return { id: sessionFile };
      }).pipe(Effect.scoped);

    return {
      id,
      resumed: resume !== undefined,
      model,
      capabilities: {
        resume: true,
        steer: true,
        attachments: true,
        compaction: true,
        fork: file !== undefined,
        questions: true,
        externalMcp: true,
      },
      prompt,
      steer,
      compact,
      fork,
      interrupt,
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
    const connection = yield* connect({ args: ["--no-session", "--offline"], cwd: tmpdir() });
    const state = yield* connection.state;
    const available = yield* connection
      .request({ type: "get_available_models" })
      .pipe(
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
      env,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    if (version === undefined) {
      // It may be there, and fail or be slow: whether it starts at all tells the two apart.
      const installed = yield* JsonLines.spawn({
        label,
        command,
        args: [...(options.args ?? []), "--version"],
        env,
        onRecord: () => Effect.void,
      }).pipe(
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.isSuccess,
      );
      return {
        installed,
        auth: "unknown",
        unavailable: installed
          ? {
              reason: "failed",
              message: `${label} did not say its version: \`${command} --version\` failed, or took too long.`,
            }
          : {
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
      resume: true,
      steer: true,
      // Images go as bytes; Nest's harness names every other attachment in the text.
      attachments: true,
      compaction: true,
      fork: true,
      questions: true,
      externalMcp: true,
    },
    open,
    access,
    discover,
  } satisfies Harness;
});

/** Pi in RPC mode, signed in as `pi` is on this machine. */
export const pi = (options: PiOptions = {}): Definition => define(make(options));
