// `nest/schemas`: the Effect Schemas of what Nest reads back, for a client that decodes it, in a
// browser too: the events (stored and live), the thread, run, request and steer a store folds them
// into, the schedules with their executions, a plan's usage, a harness's sign-in with the answers
// to it, what a chat shows and sends (a thread's timeline, attachments, questions, plans,
// commands, a tool's content, places and diffs), what a diff and a checkpoint of a workspace
// come to, a harness as the catalog has it (`CatalogEntry`), and what a settings page shows (the providers, the
// lists of models, cooldowns, limits, usage and prices, the machines Nest reaches); and the timeline's fold
// (`applyEvent`, `buildTimeline`), to keep a timeline read from Nest current from the event feed. It
// loads `effect` and Nest's schema modules, and nothing of Node: a test of the sources and the
// build's check of `dist/` hold to that.
//
// ```ts
// import * as Schema from "effect/Schema";
// import { Run } from "nest/schemas";
//
// const run = Schema.decodeUnknownSync(Run)(await nestClient.runs.read(id));
// ```
export {
  Actor,
  AttemptFailed,
  AttemptSkipped,
  CheckpointCaptured,
  ContextHandoff,
  Event,
  FeedEvent,
  Fields as EventFields,
  JobStarted,
  Live as LiveEvent,
  Origin,
  RunState,
  SettledState,
  StepCompleted,
  StepFailed,
  StepKind,
  StepProgress,
  StepStarted,
  Stored as StoredEvent,
  ThreadForked,
  ThreadRolledBack,
  TurnInput,
  TurnInterrupted,
  TurnSteered,
  UsageTotals,
  SessionSettings,
  WaitArmed,
  WorkspaceChoice,
} from "@nest/core/Events";
export { AttachmentMeta } from "@nest/core/Attachments";
export { Entry as CatalogEntry } from "@nest/core/Catalog";
export { CheckpointEntry, CheckpointSnapshot, DiffFile, DiffResult } from "@nest/core/Snapshots";
export {
  Checkpoint,
  Request,
  Run,
  Schedule,
  ScheduleExecution,
  Steer,
  Thread,
  ThreadStatus,
  WorkspaceRecord,
} from "@nest/core/Store";
export {
  Attachment,
  CommandsUpdated,
  CompactionCompleted,
  CompactionResult,
  ContentBlock,
  Decision,
  FailureKind,
  FailureReason,
  McpServerConfig,
  ModelInfo,
  ModelSetting,
  Money,
  PermissionRequest,
  PlanStep,
  PlanUpdated,
  PlanUsage,
  QuestionAnswer,
  QuestionCancelled,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  QuestionRequested,
  QuestionResolved,
  RequestAnswer,
  SessionEvent,
  SlashCommand,
  ToolDiff,
  ToolLocation,
  ToolOutputDelta,
  Usage,
  UsageWindow,
  WorkflowAgent,
  WorkflowPhase,
  WorkflowUpdated,
} from "@nest/core/Harness";
export {
  Answer as AuthAnswer,
  Interaction as AuthInteraction,
  Method as AuthMethod,
  Response as AuthResponse,
  SignInOptions,
  State as AuthState,
} from "@nest/core/Auth";
export {
  EntrySchema as ModelEntry,
  ListSchema as ModelList,
  OptionsSchema as ModelOptions,
} from "@nest/core/Models";
export {
  Access as TokenAccess,
  KindInfo as MachineKindInfo,
  Machine,
  MachineInput,
  MachineStatus,
} from "@nest/core/Machine";
export { DefaultModel } from "@nest/core/Lineups";
export { Cooldown } from "@nest/core/Cooldowns";
export { Limits } from "@nest/core/Limits";
export {
  Added as NewProvider,
  Changes as ProviderChanges,
  CustomModel,
  EnvInput as ProviderEnvInput,
  EnvValue as ProviderEnvValue,
  Field as ProviderField,
  FormField as ProviderFormField,
  Kind as ProviderKind,
  ListedAgent,
  Provider,
  secret,
} from "@nest/core/ProviderRecord";
export { Change as ProvidersPageChange, Page as ProvidersPage } from "@nest/core/ProvidersPage";
export {
  Grouping as UsageGrouping,
  Price as ModelPrice,
  Row as UsageRow,
  Sum as UsageSum,
  Totals as UsageSummary,
} from "@nest/core/UsageReport";
export { Change as SettingsChange } from "@nest/core/Changes";
export {
  applyEvent,
  buildTimeline,
  ThreadTimeline,
  TimelineCheckpoint,
  TimelineCompaction,
  TimelineHandoff,
  TimelineItem,
  TimelineMessage,
  TimelinePlan,
  TimelineProblem,
  TimelineReasoning,
  TimelineRequest,
  TimelineRun,
  TimelineStep,
  TimelineSteer,
  TimelineSubagent,
  TimelineToolCall,
  TimelineWorkflow,
  type ApplyOptions as TimelineApplyOptions,
  type BuildInput as TimelineBuildInput,
} from "@nest/core/Timeline";
