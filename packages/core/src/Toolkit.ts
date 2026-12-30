// A toolkit is a named set of tools Nest serves, switched on per preset or per dispatch: the
// delegation and schedule tools are two, and a host adds its own (a preview browser, a
// device, a canvas) with the same contract. Each tool says who may call it (`audience`), whether
// it changes anything (`effect`), when it is offered (`enabled`) and its MCP annotations, and the
// toolkit has a schema of the options it is switched on with. One
// check decides both what a caller is shown and what it may call, against a `CallerScope`: an
// agent inside a run (read again from the live run and turn on every call, since a session and
// its token outlive a run) or a client outside (an MCP client, a host's own code).
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Access from "./Access.ts";
import { answerCall } from "./answerCall.ts";
import type * as Events from "./Events.ts";
import type { Descriptor, Outcome, ToolSet } from "./Harness.ts";
import * as Schemas from "./Schemas.ts";
import * as Tool from "./Tool.ts";
import type { Services } from "./Runtime.ts";
import type * as Workspace from "./Workspace.ts";

// --- who calls -----------------------------------------------------------------------------------

/** Who may call a tool: an agent inside a run, a client outside, or both. */
export type Audience = "agent" | "client" | "both";

/** Whether a tool only reads (`read`) or changes something (`write`). */
export type ToolEffect = "read" | "write";

/** MCP's tool annotations: hints for a client, never a guarantee. */
export interface Annotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/** An agent inside a run: what it is, where it works, and how far it may reach. */
export interface AgentCaller {
  readonly kind: "agent";
  readonly project: string;
  /** The preset its run was dispatched with, by its name; none for one without. */
  readonly preset: string | undefined;
  readonly thread: string;
  readonly run: string;
  /** The run's turn the call is part of, from 0. */
  readonly turn: number;
  /** The thread's creation data, as the preset's schema decodes it. */
  readonly data: unknown;
  /** The run's own data, as the preset's schema decodes it; `undefined` when it was given none. */
  readonly runData: unknown;
  readonly workspace: Workspace.Workspace;
  /** What the run's harness may do. A child never gets more. */
  readonly access: Access.Settings;
  /** The root of the run's tree, and how deep in it the run is (a root is 0). */
  readonly rootRun: string;
  readonly depth: number;
  /** The tree's limits as this run has them: what it inherited, lowered by its own options. */
  readonly limits: Events.TreeLimits;
  /** Who dispatched the run, where the dispatch said. */
  readonly dispatchedBy: Events.Actor | undefined;
  /** The agent as an actor, for what it writes: `{ kind: "agent", id: <run>, label: <preset> }`. */
  readonly actor: Events.Actor;
}

/** A caller outside any run: an MCP client, a host's code. `project` limits it to one project. */
export interface ClientCaller {
  readonly kind: "client";
  readonly actor: Events.Actor;
  readonly project?: string | undefined;
  /**
   * Whether it may ask for more access than a preset's own, or `permissions: "auto"` where the
   * preset asks. Default `true` (a host's own code); `/mcp` over HTTP takes the server's
   * `raiseAccess`, `false` by default.
   */
  readonly raiseAccess?: boolean | undefined;
}

export type CallerScope = AgentCaller | ClientCaller;

/** What a tool's `run` is given beside its input: who calls, and its toolkit's options. */
export interface Call<Options = unknown, Scope = CallerScope> {
  readonly scope: Scope;
  /** The toolkit's options for the run (`undefined` for a client caller). */
  readonly options: Options;
}

/** Who a tool of this audience is called by. */
export type CallerOf<A extends Audience> = A extends "agent"
  ? AgentCaller
  : A extends "client"
    ? ClientCaller
    : CallerScope;

/** The options a tool of this audience is called with: a client has switched nothing on. */
export type OptionsFor<A extends Audience, Options> = A extends "agent"
  ? Options
  : A extends "client"
    ? undefined
    : Options | undefined;

// --- options -------------------------------------------------------------------------------------

/** The options of a toolkit that takes none. */
export type NoOptions = Readonly<Record<string, never>>;

