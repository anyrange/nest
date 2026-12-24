// `nest`: the plain API. Promises, AsyncIterables, AbortSignals, async tools and Standard Schema;
// no Effect type in any signature. It runs the same implementation as `nest/effect`, whose agents
// and tools are the same values, so a project can mix the two.
//
// ```ts
// import { createNest, defineAgent } from "nest";
// import { claude } from "nest/acp";
//
// const review = defineAgent({ name: "review", instructions: "Review the change.", result: Review });
// const nest = await createNest({ harnesses: { claude: claude() }, models: ["claude/claude-sonnet-5-5"], agents: [review] });
// const run = await nest.dispatch(review, { key: "acme/app#42", message });
// const settled = await run.wait();
// if (settled.status === "succeeded") console.log(settled.output);
// await nest.close();
// ```
import * as Effect from "effect/Effect";

import * as Agent from "./Agent.ts";
import * as Job from "./Job.ts";
import type * as Harness from "./Harness.ts";
import type * as Models from "./Models.ts";
import type { StandardSchemaV1 } from "./Schemas.ts";
import type * as Storages from "./Storage.ts";
import * as Tool from "./Tool.ts";
import * as Toolkit from "./Toolkit.ts";
import { jobBody } from "./adapter.ts";
import type { Budget, JobContext, WorkspaceChoice, WorktreeOptions } from "./adapter.ts";

export { createNest, NestError } from "./adapter.ts";
export { MachineProblem } from "./Machines.ts";
export { secret } from "./ProviderRecord.ts";
export type {
  AccessChoice,
  Budget,
  Actor,
  Caller,
  Ceiling,
  Machine,
  MachineAddOptions,
  MachineField,
  MachineInput,
  MachineKind,
  MachineKindInfo,
  MachineLink,
  MachineRequest,
  MachineStatus,
  Attachment,
  AttachmentData,
  AttachmentInput,
  AttachmentMeta,
  AuthAnswer,
  AuthInteraction,
  AuthMethod,
  AuthResponse,
  AuthState,
  CatalogEntry,
  CheckpointInfo,
  CompactionResult,
  CompactOptions,
  CooldownInfo,
  CreatedToken,
  CustomModel,
  DefaultModel,
  EnvironmentDetails,
  LimitsInfo,
  ModelList,
  ModelPrice,
  NewProvider,
  ListedAgent,
  ProviderChanges,
  ProvidersPage,
  ProvidersPageChange,
  ProviderEnvInput,
  ProviderInfo,
  ProviderKind,
  Secrets,
  SettingsChange,
  TokenInfo,
  TokenOptions,
  UsageOptions,
  UsageRow,
  UsageSum,
  UsageSummary,
  Attempt,
  Decision,
  DiffFile,
  DiffOptions,
  DiffResult,
  DispatchOptions,
  EventsOptions,
  FailureReason,
  FeedEvent,
  ForkOptions,
  GitCredential,
  InstructionsMode,
  JobAgentOptions,
  JobAgentResult,
  JobAnswer,
  JobAsk,
  JobContext,
  JobReceived,
  JobWait,
  FollowInfo,
  FollowOptions,
  LiveEvent,
  McpServerConfig,
  ModelEntry,
  ModelOptions,
  Nest,
  NestOptions,
  Origin,
  PermissionRequest,
  PlanUsage,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  RequestAnswer,
  RequestInfo,
  RollbackOptions,
  RolledBack,
  Run,
  RunInfo,
  RunState,
  ScheduleChanges,
  ScheduleExecutionInfo,
  ScheduleInfo,
  ScheduleOptions,
  ScheduleSettings,
  Settled,
  SignalInfo,
  SignalOptions,
  SignInOptions,
  SteerInfo,
  SteerOptions,
  SteerOutcome,
  StepContext,
  StepOptions,
  StoredEvent,
  ThreadDetail,
  ThreadInfo,
  ThreadTimeline,
  TimelineItem,
  TimelineOptions,
  TimelineRun,
  TranscriptEntry,
  UsageTotals,
  UsageWindow,
  WorkspaceChoice,
  WorkspaceInfo,
  WorktreeOptions,
  WorktreeReport,
} from "./adapter.ts";
export type {
  CheckOutcome,
  OrchestrationOptions,
  SchedulesOptions,
  Skill,
  Toolkits,
} from "./Agent.ts";
export type {
  Annotations as ToolAnnotations,
  Audience as ToolAudience,
  CheckContext as ToolkitCheckContext,
  ClientCaller,
  Handle as Toolkit,
  PlainAgentCaller as AgentCaller,
  PlainCallerScope as CallerScope,
  PlainDefinition as ToolkitDefinition,
  PlainToolDefinition as ToolkitTool,
  ToolEffect,
} from "./Toolkit.ts";

