// The plain API over the Effect implementation: `createNest` builds Nest's layer into a
// `ManagedRuntime`, and every method runs one Effect on it as a Promise. Nothing here decides
// anything of its own; it maps values in (AbortSignal, async tools) and out (Promises, the settled
// union, AsyncIterables, NestError).
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Redacted from "effect/Redacted";
import type * as Tracer from "effect/Tracer";

import type * as Preset from "./Preset.ts";
import type * as Attachments from "./Attachments.ts";
import type * as Auth from "./Auth.ts";
import type * as Catalog from "./Catalog.ts";
import type * as Changes from "./Changes.ts";
import { connectNest, found } from "./connect.ts";
import type { RemoteNest } from "./connect.ts";
import type * as Cooldowns from "./Cooldowns.ts";
import type * as Environment from "./Environment.ts";
import * as Errors from "./Errors.ts";
import type * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import type { Definition as HarnessDefinition } from "./Harness.ts";
import * as Http from "./Http.ts";
import type * as Job from "./Job.ts";
import type * as Limits from "./Limits.ts";
import type * as MachineSchemas from "./Machine.ts";
import { argumentsOf } from "./Commands.ts";
import * as Machines from "./Machines.ts";
import type * as Models from "./Models.ts";
import * as NestCore from "./Nest.ts";
import type * as ProviderRecord from "./ProviderRecord.ts";
import type * as Page from "./ProvidersPage.ts";
import type * as Providers from "./Providers.ts";
import * as Schedules from "./Schedules.ts";
import * as Following from "./Following.ts";
import { Active } from "./Observability.ts";
import type { StandardSchemaV1 } from "./Schemas.ts";
import type { AttachmentStorage } from "./StorageAdapter.ts";
import type * as Store from "./Store.ts";
import * as Tool from "./Tool.ts";
import type * as Timeline from "./Timeline.ts";
import type * as Tokens from "./Tokens.ts";
import type * as Usage from "./Usage.ts";
import type * as Cleanup from "./Cleanup.ts";
import type * as Records from "./Records.ts";
import type * as Workspace from "./Workspace.ts";
import {
  abortable,
  attemptsOf,
  dispatchCalls,
  errorOf,
  iterate,
  NestError,
  plainCalls,
  REASONS,
  sendWith,
  settle,
  thrownBy,
  tagOf,
  toNestError,
} from "./plain.ts";

// --- errors ------------------------------------------------------------------------------------

export { NestError } from "./plain.ts";

