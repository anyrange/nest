// A preset is a bag of run options with a name: instructions, a model, access, tools, the shape of a
// result, a workspace. It is a value a host reuses, not a thing a thread or a run belongs to: a
// dispatch may name one, give options of its own over it, or name none. A named preset outlives its
// process as its name, by which the next one finds its code again. A job (`Job.make`) is the other
// thing a dispatch may name, and is a value of the same kind.
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { Enforce, Level, Permissions } from "./Access.ts";
import * as Events from "./Events.ts";
import type { McpServerConfig } from "./Harness.ts";
import type { Body } from "./Job.ts";
import type * as Models from "./Models.ts";
import * as Schemas from "./Schemas.ts";
import type { Tool } from "./Tool.ts";
import type * as Toolkit from "./Toolkit.ts";
import * as Tools from "./Tool.ts";
import type * as Workspace from "./Workspace.ts";

const TypeId = "~nest/Preset";

/** What a copy of a preset shares with it: dispatching either finds the same one. */
interface Identity {
  readonly result: unknown;
  readonly data: unknown;
  readonly input: unknown;
  readonly runInput: unknown;
}

/**
 * A preset. `A` is what its runs come to, `D` its threads' creation data as its tools see it, `I`
 * that data as a dispatch gives it, `E` a run's own data as a dispatch gives it.
 */
export interface Preset<A = string, D = undefined, I = D, E = undefined> {
  readonly [TypeId]: {
    readonly result: A;
    readonly data: D;
    readonly input: I;
    readonly runInput: E;
  };
  /** Its name, by which a dispatch, a schedule and the CLI may call it. */
  readonly name: string | undefined;
  /** Shown where presets are listed. */
  readonly description: string | undefined;
}

// oxlint-disable-next-line typescript/no-explicit-any -- a preset of any type: the phantom types `make` gives are assignable both ways only with `any`.
export type Any = Preset<any, any, any, any>;

/**
 * What happens to a run whose worker died while it ran, when the next worker finds it: `resume`
 * starts a new attempt that resumes the harness session and answers the message again; `report`
 * ends it `interrupted`.
 */
export type OnInterrupted = "resume" | "report";

/**
 * What a result check decides: `accept` the result (or a corrected `value`, which is what the
 * run returns), or `reject` it with the `failures`, which are sent to the agent to fix.
 */
export type CheckOutcome<A> =
  | { readonly _tag: "Accept"; readonly value?: A }
  | { readonly _tag: "Reject"; readonly failures: ReadonlyArray<string> };

/** Accepts the result as it is, or as `value`, a corrected copy the run returns instead. */
export function accept(): CheckOutcome<never>;
export function accept<A>(value: A): CheckOutcome<A>;
export function accept<A>(value?: A): CheckOutcome<A> {
  return value === undefined ? { _tag: "Accept" } : { _tag: "Accept", value };
}

/** Rejects the result: each failure is a line the agent is told, to fix and answer again. */
export const reject = (failures: string | ReadonlyArray<string>): CheckOutcome<never> => ({
  _tag: "Reject",
  failures: typeof failures === "string" ? [failures] : failures,
});

/** What a check knows besides the result. */
export interface CheckContext<D = unknown, E = unknown> {
  /** The preset the run was dispatched with, by its name; none for one without. */
  readonly preset: string | undefined;
  readonly project: string;
  readonly thread: string;
  readonly run: string;
  /** The thread's creation data. */
  readonly data: D;
  /** The run's own data, as its dispatch gave it; `undefined` for a run that was given none. */
  readonly runData: E | undefined;
  /** Which answer this is, from 1. */
  readonly attempt: number;
  /** Whether this is the last answer the run takes: a rejection now fails the run. */
  readonly final: boolean;
  /** The directory the agent worked in. */
  readonly cwd: string;
  /** The run's workspace: its `path`, and `exec` to run a command there. */
  readonly workspace: Workspace.Workspace;
}

/**
 * Checks a result that its schema accepted, in Nest's process, with no model. It runs with the
 * services tools have.
 */
