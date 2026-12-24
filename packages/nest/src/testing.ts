// `nest/testing`, for an app's own tests: a harness without a model, whose turns are a script
// that calls the agent's tools in-process, as Nest gives them to a harness, without an MCP server.
// `scripted` takes an async script, for tests of the plain API; `scriptedEffect` an Effect one,
// with `layer` to run Nest on it. Either harness goes to either API.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as Access from "@nest/core/Access";
import { runStandalone } from "@nest/core/adapter";
import * as Auth from "@nest/core/Auth";
import {
  ContentBlock,
  contentText,
  define,
  FailureKind,
  HarnessError,
  turn as turnOf,
} from "@nest/core/Harness";
import type {
  Attachment,
  CompactionResult,
  Decision,
  Definition,
  Harness,
  Input,
  Discovery,
  McpEndpoint,
  PermissionRequest,
  PlanUsage,
  QuestionAnswer,
  QuestionRequest,
  Reply,
  Session,
  SessionEvent,
  SessionOptions,
} from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import * as Project from "./project/index.ts";
import type * as Storage from "@nest/core/Storage";
import { memory } from "@nest/core/storage/memory";
import type { Descriptor, Outcome } from "@nest/core/ToolHost";

export type { Descriptor, Outcome } from "@nest/core/ToolHost";

export interface ScriptedTurn {
  readonly prompt: string;
  /** What the message refers to, for a harness with `attachments` (the default). */
  readonly attachments: ReadonlyArray<Attachment>;
  /** The model as the harness was asked for it. */
  readonly model: string | undefined;
  /** The reasoning effort it was asked for, if any. */
  readonly effort: string | undefined;
  /** The directory the agent works in. */
  readonly cwd: string;
  readonly instructions: string;
  readonly session: string;
  /** Whether the session was resumed rather than opened new. */
  readonly resumed: boolean;
  /** This session's turns before this one. */
  readonly index: number;
  /**
   * The messages the session heard before this one, its forks' included: what a real harness's
   * session would remember.
   */
  readonly history: ReadonlyArray<string>;
  /** The mode the session is in now, as it was opened with or `setMode` changed it. */
  readonly mode: string | undefined;
  /** The session as it was opened: its context, MCP servers, model options and the rest. */
  readonly options: SessionOptions;
  /** The result's JSON Schema, for a harness made with `structuredOutput`. */
  readonly output: JsonSchema.JsonSchema | undefined;
  readonly tools: Effect.Effect<ReadonlyArray<Descriptor>>;
  readonly callTool: (name: string, input: unknown) => Effect.Effect<Outcome>;
  /**
   * Waits for the next steer `run.steer` added to this turn, for a harness that takes them (the
   * default): what the agent would read before it goes on.
   */
  readonly steered: Effect.Effect<Input>;
  /**
   * Asks for permission as a harness does: the request and its answer are events of the turn,
   * and the answer is `undefined` when the turn ended first.
   */
  readonly ask: (
    request: Omit<PermissionRequest, "id" | "allowAlways"> & { readonly allowAlways?: boolean },
  ) => Effect.Effect<Decision | undefined>;
  /**
   * Asks the user questions as a harness with `questions` does: the request and its answer are
   * events of the turn. `undefined` when the session has nobody to ask, or the turn ended first.
   */
  readonly question: (
    request: Omit<QuestionRequest, "id"> & { readonly id?: string },
  ) => Effect.Effect<QuestionAnswer | undefined>;
  /**
   * Waits until the turn is asked to end where it is (`run.interrupt()`). The turn then ends
   * by itself with what it said so far, unless the script answers first.
   */
  readonly interrupted: Effect.Effect<void>;
  /**
   * Adds an event to the turn: a tool call (with its `locations`, `diffs` and `content`), what it
   * prints (`tool.output.delta`), a plan (`plan.updated`), the session's commands
   * (`commands.updated`), a compaction, usage.
   */
  readonly emit: (event: SessionEvent) => void;
  /** Some of the assistant's message, or of its reasoning. */
  readonly say: (text: string, kind?: "message" | "reasoning") => void;
}

