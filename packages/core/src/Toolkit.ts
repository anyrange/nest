// A toolkit is a named set of tools Nest serves, switched on per agent or per dispatch: the
// orchestration and schedule tools are two, and a host adds its own (a preview browser, a
// device, a canvas) with the same contract. Each tool says who may call it (`audience`), whether
// it changes anything (`effect`), when it is offered (`enabled`) and its MCP annotations. One
// check decides both what a caller is shown and what it may call, against a `CallerScope`: an
// agent inside a run (read again from the live run and turn on every call, since a session and
// its token outlive a run) or a client outside (an MCP client, a host's own code).
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Layer from "effect/Layer";

import type * as Access from "./Access.ts";
import { withCauses } from "./errorText.ts";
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
  readonly agent: string;
  readonly thread: string;
  readonly run: string;
  /** The run's turn the call is part of, from 0. */
  readonly turn: number;
  /** The thread's creation data, as the agent's schema decodes it. */
  readonly data: unknown;
  readonly workspace: Workspace.Workspace;
  /** What the run's harness may do. A child never gets more. */
  readonly access: Access.Settings;
  /** The root of the run's tree, and how deep in it the run is (a root is 0). */
  readonly rootRun: string;
  readonly depth: number;
  /** The tree's limits as this run has them: what it inherited, lowered by its own options. */
  readonly limits: Events.TreeLimits;
  /** The agent as an actor, for what it writes: `{ kind: "agent", id: <run>, label: <agent> }`. */
  readonly actor: Events.Actor;
}

/** A caller outside any run: an MCP client, a host's code. `project` limits it to one project. */
export interface ClientCaller {
  readonly kind: "client";
  readonly actor: Events.Actor;
  readonly project?: string | undefined;
  /**
   * Whether it may ask for more access than an agent's own, or `permissions: "auto"` where the
   * agent asks. Default `true` (a host's own code); `/mcp` over HTTP takes the server's
   * `raiseAccess`, `false` by default.
   */
  readonly raiseAccess?: boolean | undefined;
}

export type CallerScope = AgentCaller | ClientCaller;

/** What a tool's `run` is given beside its input: who calls, and its toolkit's options. */
export interface Call<Options = unknown> {
  readonly scope: CallerScope;
  /** The toolkit's options for the run (`undefined` for a client caller). */
  readonly options: Options;
}

// --- toolkits ------------------------------------------------------------------------------------

const TypeId = "~nest/Toolkit";

/** A tool of a toolkit, as `Toolkit.tool` defines one. */
export interface ToolDefinition<Options = unknown, R = never> {
  /** snake_case: what the model or client calls. */
  readonly name: string;
  readonly description: string;
  readonly input: Schemas.Any;
  readonly output?: Schemas.Any | undefined;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  /** MCP's annotations. `readOnlyHint` defaults to `effect === "read"`. */
  readonly annotations?: Annotations | undefined;
  /** Whether it is offered to this caller with these options. Default: always. */
  readonly enabled?: ((scope: CallerScope, options: Options) => boolean) | undefined;
  // oxlint-disable-next-line typescript/no-explicit-any -- the input is decoded with `input` before `run` sees it; `tool` types it.
  readonly run: (input: any, call: Call<Options>) => Effect.Effect<unknown, unknown, R>;
}

/** Defines a toolkit's tool, typing its `run`'s input by its schema. */
export const tool = <S extends Schemas.Any, Options = unknown, R = never>(definition: {
  readonly name: string;
  readonly description: string;
  readonly input: S;
  readonly output?: Schemas.Any;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  readonly annotations?: Annotations;
  readonly enabled?: (scope: CallerScope, options: Options) => boolean;
  readonly run: (
    input: Schemas.TypeOf<S>,
    call: Call<Options>,
  ) => Effect.Effect<unknown, unknown, R>;
}): ToolDefinition<Options, R> => definition;

/**
 * What an option check knows: the agent switching the toolkit on, every agent's name, and what
 * an agent's harness may do.
 */
export interface CheckContext {
  readonly agent: string;
  readonly agents: ReadonlySet<string>;
  readonly access: (agent: string) => Access.Settings | undefined;
}

/**
 * A toolkit: a name agents and dispatches switch it on by, its tools, an instruction paragraph
 * appended to an agent's instructions when it is mounted, and what it needs (services from
 * `layer`, built once in Nest's scope and closed with it) and does when a run that had it ends
 * (`release`).
 */