export type Check<A, D, E = unknown> = (
  value: A,
  context: CheckContext<D, E>,
) => Effect.Effect<CheckOutcome<A>, unknown, Tools.Services>;

export type Skill = Events.Skill;

/** Where a preset's threads work: a workspace, or a function of the thread's creation data. */
export type WorkspaceChoice<D> = Workspace.Choice | ((data: D) => Workspace.Choice);

/** A preset as Nest runs it. */
export interface Spec extends Any {
  /** The system prompt. */
  readonly instructions: string | undefined;
  /** The model to run on, a failover list, or a saved list. Default: Nest's. */
  readonly model: Models.Choice | undefined;
  /** The tools, given the thread's creation data. */
  readonly tools: (data: unknown) => ReadonlyArray<Tool>;
  /** The result the agent must answer with. Left out, the result is its last message. */
  readonly result: Schemas.Codec | undefined;
  /** Checks a result its schema accepted. */
  readonly check: Check<unknown, unknown> | undefined;
  /** How many more answers a rejected result gets, by its schema or its check. */
  readonly resultRetries: number;
  /** Skill folders: paths (a skill, or a directory of skills) or skills. */
  readonly skills: ReadonlyArray<string | Skill>;
  /** Whether the agent has the `report_problem` tool. */
  readonly reportProblems: boolean;
  /**
   * The thread's creation data: recorded once, from the dispatch that creates the thread, and
   * ignored on every later one. Tools read it; the model does not choose it.
   */
  readonly data: Schemas.Codec | undefined;
  /** A run's own data: recorded with each run whose dispatch gives it. */
  readonly runData: Schemas.Codec | undefined;
  /** What the provider's own tools may do: `none`, `read`, `workspace` or `full`. */
  readonly access: Level;
  /** Whether the agent may reach the network. Default: open for `full`, closed below. */
  readonly network: boolean | undefined;
  /** Whether the provider's own shell is there. Default: at every level but `none`. */
  readonly shell: boolean | undefined;
  /** Whether it may launch its provider's subagents. Left out: the provider's own way at `full`. */
  readonly subagents: boolean | undefined;
  /** What a provider that cannot hold the access does: `strict` refuses it, `best` runs anyway. */
  readonly enforce: Enforce;
  /**
   * How the provider's permission requests are answered: `auto` at once, by the access; `ask` by
   * someone, through the run's requests (Nest's own tools are still allowed at once).
   */
  readonly permissions: Permissions;
  /** Where its threads work. Default: `current`, Nest's own directory. */
  readonly workspace: WorkspaceChoice<unknown> | undefined;
  /**
   * As given; `onInterruptedOf` gives the default: `resume` for `none` and `read` access, whose
   * turns are safe to repeat, and `report` for `workspace` and `full`.
   */
  readonly onInterrupted: OnInterrupted | undefined;
  /** How long a turn may take, in milliseconds. Default: Nest's. */
  readonly turnTimeout: number | undefined;
  /**
   * How long a turn may go without a word from its provider, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried; 0 never. Default: Nest's.
   */
  readonly idleTimeout: number | undefined;
  /** How long a run may wait in all for a usage limit to reset, in milliseconds. Default: Nest's. */
  readonly maxPause: number | undefined;
  /** What a run of its own and all it leads to may use. */
  readonly budget: Events.Budget | undefined;
  /** The toolkits switched on for its runs, by name, with their options. */
  readonly toolkits: ToolkitOptions;
  /** The host's MCP servers the agent connects to, beside Nest's own. */
  readonly mcpServers: ReadonlyArray<McpServerConfig>;
  /** The mode its sessions work in, as the provider names its modes. Default: Nest's. */
  readonly mode: string | undefined;
  /** What its instructions do to the provider's own system prompt. Default: Nest's, else `append`. */
  readonly instructionsMode: InstructionsMode | undefined;
  /** What the agent reads beside its instructions, with every message, given the thread's data. */
  readonly context: (data: unknown) => string | undefined;
  /** Whether its workspace's files are kept before and after each run. Default: Nest's. */
  readonly checkpoints: boolean | undefined;
  /** The group its runs are counted in (Nest's `concurrency`). */
  readonly concurrency: string | undefined;
  /** For a job (`Job.make`): the code that does its work, where no model does. */
  readonly job: Body | undefined;
}

