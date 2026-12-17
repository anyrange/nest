// `nest/testing`, for an app's own tests: a harness without a model, whose turns are a script
// that calls the agent's tools in-process, as Nest gives them to a harness, without an MCP server.
// `scripted` takes an async script, for tests of the plain API; `scriptedEffect` an Effect one,
// with `layer` to run Nest on it. Either harness goes to either API.
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import { define, FailureKind, HarnessError, turn as turnOf } from "@nest/core/Harness";
import type {
  Attachment,
  Decision,
  Definition,
  Harness,
  Input,
  Discovery,
  McpEndpoint,
  PermissionRequest,
  PlanUsage,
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
  /** Adds an event to the turn, such as a tool call. */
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
  /** What `nest.planUsage` answers for it. Default: none to tell (`unsupported`). */
  readonly planUsage?: PlanUsage;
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
  content: Schema.Array(Schema.Struct({ text: Schema.String })),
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
        Effect.map((result): Outcome => ({
          text: result.content.map((part) => part.text).join(""),
          isError: result.isError === true,
          ...(result.structuredContent === undefined
            ? {}
            : { structured: result.structuredContent }),
        })),
      ),
  }));
};

export const scriptedEffect = (script: Script, options: ScriptedOptions = {}): Scripted => {
  const opened: Array<SessionOptions> = [];
  const prompts: Array<string> = [];
  const steers: Array<string> = [];
  const known = new Set<string>();
  let next = 0;
  const steering = options.steer ?? true;
  const discovery = options.discovery;

  const harness: Harness = {
    label: "Scripted",
    capabilities: {
      structuredOutput: options.structuredOutput ?? false,
      nativeSkills: options.nativeSkills ?? false,
      // The script calls the tool set itself: no MCP server is opened.
      inProcessTools: true,
      subagents: options.subagents ?? true,
      resume: options.resume ?? true,
      steer: steering !== false,
      attachments: options.attachments ?? true,
    },
    ...(options.planUsage === undefined ? {} : { planUsage: Effect.succeed(options.planUsage) }),
    ...(discovery === undefined
      ? {}
      : {
          discover: Effect.sync(() => (typeof discovery === "function" ? discovery() : discovery)),
        }),
    ...(options.auth === undefined ? {} : { auth: authOf(options.auth) }),
    access: options.access ?? Access.toolsOnly,
    open: (session) =>
      Effect.sync((): Session => {
        opened.push(session);
        const resumed =
          (options.resume ?? true) && session.resume !== undefined && known.has(session.resume);
        const id = resumed ? session.resume : `scripted-${++next}`;
        known.add(id);
        let index = 0;
        // The steers of the turn in progress, while there is one.
        let inbox: Queue.Queue<Input> | undefined;
        return {
          id,
          resumed,
          model: session.model,
          capabilities: {
            resume: options.resume ?? true,
            steer: steering !== false,
            attachments: options.attachments ?? true,
          },
          prompt: ({ text: prompt, attachments }: Input) =>
            turnOf(
              { session: id, model: session.model },
              Effect.fnUntraced(
                function* (turn) {
                  prompts.push(prompt);
                  const steered = yield* Queue.unbounded<Input>();
                  inbox = steered;
                  const answer = yield* script({
                    prompt,
                    attachments,
                    model: session.model,
                    effort: session.effort,
                    cwd: session.cwd,
                    instructions: session.instructions,
                    session: id,
                    resumed,
                    index: index++,
                    output: session.output,
                    tools: Effect.succeed(session.tools.list),
                    callTool: session.tools.call,
                    steered: Queue.take(steered),
                    ask: (request) => turn.ask(session.permit, { allowAlways: false, ...request }),
                    emit: (event) => {
                      turn.endText();
                      turn.emit(event);
                    },
                    say: (text, kind = "message") => turn.text(kind, text),
                  });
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
                  }),
                ),
              ),
            ),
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
          cancel: Effect.void,
          close: Effect.void,
        };
      }),
  };

  return { harness: define(Effect.succeed(harness)), opened, prompts, steers };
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
  /** Adds an event to the turn, such as a tool call. */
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
            output: turn.output,
            signal,
            tools: () => runStandalone(turn.tools),
            callTool: (name, input) => runStandalone(turn.callTool(name, input)),
            steered: () => runStandalone(turn.steered),
            ask: (request) => runStandalone(turn.ask(request)),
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
