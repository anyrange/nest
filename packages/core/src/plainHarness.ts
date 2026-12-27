// A harness of the host's own in plain TypeScript (`defineHarness`): an agent loop, or a program Nest
// has no adapter for, as a provider beside the built-in ones. It is the contract of `Harness.ts` with
// Promises in the place of Effects, less what few need: signing in, plan usage and work that goes on
// after a turn are in `Harness.define` of `nest/effect` alone.
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Access from "./Access.ts";
import { runStandalone } from "./adapter.ts";
import * as Harness from "./Harness.ts";
import type { Awaitable } from "./StorageAdapter.ts";

// --- failures --------------------------------------------------------------------------------------

const HarnessFailureTypeId = "~nest/testing/HarnessFailure";

/**
 * Why a harness could not finish: `usage_limit`, `auth`, `provider` and `timeout` make Nest try the
 * next model, `cancelled` stops the run. Any other error a harness throws is read by its words, and
 * is `provider` where they say nothing.
 */
export class HarnessFailure extends Error {
  readonly [HarnessFailureTypeId] = HarnessFailureTypeId;
  override readonly name = "HarnessFailure";
  readonly kind: Harness.FailureKind;
  /** For `usage_limit`: when the limit resets, in Unix seconds. */
  readonly resetsAt: number | undefined;
  constructor(
    kind: Harness.FailureKind,
    message?: string,
    options: { resetsAt?: Date | number } = {},
  ) {
    super(message ?? `The harness failed: ${kind}.`);
    this.kind = kind;
    this.resetsAt = Predicate.isDate(options.resetsAt)
      ? Math.floor(options.resetsAt.getTime() / 1000)
      : options.resetsAt;
  }
}

const isFailureKind = Schema.is(Harness.FailureKind);

/** The failure thrown, by this copy of the package or another. */
export const isHarnessFailure = (error: unknown): error is HarnessFailure =>
  Predicate.hasProperty(error, HarnessFailureTypeId) &&
  Predicate.hasProperty(error, "kind") &&
  isFailureKind(error.kind);

const errorOf = (harness: string, error: unknown): Harness.HarnessError => {
  const text = error instanceof Error ? error.message : String(error);
  const given = isHarnessFailure(error);
  const kind = given ? error.kind : Harness.classifyFailure(text);
  const detail = Harness.failureDetail(text);
  return new Harness.HarnessError({
    kind,
    harness,
    reason: kind === "cancelled" ? "cancelled" : "failed",
    ...(given && error.resetsAt !== undefined ? { resetsAt: error.resetsAt } : {}),
    ...(detail === undefined ? {} : { detail }),
    cause: error,
  });
};

// --- the contract ----------------------------------------------------------------------------------

/** What a session is opened with. */
export interface HarnessSessionOptions extends Pick<
  Harness.SessionOptions,
  | "access"
  | "context"
  | "cwd"
  | "effort"
  | "enforce"
  | "instructions"
  | "instructionsMode"
  | "mcpServers"
  | "mode"
  | "model"
  | "modelOptions"
  | "resume"
  | "skills"
> {
  /** The JSON Schema of the run's result, for a harness with `structuredOutput`. */
  readonly output: JsonSchema.JsonSchema | undefined;
  /** Nest's tools for the agent: named, described and with JSON Schemas, as a model API takes them. */
  readonly tools: ReadonlyArray<Harness.Descriptor>;
  /** Runs one of `tools`. It never throws: an error is an outcome with `isError`, for the model. */
  callTool(name: string, input: unknown): Promise<Harness.Outcome>;
  /**
   * Serves `tools` over MCP on this machine until the session closes, for an agent in a process of its
   * own: the address and headers to give it, or `undefined` when there are no tools.
   */
  mountMcp(): Promise<Harness.McpEndpoint | undefined>;
}

/** The turn a harness is in: what it says, as it comes. */
export interface HarnessTurn {
  /** Aborted when the turn is cancelled or times out: stop what it does. */
  readonly signal: AbortSignal;
  /** A piece of the agent's message, or of its reasoning. */
  say(text: string, kind?: "message" | "reasoning"): void;
  /**
   * Adds an event: a tool call (`tool.started`, `tool.completed`), a plan, usage. It ends the message
   * that is open, so what is said next is another. A call of `callTool` is not reported by itself.
   */
  emit(event: Harness.SessionEvent): void;
  /**
   * Asks leave for something the agent wants to do, by the run's access. `undefined` when the turn
   * ended first.
   */
  ask(
    request: Omit<Harness.PermissionRequest, "allowAlways" | "id"> & {
      readonly allowAlways?: boolean;
    },
  ): Promise<Harness.Decision | undefined>;
  /** Asks the person something. `undefined` when there is nobody to ask, or the turn ended first. */
  question(
    request: Omit<Harness.QuestionRequest, "id"> & { readonly id?: string },
  ): Promise<Harness.QuestionAnswer | undefined>;
}