/** Runs an Effect that needs no services, as a Promise that rejects with a `NestError`. */
export const runStandalone = <A, E>(
  effect: Effect.Effect<A, E>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<A> => Effect.runPromiseExit(effect, options).then(settle);

// --- the plain types ---------------------------------------------------------------------------

export type Decision = Harness.Decision;
export type PermissionRequest = Harness.PermissionRequest;
/** What an agent asks a person (a request of kind `question`), and one of its questions. */
export type QuestionRequest = Harness.QuestionRequest;
export type QuestionItem = Harness.QuestionItem;
export type QuestionOption = Harness.QuestionOption;
/** The answers to a question request, by each question's `id`. */
export type QuestionAnswer = Harness.QuestionAnswer;
/** An answer to a request: a decision on an approval, the answers to a question. */
export type RequestAnswer = Harness.RequestAnswer;
/** An MCP server an agent connects to itself. */
export type McpServerConfig = Harness.McpServerConfig;
/** What the instructions do to a provider's own system prompt: add to it, or take its place. */
export type InstructionsMode = Preset.InstructionsMode;
/** Who did something: a user, an agent, a service or Nest itself. */
export type Actor = Events.Actor;
/** Why a thread or a run began. */
export type Origin = Events.Origin;
export type RunState = Events.RunState;
/** The most a run may do, whatever its preset says: a dispatch's `ceiling`. */
export type Ceiling = Events.Ceiling;
/** A run as the store has it: its state, thread, input, model, result or error, times. */
export type RunInfo = Store.Run;
/**
 * What a run did in its worktree, recorded when it ended: its commits (`sha`, `subject`), its
 * branch, and whether it left changes uncommitted. A run in the current checkout has none.
 */
export type WorktreeReport = Events.WorktreeReport;
/** A thread as the store has it: its project, key, title, workspace, last run. */
export type ThreadInfo = Store.Thread;
/** The files of a thread's workspace as they were, kept to go back to. */
export type CheckpointInfo = Store.Checkpoint;
/** A request a run waits on (an approval or a question), and its answer once it has one. */
export type RequestInfo = Store.Request;
/** A steer as the store has it: the run it is for, its message, its status. */
export type SteerInfo = Store.Steer;
/** A worktree Nest made and has not removed. */
export type WorkspaceInfo = Store.WorkspaceRecord;
/** A schedule, as the store has it: times are epoch milliseconds. */
export type ScheduleInfo = Store.Schedule;
/** "When this is over, tell that thread", as `nest.follows` has it. */
export type FollowInfo = Store.Follow;
/** Something that happened outside Nest, as `nest.signal` was told it. */
export type SignalInfo = Store.Signal;

/** One time a schedule was due, or was triggered by hand, and what came of it. */
export type ScheduleExecutionInfo = Store.ScheduleExecution;

/** Which thread a schedule's runs are on, when it fires, and what each is dispatched with. */
export interface ScheduleSettings extends Schedules.PlainSettings {
  /** Fires every so long: milliseconds, or a duration such as `"1 hour"`. At least a second. */
  readonly every?: number | string;
  /**
   * How many more runs an execution gets while its run fails, the first after `delay` (a minute
   * by default), and twice as long before each next one.
   */
  readonly retry?: { readonly max: number; readonly delay?: number | string };
  /** Where its runs work, instead of the thread's or the preset's. */
  readonly workspace?: WorkspaceChoice;
  /**
   * How long each run may take in all, from when it starts to work: milliseconds, or a duration.
   * One that takes longer is stopped, and failed.
   */
  readonly timeout?: number | string;
}

/** What `nest.signal` takes beside the signal's name. */
export type SignalOptions = Following.SignalOptions;

/** What `nest.follows.create` takes: what is waited for, and the thread that is told. */
export interface FollowOptions extends Following.PlainCreateOptions {
  /**
   * How long it waits at most, in milliseconds or as a duration (`"2 hours"`): the thread is then
   * told what has come so far.
   */
  readonly timeout?: number | string;
}

/** What `nest.schedules.create` takes. */
export interface ScheduleOptions extends ScheduleSettings {
  /** The preset or job its runs are of, by name. Default: none, or its thread's. */
  readonly preset?: string;
  /** The project, for a schedule with no thread. Default: Nest's. */
  readonly project?: string;
  readonly message: string;
  readonly actor?: Actor;
  /** `false` refuses one whose runs would do more than the preset's own access. Default `true`. */
  readonly raiseAccess?: boolean;
}

/**
 * What `nest.schedules.update` changes: a setting left out stays, and `null` takes it away. One of
 * `at`, `every` and `cron` replaces when it fires; one of `context`, `thread` and `key`, the
 * thread it is on.
 */
export type ScheduleChanges = {
  readonly [K in keyof ScheduleSettings]?: ScheduleSettings[K] | null;
};

export type ThreadDetail = NestCore.ThreadDetail;
export type TranscriptEntry = NestCore.TranscriptEntry;
/** A thread as a chat shows it: a page of its runs, each with its items. */
export type ThreadTimeline = Timeline.ThreadTimeline;
export type TimelineRun = Timeline.TimelineRun;
/** A message, reasoning, a tool call, a plan, a request, a subagent, ... of a run. */
export type TimelineItem = Timeline.TimelineItem;
export type TimelineOptions = NestCore.TimelineOptions;
export type ForkOptions = NestCore.ForkOptions;
export type RollbackOptions = NestCore.RollbackOptions;
/** What `nest.threads.rollback` did: the runs it took back, and the checkpoint it went to. */
export type RolledBack = NestCore.RolledBack;
export type CompactOptions = NestCore.CompactOptions;
export type CompactionResult = Harness.CompactionResult;
export type DiffOptions = Workspace.DiffOptions;
/** What changed: every file with its lines, and the patch, cut at `maxPatchBytes`. */
export type DiffResult = Workspace.DiffResult;
export type DiffFile = Workspace.DiffFile;
/** What is known of an attachment Nest keeps: its id, name, type, size and hash. */
export type AttachmentMeta = Attachments.AttachmentMeta;
/** An attachment Nest keeps, with its bytes. */
export type AttachmentData = Attachments.AttachmentData;
/** What `nest.attachments.put` takes: the bytes (or a string), and their name and type. */
export type AttachmentInput = Attachments.PutInput;
/** An event as the store keeps it: its stream, its `seq` there, its `gseq` in all. */
export type StoredEvent = Events.Stored;
/** An event of a run that this process works and the store does not keep: a delta. */
export type LiveEvent = Events.Live;
/** What a feed gives: stored events, and the live ones of this process's runs. */
export type FeedEvent = Events.FeedEvent;
export type UsageTotals = Events.UsageTotals;
export type PlanUsage = Harness.PlanUsage;
export type UsageWindow = Harness.UsageWindow;
/** A model to run on: `{ provider, model, options? }`, as every call, record and event has one. */
export type ModelSelection = Models.ModelSelection;
/** A model, a failover list, tried in order, or a saved list (`{ list }`, of `nest.models`). */
export type ModelChoice = Models.Choice;
/** What is passed over after a usage limit: a model, or a whole account (`nest.cooldowns`). */
export type CooldownInfo = Cooldowns.Cooldown;
/** How much of its plan a provider has used (`nest.usage.limits`). */
export type LimitsInfo = Limits.Limits;
/** A provider as it is set up (`nest.providers`): `catalog()` has how it is. */
export type ProviderInfo = ProviderRecord.Provider;
/** A kind of provider there may be more of, with the settings it takes. */
export type ProviderKind = ProviderRecord.Kind;
/** What `nest.providers.add` takes: the kind, and its settings. */
export type NewProvider = ProviderRecord.Added;
/** What `nest.providers.update` changes: `null` takes a setting away. */
export type ProviderChanges = ProviderRecord.Changes;
/** An agent there is to add (`nest.providers.registry`). */
export type ListedAgent = ProviderRecord.ListedAgent;
/** What a settings page of providers shows (`nest.providers.page`). */
export type ProvidersPage = Page.Page;
/** What such a page does (`nest.providers.save`): plain data, to send as it is. */
export type ProvidersPageChange = Page.Change;
/** A variable as it is given: its value, `secret(value)`, or `{ secret: "env:NAME" }`. */
export type ProviderEnvInput = ProviderRecord.EnvInput;
export type CustomModel = ProviderRecord.CustomModel;

/** What `nest.tokens.create` takes. */
export type TokenOptions = Tokens.CreateOptions;
/** Who makes a request (`nest.tokens.caller`). */
export type Caller = MachineSchemas.Caller;
/** Another machine this Nest reaches (`nest.machines`). */
export type Machine = MachineSchemas.Machine;
export type MachineInput = MachineSchemas.MachineInput;
export type MachineStatus = MachineSchemas.MachineStatus;
export type MachineKindInfo = MachineSchemas.KindInfo;
/** A way to reach machines, for `machineKinds`. */
export type MachineKind = Machines.MachineKind;
export type MachineField = Machines.MachineField;
export type MachineLink = Machines.MachineLink;
export type MachineRequest = Machines.MachineRequest;
export type MachineAddOptions = Machines.AddOptions;

/** Where your app keeps secrets: the system's keychain, a secret manager. */
export type Secrets = Providers.PlainSecrets;

/** What a model costs, in US dollars for a million tokens. */
export type ModelPrice = Usage.Price;
/** A model a price is of, whatever its settings. */
export type PricedModel = Usage.Priced;
/** What the runs used, summed (`nest.usage.totals`): in all, and by row. */
export type UsageSummary = Usage.Totals;
export type UsageSum = Usage.Sum;
export type UsageRow = Usage.Row;
/** Which of the things a settings page shows changed (`nest.changes`). */
export type SettingsChange = Changes.Change;

/** What `nest.usage.totals` sums. */
export interface UsageOptions extends Usage.PlainTotalsOptions {
  /** Runs dispatched since an ISO time, or in the last while (`"7 days"`, or milliseconds). */
  readonly since?: string | number;
}
/** A model's settings, as the catalog lists them: `{ effort: "high" }`. */
export type ModelOptions = Models.Options;
/**
 * One provider as the catalog has it: whether it is installed and signed in (and why not), its
 * version, its models with their settings, its default model, and every access with whether it
 * holds it and by what.
 */
export type CatalogEntry = Catalog.Entry;

/** Which Nest a client reached, and what it may dispatch to there. */
export type EnvironmentDetails = Environment.EnvironmentDetails;
/** A client's token as it is listed: its id, label and when it was made. */
export type TokenInfo = Tokens.TokenInfo;
/** A token just made, with the token itself. */
export interface CreatedToken extends TokenInfo {
  readonly token: string;
}

/** A provider's sign-in as `nest.auth` gives it: its phase, its methods, what is asked now. */
export type AuthState = Auth.State;
/** A way to sign a provider in. */
export type AuthMethod = Auth.Method;
/** What the person signing in is to do: open a page, type a code there, or type in a key. */
export type AuthInteraction = Auth.Interaction;
/** An answer to an interaction: leave to open the page, the code it showed, or the values. */
export type AuthResponse = Auth.Response;
/** An answer with the `flow` and the `interaction` it is for. */
export type AuthAnswer = Auth.Answer;

/** What `nest.auth.signIn` takes. */
export interface SignInOptions {
  /** A method by its id, of the state's `methods`. Default: the first. */
  readonly method?: string;
  /**
   * Where the browser of the person signing in is: `remote` (the default) works from any machine,
   * with a code; `local`, on the machine Nest runs on, needs none.
   */
  readonly browser?: "remote" | "local";
}

/** What a run and all it leads to may use together: `cost` in US dollars, `tokens`, or both. */
export interface Budget {
  readonly cost?: number;
  readonly tokens?: number;
}

/** What an agent's own tools may do: a level, or it with the network, the shell and subagents. */
export type AccessChoice = Events.AccessChoice;
/**
 * What a message refers to or carries: a file by its `path`, a resource by its `url`, what
 * `nest.attachments` keeps by its `id`, or bytes in base64 (`data`, with their `mediaType`).
 */
export type Attachment = Harness.Attachment;

/** A credential for a repository by URL: a username and a password or token. */
export interface GitCredential {
  readonly username: string;
  readonly password: string;
}

/** The setup of a new worktree: a command, and how long it may take, in milliseconds. */
export interface WorktreeSetup {
  readonly command: string;
  /** Default 15 minutes. */
  readonly timeout?: number | undefined;
  /** Runs it at commits an agent may have made too. Default `false`. */
  readonly always?: boolean | undefined;
}

/** Which worktrees are cleaned: those any one of these is true of. */
export interface CleanupRules extends Omit<Cleanup.Rules, "idle"> {
  /** Nothing happened on a thread that works in it for this long, in milliseconds. */
  readonly idle?: number | undefined;
}
/** What came of a cleaning: the worktrees cleaned, and those kept, each with why. */
export type CleanedWorkspaces = Records.Cleaned;

/** What holds for every worktree (`createNest({ worktrees })`). */
export interface WorktreesOptions {
  /** The options one has where neither its preset nor its dispatch says. */
  readonly defaults?:
    | WorktreeDefaults
    | ((about: Cleanup.DefaultsAbout) => WorktreeDefaults)
    | undefined;
  /** Which give their disk space back, looked at every hour. Default: none. */
  readonly cleanup?: CleanupRules | undefined;
}
export type WorktreeDefaults = Omit<WorktreeOptions, "kind" | "repository">;

/** A worktree's options, as `worktree()` makes them. */
export interface WorktreeOptions extends Omit<Workspace.PlainWorktreeOptions, "branch"> {
  /** The branch to work on, or a function that names a new one. */
  readonly branch?: string | ((about: Workspace.WorktreeAbout) => string | Promise<string>);
  /** What git ignores and the work needs, copied from the repository's checkout: `[".env"]`. */
  readonly copy?: ReadonlyArray<string> | undefined;
  /**
   * A command run on the host in a new worktree before the agent starts in it: `pnpm install`. It is
   * skipped where an agent with less than `full` access may have committed what is there, unless
   * `always`.
   */
  readonly setup?: string | WorktreeSetup | undefined;
  /** A command run on the host, in the repository, before the worktree (`$NEST_WORKTREE`) goes. */
  readonly teardown?: string | undefined;
  /** The credential for a repository by an `http(s)` URL, asked for before each clone or fetch. */
  readonly auth?: (() => Promise<GitCredential>) | undefined;
  /** How long one clone or fetch of a mirror may take, in milliseconds. Default 30 minutes. */
  readonly mirrorTimeout?: number | undefined;
}

/**
 * Where a run works: `"current"` (Nest's `cwd`, the default), `{ path }`, `"worktree"` or
 * `worktree({ ... })` (a git worktree of the thread's own), or `{ worktree: id }` (one made
 * before, continued).
 */
export type WorkspaceChoice =
  | "current"
  | { readonly path: string }
  | "worktree"
  | WorktreeOptions
  | { readonly worktree: string };

/** Why a run failed. */
export type FailureReason =
  /** Every model failed: out of quota, signed out, down or too slow. `attempts` says how. */
  | "models_exhausted"
  /** The agent gave no valid result, even when reminded. */
  | "no_result"
  /** A harness failed in a way failover does not try past. */
  | "harness"
  /** The dispatch could not run as asked, found when it started: creation data, tools, a model. */
  | "invalid_dispatch"
  /** The thread was deleted, or is being. */
  | "thread"
  /** For a job: its code threw, or a step of it failed. */
  | "job"
  /** It and what it led to have used their budget. */
  | "budget"
  /** The run's workspace could not be made or reached. */
  | "workspace"
  /** The store could not be read or written. */
  | "storage";

/** One model's try, of a run that failed with `models_exhausted`. */
export interface Attempt {
  readonly model: ModelSelection;
  /**
   * `usage_limit`, `auth`, `provider`, `timeout`; `cooling` for a model skipped after a usage
   * limit, `access` for one whose provider cannot hold the run's access, `unknown_provider` for
   * one whose provider the worker does not have.
   */
  readonly kind: string;
  readonly message: string;
  /** For `usage_limit` and `cooling`: until when Nest passes the model over, as an ISO 8601 time. */
  readonly until?: string | undefined;
}

/** What a run came to. Branch on `status`; `wait()` throws only for misuse. */
export type Settled<A = unknown> = {
  readonly run: string;
  /** Its thread, for the next message (`threads.send`). */
  readonly thread: string;
} & (
  | {
      readonly status: "succeeded";
      /** The typed result, or the final message for a run that asks for none. */
      readonly output: A;
      /** The agent's final message. */
      readonly text: string;
      /** The model that answered; none for a job, which none does. */
      readonly model?: ModelSelection | undefined;
      /** What it used over its turns: tokens and cost, as far as its providers report them. */
      readonly usage?: UsageTotals | undefined;
      /** For a run in a worktree: its commits, its branch, and changes it left uncommitted. */
      readonly worktree?: WorktreeReport | undefined;
    }
  | {
      readonly status: "failed";
      readonly reason: FailureReason;
      readonly message: string;
      /** For `models_exhausted`: each model's try, in order. */
      readonly attempts: ReadonlyArray<Attempt>;
      readonly error: NestError;
    }
  | {
      readonly status: "cancelled";
      /** Who cancelled it, where the cancel said. */
      readonly by: Actor | undefined;
      /** Why, where the cancel said: `superseded` for a supersede. */
      readonly reason: string | undefined;
      /** The run that replaced it, when a later dispatch with its `supersede` key did. */
      readonly supersededBy: string | undefined;
    }
  | {
      /** Its worker stopped while it ran, and it reports that rather than resume. */
      readonly status: "interrupted";
    }
);

/** A JSON Schema of an object, where a result's schema is not one of a library's. */
export interface JsonObjectSchema {
  readonly type: "object";
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- a JSON Schema has keywords of any value.
  readonly [keyword: string]: unknown;
}

/**
 * What a result's schema may be: a Standard Schema with JSON Schema (Zod, ArkType, Valibot through
 * `@valibot/to-json-schema`, Effect Schema through `Schema.toStandardSchemaV1`), or a JSON Schema.
 */
export type ResultSchema = StandardSchemaV1 | JsonObjectSchema;

/** The type of a result by its schema; `Else` where there is none. */
export type ResultOf<S, Else = string> = [S] extends [undefined]
  ? Else
  : S extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<S>
    : unknown;

/** What a result check knows besides the result. */
export interface CheckContext<D = unknown, E = unknown> extends Omit<
  Preset.CheckContext<D, E>,
  "workspace"
> {
  /** Aborted when the run is cancelled. */
  readonly signal: AbortSignal;
  /** The run's workspace: its `path`, and `exec` to run a command there. */
  readonly workspace: Tool.PlainWorkspace;
}

/**
 * Checks a result its schema accepted, in this process: `accept()` (or a corrected value), or
 * `reject(failures)`, which sends the failures to the agent to fix. On the `final` answer a
 * rejection fails the run with `no_result`.
 */
export type Check<A = unknown, D = unknown, E = unknown> = (
  value: A,
  context: CheckContext<D, E>,
) => Preset.CheckOutcome<A> | Promise<Preset.CheckOutcome<A>>;

/** A plain check as the check Nest runs: its Promise as an Effect, its context's workspace plain. */
export const effectCheck =
  (check: Check): Preset.Check<unknown, unknown> =>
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

/**
 * What a dispatch takes. `R` is the schema of the result it asks for, where it asks for one itself,
 * and `A` what the run then comes to.
 */
export interface DispatchOptions<
  I = unknown,
  E = unknown,
  R extends ResultSchema | undefined = ResultSchema | undefined,
  A = unknown,
> extends NestCore.PlainDispatchOptions<I, E> {
  /** The result the agent must answer with, instead of its preset's. */
  readonly result?: R;
  /** Checks the result, instead of the preset's check. Like `tools`, it is for the worker alone. */
  readonly check?: (
    value: A,
    context: CheckContext,
  ) => Preset.CheckOutcome<A> | Promise<Preset.CheckOutcome<A>>;
  /** Where the run works, instead of the thread's or the preset's. */
  readonly workspace?: WorkspaceChoice;
  /** How long each turn may take, in milliseconds, instead of Nest's. */
  readonly turnTimeout?: number;
  /**
   * How long a turn may go without a word from its provider, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried, instead of the preset's or Nest's; 0 never.
   */
  readonly idleTimeout?: number;
  /**
   * How long the run may wait in all, paused, in milliseconds, for a usage limit to reset,
   * instead of Nest's; 0 fails it at once, with when each model is back in its `attempts`.
   */
  readonly maxPause?: number;
  /**
   * How long the run may work, in milliseconds, from its start: past it, it is cancelled, with the
   * reason `timeout`. Time paused for a usage limit does not count. Default: as long as it takes.
   */
  readonly timeout?: number;
  /**
   * Tells the agent, once the run has worked for `after` milliseconds, what `message` says: to hand
   * in what it has. The turn goes on with it, as with a steer. Counted as `timeout` is, and shorter.
   */
  readonly wrapUp?: { readonly after: number; readonly message: string };
  /** Aborting it cancels the run: it settles `cancelled`. */
  readonly signal?: AbortSignal;
}

/** What a dispatch takes and gives: the run, once it is queued. */
export interface Dispatch {
  <A, D, I, E, const R extends ResultSchema | undefined = undefined>(
    preset: Preset.Preset<A, D, I, E>,
    options: DispatchOptions<I, E, R, ResultOf<R, A>>,
  ): Promise<Run<ResultOf<R, A>>>;
  <const R extends ResultSchema | undefined = undefined>(
    preset: string | undefined,
    options: DispatchOptions<unknown, unknown, R, ResultOf<R, unknown>>,
  ): Promise<Run<ResultOf<R, unknown>>>;
  <const R extends ResultSchema | undefined = undefined>(
    options: DispatchOptions<unknown, unknown, R, ResultOf<R>>,
  ): Promise<Run<ResultOf<R>>>;
}

/** What `nest.run` takes and gives: a dispatch, waited for. */
export interface RunToEnd {
  <A, D, I, E, const R extends ResultSchema | undefined = undefined>(
    preset: Preset.Preset<A, D, I, E>,
    options: DispatchOptions<I, E, R, ResultOf<R, A>>,
  ): Promise<Settled<ResultOf<R, A>>>;
  <const R extends ResultSchema | undefined = undefined>(
    preset: string | undefined,
    options: DispatchOptions<unknown, unknown, R, ResultOf<R, unknown>>,
  ): Promise<Settled<ResultOf<R, unknown>>>;
  <const R extends ResultSchema | undefined = undefined>(
    options: DispatchOptions<unknown, unknown, R, ResultOf<R>>,
  ): Promise<Settled<ResultOf<R>>>;
}

/** What `nest.threads.send` takes: a dispatch's options, but for which thread it is on. */
export type SendOptions<
  R extends ResultSchema | undefined = ResultSchema | undefined,
  A = unknown,
> = Omit<DispatchOptions<unknown, unknown, R, A>, "key" | "project" | "thread">;

/**
 * What came of `run.steer`, with the steer's id (`nest.steers.read`):
 *
 * - `accepted`: added to the turn in progress.
 * - `queued`: no turn took it, so it is the thread's next message, as `run`: once, whoever
 *   retries.
 * - `not_taken`: no turn took it, and it was sent with `queue: false`: nothing came of it. `reason`
 *   says why: `no_turn`, `run_ended`, `declined` (by its provider), or `not_taken` (by no worker).
 * - `uncertain`: it was handed to the provider, and whether the turn took it is not known (its
 *   worker died, or the provider did not answer). It was not sent again: look at the run, then
 *   decide.
 * - `cancelled`: the run was cancelled, or its thread deleted, before it was handed over.
 */
export type SteerOutcome =
  | { readonly outcome: "accepted"; readonly steer: string }
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Run }
  | { readonly outcome: "not_taken"; readonly steer: string; readonly reason: string }
  | { readonly outcome: "uncertain"; readonly steer: string }
  | { readonly outcome: "cancelled"; readonly steer: string };

