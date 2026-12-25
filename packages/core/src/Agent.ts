// An agent is a value: its name, its instructions, its tools, the shape of its result and of its
// threads' creation data, its models and its access. Nest takes agents as values; the project
// convention (`agents/<name>/instructions.md` and `agent.ts`) is `nest/project`'s, which names an
// agent by its directory and reads its instructions from the file.
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { Enforce, Level, Permissions } from "./Access.ts";
import type * as Events from "./Events.ts";
import type { McpServerConfig } from "./Harness.ts";
import type { Body } from "./Job.ts";
import type * as Models from "./Models.ts";
import * as Schemas from "./Schemas.ts";
import type { Tool } from "./Tool.ts";
import * as Tools from "./Tool.ts";
import type * as Workspace from "./Workspace.ts";

const TypeId = "~nest/Agent";

/** What a copy of an agent shares with it: dispatching either finds the same agent. */
interface Identity {
  readonly result: unknown;
  readonly data: unknown;
  readonly input: unknown;
  readonly runInput: unknown;
}

/**
 * An agent. `A` is its result, `D` its threads' creation data as its tools see it, `I` that data
 * as a dispatch gives it, `E` a run's own data as a dispatch gives it.
 */
export interface Agent<A = string, D = undefined, I = D, E = undefined> {
  readonly [TypeId]: {
    readonly result: A;
    readonly data: D;
    readonly input: I;
    readonly runInput: E;
  };
  /** Its name: what dispatches, routes and the CLI call it by. */
  readonly name: string | undefined;
  /** Shown where agents are listed. */
  readonly description: string | undefined;
}

// oxlint-disable-next-line typescript/no-explicit-any -- an agent of any type: the phantom types `make` gives are assignable both ways only with `any`.
export type Any = Agent<any, any, any, any>;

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
export const accept = <A = never>(value?: A): CheckOutcome<A> =>
  value === undefined ? { _tag: "Accept" } : { _tag: "Accept", value };

/** Rejects the result: each failure is a line the agent is told, to fix and answer again. */
export const reject = (failures: string | ReadonlyArray<string>): CheckOutcome<never> => ({
  _tag: "Reject",
  failures: typeof failures === "string" ? [failures] : failures,
});