/** An open session: one thread's context. */
export interface HarnessSession {
  /** Its own name, by which `resume` asks for it later. */
  readonly id: string;
  /** Whether it is the one `resume` asked for. Default: whether its `id` is that one's. */
  readonly resumed?: boolean;
  /** The model it runs on, where it knows. */
  readonly model?: string;
  /**
   * One turn: the agent's final message, or a reply with a structured `output`. Nest gives one at a
   * time. Throw a `HarnessFailure`, or any error, when it cannot be finished.
   */
  prompt(input: Harness.Input, turn: HarnessTurn): Promise<Harness.Reply | string>;
  /** Adds a message to the turn in progress; `declined` when no turn can take it. */
  steer?(input: Harness.Input): Awaitable<Harness.SteerAnswer>;
  /** Asks the turn in progress to end where it is, with what it has. */
  interrupt?(): Awaitable<void>;
  /** Compacts the context between turns. */
  compact?(options?: { readonly instructions?: string }): Awaitable<Harness.CompactionResult>;
  /** Copies the session: the `id` a later `resume` asks for. */
  fork?(): Awaitable<{ readonly id: string }>;
  setMode?(mode: string): Awaitable<void>;
  /** Changes the model or the effort in place, between turns; without it, the session is opened anew. */
  setModel?(settings: {
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
  }): Awaitable<void>;
  /** Lets go of what it holds. Called once. */
  close?(): Awaitable<void>;
}

export interface HarnessOptions {
  /** What people read of it: `Claude Code`, `My agent`. */
  readonly label: string;
  /**
   * What it does beside answering. All are off unless said, but `inProcessTools`: say `false` where its
   * agent reaches Nest's tools by `mountMcp`. What a session has a method for (`steer`,
   * `compact`, `fork`, `setMode`) need not be, but is then not known before one opens.
   */
  readonly capabilities?: Partial<Harness.Capabilities>;
  /**
   * What holds the access of a run (read only, no shell). `"tools"`: it has no tools but Nest's and
   * the host's, so there is nothing to hold. A function says it for each access. By default it holds as
   * far as it asks leave (`turn.ask`).
   */
  readonly access?: Access.Table | "tools";
  /**
   * Opens a session. With `resume`, the one of that `id` if it has it, else a new one, never an
   * error: Nest then tells it the thread.
   */
  open(options: HarnessSessionOptions): Awaitable<HarnessSession>;
  /** What it says of itself without a model turn: installed, signed in, its models. */
  discover?(): Awaitable<Harness.Discovery>;
}

// --- over the Effect contract ------------------------------------------------------------------------

