// The plain API over the Effect implementation: `createNest` builds Nest's layer into a
// `ManagedRuntime`, and every method runs one Effect on it as a Promise. Nothing here decides
// anything of its own; it maps values in (AbortSignal, async tools) and out (Promises, the settled
// union, AsyncIterables, NestError). This module and `bin.ts` are the only places that run
// Effects.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Redacted from "effect/Redacted";

import type * as Agent from "./Agent.ts";
import { isAgent } from "./Agent.ts";
import type * as Attachments from "./Attachments.ts";
import type * as Auth from "./Auth.ts";
import type * as Catalog from "./Catalog.ts";
import type * as Changes from "./Changes.ts";
import type * as Cooldowns from "./Cooldowns.ts";
import * as Errors from "./Errors.ts";
import type * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import type { Definition as HarnessDefinition } from "./Harness.ts";
import * as Http from "./Http.ts";
import type * as Job from "./Job.ts";
import type * as Limits from "./Limits.ts";
import type * as Lineups from "./Lineups.ts";
import type * as Models from "./Models.ts";
import * as NestCore from "./Nest.ts";
import type * as ProviderRecord from "./ProviderRecord.ts";
import type * as Page from "./ProvidersPage.ts";
import type * as Providers from "./Providers.ts";
import * as Schedules from "./Schedules.ts";
import * as Following from "./Following.ts";
import type * as Store from "./Store.ts";
import type * as Timeline from "./Timeline.ts";
import type * as Tool from "./Tool.ts";
import type * as Usage from "./Usage.ts";
import type * as Workspace from "./Workspace.ts";

// --- errors ------------------------------------------------------------------------------------

/**
 * What the plain API throws, for misuse only: an unknown agent, options that are not valid, a
 * thread that does not exist. What a run comes to (an answer, a failure, a cancel) is a value of
 * `wait()`, never thrown. `tag` is the kind of error (`UnknownAgent`, `InvalidDispatch`,
 * `InvalidOptions`, `ThreadError`, ...), `reason` its reason where it has one, and `cause` the
 * error itself.
 */
export class NestError extends Error {
  override readonly name = "NestError";
  readonly tag: string;
  readonly reason: string | undefined;
  constructor(tag: string, message: string, options: { reason?: string; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.tag = tag;
    this.reason = options.reason;
  }
}

const fieldOf = (value: unknown, field: string): string | undefined =>
  Predicate.hasProperty(value, field) ? String(value[field]) : undefined;

/** An error of the implementation as a `NestError`. */
export const toNestError = (error: unknown): NestError => {
  if (error instanceof NestError) {
    return error;
  }
  const tag = fieldOf(error, "_tag") ?? (error instanceof Error ? error.name : "Error");
  const message = error instanceof Error ? error.message : String(error);
  const reason = fieldOf(error, "reason");
  return new NestError(tag, message, { ...(reason === undefined ? {} : { reason }), cause: error });
};

const errorOf = <E>(cause: Cause.Cause<E>): NestError =>
  Cause.hasInterruptsOnly(cause)
    ? new NestError("Interrupted", "Nest was closed while this ran.")
    : toNestError(Option.getOrElse(Cause.findErrorOption(cause), () => Cause.squash(cause)));

const settle = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw errorOf(exit.cause);
};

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
/** An MCP server a harness's agent connects to itself. */
export type McpServerConfig = Harness.McpServerConfig;
/** What the instructions do to a harness's own system prompt: add to it, or take its place. */
export type InstructionsMode = Agent.InstructionsMode;
/** Who did something: a user, an agent, a service or Nest itself. */
export type Actor = Events.Actor;
/** Why a thread or a run began. */
export type Origin = Events.Origin;
export type RunState = Events.RunState;
/** A run as the store has it: its state, thread, input, model, result or error, times. */
export type RunInfo = Store.Run;
/**
 * What a run did in its worktree, recorded when it ended: its commits (`sha`, `subject`), its
 * branch, and whether it left changes uncommitted. A run in the current checkout has none.
 */
export type WorktreeReport = Events.WorktreeReport;
/** A thread as the store has it: its agent, project, key, title, workspace, last run. */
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
export interface ScheduleSettings {
  /** What a person calls it, and the title of the threads it starts. Not unique. */
  readonly name?: string;
  /**
   * - `current`: the thread given by `thread`, whose conversation each run goes on with.
   * - `persistent`: a thread of the schedule's own (or the one with `key`), which each run goes
   *   on with.
   * - `fresh` (the default): a new thread each time.
   *
   * Left out, `thread` means `current` and `key` means `persistent`.
   */
  readonly context?: "current" | "persistent" | "fresh";
  readonly thread?: string;
  readonly key?: string;
  readonly message?: string;
  /** Fires once, then: a `Date`, an ISO time, or epoch milliseconds. */
  readonly at?: Date | string | number;
  /** Fires every so long: milliseconds, or a duration such as `"1 hour"`. At least a second. */
  readonly every?: number | string;
  /** Fires at the times a cron expression names (`0 3 * * *`), on the clock of `timezone`. */
  readonly cron?: string;
  /** The IANA time zone of `cron`, such as `Asia/Almaty`. Default: this process's, recorded. */
  readonly timezone?: string;
  /** It does not fire after this time. */
  readonly until?: Date | string | number;
  /** It fires this many times at most. Times skipped, and triggers by hand, are not counted. */
  readonly maxExecutions?: number;
  /**
   * What it does with a time that comes while an execution of it has not ended: nothing
   * (`skip`), run it after (`queue`), or run it (`allow`, the default).
   */
  readonly overlap?: "skip" | "queue" | "allow";
  /**
   * What it does with the times that passed while no worker ran: nothing (`skip`), one execution
   * for all of them (`once`, the default), or one for each, the latest 100 (`catch-up`).
   */
  readonly misfire?: "skip" | "once" | "catch-up";
  /**
   * How many more runs an execution gets while its run fails, the first after `delay` (a minute
   * by default), and twice as long before each next one.
   */
  readonly retry?: { readonly max: number; readonly delay?: number | string };
  /** Stops it once this many executions in a row failed. Default: never. */
  readonly suspendAfter?: number;
  /** Starts a run on `thread` that says how an execution ended: `on` every end, by default. */
  readonly notify?: { readonly thread: string; readonly on?: "always" | "failure" | "never" };
  /** What its runs' harness may do, and how their requests are answered: as a dispatch's. */
  readonly access?: AccessChoice;
  readonly permissions?: "auto" | "ask";
  /** The model its runs are on, with its `options`; or `models`, a failover list. */
  readonly model?: string;
  readonly options?: ModelOptions;
  readonly models?: ModelList;
  /** Instructions for its runs, after the agent's own. */
  readonly instructions?: string;
  /** Where its runs work, instead of the thread's or the agent's; and a worktree's ref. */
  readonly workspace?: WorkspaceChoice;
  readonly ref?: string;
  /**
   * How long each run may take in all, from when it starts to work: milliseconds, or a duration.
   * One that takes longer is stopped, and failed.
   */
  readonly timeout?: number | string;
}