/**
 * Defines a toolkit: named tools Nest serves to an agent that switches it on (`toolkits: {
 * [name]: options }`) and, for `audience: "client"` or `"both"`, to an MCP client. Each call is
 * checked against who calls: `call.scope`, an agent inside a run (read again from the live run on
 * every call) or a client.
 */
export const defineToolkit = <Options = unknown>(
  definition: Toolkit.PlainDefinition<Options>,
): Toolkit.Handle<Options> => Toolkit.define(definition);
export type { ExecResult } from "./Workspace.ts";
export type { StandardSchemaV1 } from "./Schemas.ts";
export type { Agent } from "./Agent.ts";
export type {
  ContentBlock,
  RichResult,
  Tool,
  CallContext as ToolContext,
  PlainWorkspace as Workspace,
} from "./Tool.ts";
// What a tool returns to show its agent an image, audio or a resource:
// `result([text("Before:"), image(png, "image/png")])`.
export { audio, content, image, resource, resourceLink, result, text } from "./Tool.ts";

/** A harness, as `claude()`, `codex()` or `acp()` from `nest/acp` or `pi()` from `nest/pi` make one. */
export type HarnessDefinition = Harness.Definition;
/** Where the store is, as `memory()` from `nest/storage/memory` or `sqlite()` from `nest/storage/sqlite` make one. */
export type Storage = Storages.Storage;

/**
 * A worktree with options, for an agent's or a dispatch's `workspace`: a git worktree of the
 * thread's own, from `repository` (default: the one Nest runs in), kept for the thread or (`retain:
 * "run"`) only for each run.
 */
export const worktree = (options: Omit<WorktreeOptions, "kind"> = {}): WorktreeOptions => ({
  ...options,
  kind: "worktree",
});

type Output<S> = [S] extends [undefined]
  ? never
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<S>
    : never;
type Input<S> = [S] extends [undefined]
  ? undefined
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferInput<S>
    : never;
type Data<S> = [S] extends [undefined] ? undefined : Output<S>;
type Result<S> = [S] extends [undefined] ? string : Output<S>;

/** What a result check knows besides the result. */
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
  /** Aborted when the run is cancelled. */
  readonly signal: AbortSignal;
  /** The run's workspace: its `path`, and `exec` to run a command there. */
  readonly workspace: Tool.PlainWorkspace;
}

/** Accepts a result as it is, or as `value`, a corrected copy the run returns instead. */
export const accept: <A = never>(value?: A) => Agent.CheckOutcome<A> = Agent.accept;
/** Rejects a result: each failure is a line the agent is told, to fix and answer again. */
export const reject: (failures: string | ReadonlyArray<string>) => Agent.CheckOutcome<never> =
  Agent.reject;

export interface AgentOptions<
  R extends StandardSchemaV1 | undefined,
  D extends StandardSchemaV1 | undefined,
  E extends StandardSchemaV1 | undefined = undefined,