const sessionOf = (
  { label, capabilities = {} }: HarnessOptions,
  options: Harness.SessionOptions,
  session: HarnessSession,
): Harness.Session => {
  const asked = <A>(body: () => Awaitable<A>) =>
    Effect.tryPromise({ try: async () => body(), catch: (error) => errorOf(label, error) });
  const { ask } = options;
  let closed = false;
  const close = Effect.suspend(() => {
    if (closed) {
      return Effect.void;
    }
    closed = true;
    return Effect.ignore(asked(() => session.close?.()));
  });
  const can = {
    steer: session.steer !== undefined,
    compaction: session.compact !== undefined,
    fork: session.fork !== undefined,
    modes: session.setMode !== undefined,
  };
  return {
    id: session.id,
    resumed: session.resumed ?? session.id === options.resume,
    model: session.model ?? options.model,
    capabilities: {
      resume: capabilities.resume ?? false,
      attachments: capabilities.attachments ?? false,
      questions: capabilities.questions ?? false,
      externalMcp: capabilities.externalMcp ?? false,
      ...can,
    },
    prompt: (input) =>
      Harness.turn(
        { session: session.id, model: session.model ?? options.model },
        Effect.fnUntraced(function* (turn) {
          const answer = yield* Effect.tryPromise({
            try: async (signal) =>
              session.prompt(input, {
                signal,
                say: (text, kind = "message") => turn.text(kind, text),
                emit: (event) => {
                  turn.endText();
                  turn.emit(event);
                },
                ask: (request) =>
                  runStandalone(turn.ask(options.permit, { allowAlways: false, ...request })),
                question: async (request) =>
                  ask === undefined ? undefined : runStandalone(turn.question(ask, request)),
              }),
            catch: (error) => errorOf(label, error),
          });
          const reply = typeof answer === "string" ? { text: answer } : answer;
          // The reply is the turn's last message: said now, unless it was as it came.
          turn.endText();
          if (reply.text !== turn.lastMessage()) {
            turn.text("message", reply.text);
          }
          return reply;
        }),
      ),
    ...(can.steer
      ? {
          // It cannot fail: one that throws may have given the message to its agent, or not.
          steer: (input: Harness.Input) =>
            asked(async () => (await session.steer?.(input)) ?? "declined").pipe(
              Effect.catch(() => Effect.succeed("uncertain" as const)),
            ),
        }
      : {}),
    ...(session.interrupt === undefined
      ? {}
      : { interrupt: () => asked(() => session.interrupt?.()) }),
    ...(can.compaction
      ? {
          compact: (how?: { readonly instructions?: string }) =>
            asked(async () => (await session.compact?.(how)) ?? {}),
        }
      : {}),
    ...(can.fork
      ? { fork: () => asked(async () => (await session.fork?.()) ?? { id: session.id }) }
      : {}),
    ...(can.modes ? { setMode: (mode: string) => asked(() => session.setMode?.(mode)) } : {}),
    ...(session.setModel === undefined
      ? {}
      : {
          setModel: (settings: {
            readonly model?: string | undefined;
            readonly effort?: string | undefined;
          }) => asked(() => session.setModel?.(settings)),
        }),
    // Interrupting `prompt` aborts its signal, which is all there is to stop.
    cancel: Effect.void,
    isClosed: () => closed,
    close,
  };
};

const optionsOf = (options: Harness.SessionOptions, scope: Scope.Scope): HarnessSessionOptions => ({
  access: options.access,
  context: options.context,
  cwd: options.cwd,
  effort: options.effort,
  enforce: options.enforce,
  instructions: options.instructions,
  instructionsMode: options.instructionsMode,
  mcpServers: options.mcpServers,
  mode: options.mode,
  model: options.model,
  modelOptions: options.modelOptions,
  output: options.output,
  resume: options.resume,
  skills: options.skills,
  tools: options.tools.list,
  callTool: (name, input) => runStandalone(options.tools.call(name, input)),
  mountMcp: () => runStandalone(Scope.provide(options.mountMcp, scope)),
});

const FAILED = { installed: true, auth: "unknown", models: [], source: "none" } as const;

/**
 * A provider of your own, for `createNest({ providers: { mine: defineHarness({ ... }) } })`: an agent
 * loop over a model API, or a program Nest has no adapter for. Nest gives it the thread's messages, its
 * tools and the run's access, and does the rest (threads, failover, the store, approvals).
 */
export const defineHarness = (given: HarnessOptions): Harness.Definition => {
  const { label, capabilities = {}, access } = given;
  return Harness.define(
    Effect.succeed({
      label,
      capabilities: {
        ...capabilities,
        structuredOutput: capabilities.structuredOutput ?? false,
        nativeSkills: capabilities.nativeSkills ?? false,
        inProcessTools: capabilities.inProcessTools ?? true,
      },
      ...(access === undefined ? {} : { access: access === "tools" ? Access.toolsOnly : access }),
      open: Effect.fnUntraced(function* (options) {
        const scope = yield* Scope.Scope;
        const session = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => given.open(optionsOf(options, scope)),
            catch: (error) => errorOf(label, error),
          }).pipe(Effect.map((opened) => sessionOf(given, options, opened))),
          (opened) => opened.close,
        );
        return session;
      }),
      ...(given.discover === undefined
        ? {}
        : {
            discover: Effect.tryPromise(async () => given.discover?.() ?? FAILED).pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  ...FAILED,
                  unavailable: {
                    reason: "failed" as const,
                    message:
                      Harness.failureDetail(String(error.cause)) ?? `${label} did not answer.`,
                  },
                }),
              ),
            ),
          }),
    }),
  );
};