/** A sign-in of a scripted harness under way, as its script sees it. */
export interface ScriptedSignIn {
  /** The method it is by. */
  readonly method: string;
  readonly browser: Auth.Browser;
  /** Aborted when it is cancelled, takes too long, or its harness goes. */
  readonly signal: AbortSignal;
  /** Shows what to do, where nothing is to be answered. */
  show(ask: Auth.Ask, message?: string): Promise<void>;
  /** Shows what to do and waits for the answer (`nest.auth.respond`). */
  ask(ask: Auth.Ask, message?: string): Promise<Auth.Response>;
  /** Nothing is asked any more. */
  verifying(): Promise<void>;
}

/** How a scripted harness is signed in and out. What a script throws fails it, with its message. */
export interface ScriptedAuth {
  /** Default: one, `account`. */
  readonly methods?: ReadonlyArray<Auth.Method>;
  /** Signs in. Default: at once. */
  readonly signIn?: (flow: ScriptedSignIn) => Promise<void>;
  /** Signs out. Default: at once; `false` for a harness that cannot. */
  readonly signOut?: (() => Promise<void>) | false;
}

const authFailure = (error: unknown) =>
  Auth.failed(error instanceof Error ? error.message : String(error));

const authOf = (auth: ScriptedAuth): Auth.Capability => {
  const signOut = auth.signOut;
  return {
    describe: Effect.succeed({
      methods: auth.methods ?? [{ id: "account", name: "Account", type: "agent" }],
      canSignOut: signOut !== false,
    }),
    signIn: (method, flow) =>
      Effect.andThen(
        flow.changing,
        Effect.tryPromise({
          try: async (signal) =>
            auth.signIn?.({
              method,
              browser: flow.browser,
              signal,
              show: (ask, message) => runStandalone(flow.show(ask, message), { signal }),
              ask: (ask, message) => runStandalone(flow.ask(ask, message), { signal }),
              verifying: () => runStandalone(flow.verifying),
            }),
          catch: authFailure,
        }),
      ),
    signOut:
      signOut === false
        ? Effect.fail(Auth.failed("It cannot sign out."))
        : Effect.tryPromise({ try: async () => signOut?.(), catch: authFailure }),
  };
};