/**
 * What instructions do to the provider's own system prompt: `append` adds to it, `replace` takes
 * its place, where the provider can.
 */
export type InstructionsMode = "append" | "replace";

/** What happens to an interrupted run: its own choice, else by its access. */
export const onInterruptedOf = (spec: Pick<Spec, "access" | "onInterrupted">): OnInterrupted =>
  spec.onInterrupted ?? (spec.access === "none" || spec.access === "read" ? "resume" : "report");

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every preset is made by `build`, as a Spec.
export const specOf = (preset: Any): Spec => preset as Spec;

/** The identity a preset shares with its copies. */
export const identityOf = (preset: Any): object => preset[TypeId];

export const isPreset = (value: unknown): value is Any =>
  typeof value === "object" && value !== null && TypeId in value;

/** The options a preset holds and a dispatch may give alike: those of both that are plain values. */
export interface RunOptions {
  /** The system prompt. A dispatch's go after its preset's. */
  readonly instructions?: string;
  /**
   * What the instructions do to the provider's own system prompt: `append` (the default) adds to
   * it, `replace` takes its place, where the provider can.
   */
  readonly instructionsMode?: InstructionsMode;
  /**
   * The model to run on, `{ provider, model, options? }`; several, tried in order; or a saved list
   * (`{ list }`), read as each run is dispatched. Default: Nest's, else the saved default
   * (`nest.defaultModel`), else the default model of the first provider that is available. While no
   * one has saved the list named, it is as if it was left out.
   */
  readonly model?: Models.Choice | undefined;
  /**
   * What the provider's own tools may do, held by its sandbox and tool list: `none` (only Nest's
   * tools), `read`, `workspace` (writes inside the workspace only) or `full`; or the level with the
   * network, the shell, subagents, and what a provider that cannot hold it does. Default `read`.
   */
  readonly access?: Events.AccessChoice;
  /**
   * How permission requests are answered: `auto` (the default) at once by the access, `ask` by
   * someone through `run.requests` while the turn waits.
   */
  readonly permissions?: Permissions;
  /**
   * How many more answers a result that its schema or its check rejected gets, each sent the
   * failures in the same session. Default 1.
   */
  readonly resultRetries?: number;
  /**
   * Skills the agent may read: a skill's folder (with its `SKILL.md`), a directory of such
   * folders, or `{ name, description, path }`. Relative paths are from Nest's `cwd`; in a
   * project a bare name is `skills/<name>`. A dispatch's go beside its preset's.
   */
  readonly skills?: ReadonlyArray<string | Skill>;
  /** Whether it has the `report_problem` tool. Default true. */
  readonly reportProblems?: boolean;
  /**
   * The group its runs are counted in, one of Nest's `concurrency`: no more of a group work at once
   * than that says.
   */
  readonly concurrency?: string;
  /** Default `resume` for `none` and `read` access, `report` for `workspace` and `full`. */
  readonly onInterrupted?: OnInterrupted;
  /**
   * What a run and all it leads to may use together: `cost` in US dollars, `tokens`, or both. With
   * either used up, none of them starts another turn (`BudgetSpent`). A dispatch may lower its
   * preset's.
   */
  readonly budget?: Events.Budget;
  /**
   * MCP servers the agent connects to itself, beside Nest's own tools, for a provider with
   * `externalMcp`: `{ name, transport: "stdio", command }` or `{ name, transport: "http", url }`.
   * Their tools do not go through Nest. One of a dispatch takes the place of its preset's of the
   * same name, and is recorded with the run, `env` and `headers` too: one with a secret belongs on a
   * preset with a name, whose servers Nest neither records nor shows.
   */
  readonly mcpServers?: ReadonlyArray<McpServerConfig>;
  /**
   * The mode the sessions work in, as the provider names its modes (`plan`), for one with `modes`.
   * It never gives the agent more than its `access`. Default: Nest's, else the provider's.
   */
  readonly mode?: string;
  /**
   * Whether the workspace's files are kept before and after each run, to go back to
   * (`threads.rollback`), where it is in a git repository. Default: Nest's, else no.
   */
  readonly checkpoints?: boolean;
}

