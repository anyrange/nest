// `nest`: the plain API. Promises, AsyncIterables, AbortSignals, async tools and Standard Schema;
// no Effect type in any signature. It runs the same implementation as `nest/effect`, whose presets
// and tools are the same values, so a project can mix the two.
//
// ```ts
// import { createNest } from "nest";
//
// const nest = await createNest();
// const settled = await nest.run({
//   message: "Review the change.",
//   model: { provider: "claude", model: "claude-sonnet-5-6", options: { effort: "high" } },
//   access: "read",
//   result: z.object({ approve: z.boolean(), notes: z.array(z.string()) }),
// });
// if (settled.status === "succeeded") console.log(settled.output.approve);
// await nest.close();
// ```
import * as Preset from "./Preset.ts";
import * as Job from "./Job.ts";
import type * as Harness from "./Harness.ts";
import type { StandardSchemaV1 } from "./Schemas.ts";
import type * as Observabilities from "./Observability.ts";
import * as Tool from "./Tool.ts";
import * as Toolkit from "./Toolkit.ts";
import { effectCheck, jobBody } from "./adapter.ts";
import type {
  Check,
  JobContext,
  ResultOf,
  ResultSchema,
  WorkspaceChoice,
  WorktreeOptions,
} from "./adapter.ts";

export { createNest, NestError } from "./adapter.ts";
export { MachineProblem } from "./Machines.ts";
export { secret } from "./ProviderRecord.ts";
export type {
  AccessChoice,
  Budget,
  Check,
  CheckContext,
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
  CleanedWorkspaces,
  CleanupRules,
  CompactionResult,
  CompactOptions,
  CooldownInfo,
  CreatedToken,
  CustomModel,
  EnvironmentDetails,
  LimitsInfo,
  ModelChoice,
  ModelPrice,
  ModelSelection,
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
  Dispatch,
  DispatchOptions,
  EventsOptions,
  FailureReason,
  FeedEvent,
  ForkOptions,
  GitCredential,
  InstructionsMode,
  JobAnswer,
  JobAsk,
  JobContext,
  JobDelegated,
  JobDelegateOptions,
  JobReceived,
  JobWait,
  FollowInfo,
  FollowOptions,
  LiveEvent,
  McpServerConfig,
  JsonObjectSchema,
  Nest,
  NestOptions,
  Origin,
  PermissionRequest,
  PlanUsage,
  PricedModel,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  RequestAnswer,
  RequestInfo,
  ResultOf,
  ResultSchema,
  RollbackOptions,
  RolledBack,
  Run,
  RunInfo,
  RunState,
  RunToEnd,
  ScheduleChanges,
  ScheduleExecutionInfo,
  ScheduleInfo,
  ScheduleOptions,
  ScheduleSettings,
  SendOptions,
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
  WorktreeDefaults,
  WorktreeOptions,
  WorktreeReport,
  WorktreeSetup,
  WorktreesOptions,
} from "./adapter.ts";
export type {
  CheckOutcome,
  DelegationOptions,
  SchedulesOptions,
  Skill,
  Toolkits,
} from "./Preset.ts";
export type {
  Annotations as ToolAnnotations,
  Audience as ToolAudience,
  CheckContext as ToolkitCheckContext,
  ClientCaller,
  Handle as Toolkit,
  PlainAgentCaller as AgentCaller,
  PlainCallerScope as CallerScope,
  PlainDefinition as ToolkitDefinition,
  PlainTool as ToolkitTool,
  ToolEffect,
} from "./Toolkit.ts";

/**
 * Defines a toolkit: named tools Nest serves to an agent that switches it on, and, for `audience:
 * "client"` or `"both"`, to an MCP client. `options` is the schema of what it is switched on with:
 *
 * ```ts
 * const notes = defineToolkit({
 *   name: "notes",
 *   options: z.object({ prefix: z.string() }),
 *   tools: (tool) => [
 *     tool({
 *       name: "add_note",
 *       description: "Adds a note.",
 *       input: z.object({ text: z.string() }),
 *       run: async ({ text }, { options, scope }) => save(scope.thread, options.prefix + text),
 *     }),
 *   ],
 * });
 *
 * definePreset({ name: "writer", toolkits: { ...notes.on({ prefix: "- " }), delegation: true } });
 * ```
 *
 * Each call is checked against who calls: `scope`, an agent inside a run (read again from the live
 * run on every call) or a client.
 */
export const defineToolkit: <
  const N extends string,
  S extends StandardSchemaV1 | undefined = undefined,
>(
  definition: Toolkit.PlainDefinition<N, S>,
) => Toolkit.Handle<N, Toolkit.GivenOf<S>> = Toolkit.define;
export type { ExecResult } from "./Workspace.ts";
export type { StandardSchemaV1 } from "./Schemas.ts";
export type {
  AttachmentStorage,
  Condition as StorageCondition,
  Query as StorageQuery,
  Reader as StorageReader,
  Row as StorageRow,
  StorageAdapter,
  StorageConnection,
  StorageTx,
  StoredAttachment,
  Table as StorageTable,
  Where as StorageWhere,
} from "./StorageAdapter.ts";
/**
 * Types a storage of your own, for `createNest({ storage })`: another database than those Nest has
 * (`memory()` of `nest/storage/memory`, `sqlite()` of `nest/storage/sqlite`). `docs/integrations/storage.md`
 * says what it must do, and `nest/testing/storage` checks it.
 */