/** What a scripted harness can do, beside its script. */
export interface ScriptedOptions {
  /** What the catalog and messages call it. Default: `Scripted`. */
  readonly label?: string;
  /** Whether a session can be resumed by its ID. Default true. */
  readonly resume?: boolean;
  /** Whether results come back as `output`. */
  readonly structuredOutput?: boolean;
  /** Whether it takes skill folders itself, so that Nest does not list them. Default false. */
  readonly nativeSkills?: boolean;
  /**
   * Whether `run.steer` reaches a turn in progress: `true` (the default) takes a steer while a turn
   * runs, `"decline"` has the capability but declines every steer (as a harness whose turn has
   * just ended), `false` has none. A steer it does not take is queued as the next message.
   * `"uncertain"` gives the turn no steer and cannot say so (as a harness whose process ended
   * before it answered): `run.steer` comes to `uncertain`.
   */
  readonly steer?: boolean | "decline" | "uncertain";
  /** Whether it takes attachments itself (the default), or Nest lists them in the prompt. */
  readonly attachments?: boolean;
  /**
   * Whether an agent's `subagents` reaches it (the default), as `subagents` in `opened`; with
   * `false`, the run says that it has none. The script reports them with `emit`.
   */
  readonly subagents?: boolean;
  /**
   * What `nest.planUsage` answers for it. Default: none to tell (`unsupported`). A function is
   * called each time it is asked.
   */
  readonly planUsage?: PlanUsage | (() => PlanUsage);
  /**
   * What it says of itself to the catalog: installed, signed in, its models. Default: it says
   * nothing, and is taken as there. A function is called each time it is asked, for a harness
   * whose sign-in changes.
   */
  readonly discovery?: Discovery | (() => Discovery);
  /**
   * How it is signed in and out (`nest.auth`). Default: Nest cannot. With `{}`, by one method,
   * `account`, at once.
   */
  readonly auth?: ScriptedAuth;
  /**
   * Whether, and by what, it holds each access (`(access) => ({ held, by, note })`). Default: it
   * has no tools of its own, so it holds every access by its tool list.
   */
  readonly access?: (access: Access.Settings) => Access.Holding;
  /**
   * Whether a session compacts its context when told to (`threads.compact`), and what that comes
   * to: `true` for `{ summary: "Compacted." }`, or a function of the session and the
   * instructions. Default false.
   */
  readonly compaction?:
    | boolean
    | ((session: string, instructions: string | undefined) => CompactionResult);
  /** Whether a session can be copied (`threads.fork`): the copy remembers what it heard. Default false. */
  readonly fork?: boolean;
  /**
   * The modes a session takes (`mode`, `setMode`), or `true` for any. Default: none. A mode it
   * does not have fails `setMode`.
   */
  readonly modes?: boolean | ReadonlyArray<string>;
  /** Whether its agent can ask the user questions (`question`). Default true. */
  readonly questions?: boolean;
  /** Whether its agent connects to the host's MCP servers (`mcpServers`). Default false. */
  readonly externalMcp?: boolean;
  /** Whether a turn can be asked to end where it is (`run.interrupt()`). Default true. */
  readonly interrupt?: boolean;
}

/**
 * A turn's answer: the final message, or a reply with a structured `output`. A final message
 * that is not the last one the script said is added to the turn's events as a message.
 */
export type Script = (turn: ScriptedTurn) => Effect.Effect<string | Reply, HarnessError>;

export interface Scripted {
  /** The harness, to give Nest under `harnesses`. */
  readonly harness: Definition;
  /** Every session opened, in order. */
  readonly opened: Array<SessionOptions>;
  /** Every prompt sent, in order. */
  readonly prompts: Array<string>;
  /** Every steer a turn took, in order. */
  readonly steers: Array<string>;
  /** Every session closed, by its ID, in order. */
  readonly closed: Array<string>;
  /** Every compaction, in order: the session, and the instructions it was given. */
  readonly compactions: Array<{ readonly session: string; readonly instructions?: string }>;
  /** Every fork, in order: the session copied, and the copy. */
  readonly forks: Array<{ readonly from: string; readonly to: string }>;
  /** Every change of mode, in order: the session, and the mode. */
  readonly modes: Array<{ readonly session: string; readonly mode: string }>;
  /** Every turn asked to end where it was, by its session. */
  readonly interrupts: Array<string>;
}

// What the MCP client reads of the server's answers.
const decodeRpcBody = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const ToolsList = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      inputSchema: Schema.Record(Schema.String, Schema.Unknown),
      outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
});
const ToolResult = Schema.Struct({
  content: Schema.Array(ContentBlock),
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
});

/** A minimal MCP client over Streamable HTTP, as an agent would be: for Nest's tools, or for Nest's own `/mcp`. */
export const mcpClient = (endpoint: McpEndpoint) => {
  let id = 0;
  const rpc = (method: string, params: unknown) =>
    Effect.promise(async () => {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          ...endpoint.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      const body = decodeRpcBody(await response.json());
      if (body.error !== undefined) {
        throw new Error(body.error.message);
      }
      return body.result;
    });
  const ready = Effect.cached(
    rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "scripted", version: "0" },
    }),
  );
  return Effect.map(ready, (initialized) => ({
    tools: Effect.andThen(initialized, rpc("tools/list", {})).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ToolsList)),
      Effect.orDie,
      Effect.map((result): ReadonlyArray<Descriptor> => result.tools),
    ),
    callTool: (name: string, input: unknown) =>
      Effect.andThen(initialized, rpc("tools/call", { name, arguments: input })).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ToolResult)),
        Effect.orDie,
        Effect.map((result): Outcome => {
          // Text alone is the outcome's text, as one block or several; anything else is `content`.
          const texts = result.content.every((block) => block.type === "text");
          return {
            text: texts
              ? result.content.map((block) => (block.type === "text" ? block.text : "")).join("")
              : contentText(result.content),
            isError: result.isError === true,
            ...(result.structuredContent === undefined
              ? {}
              : { structured: result.structuredContent }),
            ...(texts ? {} : { content: result.content }),
          };
        }),
      ),
  }));
};