export interface Toolkit<Options = unknown, R = never> {
  readonly [TypeId]: typeof TypeId;
  readonly name: string;
  readonly description?: string | undefined;
  readonly tools: ReadonlyArray<ToolDefinition<Options, R>>;
  readonly instructions?:
    | string
    | ((scope: AgentCaller, options: Options) => string | undefined)
    | undefined;
  /** Checks an agent's or a dispatch's options for it: a problem, in words, or `undefined`. */
  readonly check?: ((options: unknown, context: CheckContext) => string | undefined) | undefined;
  /** Runs when a run that had it mounted ends, however it ended. */
  readonly release?:
    | ((scope: AgentCaller, options: Options) => Effect.Effect<void, never, R>)
    | undefined;
  /** The services its tools need, built when Nest starts. */
  readonly layer?: Layer.Layer<R, unknown, Services> | undefined;
}

// oxlint-disable-next-line typescript/no-explicit-any -- a toolkit of any options and services.
export type Any = Toolkit<any, any>;

/**
 * A toolkit as a Nest takes it, whichever API defined it: the plain API's `defineToolkit` gives
 * one, with no Effect type in it. `Options` is what agents switch it on with.
 */
export interface Handle<Options = unknown> {
  readonly [TypeId]: typeof TypeId;
  readonly name: string;
  readonly "~options"?: Options;
}

export const isToolkit = (value: unknown): value is Any =>
  typeof value === "object" && value !== null && TypeId in value;

/** Defines a toolkit whose tools are Effects. */
export const make = <Options = unknown, R = never>(
  definition: Omit<Toolkit<Options, R>, typeof TypeId>,
): Toolkit<Options, R> => ({ ...definition, [TypeId]: TypeId });

// --- the plain shape -----------------------------------------------------------------------------

/** An agent caller as an async tool sees it: its workspace's `exec` a Promise. */
export type PlainAgentCaller = Omit<AgentCaller, "workspace"> & {
  readonly workspace: Tool.PlainWorkspace;
};
export type PlainCallerScope = PlainAgentCaller | ClientCaller;

/** A toolkit's tool whose `run` is an async function, for `defineToolkit`. */
export interface PlainToolDefinition<Options = unknown> {
  readonly name: string;
  readonly description: string;
  readonly input: Schemas.StandardSchemaV1;
  readonly output?: Schemas.StandardSchemaV1;
  readonly audience: Audience;
  readonly effect: ToolEffect;
  readonly annotations?: Annotations;
  readonly enabled?: (scope: PlainCallerScope, options: Options) => boolean;
  readonly run: (
    // oxlint-disable-next-line typescript/no-explicit-any -- the input as its schema decoded it.
    input: any,
    call: {
      readonly scope: PlainCallerScope;
      readonly options: Options;
      readonly signal: AbortSignal;
    },
    // oxlint-disable-next-line quality/no-unknown-returns -- what the tool answers: checked by `output` when it has one, else told to the caller as text or JSON.
  ) => Promise<unknown>;
}

/** A toolkit whose tools are async functions, for `defineToolkit`. */
export interface PlainDefinition<Options = unknown> {
  readonly name: string;
  readonly description?: string;
  readonly tools: ReadonlyArray<PlainToolDefinition<Options>>;
  readonly instructions?:
    | string
    | ((scope: PlainAgentCaller, options: Options) => string | undefined);
  readonly check?: (options: unknown, context: CheckContext) => string | undefined;
  readonly release?: (scope: PlainAgentCaller, options: Options) => Promise<void>;
}

const plainScope = (scope: CallerScope, signal?: AbortSignal): PlainCallerScope =>
  scope.kind === "client"
    ? scope
    : { ...scope, workspace: Tool.plainWorkspace(scope.workspace, signal) };

const plainAgent = (scope: AgentCaller): PlainAgentCaller => ({
  ...scope,
  workspace: Tool.plainWorkspace(scope.workspace),
});