/** A toolkit's options as its schema decodes them, which is how its tools see them. */
export type OptionsOf<S> = S extends Schemas.Any ? Schemas.TypeOf<S> : NoOptions;

/** A toolkit's options as a preset or a dispatch writes them: JSON, before its schema decodes it. */
export type GivenOf<S> = S extends Schema.Top
  ? S["Encoded"]
  : S extends Schemas.StandardSchemaV1
    ? Schemas.StandardSchemaV1.InferInput<S>
    : NoOptions;

const issuesOf = (issues: ReadonlyArray<Schemas.StandardSchemaV1.Issue>): string =>
  issues.map((issue) => `${issue.message}${Schemas.pathOf(issue)}`).join("\n");

/**
 * Decodes options with a toolkit's schema, at once: whether a tool is offered depends on them,
 * and that is asked on every call.
 */
const decode = (schema: Schemas.Any, given: unknown): Result.Result<unknown, string> => {
  const value = given === true ? {} : given;
  if (Schema.isSchema(schema)) {
    return Result.mapError(
      Schema.decodeUnknownResult(schema)(value, { errors: "all" }),
      (error) => error.message,
    );
  }
  const answer = schema["~standard"].validate(value);
  if (Predicate.isPromise(answer)) {
    return Result.fail(
      "their schema validates asynchronously, and Nest needs their value at once.",
    );
  }
  return answer.issues === undefined
    ? Result.succeed(answer.value)
    : Result.fail(issuesOf(answer.issues));
};

// --- toolkits ------------------------------------------------------------------------------------

const TypeId = "~nest/Toolkit";
const ToolTypeId = "~nest/Toolkit/Tool";

/** A tool of a toolkit, as `Toolkit.tool` or a toolkit's own `tool` makes one. */
export interface ToolDefinition<R = never> {
  readonly [ToolTypeId]: typeof ToolTypeId;
  readonly name: string;
  readonly description: string;
  readonly input: Schemas.Any;
  readonly output?: Schemas.Any | undefined;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  readonly annotations?: Annotations | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any -- `kitOf` gives it the options its toolkit's schema decoded; `tool` types them.
  readonly enabled?: ((scope: any, options: any) => boolean) | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any -- as `enabled`, and the input is decoded with `input` before `run` sees it.
  readonly run: (input: any, call: Call<any, any>) => Effect.Effect<unknown, unknown, R>;
}

/** What every tool of a toolkit says, whichever API defines it. */
interface ToolBase<S, O, A extends Audience> {
  /** snake_case: what the model or client calls. */
  readonly name: string;
  readonly description: string;
  /** Shown to the caller as JSON Schema; the input is decoded with it before `run` sees it. */
  readonly input: S;
  /** For a typed answer: MCP's `structuredContent`, and JSON text. */
  readonly output?: O;
  /**
   * How long a call may take, in milliseconds, before it is stopped and the caller is told so.
   * Default: as long as its turn.
   */
  readonly timeout?: number;
  /** Who may call it. Default: an agent. */
  readonly audience?: A;
  /** Whether it changes anything. Default: it does (`write`). */
  readonly effect?: ToolEffect;
  /** MCP's annotations. `readOnlyHint` defaults to `effect === "read"`. */
  readonly annotations?: Annotations;
}

type Answer<O> = O extends Schemas.Any ? Schemas.InputOf<O> | Tool.RichResult : unknown;

/** Makes a toolkit's tool whose `run` is an Effect, its options typed by the toolkit's schema. */
export type MakeTool<Options> = <
  S extends Schemas.Any,
  O extends Schemas.Any | undefined = undefined,
  A extends Audience = "agent",
  R = never,
>(
  definition: ToolBase<S, O, A> & {
    /** Whether it is offered to this caller with these options. Default: always. */
    readonly enabled?: (scope: CallerOf<A>, options: OptionsFor<A, Options>) => boolean;
    readonly run: (
      input: Schemas.TypeOf<S>,
      call: Call<OptionsFor<A, Options>, CallerOf<A>>,
    ) => Effect.Effect<Answer<O>, unknown, R>;
  },
) => ToolDefinition<R>;