/** How long things may take, as both a preset and a dispatch say it. */
export interface TimeOptions {
  /** How long each turn may take. Default: Nest's. */
  readonly turnTimeout?: Duration.Input;
  /**
   * How long a turn may go without a word from its provider before the attempt fails (`idle`) and
   * the next model is tried; 0 never. Default: Nest's (10 minutes).
   */
  readonly idleTimeout?: Duration.Input;
  /**
   * How long a run may wait in all, paused, for a usage limit to reset; 0 fails it at once, with
   * when each model is back in its attempts. Default: Nest's.
   */
  readonly maxPause?: Duration.Input;
}

/** The options of `Preset.make` and `definePreset`. */
export interface Options<R, D, E = undefined> extends RunOptions, TimeOptions {
  /**
   * Its name: lowercase letters, digits, `-` and `_`. A run is recorded with it, and after a
   * restart a Nest given the preset runs it on. A preset without one is only its options, written
   * down once. `nest/project` names one by its directory.
   */
  readonly name?: string;
  readonly description?: string;
  /**
   * The result the agent must answer with: an Effect Schema, a Standard Schema (Zod, Valibot,
   * ArkType) or a JSON Schema. Left out, the result is its last message.
   */
  readonly result?: R;
  /**
   * Checks a result its schema accepted, in Nest's process: `Preset.accept()` (or a corrected
   * value), or `Preset.reject(failures)`, which sends the failures to the agent to fix. On the
   * `final` answer a rejection fails the run.
   */
  readonly check?: Check<ResultOf<R>, DataOf<D>, DataOf<E>>;
  /** The threads' creation data, which tools read and the model never chooses. */
  readonly data?: D;
  /**
   * A run's own data, which each dispatch may give: its tools and its check read it, and the
   * model never sees nor chooses it. For what is one message's alone (the batch it reports to),
   * where `data` is the thread's.
   */
  readonly runData?: E;
  /** Its tools, or a function of the thread's creation data that gives them. */
  readonly tools?: ReadonlyArray<Tool> | ((data: DataOf<D>) => ReadonlyArray<Tool>);
  /**
   * Where its threads work: `"current"` (Nest's own directory, the default), `{ path }`,
   * `"worktree"` or `worktree({ ... })` (a git worktree of each thread's own), or a function of
   * the thread's creation data that gives one. A dispatch may choose another.
   */
  readonly workspace?: WorkspaceChoice<DataOf<D>>;
  /**
   * Toolkits for its runs, by name: `delegation` (hand work to threads of its own, on any model),
   * `schedules` (schedule runs), or a host's own, each with its options (or `true`).
   */
  readonly toolkits?: Toolkits<DataOf<D>>;
  /**
   * What the agent reads beside its instructions with every message: facts, not rules. Or a
   * function of the thread's creation data that gives it (which project, which checkout). A
   * dispatch's `context` is for what changes from one message to the next.
   */
  readonly context?: string | ((data: DataOf<D>) => string | undefined);
}

/**
 * Toolkits by name, each with its options, `true` (its defaults) or `false` (off): each toolkit
 * reads and checks its own.
 */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- each toolkit's options are its own, checked by its `check` when Nest starts and at each dispatch.
export type ToolkitOptions = Readonly<Record<string, unknown>>;

/**
 * The toolkits a preset or a dispatch switches on (with options, or `true`) or off (`false`): the
 * built-in ones by name, and a host's own by its `on` and `off`, whose options its schema types:
 * `{ ...notes.on({ prefix: "- " }), delegation: true }`.
 */
export type Toolkits<D = unknown> = {
  readonly delegation?: DelegationOptions<D> | boolean;
  readonly schedules?: SchedulesOptions | boolean;
  /** The tools that read a Nest's own telemetry, where it keeps some. */
  readonly observability?: Toolkit.NoOptions | boolean;
  /** Only a type: a host's toolkit, as its `on` and `off` give it. */
  readonly "~toolkit"?: never;
};