/** What `run.steer` takes beside the message. */
export type SteerOptions = NestCore.SteerOptions;

export interface Run<A = unknown> {
  readonly id: string;
  /** The preset it runs with, or the job it is, by its name; neither where it was given none. */
  readonly preset?: string | undefined;
  readonly job?: string | undefined;
  readonly project: string;
  readonly thread: string;
  /**
   * Adds a message to the run's turn in progress, from any process: the store's worker hands it
   * to the turn, where its provider can take one (`accepted`, stored as `turn.steered`). Where no
   * turn takes it, it is the thread's next message, which runs after this run (`queued`). Waits
   * for what came of it.
   */
  steer(text: string, options?: SteerOptions): Promise<SteerOutcome>;
  /**
   * What the run came to, once it has, whichever process ran it. Aborting `signal` stops this
   * wait (it rejects with the signal's reason), not the run.
   */
  wait(options?: { readonly signal?: AbortSignal }): Promise<Settled<A>>;
  /**
   * Its events, until the one that settles it: those stored (after `after`, a `gseq`), the live
   * deltas while this process runs it, then each new one. `signal` stops the iteration.
   */
  events(options?: {
    readonly after?: number;
    readonly signal?: AbortSignal;
  }): AsyncIterableIterator<FeedEvent>;
  /** Stops the run, from any process: it settles `cancelled`. */
  cancel(options?: { readonly actor?: Actor; readonly reason?: string }): Promise<void>;
  /**
   * Ends the turn in progress where it is, from any process, and waits for the run to end: with
   * what its agent had said so far (`succeeded`; one that owes a typed result fails with
   * `no_result`). The runs it started go on, and the thread's next message goes on in the same
   * session. `false` when there was no turn to end: a run that is queued, paused, waiting for
   * its children or ended, or a job's, is left as it is.
   */
  interrupt(options?: { readonly actor?: Actor; readonly reason?: string }): Promise<boolean>;
  /** The run as the store has it now. */
  status(): Promise<RunInfo>;
  readonly requests: {
    /** Its requests waiting for an answer, in `ask` mode. */
    pending(): Promise<ReadonlyArray<RequestInfo>>;
    /**
     * Answers one, from any process: an approval with a decision (`{ outcome }`), a question with
     * answers (`{ answers }`). Throws `InvalidAnswer` for one its request does not take.
     */
    answer(
      request: string,
      answer: RequestAnswer,
      options?: { readonly actor?: Actor },
    ): Promise<void>;
  };
}