/** What `nest.signal` takes beside the signal's name. */
export interface SignalOptions {
  /** What it carries: JSON. */
  readonly payload?: unknown;
  /** The project whose jobs and threads hear it. Default: Nest's. */
  readonly project?: string;
  /**
   * The sender's name for this one, such as a webhook delivery's id: sent again with it, it is the
   * same signal, and nobody hears it twice.
   */
  readonly id?: string;
}

/** What `nest.follows.create` takes: what is waited for, and the thread that is told. */
export interface FollowOptions {
  /** Runs, to end: with success or not. */
  readonly runs?: ReadonlyArray<string>;
  /** Threads, to have nothing left to do: no run of theirs, nor one a run of theirs caused. */
  readonly threads?: ReadonlyArray<string>;
  /** Signals of the thread's project, by name, sent from now on. */
  readonly signals?: ReadonlyArray<string>;
  /** `all` (the default) waits for each of them, `any` for the first. */
  readonly mode?: "all" | "any";
  /** The thread that is told, by a message of its own, once it is free. */
  readonly thread: string;
  /** What the message says before what came: what to do then. */
  readonly message?: string;
  /**
   * How long it waits at most, in milliseconds or as a duration (`"2 hours"`): the thread is then
   * told what has come so far.
   */
  readonly timeout?: number | string;
  readonly actor?: Actor;
}