/**
 * The `delegation` toolkit's options: what an agent that hands work to threads of its own may do.
 * What it starts is never given more access than it has itself.
 */
export interface DelegationOptions<D = unknown> {
  /**
   * The models it may choose for what it starts: `any` (the default), `inherit` for its own alone,
   * or the ones listed, where `model: "default"` stands for every model of its provider. With no
   * model chosen, a child runs on its parent's, whatever this says.
   */
  readonly models?: "any" | "inherit" | ReadonlyArray<Models.ModelSelection>;
  /** Whether it may give a child a git worktree of its own, from the commit it works at. Default true. */
  readonly worktrees?: boolean;
  /** How deep its tree of runs goes: a run at this depth starts none. Default 2. */
  readonly maxDepth?: number;
  /** How many children one run starts at most. Default 8. */
  readonly maxChildren?: number;
  /** How many runs its root run's tree has at most, the root included. Default 32. */
  readonly maxRuns?: number;
  /**
   * The preset its children run with, by name. Default: what it runs with itself, its tools, MCP
   * servers, skills, context and workspace, but for its instructions, result and check, which are
   * for its own task.
   */
  readonly preset?: string;
  /**
   * A child thread's creation data from this thread's, which the model never chooses, and from the
   * machine it is to work on, when that is another. Default: this thread's own.
   */
  // oxlint-disable-next-line quality/no-unknown-returns -- the child's creation data, which its preset's schema decodes.
  readonly data?: (parent: D, at: { readonly machine?: string }) => unknown;
  /**
   * What it may read and write to: the threads it started and theirs (`started`, the default), or
   * every thread of its project (`project`). It cancels only what it started.
   */
  readonly reach?: "started" | "project";
  /**
   * The other machines (`nest.machines`) it may start children on, by name; `true` for all. Such a
   * child runs on that machine's Nest, held to no more access than its parent has. Default none.
   */
  readonly machines?: boolean | ReadonlyArray<string>;
}

/** The `schedules` toolkit's options. */
export interface SchedulesOptions {
  /**
   * - `thread` (the default): it schedules messages to its own thread and the threads it started.
   *   They belong to the run that made them: they count against its tree's limits, and end when
   *   it, or a run above it, is cancelled.
   * - `project`: it also makes schedules that stand on their own, for the `presets` named, on a
   *   new thread each time or one of the schedule's own. They outlive the run that made them, and
   *   the agent manages them from any of its threads in the project.
   */
  readonly scope?: "thread" | "project";
  /** With `scope: "project"`: the presets and jobs it may schedule so, its own only when named. */
  readonly presets?: ReadonlyArray<string>;
  /**
   * How many enabled schedules it may have: those of its thread and its descendants', and those
   * that stand on their own. Default 10.
   */
  readonly maxSchedules?: number;
  /** How often, in seconds, a schedule it makes may fire at most. Default 60. */
  readonly minEverySeconds?: number;
  /**
   * With `scope: "project"`: the most the runs of those schedules may do, instead of what the run
   * that makes one could. Each still has at most its own preset's. A run that was given less than
   * its preset has passes on no more than it was given.
   */
  readonly access?:
    | Level
    | {
        readonly level?: Level;
        readonly network?: boolean;
        readonly shell?: boolean;
        readonly enforce?: Enforce;
      };
  readonly permissions?: Permissions;
  /** The toolkits those runs may have, by name, where their preset has them. */
  readonly toolkits?: ReadonlyArray<string>;
}

export type ResultOf<R, Else = string> = [R] extends [undefined] ? Else : Schemas.TypeOf<R>;
type DataOf<D> = [D] extends [undefined] ? undefined : Schemas.TypeOf<D>;
type InputOf<D> = [D] extends [undefined] ? undefined : Schemas.InputOf<D>;

const millisOf = (given: Duration.Input | undefined) =>
  given === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(given));