export { defineStorage } from "./Storage.ts";
export { defineHarness, HarnessFailure } from "./plainHarness.ts";
export type {
  HarnessOptions,
  HarnessSession,
  HarnessSessionOptions,
  HarnessTurn,
} from "./plainHarness.ts";
export type { Preset } from "./Preset.ts";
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
/**
 * Where telemetry goes: `observability()` from `nest/observability` keeps it, `otlp()` from
 * `nest/otlp` sends it on, and `opentelemetry()` from `nest/opentelemetry` tells the host's own SDK.
 */
export type Observability = Observabilities.Observability;

/**
 * A worktree with options, for a preset's or a dispatch's `workspace`: a git worktree of the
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
export { accept, reject } from "./Preset.ts";

/** What `definePreset` takes: a dispatch's options that several of them share, and code. */
export interface PresetOptions<
  R extends ResultSchema | undefined,
  D extends StandardSchemaV1 | undefined,
  E extends StandardSchemaV1 | undefined = undefined,
>
  extends Preset.RunOptions {
  /**
   * Its name: lowercase letters, digits, `-` and `_`. A run is recorded with it, and after a
   * restart a Nest given the preset (`createNest({ presets })`) runs it on. A preset without one is
   * only its options, written down once.
   */
  readonly name?: string;
  /** Shown where presets are listed, and to an agent that may start work with one. */
  readonly description?: string;
  /** The result the agent must answer with. Left out, the result is its last message. */
  readonly result?: R;
  /** Checks a result its schema accepted, in this process. */
  readonly check?: Check<ResultOf<R>, Data<D>, Data<E>>;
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
   * What the agent reads beside its instructions with every message: facts, not rules. Or a
   * function of the thread's creation data that gives it.
   */
  readonly context?: string | ((data: Data<D>) => string | undefined);
  /**
   * Where its runs work: `"current"` (Nest's `cwd`, the default), `{ path }`, `"worktree"` or
   * `worktree({ ... })` (a git worktree of each thread's own), or a function of the thread's
   * creation data that gives one.
   */
  readonly workspace?: WorkspaceChoice | ((data: Data<D>) => WorkspaceChoice);
  /** How long each turn may take, in milliseconds. Default: Nest's. */
  readonly turnTimeout?: number;
  /**
   * How long a turn may go without a word from its provider, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried; 0 never. Default: Nest's (10 minutes).
   */
  readonly idleTimeout?: number;
  /** How long a run may wait in all for a usage limit to reset, in milliseconds. Default: Nest's. */
  readonly maxPause?: number;
  /**
   * The toolkits it has: `delegation` (hand work to threads of its own, on any model), `schedules`
   * (schedule runs), and the host's own by name, each with its options.
   */
  readonly toolkits?: Preset.Toolkits<Data<D>>;
}

/* oxlint-disable typescript/no-unsafe-type-assertion -- `definePreset` and `defineTool` are `Preset.make` and
   `Tool.define`, typed by the Standard Schemas they are given, which TypeScript cannot relate to
   the types of the functions they call. */

export interface JobOptions<
  D extends StandardSchemaV1 | undefined,
  E extends StandardSchemaV1 | undefined,
  A,
> {
  /** Its name, among the presets': lowercase letters, digits, `-` and `_`. */
  readonly name: string;
  /** Shown where presets and jobs are listed, and to an agent that may start it. */
  readonly description?: string;
  /** The threads' creation data, as a preset's. */
  readonly data?: D;
  /** A run's own data, as a preset's. A dispatch gives it, unless the schema takes nothing. */
  readonly runData?: E;
  /**
   * The work, in this process. What it gives, which is JSON, is the run's `output`. It is started
   * again from its top after each wait and each stop of the process, with what its finished steps
   * came to, so what it does outside a step is done again.
   */
  readonly run: (job: JobContext<Data<D>, Data<E>>) => A | Promise<A>;
}

/**
 * Defines a job: work that is this code instead of a model's. It goes into the `jobs` Nest is
 * given, and is dispatched, scheduled, read and cancelled as any run is:
 *
 * ```ts
 * const produce = defineJob({
 *   name: "produce",
 *   runData: z.object({ piece: z.string() }),
 *   run: async (job) => {
 *     const script = await job.delegate("write", writer, { message: job.runData.piece });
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
): Preset.Preset<A, Data<D>, Input<D>, Input<E>> =>
  Job.make({ ...options, run: jobBody(options.run as never) } as never) as never;

/**
 * Defines a preset: options several dispatches share, typed, with a name or without. Every one is
 * optional, and a dispatch's own go over them:
 *
 * ```ts
 * const review = definePreset({ name: "review", access: "read", result: Review });
 * const { output } = await nest.run(review, { message, model });
 * ```
 */
export const definePreset = <
  const R extends ResultSchema | undefined = undefined,
  D extends StandardSchemaV1 | undefined = undefined,
  E extends StandardSchemaV1 | undefined = undefined,
>(
  options: PresetOptions<R, D, E> = {},
): Preset.Preset<ResultOf<R>, Data<D>, Input<D>, Input<E>> =>
  Preset.make({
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