/** What a check knows besides the result. */
export interface CheckContext<D = unknown, E = unknown> {
  readonly agent: string;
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

/** A skill: a folder with a `SKILL.md`, which the agent reads when it needs it. */
export interface Skill {
  readonly name: string;
  readonly description: string;
  /** The folder, absolute once Nest has it. */
  readonly path: string;
}

/** Where an agent's threads work: a workspace, or a function of the thread's creation data. */
export type WorkspaceChoice<D> = Workspace.Choice | ((data: D) => Workspace.Choice);

/** An agent as Nest runs it. */
export interface Spec extends Any {
  /** The system prompt. */
  readonly instructions: string | undefined;
  /** The models to run on, in order, or a saved list's name. Default: Nest's. */
  readonly models: Models.List | undefined;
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
  /** What its harness's own tools may do: `none`, `read`, `workspace` or `full`. */
  readonly access: Level;
  /** Whether its harness may reach the network. Default: open for `full`, closed below. */
  readonly network: boolean | undefined;
  /** Whether its harness's own shell is there. Default: at every level but `none`. */
  readonly shell: boolean | undefined;
  /** Whether it may launch its harness's subagents. Left out: its harness's own way at `full`. */
  readonly subagents: boolean | undefined;
  /** What a harness that cannot hold its access does: `strict` refuses it, `best` runs anyway. */
  readonly enforce: Enforce;
  /**
   * How its harness's permission requests are answered: `auto` at once, by its access; `ask`
   * by someone, through the run's `approvals` (Nest's own tools are still allowed at once).
   */
  readonly permissions: Permissions;
  /** Where its threads work. Default: `current`, Nest's own directory. */
  readonly workspace: WorkspaceChoice<unknown> | undefined;
  /**
   * As given; `onInterruptedOf` gives the default: `resume` for `none` and `read` access, whose
   * turns are safe to repeat, and `report` for `workspace` and `full`.
   */
  readonly onInterrupted: OnInterrupted | undefined;
  /**
   * How long a turn of its runs may go without a word from its harness, in milliseconds, before
   * the attempt fails (`idle`) and the next model is tried; 0 never. Default: Nest's.
   */
  readonly idleTimeout: number | undefined;
  /** What a run of its own and all it leads to may use. */
  readonly budget: Events.Budget | undefined;
  /** The toolkits switched on for its runs, by name, with their options. */
  readonly toolkits: ToolkitOptions;
  /** The host's MCP servers its harness's agent connects to, beside Nest's own. */
  readonly mcpServers: ReadonlyArray<McpServerConfig>;
  /** The mode its sessions work in, as its harness names its modes. Default: Nest's. */
  readonly mode: string | undefined;
  /** What its instructions do to the harness's own system prompt. Default: Nest's, else `append`. */
  readonly instructionsMode: InstructionsMode | undefined;
  /** What its agent reads beside its instructions, with every message, given the thread's data. */
  readonly context: (data: unknown) => string | undefined;
  /** Whether its workspace's files are kept before and after each run. Default: Nest's. */
  readonly checkpoints: boolean | undefined;
  /** For a job (`Job.make`): the code that does its work, where no model does. */
  readonly job: Body | undefined;
}

/**
 * What instructions do to the harness's own system prompt: `append` adds to it, `replace` takes
 * its place, where the harness can.
 */
export type InstructionsMode = "append" | "replace";

/** What happens to an agent's interrupted run: its own choice, else by its access. */
export const onInterruptedOf = (agent: Pick<Spec, "access" | "onInterrupted">): OnInterrupted =>
  agent.onInterrupted ?? (agent.access === "none" || agent.access === "read" ? "resume" : "report");

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every agent is made by `build`, as a Spec.
export const specOf = (agent: Any): Spec => agent as Spec;

/** The identity an agent shares with its copies. */
export const identityOf = (agent: Any): object => agent[TypeId];

export const isAgent = (value: unknown): value is Any =>
  typeof value === "object" && value !== null && TypeId in value;

/** The options of `Agent.make` and `defineAgent`. */
export interface Options<R, D, E = undefined> {
  /** Its name: lowercase letters, digits, `-` and `_`. `nest/project` names it by its directory. */
  readonly name?: string;
  readonly description?: string;
  /** The system prompt. `nest/project` reads it from `instructions.md` when there is one. */
  readonly instructions?: string;
  /**
   * The models to run on, as `harness/model` or `{ model, effort }`, in the order they are
   * tried; or the name of a saved list (`Nest.models`), read as each run is dispatched. Default:
   * Nest's.
   */
  readonly models?: Models.List;
  /** The result the agent must answer with. Left out, the result is its last message. */
  readonly result?: R;
  /**
   * Checks a result its schema accepted, in Nest's process: `Agent.accept()` (or a corrected
   * value), or `Agent.reject(failures)`, which sends the failures to the agent to fix. On the
   * `final` answer a rejection fails the run.
   */
  readonly check?: Check<ResultOf<R>, DataOf<D>, DataOf<E>>;
  /**
   * How many more answers a result that its schema or its check rejected gets, each sent the
   * failures in the same session. Default 1.
   */
  readonly resultRetries?: number;
  /**
   * Skills the agent may read: a skill's folder (with its `SKILL.md`), a directory of such
   * folders, or `{ name, description, path }`. Relative paths are from Nest's `cwd`; in a
   * project a bare name is `skills/<name>`.
   */
  readonly skills?: ReadonlyArray<string | Skill>;
  /** Whether it has the `report_problem` tool. Default true. */
  readonly reportProblems?: boolean;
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
   * What its harness's own tools may do, held by the harness's sandbox and tool list: `none` (only
   * Nest's tools), `read`, `workspace` (writes inside the workspace only) or `full`. Default
   * `read`.
   */
  readonly access?: Level;
  /** Whether its harness may reach the network. Default: open for `full`, closed below. */
  readonly network?: boolean;
  /**
   * Whether its harness's own shell is there. Default: at every level but `none`. `false` keeps
   * the level's file tools and takes the shell away, for an agent that reads untrusted code.
   */
  readonly shell?: boolean;
  /**
   * Whether its harness's agent may launch subagents of the harness's own (Claude Code's Agent
   * tool). One has no more than its agent: the same access, and of Nest's tools only these
   * `tools`. Default: off below `full`, as each costs a model's work; at `full`, as the harness
   * is set up on the machine. With `access: "none"` there are none. Only a harness with the
   * `subagents` capability (Claude Code) is held to this: for any other, `true` gives none, and
   * the run says so, and Codex keeps its own whatever is said.
   */
  readonly subagents?: boolean;
  /**
   * What a dispatch whose access its harness cannot hold does: `strict` (the default) refuses it,
   * and failover skips that harness; `best` runs it on what the harness can do, and records in
   * the run what it could not.
   */
  readonly enforce?: Enforce;
  /** `auto` answers at once by its access; `ask` waits for someone to answer. Default `auto`. */
  readonly permissions?: Permissions;
  /**
   * Where its threads work: `"current"` (Nest's own directory, the default), `{ path }`,
   * `"worktree"` or `worktree({ ... })` (a git worktree of each thread's own), or a function of
   * the thread's creation data that gives one. A dispatch may choose another.
   */
  readonly workspace?: WorkspaceChoice<DataOf<D>>;
  /** Default `resume` for `none` and `read` access, `report` for `workspace` and `full`. */
  readonly onInterrupted?: OnInterrupted;
  /**
   * How long a turn may go without a word from its harness before the attempt fails (`idle`)
   * and the next model is tried; 0 never. Default: Nest's (10 minutes).
   */
  readonly idleTimeout?: Duration.Input;
  /**
   * What a run and all it leads to may use together: `cost` in US dollars, `tokens`, or both. With
   * either used up, none of them starts another turn (`BudgetSpent`). A dispatch may lower it.
   */
  readonly budget?: Events.Budget;
  /**
   * Toolkits for its runs, by name: `orchestration` (start and wait for other agents' threads),
   * `schedules` (schedule runs), or a host's own, each with its options (or `true`).
   */
  readonly toolkits?: Toolkits<DataOf<D>>;
  /**
   * MCP servers its harness's agent connects to itself, beside Nest's own tools, for a harness
   * with `externalMcp`: `{ name, transport: "stdio", command }` or `{ name, transport: "http",
   * url }`. Their tools do not go through Nest, which neither sees nor records the servers'
   * `env` and `headers`.
   */
  readonly mcpServers?: ReadonlyArray<McpServerConfig>;
  /**
   * The mode its sessions work in, as its harness names its modes (`plan`), for a harness with
   * `modes`. It never gives the agent more than its `access`. Default: Nest's, else the harness's.
   */
  readonly mode?: string;
  /**
   * What its instructions do to the harness's own system prompt: `append` (the default) adds to
   * it, `replace` takes its place, where the harness can.
   */
  readonly instructionsMode?: InstructionsMode;
  /**
   * What the agent reads beside its instructions with every message: facts, not rules. Or a
   * function of the thread's creation data that gives it (which project, which checkout). A
   * dispatch's `context` is for what changes from one message to the next.
   */
  readonly context?: string | ((data: DataOf<D>) => string | undefined);
  /**
   * Whether its workspace's files are kept before and after each run, to go back to
   * (`threads.rollback`), where it is in a git repository. Default: Nest's, else no.
   */
  readonly checkpoints?: boolean;
}

/**
 * Toolkits by name, each with its options, `true` (its defaults) or `false` (off): each toolkit
 * reads and checks its own.
 */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- each toolkit's options are its own, checked by its `check` when Nest starts and at each dispatch.
export type ToolkitOptions = Readonly<Record<string, unknown>>;

/** An agent's toolkits: the built-in ones with their options, and a host's by name. */
export interface Toolkits<D = unknown> {
  readonly orchestration?: OrchestrationOptions<D> | true;
  readonly schedules?: SchedulesOptions | true;
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- a host's toolkit's options are its own, checked by its `check` when Nest starts.
  readonly [name: string]: unknown;
}

/** The `orchestration` toolkit's options. */
export interface OrchestrationOptions<D = unknown> {
  /**
   * The agents it may start threads of: names, or `{ agent, data }` where `data` makes the
   * child thread's creation data from this thread's (the model never chooses it), and from the
   * machine it is to work on, when that is another. None: it
   * starts none, and only reads and cancels.
   */
  readonly agents?: ReadonlyArray<
    | string
    | {
        readonly agent: string;
        // oxlint-disable-next-line quality/no-unknown-returns -- the child's creation data, which its agent's schema decodes.
        readonly data?: (parent: D, at: { readonly machine?: string }) => unknown;
      }
  >;
  /** How deep its tree of runs goes: a run at this depth starts none. Default 2. */
  readonly maxDepth?: number;
  /** How many children one run starts at most. Default 8. */
  readonly maxChildren?: number;
  /** How many runs its root run's tree has at most, the root included. Default 32. */
  readonly maxRuns?: number;
  /**
   * What `read_thread` and `list_threads` reach: the threads it started and theirs (`started`,
   * the default), or every thread of its project (`project`), as t3code's agents read any
   * thread. Reading only: see `message`.
   */
  readonly read?: "started" | "project";
  /**
   * What `send_message` and `steer_run` reach: what it started (`started`, the default), or every
   * thread of its project of the `agents` it may start (`project`), which it may then read too. It
   * waits for and cancels only what it started.
   */
  readonly message?: "started" | "project";
  /**
   * The models it may choose for what it starts, each `harness/model`, or a harness for all of its
   * models; `true` for any. Default none: a child runs on its agent's models, or on its parent's.
   */
  readonly models?: boolean | ReadonlyArray<string>;
  /** Whether it may give a child a git worktree of its own, from the commit it works at. */
  readonly worktrees?: boolean;
  /**
   * The other machines (`nest.machines`) it may start its `agents` on, by name; `true` for all.
   * Such a child is an agent of that machine's Nest by the same name, which need not be one here,
   * held to no more access than its parent has. Default none.
   */
  readonly machines?: boolean | ReadonlyArray<string>;
}

/** The `schedules` toolkit's options. */
export interface SchedulesOptions {
  /**
   * - `thread` (the default): it schedules messages to its own thread and the threads it started.
   *   They belong to the run that made them: they count against its tree's limits, and end when
   *   it, or a run above it, is cancelled.
   * - `project`: it also makes schedules that stand on their own, for the `agents` named, on a
   *   new thread each time or one of the schedule's own. They outlive the run that made them, and
   *   the agent manages them from any of its threads in the project.
   */
  readonly scope?: "thread" | "project";
  /** With `scope: "project"`: the agents it may schedule so, itself only when it is named. */
  readonly agents?: ReadonlyArray<string>;
  /**
   * How many enabled schedules it may have: those of its thread and its descendants', and those
   * that stand on their own. Default 10.
   */
  readonly maxSchedules?: number;
  /** How often, in seconds, a schedule it makes may fire at most. Default 60. */
  readonly minEverySeconds?: number;
  /**
   * With `scope: "project"`: the most the runs of those schedules may do, instead of what the run
   * that makes one could. Each still has at most its own agent's. A run that was given less than
   * this agent has passes on no more than it was given.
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
  /** The toolkits those runs may have, by name, where their agent has them. */
  readonly toolkits?: ReadonlyArray<string>;
}

type ResultOf<R> = [R] extends [undefined] ? string : Schemas.TypeOf<R>;
type DataOf<D> = [D] extends [undefined] ? undefined : Schemas.TypeOf<D>;
type InputOf<D> = [D] extends [undefined] ? undefined : Schemas.InputOf<D>;

const build = (
  options: Options<Schemas.Any | undefined, Schemas.Any | undefined, Schemas.Any | undefined>,
): Spec => {
  const what = options.name === undefined ? "The agent" : `Agent ${options.name}`;
  const tools = options.tools ?? [];
  const context = options.context;
  const access = options.access ?? "read";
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
    models: options.models,
    tools: typeof tools === "function" ? (tools as Spec["tools"]) : () => tools,
    result:
      options.result === undefined
        ? undefined
        : Schemas.inputCodecOf(options.result, `${what}'s result`),
    check: options.check,
    resultRetries: Math.max(0, Math.floor(options.resultRetries ?? 1)),
    skills: options.skills ?? [],
    reportProblems: options.reportProblems ?? true,
    data: options.data === undefined ? undefined : Schemas.codecOf(options.data, `${what}'s data`),
    runData:
      options.runData === undefined
        ? undefined
        : Schemas.codecOf(options.runData, `${what}'s run data`),
    access,
    network: options.network,
    shell: options.shell,
    subagents: options.subagents,
    enforce: options.enforce ?? "strict",
    permissions: options.permissions ?? "auto",
    workspace: options.workspace,
    onInterrupted: options.onInterrupted,
    idleTimeout:
      options.idleTimeout === undefined
        ? undefined
        : Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout)),
    budget: options.budget,
    toolkits: options.toolkits ?? {},
    mcpServers: options.mcpServers ?? [],
    mode: options.mode,
    instructionsMode: options.instructionsMode,
    context: typeof context === "function" ? context : () => context,
    checkpoints: options.checkpoints,
    job: undefined,
  };
};