const makeTool =
  <Options>(): MakeTool<Options> =>
  (definition) => ({
    audience: "agent",
    effect: "write",
    ...definition,
    [ToolTypeId]: ToolTypeId,
  });

/** Defines a tool for a toolkit without options, or for several. */
export const tool: MakeTool<unknown> = makeTool();

/**
 * What an option check knows: the preset switching the toolkit on (`default` for a dispatch without
 * one), every preset's name, and what a preset's own access is.
 */
export interface CheckContext {
  readonly preset: string;
  readonly presets: ReadonlySet<string>;
  readonly access: (preset: string) => Access.Settings | undefined;
}

/** A toolkit switched on or off, to spread in a preset's or a dispatch's `toolkits`. */
export type Switched<N extends string, Value> = { readonly [K in N]: Value } & {
  /** Only a type: what tells a toolkit's own options from a misspelt name. */
  readonly "~toolkit"?: never;
};

/**
 * A toolkit as a Nest takes it, whichever API defined it, with no Effect type in it. `on` and
 * `off` switch it on and off for a preset or a dispatch, its options typed by its schema:
 * `toolkits: { ...notes.on({ prefix: "- " }), delegation: true }`.
 */
export interface Handle<
  N extends string = string,
  // oxlint-disable-next-line typescript/no-explicit-any -- a toolkit of any options, as a list of them holds.
  Given = any,
> {
  readonly [TypeId]: typeof TypeId;
  readonly name: N;
  /** Switched on, with its options, which may be left out where its schema needs none. */
  readonly on: (
    ...options: Record<never, never> extends Given ? [options?: Given] : [options: Given]
  ) => Switched<N, Given>;
  /** Switched off, for a dispatch of a preset that has it. */
  readonly off: () => Switched<N, false>;
}

/**
 * A toolkit: a name presets and dispatches switch it on by, its options' schema, its tools, an
 * instruction paragraph appended to an agent's instructions when it is mounted, and what it needs
 * (services from `layer`, built once in Nest's scope and closed with it) and does when a run that
 * had it ends (`release`).
 */
export interface Toolkit<
  N extends string = string,
  // oxlint-disable-next-line typescript/no-explicit-any -- as `Handle`.
  Given = any,
  R = never,
> extends Handle<N, Given> {
  readonly description?: string | undefined;
  readonly options?: Schemas.Any | undefined;
  readonly tools: ReadonlyArray<ToolDefinition<R>>;
  // oxlint-disable-next-line typescript/no-explicit-any -- `kitOf` gives it the options `options` decoded; `make` types them.
  readonly instructions?: string | ((scope: AgentCaller, options: any) => string | undefined);
  // oxlint-disable-next-line typescript/no-explicit-any -- as `instructions`.
  readonly check?: (options: any, context: CheckContext) => string | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any -- as `instructions`.
  readonly release?: (scope: AgentCaller, options: any) => Effect.Effect<void, never, R>;
  /** The services its tools need, built when Nest starts. */
  readonly layer?: Layer.Layer<R, unknown, Services> | undefined;
}

// oxlint-disable-next-line typescript/no-explicit-any -- a toolkit of any options and services.
export type Any = Toolkit<string, any, any>;

export const isToolkit = (value: unknown): value is Any => Predicate.hasProperty(value, TypeId);

/** What every toolkit says, whichever API defines it. */
interface Base<N, S> {
  readonly name: N;
  readonly description?: string;
  /**
   * The schema of its options. A preset's are decoded with it when Nest starts, and a dispatch's
   * when it is made; what does not match is refused in its words. `true` is `{}`. It must
   * validate at once, not in a Promise. Without one it takes no options.
   */
  readonly options?: S;
  /**
   * Checks what the schema cannot: options against the presets Nest has. A problem, in words, or
   * `undefined`.
   */
  readonly check?: (options: OptionsOf<S>, context: CheckContext) => string | undefined;
}