/** A session's operation the scripted harness could not do. */
const unable = (operation: string) =>
  new HarnessError({ kind: "provider", harness: "Scripted", reason: "failed", operation });

export const scriptedEffect = (script: Script, options: ScriptedOptions = {}): Scripted => {
  const opened: Array<SessionOptions> = [];
  const prompts: Array<string> = [];
  const steers: Array<string> = [];
  const closed: Array<string> = [];
  const compactions: Array<{ readonly session: string; readonly instructions?: string }> = [];
  const forks: Array<{ readonly from: string; readonly to: string }> = [];
  const modeChanges: Array<{ readonly session: string; readonly mode: string }> = [];
  const interrupts: Array<string> = [];
  /** What each session heard, by its ID: a resumed or forked one goes on with it. */
  const heard = new Map<string, Array<string>>();
  let next = 0;
  const steering = options.steer ?? true;
  const discovery = options.discovery;
  const planUsage = options.planUsage;
  const compaction = options.compaction ?? false;
  const forking = options.fork ?? false;
  const modes = options.modes ?? false;
  const questions = options.questions ?? true;
  const externalMcp = options.externalMcp ?? false;
  const interrupting = options.interrupt ?? true;
  const hasMode = (mode: string) => modes === true || (modes !== false && modes.includes(mode));
  const harness: Harness = {
    label: options.label ?? "Scripted",
    capabilities: {
      structuredOutput: options.structuredOutput ?? false,
      nativeSkills: options.nativeSkills ?? false,
      // The script calls the tool set itself: no MCP server is opened.
      inProcessTools: true,
      subagents: options.subagents ?? true,
      resume: options.resume ?? true,
      steer: steering !== false,
      attachments: options.attachments ?? true,
      compaction: compaction !== false,
      fork: forking,
      modes: modes !== false,
      questions,
      externalMcp,
    },
    ...(planUsage === undefined
      ? {}
      : {
          planUsage: Effect.sync(() => (typeof planUsage === "function" ? planUsage() : planUsage)),
        }),
    ...(discovery === undefined
      ? {}
      : {
          discover: Effect.sync(() => (typeof discovery === "function" ? discovery() : discovery)),
        }),
    ...(options.auth === undefined ? {} : { auth: authOf(options.auth) }),
    access: options.access ?? Access.toolsOnly,
    open: (session) =>
      Effect.gen(function* () {
        if (session.mode !== undefined && modes !== false && !hasMode(session.mode)) {
          return yield* new HarnessError({
            kind: "provider",
            harness: "Scripted",
            reason: "access_not_held",
            issue: `it has no mode "${session.mode}".`,
          });
        }
        opened.push(session);
        const resumed =
          (options.resume ?? true) && session.resume !== undefined && heard.has(session.resume);
        const id = resumed ? session.resume : `scripted-${++next}`;
        const history = heard.get(id) ?? [];
        heard.set(id, history);
        let index = 0;
        let mode = modes === false ? undefined : session.mode;
        // Closed by `close` or by its scope, whichever comes first.
        let open = true;
        const close = Effect.sync(() => {
          if (open) {
            open = false;
            closed.push(id);
          }
        });
        yield* Effect.addFinalizer(() => close);
        // The steers of the turn in progress, while there is one, and its interrupt.
        let inbox: Queue.Queue<Input> | undefined;
        let stop: Deferred.Deferred<void> | undefined;
        const prompt = ({ text: prompt, attachments }: Input) =>
          turnOf(
            { session: id, model: session.model },
            Effect.fnUntraced(
              function* (turn) {
                prompts.push(prompt);
                const before = [...history];
                history.push(prompt);
                const steered = yield* Queue.unbounded<Input>();
                const stopping = yield* Deferred.make<void>();
                inbox = steered;
                stop = stopping;
                const ask = session.ask;
                const answering = script({
                  prompt,
                  attachments,
                  model: session.model,
                  effort: session.effort,
                  cwd: session.cwd,
                  instructions: session.instructions,
                  session: id,
                  resumed,
                  index: index++,
                  history: before,
                  mode,
                  options: session,
                  output: session.output,
                  tools: Effect.succeed(session.tools.list),
                  callTool: session.tools.call,
                  steered: Queue.take(steered),
                  ask: (request) => turn.ask(session.permit, { allowAlways: false, ...request }),
                  question: (request) =>
                    ask === undefined || !questions
                      ? Effect.succeed(undefined)
                      : turn.question(ask, request),
                  interrupted: Deferred.await(stopping),
                  emit: (event) => {
                    turn.endText();
                    turn.emit(event);
                  },
                  say: (text, kind = "message") => turn.text(kind, text),
                });
                // Asked to end where it is, the turn ends by itself with what it said so far.
                const answer = yield* Effect.raceFirst(
                  answering,
                  Deferred.await(stopping).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        turn.endText();
                        return turn.lastMessage();
                      }),
                    ),
                  ),
                );
                const reply = typeof answer === "string" ? { text: answer } : answer;
                // The reply is the last message, as with a real harness.
                turn.endText();
                if (reply.text !== turn.lastMessage()) {
                  turn.text("message", reply.text);
                }
                return reply;
              },
              Effect.ensuring(
                Effect.sync(() => {
                  inbox = undefined;
                  stop = undefined;
                }),
              ),
            ),
          );
        return {
          id,
          resumed,
          model: session.model,
          capabilities: {
            resume: options.resume ?? true,
            steer: steering !== false,
            attachments: options.attachments ?? true,
            ...(compaction === false ? {} : { compaction: true }),
            ...(forking ? { fork: true } : {}),
            ...(modes === false ? {} : { modes: true }),
            ...(questions && session.ask !== undefined ? { questions: true } : {}),
            ...(externalMcp ? { externalMcp: true } : {}),
          },
          prompt,
          ...(steering === false
            ? {}
            : {
                steer: (input: Input) =>
                  Effect.sync(() => {
                    if (steering === "decline" || inbox === undefined) {
                      return "declined" as const;
                    }
                    if (steering === "uncertain") {
                      return "uncertain" as const;
                    }
                    Queue.offerUnsafe(inbox, input);
                    steers.push(input.text);
                    return "accepted" as const;
                  }),
              }),
          ...(compaction === false
            ? {}
            : {
                compact: (asked?: { readonly instructions?: string }) =>
                  Effect.suspend(() => {
                    if (inbox !== undefined) {
                      return Effect.fail(unable("compact"));
                    }
                    const instructions = asked?.instructions;
                    compactions.push({
                      session: id,
                      ...(instructions === undefined ? {} : { instructions }),
                    });
                    return Effect.succeed(
                      compaction === true
                        ? { summary: "Compacted." }
                        : compaction(id, instructions),
                    );
                  }),
              }),
          ...(forking
            ? {
                fork: () =>
                  Effect.sync(() => {
                    const copy = `scripted-${++next}`;
                    heard.set(copy, [...history]);
                    forks.push({ from: id, to: copy });
                    return { id: copy };
                  }),
              }
            : {}),
          ...(interrupting
            ? {
                interrupt: () =>
                  Effect.suspend(() => {
                    if (stop === undefined) {
                      return Effect.void;
                    }
                    interrupts.push(id);
                    return Effect.asVoid(Deferred.succeed(stop, undefined));
                  }),
              }
            : {}),
          ...(modes === false
            ? {}
            : {
                setMode: (wanted: string) =>
                  Effect.suspend(() => {
                    if (!hasMode(wanted)) {
                      return Effect.fail(
                        new HarnessError({
                          kind: "provider",
                          harness: "Scripted",
                          reason: "access_not_held",
                          issue: `it has no mode "${wanted}".`,
                        }),
                      );
                    }
                    mode = wanted;
                    modeChanges.push({ session: id, mode: wanted });
                    return Effect.void;
                  }),
              }),
          cancel: Effect.void,
          close,
        } satisfies Session;
      }),
  };

  return {
    harness: define(Effect.succeed(harness)),
    opened,
    prompts,
    steers,
    closed,
    compactions,
    forks,
    modes: modeChanges,
    interrupts,
  };
};