/**
 * Defines an agent. Every field is optional here; Nest needs a name by the time it runs one. Schemas are Effect Schemas or any Standard Schema.
 *
 * ```ts
 * export default Agent.make({
 *   result: Schema.Struct({ labels: Schema.Array(Schema.String) }),
 *   data: Schema.Struct({ owner: Schema.String, repo: Schema.String, issue: Schema.Number }),
 *   tools: (issue) => [searchIssues, commentOn(issue)],
 * });
 * ```
 */
export const make = <
  R extends Schemas.Any | undefined = undefined,
  D extends Schemas.Any | undefined = undefined,
  E extends Schemas.Any | undefined = undefined,
>(
  options: Options<R, D, E> = {},
): Agent<ResultOf<R>, DataOf<D>, InputOf<D>, InputOf<E>> => build(options);

/**
 * The agent with a name and instructions, for `nest/project`, which reads them from the agent's
 * directory. The copy is the same agent: dispatching either finds it.
 */
export const named = <A extends Any>(
  agent: A,
  fields: {
    readonly name: string;
    readonly instructions: string | undefined;
    readonly skills?: ReadonlyArray<string | Skill>;
  },
): A =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a copy of an agent has its type, which TypeScript cannot follow through the spread.
  ({
    ...specOf(agent),
    name: fields.name,
    instructions: fields.instructions,
    ...(fields.skills === undefined ? {} : { skills: fields.skills }),
  }) as never;

/** An agent whose work is the host's code, for `Job.make`, which gives it its type. */
export const withJob = <A extends Any>(
  agent: Any,
  // oxlint-disable-next-line typescript/no-explicit-any -- a body of any data: a run's is decoded with the schemas the body was typed by.
  body: Body<any, any>,
  result: Schemas.Codec,
): A =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller's type is of the same options, which TypeScript cannot follow through the spread.
  ({ ...specOf(agent), job: body, result }) as never;

/** The tools' problem, when they do not depend on creation data; `undefined` otherwise. */
export const toolProblemOf = (agent: Any): string | undefined => {
  const spec = specOf(agent);
  return spec.data === undefined ? Tools.problemOf(spec.tools(undefined)) : undefined;
};

/** Names are lowercase letters, digits, `-` and `_`. */
export const NAME = /^[a-z0-9][a-z0-9_-]*$/;