/** Which events `nest.events` gives. */
export interface EventsOptions extends NestCore.EventsFilter {
  readonly signal?: AbortSignal;
}

export interface Nest {
  /** The names of its presets and jobs. */
  readonly presets: ReadonlyArray<string>;
  /** The project a dispatch is in when it names none. */
  readonly project: string;
  /** Whether this process is the store's worker now (it runs runs), or a client of it. */
  role(): Promise<"worker" | "client">;
  /**
   * What a client over HTTP (`nest/remote`) is told of this Nest: its `id`, which the store keeps
   * and a client tells it from others by, its presets and project, its role and its last event.
   */
  environment(): Promise<EnvironmentDetails>;
  /**
   * The bearer tokens of clients of `fetch`, beside `http.token`: one for each client, so that one
   * can be revoked and the others go on. The store keeps their hashes alone.
   */
  readonly tokens: {
    /**
     * Makes one: `token` is given this once. `label` says whose it is; `access` what it lets its
     * holder do (`ingest`, `read`, `use`, or `full`, the default); and `machines` which other
     * machines it reaches through this Nest, by name, or `"all"` (default: none).
     */
    create(options: TokenOptions): Promise<CreatedToken>;
    /** Those not revoked, oldest first, without the tokens. */
    list(): Promise<ReadonlyArray<TokenInfo>>;
    /**
     * Revokes one by its id: its next request is refused, and its event feeds end within seconds.
     * Whether there was one.
     */
    revoke(id: string): Promise<boolean>;
    /** Whose token it is, for your own routes; `undefined` for one revoked or never made. */
    verify(token: string): Promise<TokenInfo | undefined>;
    /**
     * Who makes a request, for your own routes beside Nest's: what it may do (`access`), and whose
     * token it has. `undefined` for one to refuse. It takes what Nest's routes take: `http.token`,
     * a client's, and a request another Nest passed on for a client of its own; not a
     * token that may only send telemetry (`ingest`). It does not hold the request to `access`:
     * your route does.
     */
    caller(request: Request): Promise<Caller | undefined>;
  };
  /**
   * The other machines this Nest reaches, each with a Nest of its own, so that a phone or a laptop
   * need reach this one alone, and hold no token but this one's. How each is reached is in the
   * store, and never a secret.
   */
  readonly machines: {
    /** The ways there are to reach one, with what each asks for. */
    kinds(): ReadonlyArray<MachineKindInfo>;
    /** Those kept, by name. */
    list(): Promise<ReadonlyArray<Machine>>;
    /** One by its name or id. */
    read(machine: string): Promise<Machine | undefined>;
    /**
     * Reaches a machine, and keeps it under a name once its Nest has answered. Throws a
     * `NestError` (`MachineError`) that says why not.
     */
    add(name: string, input: MachineInput, options?: MachineAddOptions): Promise<Machine>;
    /** Forgets one. What runs there goes on. */
    remove(machine: string): Promise<void>;
    /** Asks one now whether it is there: `ready`, or why not. */
    status(machine: string): Promise<MachineStatus>;
    /**
     * Brings the server there to the version this one ships, where its kind can (`ssh`). With runs
     * at work there it is refused, unless `force`.
     */
    update(
      machine: string,
      options?: MachineAddOptions & { readonly force?: boolean },
    ): Promise<void>;
    /** Its Nest, with the calls of this one. A way there that drops is opened anew under it. */
    connect(machine: string): Promise<RemoteNest>;
  };
  /**
   * Sends a message, and an agent works on it: on a thread (by `thread` or `key`) or a new one, with
   * the options given, over a preset's where one is given. Returns the queued run at once. Throws a
   * `NestError` when it cannot run as asked: an unknown preset or thread, a key and a thread both,
   * invalid creation data, a model of no provider.
   */
  readonly dispatch: Dispatch;
  /** `dispatch`, waited for: what the run came to. */
  readonly run: RunToEnd;
  /**
   * What its providers are and can run, without a model turn, for a model picker: each with
   * whether it is installed and signed in (and why not), its version, its models with their
   * settings, allowed values and defaults, its default model, and the access it holds. A provider
   * is asked the first time, and again after five minutes or with `refresh`. Never throws.
   */
  catalog(options?: { readonly refresh?: boolean }): Promise<ReadonlyArray<CatalogEntry>>;
  /**
   * The model a dispatch runs on when neither it, its preset nor `createNest({ model })` names
   * one. The store keeps it: with `sqlite(file)` it is there the next time, and in every process
   * on the file.
   */
  readonly defaultModel: {
    /** The one saved; `undefined` when none is. */
    get(): Promise<ModelSelection | undefined>;
    /**
     * Saves one, as `catalog()` lists them, and returns it by its id there. Throws a `NestError`
     * for a provider, a model or a setting the catalog does not have.
     */
    set(model: ModelSelection): Promise<ModelSelection>;
    /** Forgets it. */
    clear(): Promise<void>;
  };
  /**
   * Lists of models saved by a name of yours (`router`, `reviewer`), each tried in order. Whatever
   * takes a `model` takes such a list, as `{ list: name }`, read as the run is dispatched. A name no one has saved says
   * nothing: the next that would be asked is. `default` is what a dispatch that names no model runs
   * on; `defaultModel` is its first.
   */
  readonly models: {
    /** Every saved list, by its name. */
    list(): Promise<Readonly<Record<string, ReadonlyArray<ModelSelection>>>>;
    get(name: string): Promise<ReadonlyArray<ModelSelection> | undefined>;
    /**
     * Saves a list and returns it by the catalog's ids. Throws a `NestError` for a provider, model
     * or setting the catalog does not have. A model that goes later is passed over while another
     * is left.
     */
    set(
      name: string,
      models: ReadonlyArray<ModelSelection>,
    ): Promise<ReadonlyArray<ModelSelection>>;
    remove(name: string): Promise<void>;
    /** The models a person marked, without settings, for a picker to put first. */
    favorites(): Promise<ReadonlyArray<ModelSelection>>;
    setFavorites(models: ReadonlyArray<ModelSelection>): Promise<ReadonlyArray<ModelSelection>>;
  };
  /**
   * What is passed over after a usage limit: a model, or, for a limit of the whole account, every
   * model of its provider. A run whose every model waits is paused until the first is ready.
   */
  readonly cooldowns: {
    list(): Promise<ReadonlyArray<CooldownInfo>>;
    /**
     * Tries a model again now, every one of a provider (with no `model`), or all of them, and has
     * the runs that waited for them go on. Returns how many cooldowns it ended.
     */
    clear(target?: Cooldowns.Target): Promise<number>;
  };
  readonly usage: {
    /**
     * How much of its plan each provider has used, as read in the last minute, or now with
     * `refresh`. One that cannot say says why; it never throws.
     */
    limits(options?: { readonly refresh?: boolean }): Promise<ReadonlyArray<LimitsInfo>>;
    /** What the runs used, summed by model, provider, preset, project, thread or day. */
    totals(options?: UsageOptions): Promise<UsageSummary>;
    /** What models cost, where you said: it goes before what their provider tells. */
    prices(): Promise<ReadonlyArray<PricedModel & ModelPrice>>;
    setPrice(model: PricedModel, price: ModelPrice): Promise<void>;
    clearPrice(model: PricedModel): Promise<void>;
  };
  /**
   * Which of the things a settings page shows changed, as they do: the saved lists, the providers,
   * the cooldowns and the prices by any process on the store, the catalog and the plans' limits by this one. It
   * says what to read again. It does not end by itself.
   */
  changes(options?: { readonly signal?: AbortSignal }): AsyncIterableIterator<SettingsChange>;
  /**
   * The harnesses, changed while Nest runs. A run in progress finishes on the harnesses it
   * started with; one that was replaced or removed stops when the last run and session on it have
   * ended. This process's alone: the runs run on the worker's. `providers` has those a person sets
   * up, which the store keeps for every process.
   */
  readonly harnesses: {
    /** Their names, in order: those given, then the built-in ones. */
    names(): Promise<ReadonlyArray<string>>;
    /**
     * Adds a harness, after the others given, or replaces the one of its name, which keeps its
     * place. Every call is a replacement, with the same definition too: the next run starts the
     * new one. A replaced harness is discovered again. Throws `InvalidOptions` for a bad name.
     */
    set(name: string, definition: HarnessDefinition): Promise<void>;
    /**
     * Removes a harness, as `false` in the options leaves out a built-in one. A run that names it
     * and has not started goes to its next model, or fails (`models_exhausted`, with an attempt
     * of kind `unknown_provider`). Throws `UnknownProvider` for a name Nest does not have.
     */
    remove(name: string): Promise<void>;
  };
  /**
   * Signing the providers in and out, by name. The provider's own program does it and keeps the
   * credentials: Nest passes a code or a key on, and stores and logs none. One sign-in at a time
   * for each provider. Once it has ended, and after a sign-out, the next run starts the provider
   * anew and the catalog asks it again; a run in progress finishes as it was signed in. This
   * process's alone, as `harnesses` is.
   *
   * Each throws `UnknownProvider` for a name Nest does not have, and `AuthError`, whose `reason`
   * says why and whose message is fit for the person, where it cannot be done.
   */
  readonly auth: {
    /**
     * Where its sign-in is, its methods (none where Nest cannot sign it in), and whether it can be
     * signed out. `catalog()` says whether it is signed in. It has the page and code of a sign-in
     * under way: show it only to who may sign the provider in.
     */
    state(provider: string): Promise<AuthState>;
    /** The state now, then each new one, until the provider is removed or `signal` stops it. */
    watch(
      provider: string,
      options?: { readonly signal?: AbortSignal },
    ): AsyncIterableIterator<AuthState>;
    /**
     * Starts a sign-in and gives its state at once (`starting`): `watch` or `state` says what the
     * person is to do, and how it ended. It is given up after 10 minutes.
     */
    signIn(provider: string, options?: SignInOptions): Promise<AuthState>;
    /** Answers what the sign-in asks (`state.interaction`). */
    respond(provider: string, answer: AuthAnswer): Promise<AuthState>;
    /** Stops the sign-in under way, if there is one; with `flow`, only that one. */
    cancel(provider: string, options?: { readonly flow?: string }): Promise<AuthState>;
    /** Signs it out on this machine, for every program that shares its sign-in. */
    signOut(provider: string): Promise<AuthState>;
  };
  /**
   * The harnesses as a person sets them up, kept in the store: more of a kind, how each runs, which
   * are off, their order, and what of their models a picker shows. Every process on the store has
   * them by its next dispatch or run. What `harnesses` gives in code stays beneath: what is set
   * here goes over it. Each throws a `NestError` (`ProviderError`), whose message is fit for the
   * person.
   */
  readonly providers: {
    /** The kinds there may be more of, with the settings each takes: `claude`, `codex`, ... */
    kinds(): ReadonlyArray<ProviderKind>;
    /** Every one, in order, those switched off too. */
    list(): Promise<ReadonlyArray<ProviderInfo>>;
    /** Adds one, by the name models will use: `add("claude-work", { kind: "claude", home })`. */
    add(id: string, settings: NewProvider): Promise<ProviderInfo>;
    /** Changes the settings given. A run in progress finishes as it started. */
    update(id: string, changes: ProviderChanges): Promise<ProviderInfo>;
    /** Removes one that was added; any other is as your code gave it again. */
    remove(id: string): Promise<void>;
    enable(id: string): Promise<ProviderInfo>;
    /** Switches one off: nothing runs on it, and the catalog leaves it out. */
    disable(id: string): Promise<ProviderInfo>;
    /** Their order: what lists them has it, and a dispatch with no model looks in it. */
    reorder(ids: ReadonlyArray<string>): Promise<void>;
    /**
     * Starts one anew, with its secrets read again, and asks it what it is: its catalog entry, or
     * `undefined` for one that is off or cannot be made (its `problem` says why).
     */
    check(id: string): Promise<CatalogEntry | undefined>;
    /**
     * Installs a provider's program where it is not there, as its maker says to, and otherwise
     * brings it to its newest version, by what installed it (npm, pnpm, Homebrew, its own
     * `update`). It may take minutes.
     */
    install(id: string): Promise<ProviderInfo>;
    /** The agents there are to add: by default the official registry of those that speak ACP. */
    registry(): Promise<ReadonlyArray<ListedAgent>>;
    /** Adds one of them, by its id there, at the version there; `install` brings it to a newer. */
    addFromRegistry(agent: string): Promise<ProviderInfo>;
    /**
     * What a settings page of providers shows, whole: each with how it is, its account, its plan's
     * limits, its models and its sign-in, and the lists of models. `changes()` says when to read it
     * again. It has whose accounts they are, and the page of a sign-in under way: show it only to
     * who may set the providers up.
     */
    page(): Promise<ProvidersPage>;
    /** Makes a change such a page asks for, and returns the page as it then is. */
    save(change: ProvidersPageChange): Promise<ProvidersPage>;
  };
  readonly runs: {
    /**
     * A run to wait for, follow, steer and cancel, by its id, whichever process dispatched it;
     * `undefined` when there is none.
     */
    handle(id: string): Promise<Run | undefined>;
    /** A run as the store has it now; `undefined` when there is none. */
    read(id: string): Promise<RunInfo | undefined>;
    /** A run's stored events, oldest first: after `after` (a `seq`), at most `limit`. */
    events(
      id: string,
      options?: { readonly after?: number; readonly limit?: number },
    ): Promise<ReadonlyArray<StoredEvent>>;
    /** A run's events as they come, until the one that settles it (`run.events()`). */
    follow(
      id: string,
      options?: { readonly after?: number; readonly signal?: AbortSignal },
    ): AsyncIterableIterator<FeedEvent>;
    /** Runs, newest first: with `parentRun`, a run's children; with `rootRun`, its whole tree. */
    list(options?: NestCore.RunsListOptions): Promise<ReadonlyArray<RunInfo>>;
    /** The runs a run started (with the delegation toolkit, or a job), oldest first. */
    children(id: string): Promise<ReadonlyArray<RunInfo>>;
    /**
     * What a run changed in its files: from the checkpoint before it to the one after it. Where
     * none were kept, from the commit its worktree was at, to the one the thread's next run found,
     * or to now; and in no worktree, what is not committed now.
     */
    diff(id: string, options?: DiffOptions): Promise<DiffResult>;
  };
  /**
   * Says that something happened outside Nest (a pull request was merged, a deploy ended): the
   * jobs of the project that wait for a signal of this name (`job.wait`) go on, and the follows
   * that wait for it hear it. Any process may send one.
   */
  signal(name: string, options?: SignalOptions): Promise<SignalInfo>;
  /** "When this is over, tell that thread": once, by a message of its own. */
  readonly follows: {
    /** Waits for runs to end, threads to go quiet and signals to come, and tells a thread. */
    create(options: FollowOptions): Promise<FollowInfo>;
    /** The follows, oldest first; one that ended is kept a week. */
    list(options?: {
      readonly project?: string;
      /** The thread it tells. */
      readonly thread?: string;
      readonly states?: ReadonlyArray<FollowInfo["state"]>;
    }): Promise<ReadonlyArray<FollowInfo>>;
    /** A follow by its id; `undefined` when there is none. */
    read(id: string): Promise<FollowInfo | undefined>;
    /** Ends one that has not told its thread: it tells nobody. */
    cancel(id: string, options?: { readonly reason?: string }): Promise<FollowInfo>;
  };
  /**
   * Messages dispatched at a time (`at`), every so long (`every`) or by a cron expression
   * (`cron`), by the store's worker, whichever process made them.
   */
  readonly schedules: {
    create(options: ScheduleOptions): Promise<ScheduleInfo>;
    /** The schedules, oldest first. */
    list(options?: Schedules.ListOptions): Promise<ReadonlyArray<ScheduleInfo>>;
    /** A schedule by its id; `undefined` when there is none. */
    read(id: string): Promise<ScheduleInfo | undefined>;
    /** `raiseAccess: false` refuses one whose runs would do more than the preset's own access. */
    update(
      id: string,
      changes: ScheduleChanges,
      options?: { readonly raiseAccess?: boolean },
    ): Promise<ScheduleInfo>;
    /** Stops it until it is resumed, with what it had waiting; a run under way goes on. */
    pause(id: string): Promise<ScheduleInfo>;
    /** Starts one that stopped again, whatever stopped it. */
    resume(id: string): Promise<ScheduleInfo>;
    /** Runs it once now, beside its own times: the execution, which the worker starts. */
    trigger(id: string, options?: { readonly actor?: Actor }): Promise<ScheduleExecutionInfo>;
    /** Its executions, the latest first: 50 of them, or `limit`. */
    history(
      id: string,
      options?: { readonly limit?: number },
    ): Promise<ReadonlyArray<ScheduleExecutionInfo>>;
    /** Deletes it and its history. */
    remove(id: string): Promise<void>;
  };
  readonly threads: {
    /**
     * Sends a thread its next message: a dispatch on it. With no option it goes on as it last did;
     * one given is this run's, and those after it. Its preset, where it has one, may owe a result:
     * `output` is typed where `result` says of what.
     */
    send<const R extends ResultSchema | undefined = undefined>(
      id: string,
      options: SendOptions<R, ResultOf<R, unknown>>,
    ): Promise<Run<ResultOf<R, unknown>>>;
    /** The threads, most recently changed first; archived ones only with `archived: true`. */
    list(options?: NestCore.ThreadsListOptions): Promise<ReadonlyArray<ThreadInfo>>;
    /** A thread with its runs and its transcript, or `undefined`. */
    read(id: string): Promise<ThreadDetail | undefined>;
    /**
     * A thread as a chat shows it: each run with its message, what its agent said, its tools,
     * plans, requests and subagents, without the runs rolled back. With `limit`, the newest runs;
     * `nextCursor` as `beforeRun` gives the ones before.
     */
    timeline(id: string, options?: TimelineOptions): Promise<ThreadTimeline>;
    /**
     * Makes a thread that goes on as this one was after a run (`fromRun`, by default the last that
     * ended), with the same data and workspace. Its first run goes on in the provider's own
     * copy of the session, where there is one, and is told what was said where there is none.
     */
    fork(id: string, options?: ForkOptions): Promise<ThreadInfo>;
    /**
     * Has the provider make the context of the thread's session smaller, between its runs, and
     * gives what it says of it: `{}` when there is no session to compact. Throws
     * `UnsupportedCapability` where its provider cannot.
     */
    compact(id: string, options?: CompactOptions): Promise<CompactionResult>;
    /**
     * Takes the thread back to where it was after a run (`toRun`) or at a `checkpoint`; with
     * neither, before its last run. The runs since stay in the store, and are no longer part of
     * the conversation; the files of its workspace go back too, where a checkpoint was kept.
     * Refuses while a run has not ended, and to overwrite files no checkpoint has, unless `force`.
     */
    rollback(id: string, options?: RollbackOptions): Promise<RolledBack>;
    /**
     * What the thread changed in its files since it began, by its first checkpoint or the commit
     * its worktree began at; with neither, what is not committed now.
     */
    diff(id: string, options?: DiffOptions): Promise<DiffResult>;
    /** Gives it another title. */
    rename(id: string, title: string, options?: { readonly actor?: Actor }): Promise<void>;
    archive(id: string, options?: { readonly actor?: Actor }): Promise<void>;
    unarchive(id: string, options?: { readonly actor?: Actor }): Promise<void>;
    /**
     * Deletes a thread: its key is free again, and its worktree goes when no other thread works
     * in it; its events stay. Refuses while it has runs that have not ended, and a worktree with
     * uncommitted work, unless `force`.
     */
    remove(
      id: string,
      options?: { readonly force?: boolean; readonly actor?: Actor },
    ): Promise<void>;
  };
  readonly steers: {
    /**
     * A steer (`run.steer`), or `undefined`: `pending` or `delivering` until it has settled,
     * then its outcome (`failed` when it could not be queued).
     */
    read(id: string): Promise<SteerInfo | undefined>;
    /** The steers of a run, a thread or a project, oldest first. */
    list(filter?: {
      readonly project?: string;
      readonly thread?: string;
      readonly run?: string;
    }): Promise<ReadonlyArray<SteerInfo>>;
  };
  readonly requests: {
    /** The requests waiting for an answer, oldest first. */
    list(filter?: {
      readonly project?: string;
      readonly thread?: string;
      readonly run?: string;
    }): Promise<ReadonlyArray<RequestInfo>>;
    /** Answers one, from any process, as `run.requests.answer` does. */
    answer(
      request: string,
      answer: RequestAnswer,
      options?: { readonly actor?: Actor },
    ): Promise<void>;
  };
  /**
   * The bytes messages carry (an image, a PDF, a log): kept here under an id, which a dispatch's
   * or a steer's `attachments` then name (`{ id }`). A provider that takes attachments is given
   * the bytes.
   */
  readonly attachments: {
    /** Keeps a copy of the bytes under a new id. */
    put(input: AttachmentInput): Promise<AttachmentMeta>;
    /** One with its bytes; `undefined` when there is none. */
    get(id: string): Promise<AttachmentData | undefined>;
    /** What is known of one, without its bytes; `undefined` when there is none. */
    meta(id: string): Promise<AttachmentMeta | undefined>;
    /** Every one, oldest first. */
    list(): Promise<ReadonlyArray<AttachmentMeta>>;
    /** Whether there was one to remove. */
    remove(id: string): Promise<boolean>;
  };
  /**
   * Every event that matches, in order, then each new one as any process stores it, with the
   * live deltas of the runs this process works. It does not end: `signal` stops it.
   */
  events(options?: EventsOptions): AsyncIterableIterator<FeedEvent>;
  /**
   * The `gseq` of the last event the store has now (0 for none): `events({ after })` from it
   * gives only what comes next.
   */
  eventsHead(): Promise<number>;
  /**
   * The stored events that match, as the store has them now, in order: after `after` (a `gseq`),
   * at most `limit` (default 100, at most 1000). Give the last `gseq` to page on.
   */
  readEvents(
    options?: Omit<EventsOptions, "after" | "live" | "signal"> & {
      readonly after?: number;
      readonly limit?: number;
    },
  ): Promise<ReadonlyArray<StoredEvent>>;
  /** A thread's events (its own and its runs') or a run's, oldest first. */
  export(
    target: { readonly thread: string } | { readonly run: string },
  ): Promise<ReadonlyArray<StoredEvent>>;
  readonly workspaces: {
    /** The worktrees Nest made and has not removed. */
    list(filter?: {
      readonly project?: string;
      readonly thread?: string;
    }): Promise<ReadonlyArray<WorkspaceInfo>>;
    /** Removes a worktree for good: refuses while it is in use, or to lose work, unless `force`. */
    remove(id: string, options?: { readonly force?: boolean }): Promise<void>;
    /**
     * Gives the disk space of worktrees no one needs back, by `rules` (default: `worktrees.cleanup` of
     * `createNest`). Never one in use, nor one with work that would be lost; its thread's next run
     * has it made again.
     */
    clean(rules?: CleanupRules): Promise<CleanedWorkspaces>;
    /** What changed in a worktree: by default, what is not committed. */
    diff(id: string, options?: DiffOptions): Promise<DiffResult>;
  };
  /**
   * The usage of the plan a provider is signed in with, by its name: each window's
   * share used (0 to 100) and when it resets, read now without a model turn. A provider that
   * cannot tell resolves `{ available: false, reason, message }`; a name Nest does not have
   * throws `UnknownProvider`. Each call asks the provider again.
   */
  planUsage(provider: string): Promise<PlanUsage>;
  /**
   * Nest's own HTTP routes as a Web handler, behind the `http` option's token, hosts and
   * origins, to mount in any server. The HTTP guide (`docs/integrations/http.md`) lists them.
   */
  fetch(request: Request): Promise<Response>;
  /**
   * Stops Nest: its sessions, tools and harness processes, and its worker lease, so that another
   * process takes over. Runs it was running stay in the store, for the next worker to recover.
   */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface NestOptions extends Omit<
  NestCore.Options,
  | "turnTimeout"
  | "idleTimeout"
  | "openTimeout"
  | "maxPause"
  | "lease"
  | "providers"
  | "sessionIdleTimeout"
  | "attachments"
  | "secrets"
  | "worktrees"
> {
  /** The options every worktree has by default, and which of them give their disk space back. */
  readonly worktrees?: WorktreesOptions;
  /**
   * The providers, by the name a model selection has as its `provider`. `nest` has Claude Code
   * (`claude`), Codex (`codex`), Antigravity (`antigravity`) and Pi (`pi`) without them being
   * listed: give one here to add another (`acp({ ... })`), to change a built-in one's settings
   * (`claude: claude({ env })`), or `false` to leave one out. The ones given come first in the order
   * a dispatch with no model looks for an available one in. `nest.harnesses` changes them while Nest
   * runs.
   */
  readonly providers?: Readonly<Record<string, HarnessDefinition | false>>;
  /**
   * Where your app keeps the secrets of its providers (`nest.providers`). Without it, one may be a
   * variable of Nest's own environment (`{ secret: "env:NAME" }`).
   */
  readonly secrets?: Secrets;
  /**
   * More ways to reach other machines (`nest.machines`), by name, beside `url`. `nest` has `ssh`:
   * give your own `ssh({ server })` to have it install your app's server.
   */
  readonly machineKinds?: Readonly<Record<string, MachineKind>>;
  /** How long one turn may take, in milliseconds. Default 30 minutes. */
  readonly turnTimeout?: number;
  /**
   * How long a turn may go without a word from its provider, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried. Waiting for an approval or inside one of Nest's
   * tools does not count. Default 10 minutes; 0 never.
   */
  readonly idleTimeout?: number;
  /**
   * How long a provider may take to open a session, in milliseconds, before the attempt fails
   * (`timeout`) and the next model is tried. Default 90 seconds; 0 as long as it takes.
   */
  readonly openTimeout?: number;
  /**
   * How long a run may wait in all, paused, in milliseconds, for a usage limit to reset when
   * every model of its list is cooling. Default 6 hours; 0 never waits.
   */
  readonly maxPause?: number;
  /** How long the worker's lease lasts unless renewed, in milliseconds. Default 30 seconds. */
  readonly lease?: number;
  /**
   * How long a provider's session that no run uses stays open, in milliseconds, its process with
   * it: the thread's next run opens it again. Default 5 minutes; 0 keeps each until Nest stops.
   */
  readonly sessionIdleTimeout?: number;
  /**
   * Where `nest.attachments` keeps its files: a directory, from `cwd` when relative and outside any
   * workspace an agent may write to, or a storage of your own, such as a bucket. Default: where
   * `storage` says, which is beside a SQLite store's file (`nest.db-attachments`), and in memory
   * for one in memory.
   */
  readonly attachments?: AttachmentStorage | string;
  /**
   * Who may call `fetch`, Nest's HTTP routes. Every request needs `Authorization: Bearer
   * <token>`: this one, or one made with `nest.tokens`. Any other is refused (`401`). `false`
   * for a host whose own server authenticates each request before it reaches Nest.
   */
  readonly http?: HttpOptions;
}

/**
 * Who may call Nest's HTTP routes, and what they may ask. A request with a browser's `Origin`
 * is refused unless the origin is allowed; one whose `Host` is not a loopback name or allowed
 * is refused; a body that is not `application/json` is refused (`415`).
 */
export interface HttpOptions extends Http.PlainOptions {
  /**
   * Your own bearer token. A request must carry it, or one made with `nest.tokens`; `false` for
   * neither (your server checks).
   */
  readonly token?: string | false;
}

/** The plain HTTP options as the core takes them. */
export const httpOptionsOf = (options: HttpOptions = {}): Http.Options => ({
  token:
    options.token === undefined || options.token === false
      ? options.token
      : Redacted.make(options.token),
  allowedHosts: options.allowedHosts,
  allowedOrigins: options.allowedOrigins,
  raiseAccess: options.raiseAccess,
  manage: options.manage,
  sseHeartbeatMillis: options.sseHeartbeatMillis,
});

// --- the runtime behind a plain Nest ---------------------------------------------------------------

type Provided = NestCore.Nest | NodeServices.NodeServices;

interface Internals {
  readonly runtime: ManagedRuntime.ManagedRuntime<Provided, unknown>;
  readonly context: Context.Context<Provided>;
  /** A Web handler for routes that need the Nest, disposed with it. */
  readonly handler: (
    routes: Layer.Layer<
      never,
      unknown,
      HttpRouter.HttpRouter | HttpRouter.Request<"Requires", Provided>
    >,
  ) => (request: Request) => Promise<Response>;
}

const internalsByNest = new WeakMap<Nest, Internals>();

/** The runtime of a plain Nest, for the subpaths that offer both shapes (`nest/mcp`). */
export const internalsOf = (nest: Nest): Internals => {
  const internals = internalsByNest.get(nest);
  if (internals === undefined) {
    throw new TypeError("Not a Nest made by createNest.");
  }
  return internals;
};

/** Runs an Effect on a plain Nest's runtime, beneath the span the host calls it in. */
export const runOn = <A, E>(nest: Nest, effect: Effect.Effect<A, E, Provided>): Promise<A> => {
  const { context, runtime } = internalsOf(nest);
  const span = Context.get(context, Active)();
  return runtime
    .runPromiseExit(span === undefined ? effect : Effect.withParentSpan(effect, span))
    .then(settle);
};

/**
 * A request that says which span of the host it is answered in. A host whose server is traced has
 * one for the request, and Nest's belongs beneath it, not beside it under the caller's.
 */
const inSpan = (request: Request, span: Tracer.AnySpan | undefined): Request => {
  if (span === undefined) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("traceparent", `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`);
  return new Request(request, { headers });
};

// --- jobs --------------------------------------------------------------------------------------

/** What a step's work is given. */
export interface StepContext {
  /** Aborted when the run is cancelled, or its process stops. */
  readonly signal: AbortSignal;
  /** Which time the step is begun, from 1: a later one follows a process that stopped in it. */
  readonly attempt: number;
  /** Says how far it is, in its own words, to who watches the run now. It is not kept. */
  readonly progress: (message: string) => void;
}

/**
 * What a job starts a run with: a dispatch's options, but for those that are the job's, and for
 * code, which another process that takes the job up would not have. A preset has that.
 */
export type JobDelegateOptions<
  I = unknown,
  E = unknown,
  R extends ResultSchema | undefined = ResultSchema | undefined,
> = Omit<
  DispatchOptions<I, E, R>,
  "actor" | "budget" | "check" | "idempotency" | "idempotencyKey" | "signal" | "supersede" | "tools"
>;

/** What a run a job started came to: its `output`, `text`, `run`, `thread` and `worktree`. */
export type JobDelegated<A = unknown> = Job.Delegated<A>;

/** What a job asks a person: one request, with its questions answered together. */
export interface JobAsk {
  readonly title?: string;
  /** Each with an `id` of its own, by which its answer is given. */
  readonly questions: ReadonlyArray<QuestionItem>;
  /** How long to wait for an answer, in milliseconds. Default: as long as it takes. */
  readonly timeout?: number;
}

/** What came of a job's question: `answered`, `declined` or `timed_out`. */
export type JobAnswer = Job.Answer;

/** What `job.wait` waits for. */
export interface JobWait {
  /** The signal's name, as `nest.signal` is given it. */
  readonly signal: string;
  /** How long to wait for it, in milliseconds. Default: as long as it takes. */
  readonly timeout?: number;
}

/** What came of `job.wait`: the signal's payload, or that none came in time. */
export type JobReceived = Job.Received;

export type StepOptions = Job.StepOptions;

/**
 * What a job's code is given. Each step has a name, its own in the job, by which what it came to
 * is found when the code is started again from its top: a step in a loop has its index in it. One
 * that fails rejects with a `NestError` (`tag` `JobError`; `reason` `interrupted` for one that was
 * cut off).
 */
export interface JobContext<D = unknown, E = unknown> extends Job.JobFacts<D, E> {
  /**
   * Does something once, and keeps what it gave, which is JSON. Everything with an effect outside
   * the job belongs in one. `onInterrupted: "report"` is for work that must not be done twice:
   * where its process stopped in the middle of it, it fails instead of being done again.
   */
  readonly step: <A>(
    name: string,
    work: (step: StepContext) => A | Promise<A>,
    options?: StepOptions,
  ) => Promise<A>;
  /**
   * Hands work to a run of its own, a child of this one, and waits for what it comes to: with a
   * preset, another job, or neither. One that does not succeed fails the step.
   */
  readonly delegate: {
    <A, D2, I, E2, const R extends ResultSchema | undefined = undefined>(
      name: string,
      preset: Preset.Preset<A, D2, I, E2>,
      options: JobDelegateOptions<I, E2, R>,
    ): Promise<JobDelegated<ResultOf<R, A>>>;
    <const R extends ResultSchema | undefined = undefined>(
      name: string,
      preset: string,
      options: JobDelegateOptions<unknown, unknown, R>,
    ): Promise<JobDelegated<ResultOf<R, unknown>>>;
    <const R extends ResultSchema | undefined = undefined>(
      name: string,
      options: JobDelegateOptions<unknown, unknown, R>,
    ): Promise<JobDelegated<ResultOf<R>>>;
  };
  /**
   * Asks a person, and waits for the answer: a request of kind `question`, answered as any is
   * (`nest.requests`). Its payload has the step's name as its `id`.
   */
  readonly ask: (name: string, ask: JobAsk) => Promise<JobAnswer>;
  /** Waits so many milliseconds from now, or until a time. */
  readonly sleep: (name: string, until: number | Date) => Promise<void>;
  /**
   * Waits for a signal of the run's project (`nest.signal`): the first of its name sent since the
   * run was dispatched, or since the last one the job took.
   */
  readonly wait: (name: string, wait: JobWait) => Promise<JobReceived>;
}

const isJobError = Schema.is(Errors.JobError);

/** A plain job's code as the code Nest runs. */
export const jobBody =
  // oxlint-disable-next-line quality/no-unknown-returns -- the host's own code: what it gives is found to be JSON, or not, once it ended.
  (run: (job: JobContext) => unknown): Job.Body =>
    (job) =>
      Effect.flatMap(Effect.context<never>(), (context) =>
        Effect.tryPromise({
          try: async (letGo) => {
            // Once the run waits, or is stopped, the code is let go of where it is: what it awaits
            // never comes, so nothing after it, a `catch` neither, is run.
            const promised = <A>(effect: Effect.Effect<A, unknown>): Promise<A> =>
              new Promise((resolve, reject) => {
                void Effect.runPromiseExitWith(context)(effect, { signal: letGo }).then((exit) => {
                  if (letGo.aborted) {
                    return;
                  }
                  if (Exit.isSuccess(exit)) {
                    resolve(exit.value);
                  } else {
                    reject(errorOf(exit.cause));
                  }
                });
              });
            const { step, delegate, ask, sleep, wait, ...rest } = job;
            return run({
              ...rest,
              step: (name, work, options) =>
                promised(
                  step(
                    name,
                    ({ attempt, progress }) =>
                      Effect.tryPromise({
                        try: async (signal) =>
                          work({
                            signal,
                            attempt,
                            progress: (message) => void promised(progress(message)),
                          }),
                        catch: (error) => error,
                      }),
                    options,
                  ),
                ),
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads, as the job's own is.
              delegate: ((
                name: string,
                first: Preset.Any | string | JobDelegateOptions,
                second?: JobDelegateOptions,
              ) => {
                const [preset, asked] = argumentsOf<JobDelegateOptions>(first, second);
                return promised(
                  preset === undefined || typeof preset === "string"
                    ? preset === undefined
                      ? delegate(name, asked)
                      : delegate(name, preset, asked)
                    : delegate(name, preset, asked),
                );
              }) as JobContext["delegate"],
              ask: (name, asked) => promised(ask(name, asked)),
              sleep: (name, until) => promised(sleep(name, until)),
              wait: (name, asked) => promised(wait(name, asked)),
            });
          },
          // A step's failure the code did not catch is the run's.
          catch: (error) =>
            error instanceof NestError && isJobError(error.cause) ? error.cause : error,
        }),
      );

// --- runs --------------------------------------------------------------------------------------

const isRunCancelled = Schema.is(Errors.RunCancelled);
const isRunInterrupted = Schema.is(Errors.RunInterrupted);

const whoseOf = (run: { readonly id: string; readonly thread: string }) => ({
  run: run.id,
  thread: run.thread,
});

/** What a run came to, from its `await`: never fails. */
const settledOf = <A>(run: NestCore.Run<A>): Effect.Effect<Settled<A>> =>
  Effect.gen(function* () {
    const whose = whoseOf(run);
    const exit = yield* Effect.exit(run.await);
    if (Exit.isSuccess(exit)) {
      return { status: "succeeded", ...exit.value } as const;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return { ...whose, status: "interrupted" } as const;
    }
    const error = thrownBy(exit.cause);
    if (isRunCancelled(error)) {
      return {
        ...whose,
        status: "cancelled",
        by: error.by,
        reason: error.reason,
        supersededBy: error.supersededBy,
      } as const;
    }
    if (isRunInterrupted(error)) {
      return { ...whose, status: "interrupted" } as const;
    }
    return {
      ...whose,
      status: "failed",
      reason: REASONS[tagOf(error) ?? ""] ?? "harness",
      message: error instanceof Error ? error.message : String(error),
      attempts: attemptsOf(error),
      error: toNestError(error),
    } as const;
  });

/** A plain run over an Effect run. */
const plainRun = <A>(nest: Nest, run: NestCore.Run<A>): Run<A> => {
  const internals = internalsOf(nest);
  let settled: Promise<Settled<A>> | undefined;
  const settledPromise = () =>
    (settled ??= internals.runtime
      .runPromiseExit(settledOf(run))
      .then((exit) =>
        Exit.isSuccess(exit) ? exit.value : ({ ...whoseOf(run), status: "interrupted" } as const),
      ));

  return {
    id: run.id,
    ...(run.preset === undefined ? {} : { preset: run.preset }),
    ...(run.job === undefined ? {} : { job: run.job }),
    project: run.project,
    thread: run.thread,
    wait: (options = {}) => abortable(settledPromise(), options.signal),
    events: (options = {}) => {
      const { signal, ...rest } = options;
      return iterate(internals.context, run.events(rest), signal);
    },
    steer: async (text, options = {}) => {
      const outcome = await runOn(nest, run.steer(text, options));
      return outcome.outcome === "queued"
        ? { ...outcome, run: plainRun(nest, outcome.run) }
        : outcome;
    },
    cancel: (options = {}) => runOn(nest, run.cancel(options)),
    interrupt: (options = {}) => runOn(nest, run.interrupt(options)),
    status: () => runOn(nest, run.status),
    requests: {
      pending: () => runOn(nest, run.requests.pending),
      answer: (request, answer, options = {}) =>
        runOn(nest, run.requests.answer(request, answer, options)),
    },
  };
};

// --- createNest --------------------------------------------------------------------------------

/**
 * Starts Nest on the values it is given and returns it once its providers are known and it knows
 * whether it is the store's worker. Throws a `NestError` when the options are not valid, or
 * (`role: "worker"`) when another process is the worker. `close()` stops it.
 */
export const createNest = async (options: NestOptions = {}): Promise<Nest> => {
  const { http, ...given } = options;
  const layer = NestCore.layer(given).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const built = await runtime.runPromiseExit(Effect.context<Provided>());
  if (Exit.isFailure(built)) {
    await runtime.dispose();
    throw errorOf(built.cause);
  }
  const context = built.value;
  const service = Context.get(context, NestCore.Nest);

  const handlers: Array<{ readonly dispose: () => Promise<void> }> = [];
  const handler: Internals["handler"] = (routes) => {
    const web = HttpRouter.toWebHandler(
      routes.pipe(Layer.provideMerge(Layer.succeedContext(context))),
      { disableLogger: true },
    );
    handlers.push(web);
    return (request) => web.handler(request, context);
  };

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      for (const web of handlers) {
        await web.dispose();
      }
      await runtime.dispose();
    })());

  let passing: ((request: Request) => Promise<Response>) | undefined;
  let routes: ((request: Request) => Promise<Response>) | undefined;
  const run = <A, E>(effect: Effect.Effect<A, E, Provided>) => runOn(nest, effect);
  const shared = plainCalls(
    {
      ...service,
      schedules: {
        ...service.schedules,
        create: (scheduleOptions) => service.schedules.create(Schedules.fromPlain(scheduleOptions)),
        update: (id, changes, updateOptions) =>
          service.schedules.update(id, Schedules.fromPlain(changes), updateOptions),
      },
      follows: {
        ...service.follows,
        create: (followOptions) => service.follows.create(Following.fromPlain(followOptions)),
      },
    },
    run,
    (stream, signal) => iterate(context, stream, signal),
  );

  const dispatch = async (
    first: Preset.Any | string | undefined | DispatchOptions,
    second?: DispatchOptions,
  ): Promise<Run> => {
    const [preset, given]: readonly [Preset.Any | string | undefined, DispatchOptions] =
      argumentsOf(first, second);
    const { signal, check, ...rest } = given;
    signal?.throwIfAborted();
    const dispatchOptions = {
      ...rest,
      ...(check === undefined ? {} : { check: effectCheck(check) }),
    };
    const started = await run(
      preset === undefined || typeof preset === "string"
        ? service.dispatch(preset, dispatchOptions)
        : service.dispatch(preset, dispatchOptions),
    );
    const plain = plainRun<unknown>(nest, started);
    if (signal !== undefined) {
      const onAbort = () => void internals.runtime.runPromiseExit(started.cancel());
      signal.addEventListener("abort", onAbort, { once: true });
      void plain.wait().then(() => signal.removeEventListener("abort", onAbort));
      // It may have ended while the dispatch was written, before anything listened.
      if (signal.aborted) {
        onAbort();
      }
    }
    return plain;
  };

  const nest: Nest = {
    // A preset a dispatch gives by its value is among them from then on.
    get presets() {
      return [...service.presets.keys()];
    },
    project: service.project,
    ...shared,
    ...dispatchCalls(dispatch),
    runs: {
      ...shared.runs,
      handle: async (id) => {
        const read = await run(service.runs.handle(id));
        return Option.isSome(read) ? plainRun(nest, read.value) : undefined;
      },
    },
    threads: { ...shared.threads, send: sendWith(dispatch) },
    providers: { ...shared.providers, kinds: () => service.providers.kinds },
    tokens: {
      create: async (tokenOptions) => {
        const made = await run(service.tokens.create(tokenOptions));
        return { ...made, token: Redacted.value(made.token) };
      },
      list: () => run(service.tokens.list),
      revoke: (id) => run(service.tokens.revoke(id)),
      verify: async (token) => Option.getOrUndefined(await run(service.tokens.verify(token))),
      caller: async (request) =>
        run(Http.callerOf(HttpServerRequest.fromWeb(request), httpOptionsOf(http))),
    },
    machines: {
      ...shared.machines,
      kinds: () => service.machines.kinds,
      connect: async (machine) => {
        const { id } = await found(machine, shared.machines.read(machine));
        // Over the routes a client's request takes, in this process.
        passing ??= handler(Http.machineRoutes({ token: false, allowedHosts: "all" }));
        const pass = passing;
        return connectNest({
          ...Machines.addressOf(id),
          fetch: (input, init) => pass(new Request(input, init)),
        });
      },
    },
    environment: () => run(service.environment),
    harnesses: {
      names: () => run(service.harnesses.names),
      set: (name, definition) => run(service.harnesses.set(name, definition)),
      remove: (name) => run(service.harnesses.remove(name)),
    },
    fetch: (request) => {
      routes ??= handler(Http.routes(httpOptionsOf(http)));
      return routes(inSpan(request, Context.get(context, Active)()));
    },
    close,
    [Symbol.asyncDispose]: close,
  };
  const internals: Internals = { runtime, context, handler };
  internalsByNest.set(nest, internals);
  return nest;
};