/**
 * Nest on Node's services and `fetch`, for an Effect test. Its store is in memory unless
 * `storage` says otherwise: give two layers `sqlite(file)` of one file to play a worker and a
 * client.
 */
export const layer = (options: Nest.Options) =>
  Nest.layer(options).pipe(Layer.provide([NodeServices.layer, FetchHttpClient.layer]));

/**
 * Nest for the project in `root` (`nest/project`'s convention), with `config` in place of its
 * `nest.config.ts` and its store in memory unless `storage` says otherwise.
 */
export const projectLayer = (
  root: string,
  options: { readonly config?: Project.Config; readonly storage?: Storage.Storage } = {},
) =>
  Layer.unwrap(
    Effect.map(
      Project.load(root, options.config === undefined ? {} : { config: options.config }),
      (project) => layer({ ...project, storage: options.storage ?? memory() }),
    ),
  ).pipe(Layer.provide(NodeServices.layer));

// --- the plain shape ---------------------------------------------------------------------------

/**
 * A harness failure for a script to throw: `usage_limit`, `auth`, `provider` and `timeout` make
 * Nest try the next model, `cancelled` stops the run.
 */
const HarnessFailureTypeId = "~nest/testing/HarnessFailure";

export class HarnessFailure extends Error {
  readonly [HarnessFailureTypeId] = HarnessFailureTypeId;
  override readonly name = "HarnessFailure";
  readonly kind: FailureKind;
  /** For `usage_limit`: when the limit resets, as a `Date` or Unix seconds. */
  readonly resetsAt: number | undefined;
  constructor(kind: FailureKind, message?: string, options: { resetsAt?: Date | number } = {}) {
    super(message ?? `The scripted harness failed: ${kind}.`);
    this.kind = kind;
    this.resetsAt = Predicate.isDate(options.resetsAt)
      ? Math.floor(options.resetsAt.getTime() / 1000)
      : options.resetsAt;
  }
}