const switches = <N extends string, Given>(name: N): Pick<Handle<N, Given>, "off" | "on"> => {
  const of = <Value>(value: Value): Switched<N, Value> =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an object with the one computed key `name`, which TypeScript widens to any string.
    ({ [name]: value }) as Switched<N, Value>;
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- left out only where the schema needs none, which `{}` is.
    on: (...[options]) => of(options ?? ({} as Given)),
    off: () => of(false as const),
  };
};

/** A `defineTool` tool as one of a toolkit: for agents, told of the call as a preset's own is. */
const ofTool = (given: Tool.Tool): ToolDefinition<Services> => {
  const spec = Tool.specOf(given);
  return tool({
    name: spec.name,
    description: spec.description,
    input: spec.input.schema,
    ...(spec.output === undefined ? {} : { output: spec.output.schema }),
    ...(spec.timeout === undefined ? {} : { timeout: spec.timeout }),
    run: (input, { scope }) =>
      Effect.provideService(
        spec.run(input),
        Tool.ToolContext,
        Tool.ToolContext.of({
          preset: scope.preset,
          project: scope.project,
          thread: scope.thread,
          run: scope.run,
          turn: scope.turn,
          actor: scope.dispatchedBy,
          data: scope.data,
          runData: scope.runData,
          workspace: scope.workspace,
        }),
      ),
  });
};

/** Whether it is a tool `tool` made: a `PlainTool` is one, with its Effect types left out. */
const isDefinition = <R>(
  given: ToolDefinition<R> | PlainTool | Tool.Tool,
): given is ToolDefinition<R> => ToolTypeId in given;