/** What `nest.schedules.create` takes. */
export interface ScheduleOptions extends ScheduleSettings {
  /** The agent, by name. Default: Nest's own (`default`). */
  readonly agent?: string;
  /** The project, for a schedule with no thread. Default: Nest's. */
  readonly project?: string;
  readonly message: string;
  readonly actor?: Actor;
  /** `false` refuses one whose runs would do more than the agent's own access. Default `true`. */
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
/** A model of a list: `harness/model`, or `{ model, effort }`. */
export type ModelEntry = Models.Entry;
/** A failover list, tried in order, or the name of a saved one (`nest.models`). */
export type ModelList = Models.List;
/** What is passed over after a usage limit: a model, or a whole account (`nest.cooldowns`). */
export type CooldownInfo = Cooldowns.Cooldown;
/** How much of its plan a harness has used (`nest.usage.limits`). */
export type LimitsInfo = Limits.Limits;
/** A provider as it is set up (`nest.providers`): `catalog()` has how it is. */
export type ProviderInfo = ProviderRecord.Provider;
/** A kind of provider there may be more of, with the settings it takes. */
export type ProviderKind = ProviderRecord.Kind;
/** What `nest.providers.add` takes: the kind, and its settings. */
export type NewProvider = ProviderRecord.Added;
/** What `nest.providers.update` changes: `null` takes a setting away. */
export type ProviderChanges = ProviderRecord.Changes;
/** What a settings page of providers shows (`nest.providers.page`). */
export type ProvidersPage = Page.Page;
/** What such a page does (`nest.providers.save`): plain data, to send as it is. */
export type ProvidersPageChange = Page.Change;
/** A variable as it is given: its value, `secret(value)`, or `{ secret: "env:NAME" }`. */
export type ProviderEnvInput = ProviderRecord.EnvInput;
export type CustomModel = ProviderRecord.CustomModel;

/** Where your app keeps secrets: the system's keychain, a secret manager. */
export type Secrets = Providers.PlainSecrets;

/** What a model costs, in US dollars for a million tokens. */
export type ModelPrice = Usage.Price;
/** What the runs used, summed (`nest.usage.totals`): in all, and by row. */
export type UsageSummary = Usage.Totals;
export type UsageSum = Usage.Sum;
export type UsageRow = Usage.Row;
/** Which of the things a settings page shows changed (`nest.changes`). */
export type SettingsChange = Changes.Change;

/** What `nest.usage.totals` sums. */
export interface UsageOptions {
  /** What a row is of. Default `model`. */
  readonly by?: Usage.Grouping;
  /** Runs dispatched since an ISO time, or in the last while (`"7 days"`, or milliseconds). */
  readonly since?: string | number;
  /** Runs dispatched before this ISO time. */
  readonly until?: string;
  readonly project?: string;
  readonly agent?: string;
  readonly thread?: string;
  /** A run and all the runs it led to. */
  readonly rootRun?: string;
  /** Whose days `day` counts, as an IANA name. Default: this machine's. */
  readonly timeZone?: string;
}
/** A model's settings, as the catalog lists them: `{ effort: "high" }`. */
export type ModelOptions = Models.Options;
/**
 * One harness as the catalog has it: whether it is installed and signed in (and why not), its
 * version, its models with their settings, its default model, and every access with whether it
 * holds it and by what.
 */
export type CatalogEntry = Catalog.Entry;

/** A harness's sign-in as `nest.auth` gives it: its phase, its methods, what is asked now. */
export type AuthState = Auth.State;
/** A way to sign a harness in. */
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

/** The saved default model (`nest.defaultModel`), in the shape a dispatch takes a model in. */
export type DefaultModel = Lineups.DefaultModel;
/** What the harness's own tools may do: a level, or it with the network and the shell. */
export type AccessChoice =
  | "none"
  | "read"
  | "workspace"
  | "full"
  | {
      readonly level?: "none" | "read" | "workspace" | "full";
      /** Whether the network is open. Default: open for `full`, closed below. */
      readonly network?: boolean;
      /** Whether the harness's own shell is there. Default: at every level but `none`. */
      readonly shell?: boolean;
      /** What a harness that cannot hold it does: `strict` refuses, `best` runs anyway. */
      readonly enforce?: "strict" | "best";
    };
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

/** A worktree's options, as `worktree()` makes them. */
export interface WorktreeOptions {
  readonly kind: "worktree";
  /** The repository: a path, or a URL to clone. Default: the repository Nest runs in. */
  readonly repository?: string | undefined;
  /** The credential for a repository by an `http(s)` URL, asked for before each clone or fetch. */
  readonly auth?: (() => Promise<GitCredential>) | undefined;
  /** The commit, branch or tag a new worktree starts from. Default `HEAD`. */
  readonly base?: string | undefined;
  /** `thread` (the default): until it is removed. `run`: removed when each run settles. */
  readonly retain?: "thread" | "run" | undefined;
  /** Where worktrees go. Default `$NEST_HOME/worktrees` (`~/.nest/worktrees`). */
  readonly directory?: string | undefined;
  /** Where mirrors of repositories by URL go. Default `$NEST_HOME/repos`. */
  readonly mirrors?: string | undefined;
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
  /** The dispatch could not run as asked, found when it started: creation data, tools, models. */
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
  readonly model: string;
  /**
   * `usage_limit`, `auth`, `provider`, `timeout`; `cooling` for a model skipped after a usage
   * limit, `access` for one whose harness cannot hold the agent's access, `unknown_harness` for
   * one whose harness the worker does not have.
   */
  readonly kind: string;
  readonly message: string;
}

/** What a run came to. Branch on `status`; `wait()` throws only for misuse. */
export type Settled<A = unknown> =
  | {
      readonly status: "succeeded";
      /** The typed result, or the final message for an agent without one. */
      readonly output: A;
      /** The agent's final message. */
      readonly text: string;
      /** The model that answered; empty for a job, which none does. */
      readonly model: string;
      /** What it used over its turns: tokens and cost, as far as its harnesses report them. */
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
      /** Its worker stopped while it ran, and its agent reports that rather than resume. */
      readonly status: "interrupted";
    };

export interface DispatchOptions<I = unknown, E = unknown> {
  /**
   * The thread, by its id (`thr_...`): the run is its next message. Messages on one thread run
   * one at a time, in order. Give it, `key`, or neither for a new thread.
   */
  readonly thread?: string;
  /**
   * The thread by a key of yours, unique per agent in a project (a GitHub issue's
   * `github:owner/repo#12`): the thread that has it, or a new one that takes it.
   */
  readonly key?: string;
  /** The project a new thread is in, and where a key is looked up. Default: Nest's `project`. */
  readonly project?: string;
  readonly message: string;
  /**
   * Files (by `path`, from the agent's working directory when relative), resources (by `url`),
   * what `nest.attachments.put` kept (by `id`), or bytes themselves (`data`, in base64), which the
   * run's events then hold. A harness that takes them gets them in its own form; for any other
   * they are listed in the message's text.
   */
  readonly attachments?: ReadonlyArray<Attachment>;
  /** The thread's title, when this dispatch creates it (or to rename it). Default: the message. */
  readonly title?: string;
  /**
   * The thread's creation data, for an agent with a `data` schema, in the schema's input form:
   * recorded when this dispatch creates the thread, and ignored on every later one.
   */
  readonly data?: I;
  /**
   * This run's own data, for an agent with a `runData` schema, in the schema's input form:
   * recorded with the run, and given to its tools and its check, never to the model. `data` is
   * the thread's and never changes; each dispatch gives its own `runData`.
   */
  readonly runData?: E;
  /** Where the agent works, from the workspace's directory. */
  readonly cwd?: string;
  /** Where the run works, instead of the thread's or the agent's. */
  readonly workspace?: WorkspaceChoice;
  /**
   * The commit, branch or tag the run's worktree is put at. A later run without one goes on at
   * the thread's last.
   */
  readonly ref?: string;
  /**
   * How permission requests are answered, instead of the agent's choice: `auto` at once by
   * its access, `ask` by someone through `run.requests` while the turn waits.
   */
  readonly permissions?: "auto" | "ask";
  /** How long each turn may take, in milliseconds, instead of Nest's. */
  readonly turnTimeout?: number;
  /**
   * How long a turn may go without a word from its harness, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried, instead of the agent's or Nest's; 0 never.
   */
  readonly idleTimeout?: number;
  /**
   * What the run and all it leads to may use together: `cost` in US dollars, `tokens`, or both.
   * With either used up, none of them starts another turn. The agent's own, where it is lower.
   */
  readonly budget?: Budget;
  /**
   * The model to run on, as `harness/model` (`claude/claude-opus-5-5`), or a harness's name alone for its
   * default model; with `options`. Default: the agent's models, else Nest's, else the saved
   * default (`nest.defaultModel`), else the default model of the first available harness. Give
   * this or `models`.
   */
  readonly model?: string;
  /** The model's settings, as the catalog lists them for it: `{ effort: "high" }`. */
  readonly options?: ModelOptions;
  /** A failover list, tried in order, instead of the agent's models. */
  readonly models?: ModelList;
  /** Instructions for this run, after the agent's own (Nest's default agent has none). */
  readonly instructions?: string;
  /**
   * What the instructions do to the harness's own system prompt, instead of the agent's choice:
   * `append` adds to it, `replace` takes its place, where the harness can.
   */
  readonly instructionsMode?: InstructionsMode;
  /**
   * What you know of the moment (the file open, what is selected), for the agent to read with
   * this message alone. It never makes the thread begin a new session.
   */
  readonly context?: string;
  /** The mode the harness works in, as it names its modes (`plan`), instead of the agent's. */
  readonly mode?: string;
  /**
   * MCP servers for the harness's agent, beside the agent's and Nest's: one takes the place of
   * another of its name. They are recorded with the run, `env` and `headers` too: one with a
   * secret belongs on the agent.
   */
  readonly mcpServers?: ReadonlyArray<McpServerConfig>;
  /**
   * Whether the workspace's files, in a git repository, are kept before and after this run, to go
   * back to (`nest.threads.rollback`), instead of the agent's choice.
   */
  readonly checkpoints?: boolean;
  /** What the harness's own tools may do in this run, instead of the agent's. */
  readonly access?: AccessChoice;
  /**
   * Tools for this run, beside the agent's. They run in this process, which must be the store's
   * worker (a memory store's always is).
   */
  readonly tools?: ReadonlyArray<Tool.Tool>;
  /**
   * A second dispatch with the same key, for the same agent in the project (and thread, when it
   * names one), gets the first one's run instead of a new one, from any process, unless that run
   * failed or was cancelled.
   */
  readonly idempotencyKey?: string;
  /**
   * How long the run of an `idempotencyKey` holds it. `retry` (the default): until it fails, is
   * cancelled or is interrupted. `once`: whatever it ended in.
   */
  readonly idempotency?: "retry" | "once";
  /**
   * Cancels the thread's unfinished runs dispatched with the same key before this one starts;
   * they settle `cancelled` with `supersededBy`.
   */
  readonly supersede?: string;
  /** Who dispatches it. Default: Nest's `actor`. */
  readonly actor?: Actor;
  /**
   * Toolkits switched on (`{ schedules: true }`) or off (`false`) for this run, over the agent's:
   * JSON options only (a function goes on the agent).
   */
  readonly toolkits?: Agent.ToolkitOptions;
  /**
   * A thread to tell once this run has ended, however it does: its next message says what came of
   * it, after `message`. It is a follow (`nest.follows`) made with the run.
   */
  readonly notify?: { readonly thread: string; readonly message?: string };
  /** Aborting it cancels the run: it settles `cancelled`. */
  readonly signal?: AbortSignal;
}

/**
 * What came of `run.steer`, with the steer's id (`nest.steers.read`):
 *
 * - `accepted`: added to the turn in progress.
 * - `queued`: no turn took it, so it is the thread's next message, as `run`: once, whoever
 *   retries.
 * - `not_taken`: no turn took it, and it was sent with `queue: false`: nothing came of it. `reason`
 *   says why: `no_turn`, `run_ended`, `declined` (by its harness), or `not_taken` (by no worker).
 * - `uncertain`: it was handed to the harness, and whether the turn took it is not known (its
 *   worker died, or the harness did not answer). It was not sent again: look at the run, then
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
export interface SteerOptions {
  readonly attachments?: ReadonlyArray<Attachment>;
  readonly actor?: Actor;
  /**
   * Your name for this steer, one per run: asking again with it, from any process, is the same
   * steer, whose outcome it gives. Give one to retry without sending a message twice.
   */
  readonly idempotencyKey?: string;
  /**
   * What becomes of it when no turn takes it. By default it is the thread's next message
   * (`queued`); with `false` it is dropped (`not_taken`), for a message that is worth nothing
   * once the turn is over.
   */
  readonly queue?: boolean;
}