/** One turn of a `scripted` harness, as its async script sees it. */
export interface Turn {
  readonly prompt: string;
  /** What the message refers to, for a harness with `attachments` (the default). */
  readonly attachments: ReadonlyArray<Attachment>;
  /** The model as the harness was asked for it. */
  readonly model: string | undefined;
  /** The reasoning effort it was asked for, if any. */
  readonly effort: string | undefined;
  /** The directory the agent works in. */
  readonly cwd: string;
  readonly instructions: string;
  readonly session: string;
  /** Whether the session was resumed rather than opened new. */
  readonly resumed: boolean;
  /** This session's turns before this one. */
  readonly index: number;
  /** The messages the session heard before this one, its forks' included. */
  readonly history: ReadonlyArray<string>;
  /** The mode the session is in now. */
  readonly mode: string | undefined;
  /** The session as it was opened: its context, MCP servers, model options and the rest. */
  readonly options: SessionOptions;
  /** The result's JSON Schema, for a harness made with `structuredOutput`. */
  readonly output: JsonSchema.JsonSchema | undefined;
  /** Aborted when the turn is cancelled or times out. */
  readonly signal: AbortSignal;
  /** The tools the agent has, as MCP lists them. */
  tools(): Promise<ReadonlyArray<Descriptor>>;
  /** Calls one of the agent's tools, as an agent would: in-process, without MCP. */
  callTool(name: string, input: unknown): Promise<Outcome>;
  /**
   * Waits for the next steer `run.steer` added to this turn, for a harness that takes them (the
   * default): its text, and its attachments.
   */
  steered(): Promise<{ readonly text: string; readonly attachments: ReadonlyArray<Attachment> }>;
  /**
   * Asks for permission as a harness does: the request and its answer are events of the turn,
   * and the answer is `undefined` when the turn ended first.
   */
  ask(
    request: Omit<PermissionRequest, "id" | "allowAlways"> & { readonly allowAlways?: boolean },
  ): Promise<Decision | undefined>;
  /**
   * Asks the user questions, as a harness with `questions` does. `undefined` when the session has
   * nobody to ask, or the turn ended first.
   */
  question(
    request: Omit<QuestionRequest, "id"> & { readonly id?: string },
  ): Promise<QuestionAnswer | undefined>;
  /**
   * Settles once the turn is asked to end where it is (`run.interrupt()`). The turn then ends by
   * itself with what it said so far, unless the script answers first.
   */
  interrupted(): Promise<void>;
  /**
   * Adds an event to the turn: a tool call (with its `locations`, `diffs` and `content`), what it
   * prints, a plan, the session's commands, usage.
   */
  emit(event: SessionEvent): void;
  /** Some of the assistant's message, or of its reasoning. */
  say(text: string, kind?: "message" | "reasoning"): void;
}