/** A toolkit's tools as given, those of `defineTool` among them. */
const toolsOf = <R>(
  given: ReadonlyArray<ToolDefinition<R> | PlainTool | Tool.Tool>,
): ReadonlyArray<ToolDefinition<R>> =>
  given.flatMap((each) => {
    if (isDefinition(each)) {
      return [each];
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Nest's own services, which it needs, are given to every tool (`kitOf`).
    return Tool.isTool(each) ? [ofTool(each) as ToolDefinition<R>] : [];
  });

/** Defines a toolkit whose tools are Effects. */
export const make = <
  const N extends string,
  S extends Schemas.Any | undefined = undefined,
  R = never,
>(
  definition: Base<N, S> & {
    /** Its tools: a list, or a function given `tool`, which types each one's options. */
    readonly tools:
      | ReadonlyArray<ToolDefinition<R> | Tool.Tool>
      | ((tool: MakeTool<OptionsOf<S>>) => ReadonlyArray<ToolDefinition<R> | Tool.Tool>);
    readonly instructions?:
      | string
      | ((scope: AgentCaller, options: OptionsOf<S>) => string | undefined);
    /**
     * Runs when a run that had it mounted ends, however it ended. One that dies is logged and run
     * again, later and later, a few times.
     */
    readonly release?: (scope: AgentCaller, options: OptionsOf<S>) => Effect.Effect<void, never, R>;
    /** The services its tools need, built when Nest starts. */
    readonly layer?: Layer.Layer<R, unknown, Services> | undefined;
  },
): Toolkit<N, GivenOf<S>, R> => ({
  ...definition,
  [TypeId]: TypeId,
  ...switches<N, GivenOf<S>>(definition.name),
  tools: toolsOf<R>(
    typeof definition.tools === "function"
      ? definition.tools(makeTool<OptionsOf<S>>())
      : definition.tools,
  ),
});

// --- the plain shape -----------------------------------------------------------------------------

/** An agent caller as an async tool sees it: its workspace's `exec` a Promise. */
export type PlainAgentCaller = Omit<AgentCaller, "workspace"> & {
  readonly workspace: Tool.PlainWorkspace;
};
export type PlainCallerScope = PlainAgentCaller | ClientCaller;

/** `CallerOf`, as an async tool sees it. */
export type PlainCallerOf<A extends Audience> = A extends "agent"
  ? PlainAgentCaller
  : A extends "client"
    ? ClientCaller
    : PlainCallerScope;

/** A tool of a toolkit, as the `tool` its `tools` is given makes one. */
export interface PlainTool {
  readonly [ToolTypeId]: typeof ToolTypeId;
  readonly name: string;
  readonly description: string;
}

/** Makes a toolkit's tool whose `run` is an async function, its options typed by the schema. */
export type PlainMakeTool<Options> = <
  S extends Schemas.StandardSchemaV1,
  O extends Schemas.StandardSchemaV1 | undefined = undefined,
  A extends Audience = "agent",
>(
  definition: ToolBase<S, O, A> & {
    /** Whether it is offered to this caller with these options. Default: always. */
    readonly enabled?: (scope: PlainCallerOf<A>, options: OptionsFor<A, Options>) => boolean;
    /**
     * Answers a call. What it returns is what the caller is told: a string as it is, a
     * `RichResult` as its blocks, anything else as JSON. What it throws is told as an error.
     */
    readonly run: (
      input: Schemas.TypeOf<S>,
      call: Call<OptionsFor<A, Options>, PlainCallerOf<A>> & { readonly signal: AbortSignal },
    ) => Promise<Answer<O>>;
  },
) => PlainTool;

/** A toolkit whose tools are async functions, for `defineToolkit`. */
export interface PlainDefinition<
  N extends string = string,
  S extends Schemas.StandardSchemaV1 | undefined = undefined,
> extends Base<N, S> {
  /**
   * Its tools: a function given `tool`, which types each one's input by its schema and its options
   * by the toolkit's. A tool of `defineTool` may be among them, for agents alone.
   */
  readonly tools:
    | ReadonlyArray<PlainTool | Tool.Tool>
    | ((tool: PlainMakeTool<OptionsOf<S>>) => ReadonlyArray<PlainTool | Tool.Tool>);
  readonly instructions?:
    | string
    | ((scope: PlainAgentCaller, options: OptionsOf<S>) => string | undefined);
  /**
   * Runs when a run that had it ends, however it ended. One that fails is logged and run again,
   * later and later, a few times.
   */
  readonly release?: (scope: PlainAgentCaller, options: OptionsOf<S>) => Promise<void>;
}

const plainAgent = (scope: AgentCaller, signal?: AbortSignal): PlainAgentCaller => ({
  ...scope,
  workspace: Tool.plainWorkspace(scope.workspace, signal),
});

const plainScope = (scope: CallerScope, signal?: AbortSignal): PlainCallerScope =>
  scope.kind === "client" ? scope : plainAgent(scope, signal);

/** A tool's functions as they are called: with the caller `reaches` let through, and its options. */
interface PlainCalls {
  readonly enabled?: (scope: PlainCallerScope, options: unknown) => boolean;
  readonly run: (
    input: unknown,
    call: Call<unknown, PlainCallerScope> & { readonly signal: AbortSignal },
    // oxlint-disable-next-line quality/no-unknown-returns -- what the tool answers: checked by `output` when it has one, else told to the caller as text or JSON.
  ) => Promise<unknown>;
}

const plainTool =
  <Options>(): PlainMakeTool<Options> =>
  (definition) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions -- the input and the options are decoded with their schemas, and the audience is checked, before either is called.
    const { enabled, run } = definition as unknown as PlainCalls;
    const made: ToolDefinition = {
      audience: "agent",
      effect: "write",
      ...definition,
      [ToolTypeId]: ToolTypeId,
      enabled:
        enabled === undefined
          ? undefined
          : (scope: CallerScope, options: unknown) => enabled(plainScope(scope), options),
      run: (input: unknown, { options, scope }: Call) =>
        Effect.tryPromise({
          try: (signal) => run(input, { scope: plainScope(scope, signal), options, signal }),
          catch: (error) => error,
        }),
    };
    return made;
  };

/** A toolkit of async tools: the plain API's `defineToolkit`. */
export const define = <
  const N extends string,
  S extends Schemas.StandardSchemaV1 | undefined = undefined,