export interface Run<A = unknown> {
  readonly id: string;
  readonly agent: string;
  readonly project: string;
  readonly thread: string;
  /**
   * Adds a message to the run's turn in progress, from any process: the store's worker hands it
   * to the turn, where its harness can take one (`accepted`, stored as `turn.steered`). Where no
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
   * what its agent had said so far (`succeeded`; an agent that owes a typed result fails with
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
export interface EventsOptions {
  /**
   * After this `gseq`: give the last one you have to go on without repeats. `"now"`: only what
   * is stored from the moment the feed starts (`eventsHead()`). Default: from the first.
   */
  readonly after?: number | "now";
  readonly project?: string;
  /** A thread's own events and its runs'. */
  readonly thread?: string;
  readonly run?: string;
  /** Only these event types. */
  readonly types?: ReadonlyArray<string>;
  /** The live deltas of the runs this process works too. Default true. */
  readonly live?: boolean;
  readonly signal?: AbortSignal;
}

export interface Nest {
  /** The agents' names. */
  readonly agents: ReadonlyArray<string>;
  /** The project a dispatch is in when it names none. */
  readonly project: string;
  /** Whether this process is the store's worker now (it runs runs), or a client of it. */
  role(): Promise<"worker" | "client">;
  /**
   * Sends an agent a message, on a thread (by `thread` or `key`) or a new one, and returns the
   * queued run at once. Throws a `NestError` when it cannot run as asked: an unknown agent or
   * thread, a key and a thread both, invalid creation data, a model of no harness.
   */
  dispatch<A, D, I, E>(
    agent: Agent.Agent<A, D, I, E>,
    options: DispatchOptions<I, E>,
  ): Promise<Run<A>>;
  dispatch(agent: string, options: DispatchOptions): Promise<Run>;
  /** Sends Nest's own agent (`default`) a message: it has no instructions but the dispatch's. */
  dispatch(options: DispatchOptions): Promise<Run>;
  /**
   * What its harnesses are and can run, without a model turn, for a model picker: each with
   * whether it is installed and signed in (and why not), its version, its models with their
   * settings, allowed values and defaults, its default model, and the access it holds. A harness
   * is asked the first time, and again after five minutes or with `refresh`. Never throws.
   */
  catalog(options?: { readonly refresh?: boolean }): Promise<ReadonlyArray<CatalogEntry>>;
  /**
   * The model a dispatch runs on when neither it, its agent nor `createNest({ models })` names
   * one. The store keeps it: with `sqlite(file)` it is there the next time, and in every process
   * on the file.
   */
  readonly defaultModel: {
    /** The one saved; `undefined` when none is. */
    get(): Promise<DefaultModel | undefined>;
    /**
     * Saves one (`harness/model`, as `catalog()` lists them) and returns it by its id there.
     * Throws a `NestError` for a harness, model or effort the catalog does not have.
     */
    set(model: string, options?: ModelOptions): Promise<DefaultModel>;
    /** Forgets it. */
    clear(): Promise<void>;
  };
  /**
   * Lists of models saved by a name of yours (`router`, `reviewer`), each tried in order. Whatever
   * takes `models` takes such a name, read as the run is dispatched. A name no one has saved says
   * nothing: the next that would be asked is. `default` is what a dispatch that names no model runs
   * on; `defaultModel` is its first.
   */
  readonly models: {
    /** Every saved list, by its name. */
    list(): Promise<Readonly<Record<string, ReadonlyArray<ModelEntry>>>>;
    get(name: string): Promise<ReadonlyArray<ModelEntry> | undefined>;
    /**
     * Saves a list and returns it by the catalog's ids. Throws a `NestError` for a harness, model
     * or effort the catalog does not have. A model that goes later is passed over while another
     * is left.
     */
    set(name: string, models: ReadonlyArray<ModelEntry>): Promise<ReadonlyArray<ModelEntry>>;
    remove(name: string): Promise<void>;
    /** The models a person marked, as `harness/model`, for a picker to put first. */
    favorites(): Promise<ReadonlyArray<string>>;
    setFavorites(models: ReadonlyArray<string>): Promise<ReadonlyArray<string>>;
  };
  /**
   * What is passed over after a usage limit: a model, or, for a limit of the whole account, every
   * model of its harness. A run whose every model waits is paused until the first is ready.
   */
  readonly cooldowns: {
    list(): Promise<ReadonlyArray<CooldownInfo>>;
    /**
     * Tries a model again now, every one of a harness (its name), or all of them, and has the runs
     * that waited for them go on. Returns how many cooldowns it ended.
     */
    clear(ref?: string): Promise<number>;
  };
  readonly usage: {
    /**
     * How much of its plan each harness has used, as read in the last minute, or now with
     * `refresh`. One that cannot say says why; it never throws.
     */
    limits(options?: { readonly refresh?: boolean }): Promise<ReadonlyArray<LimitsInfo>>;
    /** What the runs used, summed by model, harness, agent, project, thread or day. */
    totals(options?: UsageOptions): Promise<UsageSummary>;
    /** What models cost, by their refs, where you said: it goes before what their harness tells. */
    prices(): Promise<Readonly<Record<string, ModelPrice>>>;
    setPrice(model: string, price: ModelPrice): Promise<void>;
    clearPrice(model: string): Promise<void>;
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
     * of kind `unknown_harness`). Throws `UnknownHarness` for a name Nest does not have.
     */
    remove(name: string): Promise<void>;
  };
  /**
   * Signing the harnesses in and out, by name. The harness's own program does it and keeps the
   * credentials: Nest passes a code or a key on, and stores and logs none. One sign-in at a time
   * for each harness. Once it has ended, and after a sign-out, the next run starts the harness
   * anew and the catalog asks it again; a run in progress finishes as it was signed in. This
   * process's alone, as `harnesses` is.
   *
   * Each throws `UnknownHarness` for a name Nest does not have, and `AuthError`, whose `reason`
   * says why and whose message is fit for the person, where it cannot be done.
   */
  readonly auth: {
    /**
     * Where its sign-in is, its methods (none where Nest cannot sign it in), and whether it can be
     * signed out. `catalog()` says whether it is signed in. It has the page and code of a sign-in
     * under way: show it only to who may sign the harness in.
     */
    state(harness: string): Promise<AuthState>;
    /** The state now, then each new one, until the harness is removed or `signal` stops it. */
    watch(
      harness: string,
      options?: { readonly signal?: AbortSignal },
    ): AsyncIterableIterator<AuthState>;
    /**
     * Starts a sign-in and gives its state at once (`starting`): `watch` or `state` says what the
     * person is to do, and how it ended. It is given up after 10 minutes.
     */
    signIn(harness: string, options?: SignInOptions): Promise<AuthState>;
    /** Answers what the sign-in asks (`state.interaction`). */
    respond(harness: string, answer: AuthAnswer): Promise<AuthState>;
    /** Stops the sign-in under way, if there is one; with `flow`, only that one. */
    cancel(harness: string, options?: { readonly flow?: string }): Promise<AuthState>;
    /** Signs it out on this machine, for every program that shares its sign-in. */
    signOut(harness: string): Promise<AuthState>;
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
     * What a settings page of providers shows, whole: each with how it is, its account, its plan's
     * limits, its models and its sign-in, and the lists of models. `changes()` says when to read it
     * again. It has whose accounts they are, and the page of a sign-in under way: show it only to
     * who may set the providers up.
     */
    page(): Promise<ProvidersPage>;
    /** Makes a change such a page asks for, and returns the page as it then is. */
    save(change: ProvidersPageChange): Promise<ProvidersPage>;
  };
  /** A run by its id, whichever process dispatched it; `undefined` when there is none. */
  run(id: string): Promise<Run | undefined>;
  readonly runs: {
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
    list(options?: {
      readonly project?: string;
      readonly agent?: string;
      readonly thread?: string;
      readonly parentRun?: string;
      readonly rootRun?: string;
      readonly states?: ReadonlyArray<RunState>;
      readonly since?: string;
      readonly limit?: number;
    }): Promise<ReadonlyArray<RunInfo>>;
    /** The runs a run started (with the orchestration toolkit), oldest first. */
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
    list(options?: {
      readonly project?: string;
      readonly thread?: string;
      readonly enabled?: boolean;
      readonly name?: string;
    }): Promise<ReadonlyArray<ScheduleInfo>>;
    /** A schedule by its id; `undefined` when there is none. */
    read(id: string): Promise<ScheduleInfo | undefined>;
    /** `raiseAccess: false` refuses one whose runs would do more than the agent's own access. */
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
    /** `resume` and `pause`, by their first names. */
    enable(id: string): Promise<ScheduleInfo>;
    disable(id: string): Promise<ScheduleInfo>;
  };
  readonly threads: {
    /** The threads, most recently changed first; archived ones only with `archived: true`. */
    list(options?: {
      readonly project?: string;
      readonly agent?: string;
      readonly archived?: boolean;
      readonly limit?: number;
    }): Promise<ReadonlyArray<ThreadInfo>>;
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
     * ended), with the same agent, data and workspace. Its first run goes on in the harness's own
     * copy of the session, where there is one, and is told what was said where there is none.
     */
    fork(id: string, options?: ForkOptions): Promise<ThreadInfo>;
    /**
     * Has the harness make the context of the thread's session smaller, between its runs, and
     * gives what it says of it: `{}` when there is no session to compact. Throws
     * `UnsupportedCapability` where its harness cannot.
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
   * or a steer's `attachments` then name (`{ id }`). A harness that takes attachments is given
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
    /** What changed in a worktree: by default, what is not committed. */
    diff(id: string, options?: DiffOptions): Promise<DiffResult>;
  };
  /**
   * The usage of the plan a harness is signed in with, by its name: each window's
   * share used (0 to 100) and when it resets, read now without a model turn. A harness that
   * cannot tell resolves `{ available: false, reason, message }`; a name Nest does not have
   * throws `UnknownHarness`. Each call asks the harness again.
   */
  planUsage(harness: string): Promise<PlanUsage>;
  /**
   * Nest's own HTTP routes as a Web handler, behind the `http` option's token, hosts and
   * origins, to mount in any server: `POST
   * /agents/:agent/dispatch` (waits for the answer), `POST /agents/:agent/runs` (`202`), `GET
   * /runs/:id`, `POST /runs/:id/steer`, `GET /steers/:id`, `POST /runs/:id/cancel`, `POST /requests/:id`, `GET
   * /events` (server-sent events).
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
  | "agents"
  | "harnesses"
  | "sessionIdleTimeout"
  | "attachments"
  | "secrets"
> {
  /**
   * The agents: presets a dispatch names. A dispatch that names none runs Nest's own agent,
   * `default`, unless one is given that name.
   */
  readonly agents?: ReadonlyArray<Agent.Any>;
  /**
   * Harnesses by the name models use. `nest` has Claude Code (`claude`), Codex (`codex`) and Pi
   * (`pi`) without them being listed: give one here to add a harness (`acp({ ... })`), to change a
   * built-in one's settings (`claude: claude({ env })`), or `false` to leave one out. The ones
   * given come first in the order a dispatch with no model looks for an available harness in.
   * `nest.harnesses` changes them while Nest runs.
   */
  readonly harnesses?: Readonly<Record<string, HarnessDefinition | false>>;
  /**
   * Where your app keeps the secrets of its providers (`nest.providers`). Without it, one may be a
   * variable of Nest's own environment (`{ secret: "env:NAME" }`).
   */
  readonly secrets?: Secrets;
  /** How long one turn may take, in milliseconds. Default 30 minutes. */
  readonly turnTimeout?: number;
  /**
   * How long a turn may go without a word from its harness, in milliseconds, before the attempt
   * fails (`idle`) and the next model is tried. Waiting for an approval or inside one of Nest's
   * tools does not count. Default 10 minutes; 0 never.
   */
  readonly idleTimeout?: number;
  /**
   * How long a harness may take to open a session, in milliseconds, before the attempt fails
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
   * How long a harness's session that no run uses stays open, in milliseconds, its process with
   * it: the thread's next run opens it again. Default 5 minutes; 0 keeps each until Nest stops.
   */
  readonly sessionIdleTimeout?: number;
  /**
   * The directory `nest.attachments` keeps its files in, from `cwd` when relative: outside any
   * workspace an agent may write to. Default: beside a SQLite store's file
   * (`nest.db-attachments`), and in memory for one in memory.
   */
  readonly attachments?: string;
  /**
   * Who may call `fetch`, Nest's HTTP routes. Every request needs `Authorization: Bearer
   * <token>`; without a token every request is refused (`401`) until one is given, or `false`
   * for a host whose own server authenticates each request before it reaches Nest.
   */
  readonly http?: HttpOptions;
}