> {
  /**
   * Its name: lowercase letters, digits, `-` and `_`. What dispatches and routes call it by. An
   * agent named `default` takes the place of Nest's own, which runs a dispatch that names none.
   */
  readonly name: string;
  /** The system prompt. A dispatch's `instructions` come after it. */
  readonly instructions?: string;
  /**
   * What the instructions do to the harness's own system prompt: `append` (the default) adds to
   * it, `replace` takes its place, where the harness can.
   */
  readonly instructionsMode?: Agent.InstructionsMode;
  /**
   * What the agent is told with each message, before a dispatch's own `context`: facts. Or a
   * function of the thread's creation data that gives it.
   */
  readonly context?: string | ((data: Data<D>) => string | undefined);
  /** The mode its harness works in, as it names its modes (`plan`). Default: the harness's own. */
  readonly mode?: string;
  /** Shown where agents are listed. */
  readonly description?: string;
  /**
   * The models to run on, as `harness/model` or `{ model, effort }`, in the order they are
   * tried; or the name of a saved list (`nest.models`), read as each run is dispatched. Default:
   * Nest's.
   */
  readonly models?: Models.List;
  /**
   * The result the agent must answer with, as a Standard Schema with JSON Schema (Zod, ArkType,
   * Valibot through `@valibot/to-json-schema`, Effect Schema through `Schema.toStandardSchemaV1`).
   * Left out, the result is its last message.
   */
  readonly result?: R;
  /**
   * Checks a result its schema accepted, in this process: return `accept()` (or a corrected
   * value), or `reject(failures)`, which sends the failures to the agent to fix. On the `final`
   * answer a rejection fails the run with `no_result`.
   */
  readonly check?: (
    value: Result<R>,
    context: CheckContext<Data<D>, Data<E>>,
  ) => Agent.CheckOutcome<Result<R>> | Promise<Agent.CheckOutcome<Result<R>>>;
  /** How many more answers a rejected result gets, by its schema or its check. Default 1. */
  readonly resultRetries?: number;
  /**
   * Skills the agent may read: a skill's folder (with its `SKILL.md`), a directory of such
   * folders, or `{ name, description, path }`. Relative paths are from Nest's `cwd`.
   */
  readonly skills?: ReadonlyArray<string | Agent.Skill>;
  /** Whether it has the `report_problem` tool. Default true. */
  readonly reportProblems?: boolean;
  /**
   * The threads' creation data: recorded from the dispatch that creates a thread, never chosen
   * by the model, and given to `tools` and to each tool call's context.
   */
  readonly data?: D;
  /**
   * A run's own data: each dispatch may give one, recorded with the run and given to its tools
   * and its check, never to the model. For what is one message's alone, where `data` is the
   * thread's.
   */
  readonly runData?: E;
  /** Its tools, or a function of the thread's creation data that gives them. */
  readonly tools?: ReadonlyArray<Tool.Tool> | ((data: Data<D>) => ReadonlyArray<Tool.Tool>);
  /**
   * MCP servers its harness's agent connects to itself, beside Nest's: one takes the place of
   * one of Nest's of its name, and a dispatch's that of one of these. A harness that cannot runs
   * without them, and the run says so.
   */
  readonly mcpServers?: ReadonlyArray<Harness.McpServerConfig>;
  /**
   * Whether the files of its runs' workspaces, in a git repository, are kept before and after
   * each run, to go back to (`nest.threads.rollback`). Default: Nest's (`false`).
   */
  readonly checkpoints?: boolean;
  /**
   * What its harness's own tools may do, held by the harness's sandbox and tool list: `none` (only
   * Nest's tools), `read`, `workspace` (writes inside the workspace only) or `full`. Default
   * `read`.
   */
  readonly access?: "none" | "read" | "workspace" | "full";
  /** Whether its harness may reach the network. Default: open for `full`, closed below. */
  readonly network?: boolean;
  /**
   * Whether its harness's own shell is there. Default: at every level but `none`. `false` keeps
   * the level's file tools and takes the shell away: for an agent that reads untrusted code.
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
   * `best` runs it on what the harness can do and records what it could not.
   */
  readonly enforce?: "strict" | "best";
  /** `auto` answers at once by its access; `ask` waits for `run.requests`. Default `auto`. */
  readonly permissions?: "auto" | "ask";
  /**
   * Where its runs work: `"current"` (Nest's `cwd`, the default), `{ path }`, `"worktree"` or
   * `worktree({ ... })` (a git worktree of each thread's own), or a function of the thread's
   * creation data that gives one.
   */
  readonly workspace?: WorkspaceChoice | ((data: Data<D>) => WorkspaceChoice);
  /**
   * What the next worker does with a run whose worker died while it ran: `resume` answers again,
   * `report` settles it `interrupted`. Default `resume` for `none` and `read` access, `report`
   * for `workspace` and `full`.
   */
  readonly onInterrupted?: "resume" | "report";
  /**
   * How long a turn may go without a word from its harness, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried; 0 never. Default: Nest's (10 minutes).
   */
  readonly idleTimeout?: number;
  /**
   * What a run and all it leads to may use together: `cost` in US dollars, `tokens`, or both. With
   * either used up, none of them starts another turn (the failure `budget`). A dispatch may lower it.
   */
  readonly budget?: Budget;
  /**
   * The toolkits it has: `orchestration` (start, message and wait for other agents), `schedules`
   * (schedule its own runs), and the host's own by name, each with its options.
   */
  readonly toolkits?: Agent.Toolkits<Data<D>>;
}