>(
  definition: PlainDefinition<N, S>,
): Toolkit<N, GivenOf<S>> => {
  const { instructions, release, tools, ...rest } = definition;
  return {
    ...rest,
    [TypeId]: TypeId,
    ...switches<N, GivenOf<S>>(definition.name),
    tools: toolsOf(typeof tools === "function" ? tools(plainTool<OptionsOf<S>>()) : tools),
    ...(instructions === undefined
      ? {}
      : {
          instructions:
            typeof instructions === "function"
              ? (scope: AgentCaller, options: OptionsOf<S>) =>
                  instructions(plainAgent(scope), options)
              : instructions,
        }),
    ...(release === undefined
      ? {}
      : {
          release: (scope: AgentCaller, options: OptionsOf<S>) =>
            // A failure is a defect, as the type has none: the worker logs it, and tries again.
            Effect.promise(() => release(plainAgent(scope), options)),
        }),
  };
};

// --- serving -------------------------------------------------------------------------------------

/** A toolkit as Nest runs it: its tools' services provided, and given Nest's own runtime. */
export interface Kit<Rt = unknown> {
  readonly name: string;
  readonly instructions: (scope: AgentCaller, options: unknown) => string | undefined;
  readonly check: (options: unknown, context: CheckContext) => string | undefined;
  readonly tools: ReadonlyArray<KitTool<Rt>>;
  readonly release: (scope: AgentCaller, options: unknown) => Effect.Effect<void>;
}

export interface KitTool<Rt = unknown> {
  readonly name: string;
  readonly description: string;
  readonly input: Schemas.Codec;
  readonly output: Schemas.Codec | undefined;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  readonly annotations: Annotations;
  readonly enabled: (scope: CallerScope, options: unknown) => boolean;
  readonly run: (input: unknown, call: Call, rt: Rt) => Effect.Effect<unknown, unknown>;
}

/** Defines a built-in tool, typed by its schema. */
export const builtin = <S extends Schemas.Any, Rt>(definition: {
  readonly name: string;
  readonly description: string;
  readonly input: S;
  readonly output?: Schemas.Any;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  readonly annotations?: Annotations;
  readonly enabled?: (scope: CallerScope, options: unknown) => boolean;
  readonly run: (input: Schemas.TypeOf<S>, call: Call, rt: Rt) => Effect.Effect<unknown, unknown>;
}): KitTool<Rt> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `callTool` decodes the input with `input` before `run` sees it.
  kitTool(definition, definition.run as KitTool<Rt>["run"]);

const kitTool = <Rt>(
  definition: Omit<ToolDefinition, "run" | typeof ToolTypeId>,
  run: KitTool<Rt>["run"],
): KitTool<Rt> => ({
  ...definition,
  input: Schemas.inputCodecOf(definition.input, `Tool ${definition.name}'s input`),
  output:
    definition.output === undefined
      ? undefined
      : Schemas.codecOf(definition.output, `Tool ${definition.name}'s output`),
  annotations: { readOnlyHint: definition.effect === "read", ...definition.annotations },
  enabled: definition.enabled ?? (() => true),
  run,
});

/** A host's toolkit as Nest runs it, with Nest's services and those its layer gave. */
export const kitOf = <Rt>(toolkit: Any, services: Context.Context<Services>): Kit<Rt> => {
  const { check, instructions, options: schema, release } = toolkit;
  const problemOf = (issues: string) => `the options of the toolkit ${toolkit.name}: ${issues}`;
  /** The options as the schema has them. Those a run was recorded with may not match a later one. */
  // oxlint-disable-next-line quality/no-unknown-returns -- each toolkit's options are its own: its tools are typed by the schema that decoded them.
  const read = (given: unknown): unknown => {
    if (schema === undefined || given === undefined) {
      return given;
    }
    const decoded = decode(schema, given);
    if (Result.isFailure(decoded)) {
      throw new Schemas.SchemaProblem(problemOf(decoded.failure));
    }
    return decoded.success;
  };
  return {
    name: toolkit.name,
    instructions: (scope, options) =>
      typeof instructions === "function" ? instructions(scope, read(options)) : instructions,
    check: (given, context) => {
      const decoded = schema === undefined ? Result.succeed(given) : decode(schema, given);
      return Result.isFailure(decoded)
        ? problemOf(decoded.failure)
        : check?.(decoded.success, context);
    },
    release: (scope, options) =>
      release === undefined
        ? Effect.void
        : Effect.suspend(
            () =>
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the toolkit's services are in `services`, built from its own layer.
              Effect.provideContext(release(scope, read(options)), services) as Effect.Effect<void>,
          ),
    tools: toolkit.tools.map((each) =>
      kitTool<Rt>(
        { ...each, enabled: (scope, options) => each.enabled?.(scope, read(options)) ?? true },
        (input, call) =>
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: its layer gave what it needs.
          Effect.provideContext(
            each.run(input, { ...call, options: read(call.options) }),
            services,
          ) as Effect.Effect<unknown, unknown>,
      ),
    ),
  };
};