/**
 * Who may call Nest's HTTP routes, and what they may ask. A request with a browser's `Origin`
 * is refused unless the origin is allowed; one whose `Host` is not a loopback name or allowed
 * is refused; a body that is not `application/json` is refused (`415`).
 */
export interface HttpOptions {
  /** The bearer token every request must carry, or `false` for none (your server checks). */
  readonly token?: string | false;
  /**
   * The hosts a `Host` may name besides `localhost`, `127.0.0.1` and `[::1]`: `example.com`
   * (any port) or `example.com:8080`; `"all"` checks none (your server does).
   */
  readonly allowedHosts?: ReadonlyArray<string> | "all";
  /** The browser origins a request may come from, exactly (`https://app.example`). */
  readonly allowedOrigins?: ReadonlyArray<string>;
  /**
   * Whether a dispatch may ask for more access than its agent's own, or `permissions: "auto"`
   * where it asks. Default `false`: refused (`400`).
   */
  readonly raiseAccess?: boolean;
  /**
   * Whether the routes may set up the providers and sign them in and out, and tell whose accounts
   * they are. A provider's `command` is a program Nest starts: turn it on only where everyone who
   * has the token may run any on this machine. Default `false`: they are not there (`404`).
   */
  readonly manage?: boolean;
  /** How often `GET /events` sends a `: keepalive` comment, in milliseconds. Default 15 s; `0` off. */
  readonly sseHeartbeatMillis?: number;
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
  readonly service: NestCore.Nest["Service"];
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

/** Runs an Effect on a plain Nest's runtime. */
export const runOn = <A, E>(
  nest: Nest,
  effect: Effect.Effect<A, E, Provided>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<A> => internalsOf(nest).runtime.runPromiseExit(effect, options).then(settle);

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

/** What a job starts an agent with: a dispatch's options, but for those that are the job's. */
export type JobAgentOptions<I = unknown, E = unknown> = Omit<
  DispatchOptions<I, E>,
  "actor" | "budget" | "idempotency" | "idempotencyKey" | "signal" | "supersede" | "tools"
>;

/** What an agent a job started came to: its `output`, `text`, `run`, `thread` and `worktree`. */
export type JobAgentResult<A = unknown> = Job.AgentResult<A>;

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
export interface JobContext<D = unknown, E = unknown> {
  /** The job's name. */
  readonly name: string;
  readonly project: string;
  readonly thread: string;
  readonly run: string;
  /** The thread's creation data. */
  readonly data: D;
  /** The run's own data. */
  readonly runData: E;
  /** The dispatch's message. */
  readonly message: string;
  /** Who dispatched it, where the dispatch said. */
  readonly actor: Actor | undefined;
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
   * Starts an agent, or another job, as a child of this run, and waits for what it comes to. One
   * that does not succeed fails the step.
   */
  readonly agent: {
    <A, D2, I, E2>(
      name: string,
      agent: Agent.Agent<A, D2, I, E2>,
      options: JobAgentOptions<I, E2>,
    ): Promise<JobAgentResult<A>>;
    (name: string, agent: string, options: JobAgentOptions): Promise<JobAgentResult>;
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
            const { step, agent, ask, sleep, wait, ...rest } = job;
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
              agent: (name: string, given: Agent.Any | string, options: JobAgentOptions) =>
                promised(
                  typeof given === "string"
                    ? agent(name, given, options)
                    : agent(name, given, options),
                ),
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

const REASONS: Readonly<Record<string, FailureReason>> = {
  ModelsExhausted: "models_exhausted",
  NoResult: "no_result",
  JobError: "job",
  BudgetSpent: "budget",
  HarnessError: "harness",
  InvalidDispatch: "invalid_dispatch",
  UnknownAgent: "invalid_dispatch",
  ThreadError: "thread",
  WorkspaceError: "workspace",
  StoreError: "storage",
};

const AttemptsOf = Schema.Struct({
  attempts: Schema.Array(
    Schema.Struct({ model: Schema.String, kind: Schema.String, reason: Schema.String }),
  ),
});
const attemptsOf = Schema.is(AttemptsOf);

/** What a run came to, from its `await`: never fails. */
const settledOf = <A>(run: NestCore.Run<A>): Effect.Effect<Settled<A>> =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(run.await);
    if (Exit.isSuccess(exit)) {
      return { status: "succeeded", ...exit.value } as const;
    }
    const failure = Cause.findErrorOption(exit.cause);
    if (Option.isNone(failure)) {
      return { status: "interrupted" } as const;
    }
    const error = failure.value;
    if (isRunCancelled(error)) {
      return {
        status: "cancelled",
        by: error.by,
        reason: error.reason,
        supersededBy: error.supersededBy,
      } as const;
    }
    if (isRunInterrupted(error)) {
      return { status: "interrupted" } as const;
    }
    const attempts = attemptsOf(error) ? error.attempts : [];
    return {
      status: "failed",
      reason: REASONS[fieldOf(error, "_tag") ?? ""] ?? "harness",
      message: error instanceof Error ? error.message : String(error),
      attempts: attempts.map(({ model, kind, reason }) => ({ model, kind, message: reason })),
      error: toNestError(error),
    } as const;
  });

/** `promise`, or the signal's reason once it is aborted. */
const abortable = <A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> => {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

/** A stream on a plain Nest's runtime, as an async iterator that `signal` stops. */
async function* iterate<A, E>(
  nest: Nest,
  stream: Stream.Stream<A, E, Provided>,
  signal: AbortSignal | undefined,
): AsyncGenerator<A> {
  signal?.throwIfAborted();
  const iterator = Stream.toAsyncIterableWith(
    Stream.mapError(stream, toNestError),
    internalsOf(nest).context,
  )[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await abortable(iterator.next(), signal);
      if (next.done === true) {
        return;
      }
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}

/** A plain run over an Effect run. */
const plainRun = <A>(nest: Nest, run: NestCore.Run<A>): Run<A> => {
  const internals = internalsOf(nest);
  let settled: Promise<Settled<A>> | undefined;
  const settledPromise = () =>
    (settled ??= internals.runtime
      .runPromiseExit(settledOf(run))
      .then((exit) => (Exit.isSuccess(exit) ? exit.value : ({ status: "interrupted" } as const))));

  return {
    id: run.id,
    agent: run.agent,
    project: run.project,
    thread: run.thread,
    wait: (options = {}) => abortable(settledPromise(), options.signal),
    events: (options = {}) => {
      const { signal, ...rest } = options;
      return iterate(nest, run.events(rest), signal);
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
 * Starts Nest on the values it is given and returns it once its harnesses are built and it knows
 * whether it is the store's worker. Throws a `NestError` when the options are not valid, or
 * (`role: "worker"`) when another process is the worker. `close()` stops it.
 */
export const createNest = async (options: NestOptions = {}): Promise<Nest> => {
  const layer = NestCore.layer(options).pipe(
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

  let routes: ((request: Request) => Promise<Response>) | undefined;
  const run = <A, E>(effect: Effect.Effect<A, E, Provided>) => runOn(nest, effect);

  const nest: Nest = {
    agents: [...service.agents.keys()],
    project: service.project,
    role: () => run(service.role),
    dispatch: async (first: Agent.Any | string | DispatchOptions, second?: DispatchOptions) => {
      const [agent, dispatchOptions]: readonly [Agent.Any | string | undefined, DispatchOptions] =
        typeof first === "string" || isAgent(first)
          ? [first, second ?? { message: "" }]
          : [undefined, first];
      const { signal, ...rest } = dispatchOptions;
      signal?.throwIfAborted();
      const started = await run(
        agent === undefined
          ? service.dispatch(rest)
          : typeof agent === "string"
            ? service.dispatch(agent, rest)
            : service.dispatch(agent, rest),
      );
      const plain = plainRun(nest, started);
      if (signal !== undefined) {
        const onAbort = () => void internals.runtime.runPromiseExit(started.cancel());
        signal.addEventListener("abort", onAbort, { once: true });
        void plain.wait().then(() => signal.removeEventListener("abort", onAbort));
      }
      return plain;
    },
    run: async (id) => {
      const found = await run(service.run(id));
      return Option.isSome(found) ? plainRun(nest, found.value) : undefined;
    },
    runs: {
      read: async (id) => Option.getOrUndefined(await run(service.runs.read(id))),
      events: (id, eventsOptions = {}) => run(service.runs.events(id, eventsOptions)),
      follow: (id, followOptions = {}) => {
        const { signal, ...rest } = followOptions;
        return iterate(nest, service.runs.follow(id, rest), signal);
      },
      list: (listOptions = {}) => run(service.runs.list(listOptions)),
      children: (id) => run(service.runs.children(id)),
      diff: (id, diffOptions = {}) => run(service.runs.diff(id, diffOptions)),
    },
    signal: (name, signalOptions = {}) => run(service.signal(name, signalOptions)),
    follows: {
      create: (followOptions) => run(service.follows.create(Following.fromPlain(followOptions))),
      list: (listOptions = {}) => run(service.follows.list(listOptions)),
      read: async (id) => Option.getOrUndefined(await run(service.follows.read(id))),
      cancel: (id, cancelOptions = {}) => run(service.follows.cancel(id, cancelOptions)),
    },
    schedules: {
      create: (scheduleOptions) =>
        run(service.schedules.create(Schedules.fromPlain(scheduleOptions))),
      list: (listOptions = {}) => run(service.schedules.list(listOptions)),
      read: async (id) => Option.getOrUndefined(await run(service.schedules.read(id))),
      update: (id, changes, updateOptions = {}) =>
        run(service.schedules.update(id, Schedules.fromPlain(changes), updateOptions)),
      pause: (id) => run(service.schedules.pause(id)),
      resume: (id) => run(service.schedules.resume(id)),
      trigger: (id, triggerOptions = {}) => run(service.schedules.trigger(id, triggerOptions)),
      history: (id, historyOptions = {}) => run(service.schedules.history(id, historyOptions)),
      remove: (id) => run(service.schedules.remove(id)),
      enable: (id) => run(service.schedules.enable(id)),
      disable: (id) => run(service.schedules.disable(id)),
    },
    threads: {
      list: (listOptions = {}) => run(service.threads.list(listOptions)),
      read: async (id) => Option.getOrUndefined(await run(service.threads.read(id))),
      timeline: (id, timelineOptions = {}) => run(service.threads.timeline(id, timelineOptions)),
      fork: (id, forkOptions = {}) => run(service.threads.fork(id, forkOptions)),
      compact: (id, compactOptions = {}) => run(service.threads.compact(id, compactOptions)),
      rollback: (id, rollbackOptions = {}) => run(service.threads.rollback(id, rollbackOptions)),
      diff: (id, diffOptions = {}) => run(service.threads.diff(id, diffOptions)),
      rename: (id, title, renameOptions = {}) =>
        run(service.threads.rename(id, title, renameOptions)),
      archive: (id, archiveOptions = {}) => run(service.threads.archive(id, archiveOptions)),
      unarchive: (id, archiveOptions = {}) => run(service.threads.unarchive(id, archiveOptions)),
      remove: (id, removeOptions = {}) => run(service.threads.remove(id, removeOptions)),
    },
    steers: {
      read: async (id) => Option.getOrUndefined(await run(service.steers.read(id))),
      list: (filter = {}) => run(service.steers.list(filter)),
    },
    requests: {
      list: (filter = {}) => run(service.requests.list(filter)),
      answer: (request, answer, answerOptions = {}) =>
        run(service.requests.answer(request, answer, answerOptions)),
    },
    attachments: {
      put: (input) => run(service.attachments.put(input)),
      get: async (id) => Option.getOrUndefined(await run(service.attachments.get(id))),
      meta: async (id) => Option.getOrUndefined(await run(service.attachments.meta(id))),
      list: () => run(service.attachments.list()),
      remove: (id) => run(service.attachments.remove(id)),
    },
    events: (eventsOptions = {}) => {
      const { signal, ...filter } = eventsOptions;
      return iterate(nest, service.events(filter), signal);
    },
    eventsHead: () => run(service.eventsHead),
    readEvents: (readOptions = {}) => run(service.readEvents(readOptions)),
    export: (target) => run(service.export(target)),
    workspaces: {
      list: (filter = {}) => run(service.workspaces.list(filter)),
      remove: (id, removeOptions = {}) => run(service.workspaces.remove(id, removeOptions)),
      diff: (id, diffOptions = {}) => run(service.workspaces.diff(id, diffOptions)),
    },
    planUsage: (harness) => run(service.planUsage(harness)),
    catalog: (catalogOptions = {}) => run(service.catalog(catalogOptions)),
    defaultModel: {
      get: async () => Option.getOrUndefined(await run(service.defaultModel.get)),
      set: (model, modelOptions = {}) => run(service.defaultModel.set(model, modelOptions)),
      clear: () => run(service.defaultModel.clear),
    },
    models: {
      list: () => run(service.models.list),
      get: async (name) => Option.getOrUndefined(await run(service.models.get(name))),
      set: (name, models) => run(service.models.set(name, models)),
      remove: (name) => run(service.models.remove(name)),
      favorites: () => run(service.models.favorites),
      setFavorites: (models) => run(service.models.setFavorites(models)),
    },
    cooldowns: {
      list: () => run(service.cooldowns.list),
      clear: (ref) => run(service.cooldowns.clear(ref)),
    },
    usage: {
      limits: (limitsOptions = {}) => run(service.usage.limits(limitsOptions)),
      totals: (totalsOptions = {}) => run(service.usage.totals(totalsOptions)),
      prices: () => run(service.usage.prices),
      setPrice: (model, price) => run(service.usage.setPrice(model, price)),
      clearPrice: (model) => run(service.usage.clearPrice(model)),
    },
    changes: (changesOptions = {}) => iterate(nest, service.changes, changesOptions.signal),
    harnesses: {
      names: () => run(service.harnesses.names),
      set: (name, definition) => run(service.harnesses.set(name, definition)),
      remove: (name) => run(service.harnesses.remove(name)),
    },
    providers: {
      kinds: () => service.providers.kinds,
      list: () => run(service.providers.list),
      add: (id, settings) => run(service.providers.add(id, settings)),
      update: (id, changes) => run(service.providers.update(id, changes)),
      remove: (id) => run(service.providers.remove(id)),
      enable: (id) => run(service.providers.enable(id)),
      disable: (id) => run(service.providers.disable(id)),
      reorder: (ids) => run(service.providers.reorder(ids)),
      check: async (id) => Option.getOrUndefined(await run(service.providers.check(id))),
      page: () => run(service.providers.page),
      save: (change) => run(service.providers.save(change)),
    },
    auth: {
      state: (harness) => run(service.auth.state(harness)),
      watch: (harness, watchOptions = {}) =>
        iterate(nest, service.auth.watch(harness), watchOptions.signal),
      signIn: (harness, signInOptions = {}) => run(service.auth.signIn(harness, signInOptions)),
      respond: (harness, answer) => run(service.auth.respond(harness, answer)),
      cancel: (harness, cancelOptions = {}) => run(service.auth.cancel(harness, cancelOptions)),
      signOut: (harness) => run(service.auth.signOut(harness)),
    },
    fetch: (request) => {
      routes ??= handler(Http.routes(httpOptionsOf(options.http)));
      return routes(request);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
  const internals: Internals = { runtime, service, context, handler };
  internalsByNest.set(nest, internals);
  return nest;
};