const build = (
  options: Options<Schemas.Result | undefined, Schemas.Any | undefined, Schemas.Any | undefined>,
): Spec => {
  const what = options.name === undefined ? "The preset" : `Preset ${options.name}`;
  const tools = options.tools ?? [];
  const context = options.context;
  const access = Events.runAccessOf(options.access);
  const identity: Identity = {
    result: undefined,
    data: undefined,
    input: undefined,
    runInput: undefined,
  };
  return {
    [TypeId]: identity,
    name: options.name,
    description: options.description,
    instructions: options.instructions,
    model: options.model,
    tools: typeof tools === "function" ? (tools as Spec["tools"]) : () => tools,
    result:
      options.result === undefined
        ? undefined
        : Schemas.resultCodecOf(options.result, `${what}'s result`),
    check: options.check,
    resultRetries: Math.max(0, Math.floor(options.resultRetries ?? 1)),
    skills: options.skills ?? [],
    reportProblems: options.reportProblems ?? true,
    data: options.data === undefined ? undefined : Schemas.codecOf(options.data, `${what}'s data`),
    runData:
      options.runData === undefined
        ? undefined
        : Schemas.codecOf(options.runData, `${what}'s run data`),
    access: access?.level ?? "read",
    network: access?.network,
    shell: access?.shell,
    subagents: access?.subagents,
    enforce: access?.enforce ?? "strict",
    permissions: options.permissions ?? "auto",
    workspace: options.workspace,
    onInterrupted: options.onInterrupted,
    turnTimeout: millisOf(options.turnTimeout),
    idleTimeout: millisOf(options.idleTimeout),
    maxPause: millisOf(options.maxPause),
    budget: options.budget,
    toolkits: options.toolkits ?? {},
    mcpServers: options.mcpServers ?? [],
    mode: options.mode,
    instructionsMode: options.instructionsMode,
    context: typeof context === "function" ? context : () => context,
    checkpoints: options.checkpoints,
    concurrency: options.concurrency,
    job: undefined,
  };
};

/**
 * Defines a preset. Every field is optional. Schemas are Effect Schemas or any Standard Schema.
 *
 * ```ts
 * export const triage = Preset.make({
 *   name: "triage",
 *   result: Schema.Struct({ labels: Schema.Array(Schema.String) }),
 *   data: Schema.Struct({ owner: Schema.String, repo: Schema.String, issue: Schema.Number }),
 *   tools: (issue) => [searchIssues, commentOn(issue)],
 * });
 * ```
 */
export const make = <
  R extends Schemas.Result | undefined = undefined,
  D extends Schemas.Any | undefined = undefined,
  E extends Schemas.Any | undefined = undefined,
>(
  options: Options<R, D, E> = {},
): Preset<ResultOf<R>, DataOf<D>, InputOf<D>, InputOf<E>> => build(options);

/**
 * The preset with a name and instructions, for `nest/project`, which reads them from its directory.
 * The copy is the same preset: dispatching either finds it.
 */
export const named = <A extends Any>(
  preset: A,
  fields: {
    readonly name: string;
    readonly instructions: string | undefined;
    readonly skills?: ReadonlyArray<string | Skill>;
  },
): A =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a copy of a preset has its type, which TypeScript cannot follow through the spread.
  ({
    ...specOf(preset),
    name: fields.name,
    instructions: fields.instructions,
    ...(fields.skills === undefined ? {} : { skills: fields.skills }),
  }) as never;

/** A preset whose work is the host's code, for `Job.make`, which gives it its type. */
export const withJob = <A extends Any>(
  preset: Any,
  // oxlint-disable-next-line typescript/no-explicit-any -- a body of any data: a run's is decoded with the schemas the body was typed by.
  body: Body<any, any>,
  result: Schemas.Codec,
): A =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller's type is of the same options, which TypeScript cannot follow through the spread.
  ({ ...specOf(preset), job: body, result }) as never;

/** The tools' problem, when they do not depend on creation data; `undefined` otherwise. */
export const toolProblemOf = (preset: Any): string | undefined => {
  const spec = specOf(preset);
  return spec.data === undefined ? Tools.problemOf(spec.tools(undefined)) : undefined;
};

/** Names are lowercase letters, digits, `-` and `_`. */
export const NAME = /^[a-z0-9][a-z0-9_-]*$/;