/** Whether a caller of this kind is a tool's audience. */
export const reaches = (audience: Audience, scope: CallerScope): boolean =>
  audience === "both" || audience === scope.kind;

/** A toolkit switched on, with its options, as a run has it. */
export interface Mounted<Rt = unknown> {
  readonly kit: Kit<Rt>;
  readonly options: unknown;
}

/** The tools a caller is offered, with the toolkit each is of: the one check. */
const offered = <Rt>(
  mounted: ReadonlyArray<Mounted<Rt>>,
  scope: CallerScope,
): Array<{ readonly tool: KitTool<Rt>; readonly options: unknown }> =>
  mounted.flatMap(({ kit, options }) =>
    kit.tools
      .filter((each) => reaches(each.audience, scope) && each.enabled(scope, options))
      .map((each) => ({ tool: each, options })),
  );

/** A tool as it is listed. */
const descriptorOf = <Rt>(each: KitTool<Rt>): Descriptor => ({
  name: each.name,
  description: each.description,
  inputSchema: Schemas.objectSchemaOf(each.input),
  ...Schemas.outputSchemaOf(each.output),
  annotations: each.annotations,
});

/** Answers one call of a tool: decoded, run, its output checked, a failure told as an error. */
export const callTool = <Rt>(
  each: KitTool<Rt>,
  input: unknown,
  call: Call,
  rt: Rt,
): Effect.Effect<Outcome> => answerCall(each, input, (value) => each.run(value, call, rt));

/**
 * Serves toolkits as a tool set. `scope` is read on every call: for an agent, from the live run
 * and turn, failing with the refusal to tell it when there is none. The list is what the scope
 * given now offers; each call is checked again by the same rule.
 */
export const serve = <Rt>(options: {
  readonly mounted: ReadonlyArray<Mounted<Rt>>;
  readonly scope: CallerScope;
  readonly live: Effect.Effect<CallerScope, string>;
  readonly rt: Rt;
}): ToolSet => {
  const listed = offered(options.mounted, options.scope);
  return {
    list: listed.map(({ tool: each }) => descriptorOf(each)),
    call: (name, input) =>
      Effect.gen(function* () {
        const scope = yield* Effect.result(options.live);
        if (scope._tag === "Failure") {
          return { text: scope.failure, isError: true } satisfies Outcome;
        }
        const found = offered(options.mounted, scope.success).find(
          ({ tool: each }) => each.name === name,
        );
        if (found === undefined) {
          return {
            text: listed.some(({ tool: each }) => each.name === name)
              ? `${name} is not offered to this caller now.`
              : `There is no tool named ${name}.`,
            isError: true,
          } satisfies Outcome;
        }
        return yield* callTool(
          found.tool,
          input,
          { scope: scope.success, options: found.options },
          options.rt,
        );
      }),
  };
};

/** The names two toolkits both offer to one audience, which cannot be served together. */
export const clashOf = <Rt>(kits: ReadonlyArray<Kit<Rt>>): string | undefined => {
  for (const audience of ["agent", "client"] as const) {
    const names = kits.flatMap((kit) =>
      kit.tools
        .filter((each) => each.audience === audience || each.audience === "both")
        .map((each) => each.name),
    );
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return `Two tools for ${audience === "agent" ? "an agent" : "a client"} are named ${repeated}.`;
    }
  }
  return undefined;
};