/** A toolkit of async tools: the plain API's `defineToolkit`. */
export const define = <Options = unknown>(
  definition: PlainDefinition<Options>,
): Toolkit<Options> => {
  const instructions = definition.instructions;
  const release = definition.release;
  return make<Options>({
    name: definition.name,
    description: definition.description,
    check: definition.check,
    instructions:
      typeof instructions === "function"
        ? (scope, options) => instructions(plainAgent(scope), options)
        : instructions,
    release:
      release === undefined
        ? undefined
        : (scope, options) =>
            Effect.tryPromise(() => release(plainAgent(scope), options)).pipe(Effect.ignore),
    tools: definition.tools.map((each) => {
      const enabled = each.enabled;
      return {
        name: each.name,
        description: each.description,
        input: each.input,
        output: each.output,
        audience: each.audience,
        effect: each.effect,
        annotations: each.annotations,
        enabled:
          enabled === undefined
            ? undefined
            : (scope, options) => enabled(plainScope(scope), options),
        run: (input, call) =>
          Effect.tryPromise({
            try: (signal) =>
              each.run(input, {
                scope: plainScope(call.scope, signal),
                options: call.options,
                signal,
              }),
            catch: (error) => error,
          }),
      } satisfies ToolDefinition<Options>;
    }),
  });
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

/** A built-in tool, which runs on Nest's own runtime. */
export interface BuiltinTool<Rt> extends Omit<ToolDefinition, "run" | "input" | "output"> {
  readonly input: Schemas.Any;
  readonly output?: Schemas.Any | undefined;
  readonly run: (input: never, call: Call, rt: Rt) => Effect.Effect<unknown, unknown>;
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
  definition: Omit<ToolDefinition, "run">,
  run: KitTool<Rt>["run"],
): KitTool<Rt> => {
  const enabled = definition.enabled;
  return {
    name: definition.name,
    description: definition.description,
    input: Schemas.codecOf(definition.input, `Tool ${definition.name}'s input`),
    output:
      definition.output === undefined
        ? undefined
        : Schemas.codecOf(definition.output, `Tool ${definition.name}'s output`),
    audience: definition.audience,
    effect: definition.effect,
    annotations: { readOnlyHint: definition.effect === "read", ...definition.annotations },
    enabled: enabled === undefined ? () => true : enabled,
    run,
  };
};

/** A host's toolkit as Nest runs it, with the services its layer gave. */
export const kitOf = <Rt>(toolkit: Any, services: Context.Context<never>): Kit<Rt> => {
  const instructions = toolkit.instructions;
  const release = toolkit.release;
  return {
    name: toolkit.name,
    instructions: (scope, options) =>
      typeof instructions === "function" ? instructions(scope, options) : instructions,
    check: (options, context) => toolkit.check?.(options, context),
    release: (scope, options) =>
      release === undefined
        ? Effect.void
        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the toolkit's services are in `services`, built from its own layer.
          (Effect.provideContext(release(scope, options), services) as Effect.Effect<void>),
    tools: toolkit.tools.map((each) =>
      kitTool<Rt>(
        each,
        (input, call) =>
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above: its layer gave what it needs.
          Effect.provideContext(each.run(input, call), services) as Effect.Effect<unknown, unknown>,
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
  ...(each.output === undefined ? {} : { outputSchema: each.output.outputJsonSchema }),
  annotations: each.annotations,
});

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "Done." : JSON.stringify(value);

/** Answers one call of a tool: decoded, run, its output checked, a failure told as an error. */
export const callTool = <Rt>(
  each: KitTool<Rt>,
  input: unknown,
  call: Call,
  rt: Rt,
): Effect.Effect<Outcome> =>
  each.input.decode(input).pipe(
    Effect.mapError((issues) => `The input does not match the tool's schema:\n${issues}`),
    Effect.flatMap((decoded) =>
      each.run(decoded.value, call, rt).pipe(Effect.mapError((error) => withCauses(error))),
    ),
    Effect.flatMap((value) => {
      const output = each.output;
      return output === undefined
        ? Effect.succeed<Outcome>({ text: textOf(value), isError: false })
        : output.toJson(value).pipe(
            Effect.mapError(
              (issues) => new Error(`${each.name} answered with an invalid output:\n${issues}`),
            ),
            Effect.orDie,
            Effect.map((structured): Outcome => ({
              text: JSON.stringify(structured, null, 2),
              isError: false,
              structured,
            })),
          );
    }),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const failure = Cause.findErrorOption(cause);
      return Effect.succeed<Outcome>({
        text: Option.isSome(failure)
          ? failure.value
          : `${each.name} failed: ${withCauses(Cause.squash(cause))}`,
        isError: true,
      });
    }),
    Effect.withSpan(`Toolkit.${each.name}`),
  );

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