/** A plain check as the check Nest runs: its Promise as an Effect, its context's workspace plain. */
const effectCheck =
  (
    check: (
      value: unknown,
      context: CheckContext,
    ) => Agent.CheckOutcome<unknown> | Promise<Agent.CheckOutcome<unknown>>,
  ): Agent.Check<unknown, unknown> =>
  (value, context) =>
    Effect.tryPromise({
      try: async (signal) =>
        check(value, {
          ...context,
          signal,
          workspace: Tool.plainWorkspace(context.workspace, signal),
        }),
      catch: (error) => error,
    });

/* oxlint-disable typescript/no-unsafe-type-assertion -- `defineAgent` and `defineTool` are `Agent.make` and
   `Tool.define`, typed by the Standard Schemas they are given, which TypeScript cannot relate to
   the types of the functions they call. */

export interface JobOptions<
  D extends StandardSchemaV1 | undefined,
  E extends StandardSchemaV1 | undefined,
  A,
> {
  /** Its name, among the agents': lowercase letters, digits, `-` and `_`. */
  readonly name: string;
  /** Shown where agents are listed, and to an agent that may start it. */
  readonly description?: string;
  /** The threads' creation data, as an agent's. */
  readonly data?: D;
  /** A run's own data, as an agent's. A dispatch gives it, unless the schema takes nothing. */
  readonly runData?: E;
  /**
   * The work, in this process. What it gives, which is JSON, is the run's `output`. It is started
   * again from its top after each wait and each stop of the process, with what its finished steps
   * came to, so what it does outside a step is done again.
   */
  readonly run: (job: JobContext<Data<D>, Data<E>>) => A | Promise<A>;
}

/**
 * Defines a job: an agent whose work is this code instead of a model's. It goes with the agents
 * Nest is given, and is dispatched, scheduled, read and cancelled as one:
 *
 * ```ts
 * const produce = defineJob({
 *   name: "produce",
 *   runData: z.object({ piece: z.string() }),
 *   run: async (job) => {
 *     const script = await job.agent("write", writer, { message: job.runData.piece });
 *     const video = await job.step("render", () => render(script.output));
 *     const review = await job.ask("review", { questions: [approve(video)] });
 *     return { video, review: review.status };
 *   },
 * });
 * ```
 */
export const defineJob = <
  A,
  D extends StandardSchemaV1 | undefined = undefined,
  E extends StandardSchemaV1 | undefined = undefined,
>(
  options: JobOptions<D, E, A>,
): Agent.Agent<A, Data<D>, Input<D>, Input<E>> =>
  Job.make({ ...options, run: jobBody(options.run as never) } as never) as never;

/** Defines an agent. */
export const defineAgent = <
  R extends StandardSchemaV1 | undefined = undefined,
  D extends StandardSchemaV1 | undefined = undefined,
  E extends StandardSchemaV1 | undefined = undefined,
>(
  options: AgentOptions<R, D, E>,
): Agent.Agent<Result<R>, Data<D>, Input<D>, Input<E>> =>
  Agent.make({
    ...options,
    check: options.check === undefined ? undefined : effectCheck(options.check as never),
  } as never) as never;

export interface ToolOptions<S extends StandardSchemaV1, O extends StandardSchemaV1 | undefined> {
  /** snake_case: it is what the model calls. */
  readonly name: string;
  readonly description: string;
  /** Shown to the agent as JSON Schema; the input is validated with it before `run` sees it. */
  readonly input: S;
  /** For a typed answer: the agent gets it as MCP's `structuredContent`, and as JSON text. */
  readonly output?: O;
  /**
   * Answers a call. What it returns is what the agent is told: a string as it is, a `result` or
   * `content` as its blocks, anything else as JSON. What it throws is told to the agent as an
   * error it can correct.
   */
  readonly run: (
    input: StandardSchemaV1.InferOutput<S>,
    context: Tool.CallContext,
  ) => Promise<
    O extends StandardSchemaV1 ? StandardSchemaV1.InferInput<O> | Tool.RichResult : unknown
  >;
}

/** Defines a tool, which runs in this process when the agent calls it. */
export const defineTool: <
  S extends StandardSchemaV1,
  O extends StandardSchemaV1 | undefined = undefined,
>(
  options: ToolOptions<S, O>,
) => Tool.Tool<StandardSchemaV1.InferOutput<S>> = Tool.define as never;
/* oxlint-enable typescript/no-unsafe-type-assertion */