/**
 * A turn's answer: the final message, or a reply with a structured `output`. Throw a
 * `HarnessFailure` to fail as a harness would.
 */
export type AsyncScript = (turn: Turn) => Promise<string | Reply>;

const isHarnessFailure = (error: unknown): error is HarnessFailure =>
  Predicate.hasProperty(error, HarnessFailureTypeId);
const isFailureKind = Schema.is(FailureKind);

/**
 * A harness whose turns are an async script, for tests of the plain API:
 *
 * ```ts
 * const harness = scripted(async (turn) => {
 *   await turn.callTool("submit_result", { labels: ["bug"] });
 *   return "Done.";
 * });
 * const nest = await createNest({ harnesses: { s: harness.harness }, models: ["s"], agents });
 * ```
 */
export const scripted = (script: AsyncScript, options: ScriptedOptions = {}): Scripted =>
  scriptedEffect(
    (turn) =>
      Effect.tryPromise({
        try: (signal) =>
          script({
            prompt: turn.prompt,
            attachments: turn.attachments,
            model: turn.model,
            effort: turn.effort,
            cwd: turn.cwd,
            instructions: turn.instructions,
            session: turn.session,
            resumed: turn.resumed,
            index: turn.index,
            history: turn.history,
            mode: turn.mode,
            options: turn.options,
            output: turn.output,
            signal,
            tools: () => runStandalone(turn.tools),
            callTool: (name, input) => runStandalone(turn.callTool(name, input)),
            steered: () => runStandalone(turn.steered),
            ask: (request) => runStandalone(turn.ask(request)),
            question: (request) => runStandalone(turn.question(request)),
            interrupted: () => runStandalone(turn.interrupted, { signal }),
            emit: turn.emit,
            say: turn.say,
          }),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          isHarnessFailure(error) && isFailureKind(error.kind)
            ? Effect.fail(
                new HarnessError({
                  kind: error.kind,
                  harness: "Scripted",
                  reason: error.kind === "cancelled" ? "cancelled" : "failed",
                  ...(error.resetsAt === undefined ? {} : { resetsAt: error.resetsAt }),
                  cause: error,
                }),
              )
            : Effect.die(error),
        ),
      ),
    options,
  );
