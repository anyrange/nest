// What Nest keeps, behind one service: events in streams (a thread's, a run's) with a global
// order, the thread, run, request and steer projections folded from them as they are appended, and the
// operational state written beside them: run leases and waits, the outbox, schedules, workspace
// records, model cooldowns and the worker's lease. Every write is part of a transaction, so a
// caller composes several (settle a child, clear its parent's wait, add the resume) into one.
//
// The service is implemented once here, over a `Driver`: synchronous reads and writes of rows,
// and a write transaction. `layerMemory` is the driver in memory; `nest/storage/sqlite` is one on
// `node:sqlite`.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Access from "./Access.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import * as Projection from "./Projection.ts";

// --- errors ------------------------------------------------------------------------------------

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  /**
   * - `busy`: another process held the write lock longer than the busy timeout.
   * - `invalid`: the write does not fit what the store holds (an event for a run that does not
   *   exist, a run event after its run ended, ...). The transaction rolled back.
   * - `corrupt`: a stored value this Nest cannot read.
   * - `version`: the store was migrated by a newer Nest.
   * - `closed`: the store, or the transaction, is over.
   */
  reason: Schema.Literals(["busy", "invalid", "corrupt", "version", "closed", "failed"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const why = {
      busy: "another process held the store's write lock too long",
      invalid: "the write does not fit what the store holds",
      corrupt: "the store holds a value this Nest cannot read",
      version: "the store was written by a newer Nest",
      closed: "the store is closed",
      failed: "the store failed",
    }[this.reason];
    return `Store ${this.operation}: ${why}${this.detail === undefined ? "." : `: ${this.detail}.`}`;
  }
}

/** A thread's key is taken: another thread of the agent in the project, not deleted, has it. */
export class ThreadKeyTaken extends Schema.TaggedError<ThreadKeyTaken>()("ThreadKeyTaken", {
  project: Schema.String,
  agent: Schema.String,
  key: Schema.String,
  /** The thread that has it. */
  thread: Schema.String,
}) {
  override get message(): string {
    return `The key "${this.key}" names thread ${this.thread} of ${this.agent} in ${this.project} already.`;
  }
}

/**
 * A write made for a run, or for the worker, by a process that no longer holds the lease it was
 * made under: another worker took the run, or the store. The transaction rolled back.
 */
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {
  owner: Schema.String,
  /** The run whose lease it lost; none for the worker's own lease. */
  run: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.run === undefined
      ? `Worker ${this.owner} no longer holds the store's worker lease.`
      : `Worker ${this.owner} no longer holds the lease of run ${this.run}.`;
  }
}

/**
 * A transaction that appends no `thread.created` cannot take a key: its `ThreadKeyTaken` is a
 * defect, not an error the caller handles.
 */
export const keyNotTaken = <A, E, R>(
  effect: Effect.Effect<A, E | ThreadKeyTaken, R>,
): Effect.Effect<A, E, R> =>
  Effect.catch(effect, (error) =>
    Predicate.isTagged(error, "ThreadKeyTaken") ? Effect.die(error) : Effect.fail(error),
  );

// --- projections -------------------------------------------------------------------------------
//
// Times the store compares (`runAt`, `expiresAt`, `nextRunAt`, `until`, `timeoutAt`) are epoch
// milliseconds; times that only describe (`createdAt`, an event's `at`) are ISO strings.

/**
 * - `idle`: no run, or the last one answered or was cancelled.
 * - `queued`, `running`, `waiting_children`, `waiting`, `paused`: the state of the run holding its
 *   slot. A job that waits for a person is `waiting_question`; `waiting` is one that waits for a time.
 * - `waiting_approval`, `waiting_question`: that run waits for a request to be answered.
 * - `failed`, `interrupted`: how its last run ended.
 */
export const ThreadStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "waiting_approval",
  "waiting_question",
  "waiting_children",
  "waiting",
  "paused",
  "failed",
  "interrupted",
]);
export type ThreadStatus = typeof ThreadStatus.Type;

/** The workspace record a thread works in: a worktree, by its id. */
export const WorkspaceRef = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  path: Schema.String,
});
export type WorkspaceRef = typeof WorkspaceRef.Type;

/** The files of a thread's workspace as they were, kept to go back to. */
export const Checkpoint = Schema.Struct({
  checkpoint: Schema.String,
  /** The run it was taken for, and whether it has the files from before it or after. */
  run: Schema.optional(Schema.String),
  turn: Schema.optional(Schema.Int),
  when: Schema.optional(Schema.Literals(["before", "after"])),
  /** The commit that holds the files. */
  commit: Schema.optional(Schema.String),
  /** The workspace it was taken of, its directory, and the repository that holds the ref. */
  workspace: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
  at: Schema.String,
});
export type Checkpoint = typeof Checkpoint.Type;

export const Thread = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  agent: Schema.String,
  key: Schema.optional(Schema.String),
  title: Schema.String,
  /** The creation data, as JSON. */
  data: Schema.optional(Schema.Unknown),
  origin: Events.Origin,
  workspace: Schema.optional(WorkspaceRef),
  archived: Schema.Boolean,
  /** Set once it is deleted: its key is free again, and nothing is appended to it. */
  deletedAt: Schema.optional(Schema.String),
  status: ThreadStatus,
  /** How many runs it has had, and the last. */
  runs: Schema.Int,
  /** The last run the conversation has: never one rolled back. */
  lastRun: Schema.optional(Schema.String),
  /** The thread it began as a copy of, and the last run of it the copy has. */
  forkedFrom: Schema.optional(
    Schema.Struct({
      thread: Schema.String,
      run: Schema.optional(Schema.String),
      /** The harness's own copy of the session, for the first run to go on in, and whose it is. */
      session: Schema.optional(Schema.Struct({ model: Schema.String, id: Schema.String })),
    }),
  ),
  /** The tokens in the context window after its last turn, as far as told, and its size. */
  contextUsed: Schema.optional(Schema.Number),
  contextSize: Schema.optional(Schema.Number),
  /** The checkpoints of its workspace, oldest first: at most the newest 200. */
  checkpoints: Schema.optional(Schema.Array(Checkpoint)),
  /** The runs taken back, which the conversation no longer has. */
  rolledBackRuns: Schema.optional(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type Thread = typeof Thread.Type;

/** Whether a run was rolled back: its events stay, and the conversation is without it. */
export const isRolledBack = (thread: Thread, run: string): boolean =>
  thread.rolledBackRuns?.includes(run) === true;

export const Run = Schema.Struct({
  id: Schema.String,
  /** The `gseq` of its `run.started`: runs in dispatch order. */
  gseq: Schema.Int,
  thread: Schema.String,
  project: Schema.String,
  agent: Schema.String,
  state: Events.RunState,
  previousRun: Schema.optional(Schema.String),
  origin: Events.Origin,
  /** For a child: the run that started it, and the root of its tree. A root is its own root. */
  parentRun: Schema.optional(Schema.String),
  rootRun: Schema.String,
  depth: Schema.Int,
  input: Events.TurnInput,
  models: Schema.Array(Models.EntrySchema),
  permissions: Schema.Literals(["auto", "ask"]),
  idempotencyKey: Schema.optional(Schema.String),
  supersede: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  /** Whether `cwd` is held inside its workspace, symlinks resolved. */
  restrictCwd: Schema.optional(Schema.Boolean),
  workspace: Schema.optional(Events.WorkspaceChoice),
  ref: Schema.optional(Schema.String),
  turnTimeout: Schema.optional(Schema.Number),
  idleTimeout: Schema.optional(Schema.Number),
  maxPause: Schema.optional(Schema.Number),
  /** The toolkits its dispatch switched on or off, over its agent's. */
  toolkits: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** For a child: the limits of its tree. */
  limits: Schema.optional(Events.TreeLimits),
  /** What it and all it led to may use, for a run no other led to. */
  budget: Schema.optional(Events.Budget),
  /** For a child started with `notify`: its end starts a run on its parent's thread. */
  notify: Schema.optional(Schema.Boolean),
  /** Instructions its dispatch gave, after its agent's own. */
  instructions: Schema.optional(Schema.String),
  /** What its instructions do to the harness's own system prompt, when its dispatch said. */
  instructionsMode: Schema.optional(Schema.Literals(["append", "replace"])),
  /** What the host knew of the moment, as its dispatch gave it. */
  context: Schema.optional(Schema.String),
  /** Its own data, as its dispatch gave it, for its tools and its check. */
  runData: Schema.optional(Schema.Unknown),
  /** The mode its dispatch asked for, as the harness names its modes. */
  mode: Schema.optional(Schema.String),
  /** The model's settings its dispatch gave, by their `id`, beside the effort. */
  modelOptions: Schema.optional(Schema.Record(Schema.String, Models.OptionValue)),
  /** The MCP servers its dispatch gave, over its agent's. */
  mcpServers: Schema.optional(Schema.Array(Harness.McpServerConfig)),
  /** Whether its workspace's files are kept before and after it, when its dispatch said. */
  checkpoints: Schema.optional(Schema.Boolean),
  /** The access its dispatch asked for, over its agent's. */
  access: Schema.optional(Events.RunAccess),
  /** For a run another run caused: the most it may do. */
  ceiling: Schema.optional(Events.Ceiling),
  /** The names of the tools its dispatch gave, in the dispatching process. */
  tools: Schema.optional(Schema.Array(Schema.String)),
  /** What its next turn takes, once it resumed with an input of its own (`run.resumed`). */
  resumeInput: Schema.optional(Events.TurnInput),
  attempts: Schema.Int,
  /** The model that answered, or the one trying, and its session. */
  model: Schema.optional(Schema.String),
  session: Schema.optional(Schema.String),
  settings: Schema.optional(Events.SessionSettings),
  text: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  cancelledBy: Schema.optional(Events.Actor),
  cancelReason: Schema.optional(Schema.String),
  supersededBy: Schema.optional(Schema.String),
  /** While it is paused: until when (ISO). */
  pausedUntil: Schema.optional(Schema.String),
  /** While it waits (for children, answers, signals, a time): what `run.waiting` said. */
  waiting: Schema.optional(
    Schema.Struct({
      wait: Schema.String,
      mode: Schema.Literals(["all", "any"]),
      targets: Schema.Array(Schema.String),
      requests: Schema.optional(Schema.Array(Schema.String)),
      signals: Schema.optional(Schema.Array(Schema.String)),
      until: Schema.optional(Schema.String),
    }),
  ),
  problems: Schema.Array(
    Schema.Struct({
      problem: Schema.String,
      details: Schema.optional(Schema.String),
      at: Schema.String,
    }),
  ),
  usage: Schema.optional(Events.UsageTotals),
  /**
   * What each model used, by its ref, failed attempts and all, whatever state the run is in: `usage`
   * is only what a run that succeeded says of itself. None in a run from before Nest kept it.
   */
  usageByModel: Schema.optional(Schema.Record(Schema.String, Events.UsageTotals)),
  /** What it did in its worktree: commits, branch, changes left uncommitted. */
  worktree: Schema.optional(Events.WorktreeReport),
  /** How many of its requests wait for an answer. */
  openRequests: Schema.Int,
  createdAt: Schema.String,
  /** When its first attempt started: what it waited in the queue ends there. */
  startedAt: Schema.optional(Schema.String),
  updatedAt: Schema.String,
  endedAt: Schema.optional(Schema.String),
});
export type Run = typeof Run.Type;

export const Request = Schema.Struct({
  id: Schema.String,
  run: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  kind: Events.RequestKind,
  status: Schema.Literals(["open", "resolved", "cancelled"]),
  /** What was asked, in the harness's schema. */
  payload: Schema.Unknown,
  response: Schema.optional(Schema.Unknown),
  resolvedBy: Schema.optional(Events.Actor),
  /** Why it was cancelled. */
  reason: Schema.optional(Schema.String),
  createdAt: Schema.String,
  resolvedAt: Schema.optional(Schema.String),
});
export type Request = typeof Request.Type;

/**
 * A message for a run's turn in progress, and what came of it. Open while `pending` (no harness
 * was asked) or `delivering` (a worker is asking one); any other status is its end.
 */
export const Steer = Schema.Struct({
  id: Schema.String,
  /** The `gseq` of its `steer.requested`: a run's steers are delivered in this order. */
  gseq: Schema.Int,
  run: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  status: Schema.Literals(["pending", "delivering", ...Events.SteerResult.literals]),
  input: Events.TurnInput,
  idempotencyKey: Schema.optional(Schema.String),
  by: Schema.optional(Events.Actor),
  /** `false`: when no turn takes it, it is `not_taken` and not queued. */
  queue: Schema.optional(Schema.Boolean),
  /** The worker that handed it over, by its lease's owner, and the turn it handed it to. */
  worker: Schema.optional(Schema.String),
  turn: Schema.optional(Schema.String),
  /** For `queued`: the run it became the message of. */
  queuedRun: Schema.optional(Schema.String),
  /** Why it was not accepted, as `steer.settled` says. */
  reason: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  createdAt: Schema.String,
  settledAt: Schema.optional(Schema.String),
});
export type Steer = typeof Steer.Type;

/** Whether nothing has come of a steer yet. */
export const isOpenSteer = (steer: Steer): boolean =>
  steer.status === "pending" || steer.status === "delivering";

// --- operational state -------------------------------------------------------------------------

/** A worker runs the run until `expiresAt`, unless it renews the lease. */
export const RunLease = Schema.Struct({
  run: Schema.String,
  owner: Schema.String,
  expiresAt: Schema.Number,
});
export type RunLease = typeof RunLease.Type;

/** A run's armed wait for runs it started (`targets`). */
export const RunWait = Schema.Struct({
  run: Schema.String,
  wait: Schema.String,
  mode: Schema.Literals(["all", "any"]),
  failFast: Schema.Boolean,
  timeoutAt: Schema.optional(Schema.Number),
  targets: Schema.Array(Schema.String),
});
export type RunWait = typeof RunWait.Type;

/**
 * Work for the worker, written in the transaction that causes it: resume a run, fire a schedule.
 * Claimed under a lease; completed (and removed), or failed and tried again from `runAt`.
 */
export const OutboxItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  /** At most one row not yet completed has a key. */
  dedupeKey: Schema.optional(Schema.String),
  runAt: Schema.Number,
  payload: Schema.Unknown,
  lease: Schema.optional(Schema.Struct({ owner: Schema.String, expiresAt: Schema.Number })),
  /** How many times it was claimed. */
  attempts: Schema.Int,
  /** How many times its work failed (given back with `fail`); none is 0. */
  failures: Schema.optional(Schema.Int),
  lastError: Schema.optional(Schema.String),
  /**
   * Set once the worker gave up on it: it is kept, never due again, to be seen; its key, moved
   * here, no longer holds back a new row.
   */
  parked: Schema.optional(
    Schema.Struct({ at: Schema.String, dedupeKey: Schema.optional(Schema.String) }),
  ),
  createdAt: Schema.String,
});
export type OutboxItem = typeof OutboxItem.Type;

/** When a parked row would be due: never. */
export const PARKED_AT = Number.MAX_SAFE_INTEGER;

/** What a schedule does with a time that comes while an execution of it has not ended. */
export const Overlap = Schema.Literals(["skip", "queue", "allow"]);
export type Overlap = typeof Overlap.Type;

/** What a schedule does with the times that passed while no worker ran. */
export const Misfire = Schema.Literals(["skip", "once", "catch-up"]);
export type Misfire = typeof Misfire.Type;

/** The thread its executions run on: one that is there, one of its own, or a new one each time. */
export const ScheduleContext = Schema.Literals(["current", "persistent", "fresh"]);
export type ScheduleContext = typeof ScheduleContext.Type;

/** Which ends of an execution are told to the `notify` thread. */
export const NotifyOn = Schema.Literals(["always", "failure", "never"]);
export type NotifyOn = typeof NotifyOn.Type;

/**
 * - `queued`: due, and waiting for an earlier execution to end (or, triggered, for the worker).
 * - `running`: it has a run that has not ended.
 * - `retrying`: its run failed, and it has another at `startAt`.
 * - `skipped`: it had no run; `reason` says why.
 * - the others: how its last run ended. One past the schedule's `timeout` is `failed`.
 */
export const ExecutionState = Schema.Literals([
  "queued",
  "running",
  "retrying",
  "skipped",
  ...Events.SettledState.literals,
]);
export type ExecutionState = typeof ExecutionState.Type;

/** One time a schedule was due, or was triggered by hand, and what came of it. */
export const ScheduleExecution = Schema.Struct({
  id: Schema.String,
  schedule: Schema.String,
  project: Schema.String,
  /** `due`: its time came. `manual`: someone triggered it. */
  trigger: Schema.Literals(["due", "manual"]),
  /** The time it was due, or was triggered at: epoch milliseconds. */
  scheduledFor: Schema.Number,
  state: ExecutionState,
  /**
   * Why it was skipped (`overlap`, `missed`, `paused`, `queue_full`) or failed without its run
   * saying so (`timeout`, `dispatch`).
   */
  reason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  /** Its runs, in order: the first, and one for each retry. */
  runs: Schema.Array(Schema.String),
  /** While `queued` or `retrying`: the earliest its next run starts, epoch milliseconds. */
  startAt: Schema.optional(Schema.Number),
  /** How long each of its runs may take, in milliseconds. */
  timeout: Schema.optional(Schema.Number),
  /** Its current run was stopped for taking longer than `timeout`. */
  timedOut: Schema.optional(Schema.Boolean),
  /** Who triggered it. */
  by: Schema.optional(Events.Actor),
  createdAt: Schema.String,
  startedAt: Schema.optional(Schema.String),
  endedAt: Schema.optional(Schema.String),
});
export type ScheduleExecution = typeof ScheduleExecution.Type;

/** The states of an execution that has not ended. */
export const OPEN_EXECUTION: ReadonlyArray<ExecutionState> = ["queued", "running", "retrying"];

/**
 * A schedule: when it fires, what it dispatches, and how it has gone. Every field added after the
 * first version is optional, so a schedule an older Nest wrote reads as it was.
 */
export const Schedule = Schema.Struct({
  id: Schema.String,
  /** What a person calls it. Not unique. */
  name: Schema.optional(Schema.String),
  project: Schema.String,
  agent: Schema.String,
  /** The thread it continues, by id or by key; neither starts a new thread each time. */
  thread: Schema.optional(Schema.String),
  threadKey: Schema.optional(Schema.String),
  /** `current` for `thread`, `persistent` for `threadKey`, `fresh` for neither. */
  context: Schema.optional(ScheduleContext),
  message: Schema.String,
  /** Repeats every so many milliseconds. */
  every: Schema.optional(Schema.Number),
  /** Fires once, then. */
  runAt: Schema.optional(Schema.Number),
  /** Repeats at the times a cron expression names, on the clock of `timezone` (IANA). */
  cron: Schema.optional(Schema.String),
  timezone: Schema.optional(Schema.String),
  /** It does not fire after this time (epoch milliseconds), nor more times than this. */
  until: Schema.optional(Schema.Number),
  maxExecutions: Schema.optional(Schema.Int),
  /** Default `allow`. */
  overlap: Schema.optional(Overlap),
  /** Default `once`. */
  misfire: Schema.optional(Misfire),
  /** How many more runs an execution that failed gets, the first after `delay` milliseconds, doubling. */
  retry: Schema.optional(Schema.Struct({ max: Schema.Int, delay: Schema.Number })),
  /** Suspends it once this many executions in a row failed. */
  suspendAfter: Schema.optional(Schema.Int),
  /** The thread told how executions ended. */
  notify: Schema.optional(
    Schema.Struct({
      thread: Schema.String,
      on: NotifyOn,
      /** For one an agent made: the most the telling run may do. */
      ceiling: Schema.optional(Events.Ceiling),
    }),
  ),
  enabled: Schema.Boolean,
  /** Why it is not enabled; none for one that is (or that an older Nest disabled). */
  stopped: Schema.optional(
    Schema.Struct({
      /**
       * `paused` (by someone), `completed` (its one time, or `maxExecutions`), `expired` (past
       * `until`), `failures` (`suspendAfter`), `thread` (archived or deleted), `cancelled` (the
       * run it belongs to was), `limit` (its tree's `maxRuns`), `error` (it can never fire).
       */
      reason: Schema.Literals([
        "paused",
        "completed",
        "expired",
        "failures",
        "thread",
        "cancelled",
        "limit",
        "error",
      ]),
      detail: Schema.optional(Schema.String),
      /** Who paused it: an agent does not start again what its host stopped. */
      by: Schema.optional(Events.Actor),
      at: Schema.String,
    }),
  ),
  /** When it fires next; none once it will not. */
  nextRunAt: Schema.optional(Schema.Number),
  /** The run that made it, for one an agent made. */
  ownerRun: Schema.optional(Schema.String),
  /** For one an agent made: the most its runs may do, which is what the owner run could. */
  ceiling: Schema.optional(Events.Ceiling),
  /** For one an agent made: the tree its runs fire in, and its limits. */
  tree: Schema.optional(Events.Tree),
  /** For one an agent made on its own agent's thread: the owner run's toolkits. */
  toolkits: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** The access and approvals its runs are dispatched with, over the agent's. */
  access: Schema.optional(Events.RunAccess),
  permissions: Schema.optional(Access.Permissions),
  /** What its runs are dispatched with, over the agent's: as a dispatch's. */
  model: Schema.optional(Schema.String),
  options: Schema.optional(Models.OptionsSchema),
  models: Schema.optional(Models.ListSchema),
  instructions: Schema.optional(Schema.String),
  workspace: Schema.optional(Events.WorkspaceChoice),
  ref: Schema.optional(Schema.String),
  /** How long each run may take in all, in milliseconds, from when it starts to work. */
  timeout: Schema.optional(Schema.Number),
  /**
   * For one an agent made that stands on its own (its toolkit's `scope: "project"`): the agent,
   * and the run it made it in. It outlives that run, unlike one with an `ownerRun`.
   */
  madeBy: Schema.optional(Schema.Struct({ agent: Schema.String, run: Schema.String })),
  /** How many times it fired (skipped times and triggers by hand are not counted). */
  executions: Schema.optional(Schema.Int),
  /** When an execution last started (epoch milliseconds), and its run. */
  lastRunAt: Schema.optional(Schema.Number),
  lastRun: Schema.optional(Schema.String),
  /** How the last execution to end did. */
  lastOutcome: Schema.optional(
    Schema.Struct({
      execution: Schema.String,
      state: Events.SettledState,
      reason: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
      at: Schema.String,
    }),
  ),
  consecutiveFailures: Schema.optional(Schema.Int),
  /** How many times it was changed (`update`): a firing prepared before a change starts over. */
  revision: Schema.optional(Schema.Int),
  createdBy: Schema.optional(Events.Actor),
  createdAt: Schema.String,
});
export type Schedule = typeof Schedule.Type;

/**
 * Something that happened outside Nest, as its host said (`nest.signal`): a name of the host's own
 * and what it carries, kept a while for whoever waits for it.
 */
export const Signal = Schema.Struct({
  /** Given by the sender, or made: sending one again with the same id is the same signal. */
  id: Schema.String,
  /** Its place among the store's signals: a later one has a higher number. */
  seq: Schema.Int,
  project: Schema.String,
  name: Schema.String,
  payload: Schema.optional(Schema.Unknown),
  at: Schema.String,
});
export type Signal = typeof Signal.Type;

/**
 * - `waiting`: not everything it follows has come.
 * - `met`: it has, or its time is up, and its thread is told once it is free.
 * - `told`: the thread was told, by `run`.
 * - `cancelled`, `dropped`: it tells nobody; `reason` says why.
 */
export const FollowState = Schema.Literals(["waiting", "met", "told", "cancelled", "dropped"]);
export type FollowState = typeof FollowState.Type;

/** What a follow has heard of a signal: the first that came. */
export const Heard = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  payload: Schema.optional(Schema.Unknown),
  at: Schema.String,
});
export type Heard = typeof Heard.Type;

/** When runs end, threads go quiet or signals come, tell a thread: once. */
export const Follow = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  /** What it waits for: runs to end, threads to have nothing left to do, signals to come. */
  runs: Schema.Array(Schema.String),
  threads: Schema.Array(Schema.String),
  signals: Schema.Array(Schema.String),
  mode: Schema.Literals(["all", "any"]),
  /** The thread it tells, and what it says before what came of what it follows. */
  thread: Schema.String,
  message: Schema.optional(Schema.String),
  state: FollowState,
  reason: Schema.optional(Schema.String),
  heard: Schema.Array(Heard),
  /** When it stops waiting (ISO) and tells what has come so far. */
  until: Schema.optional(Schema.String),
  /** Set on one whose time was up first. */
  timedOut: Schema.optional(Schema.Boolean),
  /** For one an agent's run made: the run, its tree, and the most what it starts may do. */
  ownerRun: Schema.optional(Schema.String),
  tree: Schema.optional(Events.Tree),
  ceiling: Schema.optional(Events.Ceiling),
  /** The run that told the thread. */
  run: Schema.optional(Schema.String),
  createdBy: Schema.optional(Events.Actor),
  createdAt: Schema.String,
  /** When it was met, cancelled or dropped. */
  endedAt: Schema.optional(Schema.String),
});
export type Follow = typeof Follow.Type;

/** What Nest knows of a workspace it made for a thread: a worktree. */
export const WorkspaceRecord = Schema.Struct({
  id: Schema.String,
  /** The thread it was made for. Other threads may continue in it. */
  thread: Schema.String,
  project: Schema.String,
  agent: Schema.String,
  kind: Schema.String,
  /** The directory its agent works in. */
  path: Schema.String,
  /** `thread`: until it is removed; `run`: removed when each run settles. */
  retain: Schema.Literals(["thread", "run"]),
  /** What finds it again: the repository, the worktree's directory, its branch and base. */
  details: Schema.Record(Schema.String, Schema.String),
  createdAt: Schema.String,
});
export type WorkspaceRecord = typeof WorkspaceRecord.Type;

/** A model, or every model of an account, is not tried until `until`, after a usage limit. */
export const Cooldown = Schema.Struct({
  /** The model's ref, or `harness/*` for a limit of the account the harness is signed in with. */
  model: Schema.String,
  until: Schema.Number,
  reason: Schema.optional(Schema.String),
  /** Which of the plan's windows ran out, where that is known: `five_hour`. */
  window: Schema.optional(Schema.String),
});
export type Cooldown = typeof Cooldown.Type;

/** Something a person set, by its key: what it holds is its module's (`Lineups`, `Usage`). */
export interface Setting {
  readonly key: string;
  readonly value: unknown;
}

/** The one worker of a store, until `expiresAt` unless it renews. */
export const WorkerLease = Schema.Struct({
  owner: Schema.String,
  expiresAt: Schema.Number,
  /** When this owner took it (ISO). */
  since: Schema.String,
});
export type WorkerLease = typeof WorkerLease.Type;

// --- filters -----------------------------------------------------------------------------------

export interface ThreadFilter {
  readonly project?: string;
  readonly agent?: string;
  /** Only archived threads (`true`), or only the others (`false`); both when absent. */
  readonly archived?: boolean;
  /** Deleted threads are left out unless this is `true`. */
  readonly deleted?: boolean;
  readonly limit?: number;
}

export interface RunFilter {
  readonly project?: string;
  readonly agent?: string;
  readonly thread?: string;
  readonly parentRun?: string;
  readonly rootRun?: string;
  readonly states?: ReadonlyArray<Events.RunState>;
  readonly idempotencyKey?: string;
  readonly supersede?: string;
  /** Dispatched at or after this ISO time. */
  readonly since?: string;
  /** Dispatch order: `asc` (the default) or `desc`. */
  readonly order?: "asc" | "desc";
  readonly limit?: number;
}

export interface RequestFilter {
  readonly project?: string;
  readonly thread?: string;
  readonly run?: string;
  readonly status?: Request["status"];
}

export interface SteerFilter {
  readonly project?: string;
  readonly thread?: string;
  readonly run?: string;
  readonly statuses?: ReadonlyArray<Steer["status"]>;
}

export interface FollowFilter {
  readonly project?: string;
  /** The thread it tells. */
  readonly thread?: string;
  readonly states?: ReadonlyArray<FollowState>;
}

export interface SignalFilter {
  readonly project: string;
  readonly name?: string;
  /** Those after this `seq`. */
  readonly after?: number;
  readonly limit?: number;
}

export interface ScheduleFilter {
  readonly project?: string;
  readonly thread?: string;
  readonly ownerRun?: string;
  readonly enabled?: boolean;
}

export interface ExecutionFilter {
  readonly schedule?: string;
  readonly states?: ReadonlyArray<ExecutionState>;
  /** The order they were made in: `asc` (the default) or `desc`. */
  readonly order?: "asc" | "desc";
  readonly limit?: number;
}

/** Whose events, and of which types. */
export interface EventScope {
  readonly project?: string | undefined;
  /** A thread's own events and its runs'. */
  readonly thread?: string | undefined;
  readonly run?: string | undefined;
  /** Only these event types. */
  readonly types?: ReadonlyArray<string> | undefined;
}

/** Which events: after a `gseq` (0, the default, is from the start), of a project, thread or run. */
export interface EventFilter extends EventScope {
  readonly after?: number | undefined;
}

// --- the service -------------------------------------------------------------------------------

type Read<A> = Effect.Effect<A, StoreError>;

export interface ThreadReads {
  readonly get: (id: string) => Read<Option.Option<Thread>>;
  /** The thread of a key, among threads not deleted. */
  readonly byKey: (key: {
    readonly project: string;
    readonly agent: string;
    readonly key: string;
  }) => Read<Option.Option<Thread>>;
  /** Most recently updated first. */
  readonly list: (filter?: ThreadFilter) => Read<ReadonlyArray<Thread>>;
}

export interface RunReads {
  readonly get: (id: string) => Read<Option.Option<Run>>;
  readonly list: (filter?: RunFilter) => Read<ReadonlyArray<Run>>;
  /** How many runs match: a run's children, a tree's runs, for the limits. */
  readonly count: (filter: RunFilter) => Read<number>;
  readonly lease: (run: string) => Read<Option.Option<RunLease>>;
  /** Run leases: of an owner, or those expired by now (a worker's to recover). */
  readonly leases: (filter?: {
    readonly owner?: string;
    readonly expired?: boolean;
  }) => Read<ReadonlyArray<RunLease>>;
}

export interface RunWrites {
  /** Takes a run's lease: when nobody holds it, it expired, or `owner` holds it already. */
  readonly acquireLease: (lease: {
    readonly run: string;
    readonly owner: string;
    readonly ttl: Duration.Input;
  }) => Read<boolean>;
  /** Renews every run lease `owner` holds; how many. */
  readonly renewLeases: (lease: {
    readonly owner: string;
    readonly ttl: Duration.Input;
  }) => Read<number>;
  readonly releaseLease: (lease: { readonly run: string; readonly owner: string }) => Read<boolean>;
}

export interface WaitReads {
  readonly get: (run: string) => Read<Option.Option<RunWait>>;
  /** The waits a run is a target of. */
  readonly waiters: (target: string) => Read<ReadonlyArray<RunWait>>;
}

export interface WaitWrites {
  /** Arms a run's wait, replacing one it had. */
  readonly arm: (wait: RunWait) => Read<void>;
  readonly clear: (run: string) => Read<Option.Option<RunWait>>;
}

export interface RequestReads {
  readonly get: (id: string) => Read<Option.Option<Request>>;
  readonly list: (filter?: RequestFilter) => Read<ReadonlyArray<Request>>;
}

export interface SteerReads {
  readonly get: (id: string) => Read<Option.Option<Steer>>;
  /** A run's steer by the caller's key for it. */
  readonly byKey: (key: {
    readonly run: string;
    readonly idempotencyKey: string;
  }) => Read<Option.Option<Steer>>;
  /** In the order they were asked for. */
  readonly list: (filter?: SteerFilter) => Read<ReadonlyArray<Steer>>;
}

export interface OutboxReads {
  readonly get: (id: string) => Read<Option.Option<OutboxItem>>;
  readonly byKey: (dedupeKey: string) => Read<Option.Option<OutboxItem>>;
  readonly list: (filter?: { readonly kind?: string }) => Read<ReadonlyArray<OutboxItem>>;
  /** When a row is next claimable: its `runAt`, or its lease's end. */
  readonly nextDue: Read<Option.Option<number>>;
}

export interface OutboxWrites {
  /** Adds a row, unless one with its `dedupeKey` is there: then that one, `added: false`. */
  readonly add: (item: {
    readonly kind: string;
    readonly payload: unknown;
    readonly runAt?: number;
    readonly dedupeKey?: string;
  }) => Read<{ readonly item: OutboxItem; readonly added: boolean }>;
  /** Leases the rows due now and not leased (or whose lease expired), earliest first. */
  readonly claim: (claim: {
    readonly owner: string;
    readonly lease: Duration.Input;
    readonly limit?: number;
    readonly kinds?: ReadonlyArray<string>;
  }) => Read<ReadonlyArray<OutboxItem>>;
  /** Removes a row `owner` holds the lease of; false when it holds none. */
  readonly complete: (item: { readonly id: string; readonly owner: string }) => Read<boolean>;
  /**
   * Gives a row back, to be tried from `retryAt` (now by default). A failure (the default) counts
   * in its `failures`; a row given back because it is not yet time for it (`failure: false`) does
   * not.
   */
  readonly fail: (item: {
    readonly id: string;
    readonly owner: string;
    readonly error: string;
    readonly retryAt?: number;
    readonly failure?: boolean;
  }) => Read<boolean>;
  readonly remove: (id: string) => Read<boolean>;
  /**
   * Gives up on a row `owner` holds the lease of: kept with its error, never due again, and its
   * key freed. False when it holds none.
   */
  readonly park: (item: {
    readonly id: string;
    readonly owner: string;
    readonly error: string;
  }) => Read<boolean>;
}

export interface ScheduleReads {
  readonly get: (id: string) => Read<Option.Option<Schedule>>;
  readonly list: (filter?: ScheduleFilter) => Read<ReadonlyArray<Schedule>>;
  /** Enabled schedules whose `nextRunAt` has come, earliest first. */
  readonly due: (options?: { readonly limit?: number }) => Read<ReadonlyArray<Schedule>>;
  readonly execution: (id: string) => Read<Option.Option<ScheduleExecution>>;
  readonly executions: (filter?: ExecutionFilter) => Read<ReadonlyArray<ScheduleExecution>>;
}

export interface ScheduleWrites {
  readonly put: (schedule: Schedule) => Read<void>;
  /** Removes a schedule and its executions. */
  readonly remove: (id: string) => Read<boolean>;
  readonly putExecution: (execution: ScheduleExecution) => Read<void>;
}

export interface FollowReads {
  readonly get: (id: string) => Read<Option.Option<Follow>>;
  /** The oldest first. */
  readonly list: (filter?: FollowFilter) => Read<ReadonlyArray<Follow>>;
}

export interface FollowWrites {
  readonly put: (follow: Follow) => Read<void>;
  /** Removes those that ended before a time (ISO). */
  readonly prune: (before: string) => Read<void>;
}

export interface SignalReads {
  readonly byId: (signal: {
    readonly project: string;
    readonly id: string;
  }) => Read<Option.Option<Signal>>;
  /** In the order they came. */
  readonly list: (filter: SignalFilter) => Read<ReadonlyArray<Signal>>;
  /** The `seq` of the last one that came; 0 before the first. */
  readonly last: Read<number>;
}

export interface SignalWrites {
  readonly add: (signal: Omit<Signal, "seq">) => Read<Signal>;
  /** Removes those that came before a time (ISO). */
  readonly prune: (before: string) => Read<void>;
}

export interface WorkspaceReads {
  readonly get: (id: string) => Read<Option.Option<WorkspaceRecord>>;
  readonly list: (filter?: {
    readonly thread?: string;
    readonly project?: string;
  }) => Read<ReadonlyArray<WorkspaceRecord>>;
}

export interface WorkspaceWrites {
  readonly put: (record: WorkspaceRecord) => Read<void>;
  readonly remove: (id: string) => Read<boolean>;
}

export interface CooldownReads {
  /** The cooldowns not over yet. */
  readonly list: Read<ReadonlyArray<Cooldown>>;
}

export interface CooldownWrites {
  readonly set: (cooldown: Cooldown) => Read<void>;
  readonly clear: (model: string) => Read<void>;
}

export interface SettingReads {
  readonly get: (key: string) => Read<Option.Option<Setting>>;
  /** Those whose key starts with `prefix`, by key. */
  readonly list: (prefix: string) => Read<ReadonlyArray<Setting>>;
}

export interface SettingWrites {
  /** `value` is JSON. */
  readonly set: (key: string, value: unknown) => Read<void>;
  readonly clear: (key: string) => Read<void>;
}

export interface WorkerReads {
  /** Who is the worker, while its lease has not expired. */
  readonly holder: Read<Option.Option<WorkerLease>>;
}

export interface WorkerWrites {
  /** Takes the lease when nobody holds it, it expired, or `owner` holds it already. */
  readonly acquire: (lease: {
    readonly owner: string;
    readonly ttl: Duration.Input;
  }) => Read<{ readonly acquired: boolean; readonly lease: WorkerLease }>;
  /** False when `owner` no longer holds it. */
  readonly renew: (lease: {
    readonly owner: string;
    readonly ttl: Duration.Input;
  }) => Read<boolean>;
  readonly release: (owner: string) => Read<boolean>;
}

/** What can be read, outside a transaction (what is committed) or inside one (with its writes). */
export interface Reads {
  readonly threads: ThreadReads;
  readonly runs: RunReads;
  readonly waits: WaitReads;
  readonly requests: RequestReads;
  readonly steers: SteerReads;
  readonly outbox: OutboxReads;
  readonly schedules: ScheduleReads;
  readonly follows: FollowReads;
  readonly signals: SignalReads;
  readonly workspaces: WorkspaceReads;
  readonly cooldowns: CooldownReads;
  readonly settings: SettingReads;
  readonly worker: WorkerReads;
  /** A stream's events, oldest first, after its `seq` `after` (from the start by default). */
  readonly stream: (
    stream: Events.StreamRef,
    options?: { readonly after?: number; readonly limit?: number },
  ) => Read<ReadonlyArray<Events.Stored>>;
  /** The events that match, in `gseq` order: after `after` (from the start), at most `limit`. */
  readonly page: (
    query: EventFilter & { readonly limit: number },
  ) => Read<ReadonlyArray<Events.Stored>>;
  /** The last `gseq` (0 when there are none): where a feed of new events starts. */
  readonly head: Read<number>;
}

/**
 * A transaction: what it reads includes what it wrote. It commits when the function given to
 * `transaction` succeeds, and rolls back whole when it fails or is interrupted. The function does
 * nothing but read and write through it: another process waits for the write lock meanwhile, and
 * the store's own reads see only what is committed. A transaction begun inside another of the
 * same store fails rather than wait for it.
 */
export interface Tx extends Omit<
  Reads,
  | "runs"
  | "waits"
  | "outbox"
  | "schedules"
  | "follows"
  | "signals"
  | "workspaces"
  | "cooldowns"
  | "settings"
  | "worker"
> {
  /** The transaction's time, epoch milliseconds: every event it appends is at it. */
  readonly now: number;
  /**
   * Appends events to a stream, numbered after its last, and folds them into the projections.
   * A thread's stream begins with `thread.created`, a run's with `run.started`.
   */
  readonly append: (
    stream: Events.StreamRef,
    events: ReadonlyArray<Events.Fields>,
  ) => Effect.Effect<ReadonlyArray<Events.Stored>, StoreError | ThreadKeyTaken>;
  readonly runs: RunReads & RunWrites;
  readonly waits: WaitReads & WaitWrites;
  readonly outbox: OutboxReads & OutboxWrites;
  readonly schedules: ScheduleReads & ScheduleWrites;
  readonly follows: FollowReads & FollowWrites;
  readonly signals: SignalReads & SignalWrites;
  readonly workspaces: WorkspaceReads & WorkspaceWrites;
  readonly cooldowns: CooldownReads & CooldownWrites;
  readonly settings: SettingReads & SettingWrites;
  readonly worker: WorkerReads & WorkerWrites;
}

export class Store extends Context.Service<
  Store,
  Reads & {
    /** Runs `f` in one write transaction. */
    readonly transaction: <A, E, R>(
      f: (tx: Tx) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | StoreError, R>;
    /**
     * The events that match, in `gseq` order: those stored, then each new one as it is
     * committed, by this process or another, with no gap and none twice. It does not end.
     */
    readonly events: (filter?: EventFilter) => Stream.Stream<Events.Stored, StoreError>;
    /** Folds every event again into new thread, run, request and steer projections. */
    readonly rebuild: Effect.Effect<void, StoreError>;
    /**
     * The files and directories the store keeps itself in, as absolute paths: a database, its
     * journal, the attachments beside it. None for a store in memory. A workspace holding one
     * leaves them out of what it captures and restores.
     */
    readonly ownedPaths?: ReadonlyArray<string>;
  }
>()("nest/Store") {}

// --- fencing and retries -------------------------------------------------------------------------
//
// A worker writes for a run only while it holds the run's lease, and does its own work (taking
// runs, the outbox, schedules) only while it holds the worker lease: each such transaction checks
// the lease first, so a worker that lost one (its lease ran out and another took over) writes
// nothing more for it.

/** Fails the transaction unless `owner` holds `run`'s lease (whether or not it ran out yet). */
export const holdsRun = (
  tx: Tx,
  run: string,
  owner: string,
): Effect.Effect<void, LeaseLost | StoreError> =>
  Effect.flatMap(tx.runs.lease(run), (lease) =>
    Option.isSome(lease) && lease.value.owner === owner
      ? Effect.void
      : Effect.fail(new LeaseLost({ owner, run })),
  );

/** Fails the transaction unless `owner` holds the store's worker lease, and it has not run out. */
export const holdsWorker = (tx: Tx, owner: string): Effect.Effect<void, LeaseLost | StoreError> =>
  Effect.flatMap(tx.worker.holder, (lease) =>
    Option.isSome(lease) && lease.value.owner === owner
      ? Effect.void
      : Effect.fail(new LeaseLost({ owner })),
  );

/** A store error that may pass: the write lock held too long, or a failure of the backend. */
export const isTransient = (error: unknown): error is StoreError =>
  Predicate.isTagged(error, "StoreError") &&
  Predicate.hasProperty(error, "reason") &&
  (error.reason === "busy" || error.reason === "failed");

const RETRY_FIRST = 10;
const RETRY_MOST = 1000;

/**
 * Runs `effect` again while it fails with a transient store error, pausing 10 ms doubling to a
 * second: for a write that must not be dropped. It ends when it succeeds, fails otherwise, or is
 * interrupted (its worker stopped, or lost the lease it wrote under).
 */
export const retryTransient = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const attempt = (pause: number): Effect.Effect<A, E, R> =>
    Effect.catch(effect, (error) =>
      isTransient(error)
        ? Effect.andThen(
            Effect.sleep(Duration.millis(pause)),
            Effect.suspend(() => attempt(Math.min(pause * 2, RETRY_MOST))),
          )
        : Effect.fail(error),
    );
  return attempt(RETRY_FIRST);
};

/** The stores whose transaction the current fiber is in: a nested one would wait for itself. */
const Within = Context.Reference<ReadonlySet<object>>("nest/Store/Within", {
  defaultValue: () => new Set(),
});

// --- drivers -----------------------------------------------------------------------------------

/** An event as a driver is given it to insert: all but its `gseq`, which the driver assigns. */
export type NewEvent = Omit<Events.Stored, "gseq">;

/** What `events` asks a driver: matching events after `after`, at most `limit`, in order. */
export interface EventQuery extends EventFilter {
  readonly after: number;
  readonly limit: number;
}

/**
 * Rows, read and written synchronously; a read gives `undefined` when there is none. A driver
 * decodes what it reads from outside the process with the schemas here (`rowDecoder`), and throws
 * only when it fails.
 */
export interface Ops {
  readonly lastSeq: (stream: Events.StreamRef) => number;
  readonly insertEvent: (event: NewEvent) => number;
  readonly events: (query: EventQuery) => ReadonlyArray<Events.Stored>;
  readonly streamEvents: (
    stream: Events.StreamRef,
    after: number,
    limit: number | undefined,
  ) => ReadonlyArray<Events.Stored>;
  readonly head: () => number;

  readonly thread: (id: string) => Thread | undefined;
  readonly threadByKey: (project: string, agent: string, key: string) => Thread | undefined;
  readonly threads: (filter: ThreadFilter) => ReadonlyArray<Thread>;
  readonly putThread: (thread: Thread) => void;
  readonly run: (id: string) => Run | undefined;
  readonly runs: (filter: RunFilter) => ReadonlyArray<Run>;
  readonly countRuns: (filter: RunFilter) => number;
  readonly activeRun: (thread: string) => Run | undefined;
  readonly putRun: (run: Run) => void;
  readonly request: (id: string) => Request | undefined;
  readonly requests: (filter: RequestFilter) => ReadonlyArray<Request>;
  readonly putRequest: (request: Request) => void;
  readonly steer: (id: string) => Steer | undefined;
  readonly steerByKey: (run: string, idempotencyKey: string) => Steer | undefined;
  readonly steers: (filter: SteerFilter) => ReadonlyArray<Steer>;
  readonly putSteer: (steer: Steer) => void;
  /** Removes every thread, run, request and steer projection, for a rebuild. */
  readonly clearProjections: () => void;

  readonly runLease: (run: string) => RunLease | undefined;
  readonly runLeases: (filter: {
    readonly owner?: string;
    readonly expiredBy?: number;
  }) => ReadonlyArray<RunLease>;
  readonly putRunLease: (lease: RunLease) => void;
  readonly deleteRunLease: (run: string) => void;

  readonly wait: (run: string) => RunWait | undefined;
  readonly waiters: (target: string) => ReadonlyArray<RunWait>;
  readonly putWait: (wait: RunWait) => void;
  readonly deleteWait: (run: string) => void;

  readonly outboxItem: (id: string) => OutboxItem | undefined;
  readonly outboxByKey: (dedupeKey: string) => OutboxItem | undefined;
  readonly outbox: (filter: { readonly kind?: string }) => ReadonlyArray<OutboxItem>;
  /** Rows with `runAt <= now` and no lease, or one that ended by `now`; by `runAt`, then age. */
  readonly dueOutbox: (
    now: number,
    limit: number,
    kinds: ReadonlyArray<string> | undefined,
  ) => ReadonlyArray<OutboxItem>;
  /** The least of each row's `runAt`, or its lease's end when later. */
  readonly nextOutbox: () => number | undefined;
  readonly putOutbox: (item: OutboxItem) => void;
  readonly deleteOutbox: (id: string) => void;

  readonly schedule: (id: string) => Schedule | undefined;
  readonly schedules: (filter: ScheduleFilter) => ReadonlyArray<Schedule>;
  readonly dueSchedules: (now: number, limit: number) => ReadonlyArray<Schedule>;
  readonly putSchedule: (schedule: Schedule) => void;
  /** Its executions go with it. */
  readonly deleteSchedule: (id: string) => void;
  readonly execution: (id: string) => ScheduleExecution | undefined;
  readonly executions: (filter: ExecutionFilter) => ReadonlyArray<ScheduleExecution>;
  readonly putExecution: (execution: ScheduleExecution) => void;

  readonly follow: (id: string) => Follow | undefined;
  readonly follows: (filter: FollowFilter) => ReadonlyArray<Follow>;
  readonly putFollow: (follow: Follow) => void;
  readonly pruneFollows: (before: string) => void;

  readonly signalById: (project: string, id: string) => Signal | undefined;
  readonly signals: (filter: SignalFilter) => ReadonlyArray<Signal>;
  readonly lastSignal: () => number;
  readonly insertSignal: (signal: Omit<Signal, "seq">) => number;
  readonly pruneSignals: (before: string) => void;

  readonly workspace: (id: string) => WorkspaceRecord | undefined;
  readonly workspaces: (filter: {
    readonly thread?: string;
    readonly project?: string;
  }) => ReadonlyArray<WorkspaceRecord>;
  readonly putWorkspace: (record: WorkspaceRecord) => void;
  readonly deleteWorkspace: (id: string) => void;

  readonly cooldowns: (now: number) => ReadonlyArray<Cooldown>;
  readonly putCooldown: (cooldown: Cooldown) => void;
  readonly deleteCooldown: (model: string) => void;

  readonly setting: (key: string) => Setting | undefined;
  readonly settings: (prefix: string) => ReadonlyArray<Setting>;
  readonly putSetting: (setting: Setting) => void;
  readonly deleteSetting: (key: string) => void;

  readonly worker: () => WorkerLease | undefined;
  readonly putWorker: (lease: WorkerLease) => void;
  readonly deleteWorker: () => void;
}

/** A storage backend, as the store sees it. */
export interface Driver {
  /** Reads what is committed. */
  readonly reader: Ops;
  /**
   * Begins a write transaction and gives what reads and writes in it, or `undefined` when
   * another process holds the write lock: the store tries again shortly.
   */
  readonly begin: () => Ops | undefined;
  readonly commit: () => void;
  readonly rollback: () => void;
  /**
   * A number that changes when another process commits, for a backend several processes share;
   * `events` checks it every `pollInterval` while it waits for new events.
   */
  readonly changes?: () => number;
  readonly close: () => void;
  /** The files the backend keeps the store in, as absolute paths: the store's `ownedPaths`. */
  readonly ownedPaths?: ReadonlyArray<string>;
}

export interface Options {
  /** How often a feed checks for events another process wrote. 200 ms by default. */
  readonly pollInterval?: Duration.Input;
  /** How long a transaction waits for another process's write lock. 5 seconds by default. */
  readonly busyTimeout?: Duration.Input;
}

const PAGE = 256;
const DEFAULT_POLL = 200;
const DEFAULT_BUSY = 5000;

/** A failure in a store's synchronous code, turned into its error at the edge. */
class Failure extends Error {
  readonly _tag = "StoreFailure";
  readonly reason: StoreError["reason"];
  readonly detail: string | undefined;
  readonly taken: ThreadKeyTaken | undefined;
  constructor(
    reason: StoreError["reason"],
    detail?: string,
    options?: { readonly cause?: unknown; readonly taken?: ThreadKeyTaken },
  ) {
    super(detail ?? reason, { cause: options?.cause });
    this.reason = reason;
    this.detail = detail;
    this.taken = options?.taken;
  }
}

const isFailure = (cause: unknown): cause is Failure => Predicate.isTagged(cause, "StoreFailure");

const storeErrorOf = (operation: string, cause: unknown): StoreError =>
  isFailure(cause)
    ? new StoreError({
        operation,
        reason: cause.reason,
        ...(cause.detail === undefined ? {} : { detail: cause.detail }),
        ...(cause.cause === undefined ? {} : { cause: cause.cause }),
      })
    : new StoreError({ operation, reason: "failed", cause });

/**
 * Reads a row a driver got from outside the process (a file, another process's write) with its
 * schema; a row that does not decode makes the operation fail as `corrupt`.
 */
export const rowDecoder = <A>(schema: Schema.Codec<A, unknown>, what: string) => {
  const decode = Schema.decodeUnknownExit(schema);
  return (row: unknown): A => {
    const exit = decode(row);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw corrupt(what, exit.cause);
  };
};

/** What a driver throws for a row that is not what a store writes. */
export const corrupt = (what: string, cause?: unknown): Error =>
  new Failure("corrupt", `a stored ${what} does not decode`, { cause });

const millisOf = (ttl: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(ttl));
const isoOf = (millis: number) => new Date(millis).toISOString();

/** The fold's view of the projections, over a driver's rows. */
const viewOf = (ops: Ops): Projection.View => ({
  thread: ops.thread,
  threadByKey: ops.threadByKey,
  putThread: ops.putThread,
  run: ops.run,
  putRun: ops.putRun,
  activeRun: ops.activeRun,
  request: ops.request,
  putRequest: ops.putRequest,
  openRequests: (run) => ops.requests({ run, status: "open" }),
  steer: ops.steer,
  steerByKey: ops.steerByKey,
  putSteer: ops.putSteer,
});

/** An event's fields as JSON: what a backend stores, the same in each. */
const jsonFields = (fields: Events.Fields): Events.Fields => {
  const text = JSON.stringify(fields);
  if (text === undefined) {
    throw new Failure("invalid", "an event is not JSON");
  }
  const read: unknown = JSON.parse(text);
  if (!Events.isFields(read)) {
    throw corrupt("event");
  }
  return read;
};

/** After these, no subagent or workflow of the run's harness works: its turn, or the run, has ended. */
const ENDS_SUBAGENTS: ReadonlySet<string> = new Set([
  "turn.completed",
  "attempt.failed",
  "run.resumed",
  ...Events.SETTLE_TYPES,
]);

/**
 * What ends the subagents and workflows that a run's last events left running, written before
 * `event` where none works after it: however the turn or the run ended (a cancel, a worker that
 * died), none of them looks as if it ran on.
 */
const subagentEnds = (
  ops: Ops,
  stream: Events.StreamRef,
  event: Events.Fields,
): ReadonlyArray<Events.Fields> => {
  if (stream.kind !== "run" || !ENDS_SUBAGENTS.has(event.type)) {
    return [];
  }
  const running = new Map<unknown, boolean>();
  const told = ops.events({
    run: stream.id,
    types: ["subagent.updated", "workflow.updated"],
    after: 0,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const workflows = new Map<unknown, unknown>();
  for (const { event: earlier } of told) {
    if (earlier.type === "workflow.updated") {
      const { workflow, state } = earlier;
      workflows.set(workflow, state ?? workflows.get(workflow) ?? "running");
      continue;
    }
    const { agent, state } = earlier;
    running.set(agent, state === undefined ? (running.get(agent) ?? true) : state !== "idle");
  }
  return [
    ...[...running].flatMap(([agent, still]) =>
      still ? [{ type: "subagent.updated", agent, state: "idle", stopReason: "cancelled" }] : [],
    ),
    ...[...workflows].flatMap(([workflow, state]) =>
      state === "running" ? [{ type: "workflow.updated", workflow, state: "cancelled" }] : [],
    ),
  ];
};

/**
 * Appends events through `ops`, folding each as it goes, with what ends a run's subagents before
 * an event none of them works after.
 */
const appendWith = (
  ops: Ops,
  now: number,
  stream: Events.StreamRef,
  events: ReadonlyArray<Events.Fields>,
): ReadonlyArray<Events.Stored> => {
  const view = viewOf(ops);
  const at = isoOf(now);
  let seq = ops.lastSeq(stream);
  const stored: Array<Events.Stored> = [];
  const append = (given: Events.Fields) => {
    const fields = jsonFields(given);
    const event = Events.eventOf(fields);
    if (event === undefined && Events.isKnownType(fields.type)) {
      throw new Failure("invalid", `the ${fields.type} event does not match its schema`);
    }
    seq += 1;
    const owner = Projection.ownerOf(view, stream, fields, event, seq);
    if (Projection.isProblem(owner)) {
      throw failureOf(owner);
    }
    const added: NewEvent = {
      stream,
      seq,
      at,
      project: owner.project,
      thread: owner.thread,
      ...(owner.run === undefined ? {} : { run: owner.run }),
      event: fields,
    };
    const one: Events.Stored = { gseq: ops.insertEvent(added), ...added };
    const problem = Projection.apply(view, one, event);
    if (problem !== undefined) {
      throw failureOf(problem);
    }
    stored.push(one);
  };
  for (const event of events) {
    subagentEnds(ops, stream, event).forEach(append);
    append(event);
  }
  return stored;
};

const failureOf = (problem: Projection.Problem): Failure =>
  problem.reason === "invalid"
    ? new Failure("invalid", problem.detail)
    : new Failure("invalid", "the thread's key is taken", {
        taken: new ThreadKeyTaken({
          project: problem.project,
          agent: problem.agent,
          key: problem.key,
          thread: problem.thread,
        }),
      });

/** The store's reads over `ops`, with `now` for those that depend on the time. */
const readsOver = (
  sync: <A>(operation: string, body: () => A) => Read<A>,
  ops: () => Ops,
  now: Effect.Effect<number>,
): Reads => {
  const timed = <A>(operation: string, body: (now: number) => A) =>
    Effect.flatMap(now, (millis) => sync(operation, () => body(millis)));
  return {
    threads: {
      get: (id) => sync("threads.get", () => Option.fromUndefinedOr(ops().thread(id))),
      byKey: ({ project, agent, key }) =>
        sync("threads.byKey", () => Option.fromUndefinedOr(ops().threadByKey(project, agent, key))),
      list: (filter = {}) => sync("threads.list", () => ops().threads(filter)),
    },
    runs: {
      get: (id) => sync("runs.get", () => Option.fromUndefinedOr(ops().run(id))),
      list: (filter = {}) => sync("runs.list", () => ops().runs(filter)),
      count: (filter) => sync("runs.count", () => ops().countRuns(filter)),
      lease: (run) => sync("runs.lease", () => Option.fromUndefinedOr(ops().runLease(run))),
      leases: (filter = {}) =>
        timed("runs.leases", (millis) =>
          ops()
            .runLeases({
              ...(filter.owner === undefined ? {} : { owner: filter.owner }),
              ...(filter.expired === true ? { expiredBy: millis } : {}),
            })
            .filter((lease) => filter.expired !== false || lease.expiresAt > millis),
        ),
    },
    waits: {
      get: (run) => sync("waits.get", () => Option.fromUndefinedOr(ops().wait(run))),
      waiters: (target) => sync("waits.waiters", () => ops().waiters(target)),
    },
    requests: {
      get: (id) => sync("requests.get", () => Option.fromUndefinedOr(ops().request(id))),
      list: (filter = {}) => sync("requests.list", () => ops().requests(filter)),
    },
    steers: {
      get: (id) => sync("steers.get", () => Option.fromUndefinedOr(ops().steer(id))),
      byKey: ({ run, idempotencyKey }) =>
        sync("steers.byKey", () => Option.fromUndefinedOr(ops().steerByKey(run, idempotencyKey))),
      list: (filter = {}) => sync("steers.list", () => ops().steers(filter)),
    },
    outbox: {
      get: (id) => sync("outbox.get", () => Option.fromUndefinedOr(ops().outboxItem(id))),
      byKey: (key) => sync("outbox.byKey", () => Option.fromUndefinedOr(ops().outboxByKey(key))),
      list: (filter = {}) => sync("outbox.list", () => ops().outbox(filter)),
      nextDue: sync("outbox.nextDue", () => Option.fromUndefinedOr(ops().nextOutbox())),
    },
    schedules: {
      get: (id) => sync("schedules.get", () => Option.fromUndefinedOr(ops().schedule(id))),
      list: (filter = {}) => sync("schedules.list", () => ops().schedules(filter)),
      due: (options = {}) =>
        timed("schedules.due", (millis) => ops().dueSchedules(millis, options.limit ?? PAGE)),
      execution: (id) =>
        sync("schedules.execution", () => Option.fromUndefinedOr(ops().execution(id))),
      executions: (filter = {}) => sync("schedules.executions", () => ops().executions(filter)),
    },
    follows: {
      get: (id) => sync("follows.get", () => Option.fromUndefinedOr(ops().follow(id))),
      list: (filter = {}) => sync("follows.list", () => ops().follows(filter)),
    },
    signals: {
      byId: ({ project, id }) =>
        sync("signals.byId", () => Option.fromUndefinedOr(ops().signalById(project, id))),
      list: (filter) => sync("signals.list", () => ops().signals(filter)),
      last: sync("signals.last", () => ops().lastSignal()),
    },
    workspaces: {
      get: (id) => sync("workspaces.get", () => Option.fromUndefinedOr(ops().workspace(id))),
      list: (filter = {}) => sync("workspaces.list", () => ops().workspaces(filter)),
    },
    cooldowns: {
      list: timed("cooldowns.list", (millis) => ops().cooldowns(millis)),
    },
    settings: {
      get: (key) => sync("settings.get", () => Option.fromUndefinedOr(ops().setting(key))),
      list: (prefix) => sync("settings.list", () => ops().settings(prefix)),
    },
    worker: {
      holder: timed("worker.holder", (millis) => {
        const lease = ops().worker();
        return lease === undefined || lease.expiresAt <= millis
          ? Option.none()
          : Option.some(lease);
      }),
    },
    stream: (stream, options = {}) =>
      sync("stream", () => ops().streamEvents(stream, options.after ?? -1, options.limit)),
    page: (query) => sync("page", () => ops().events({ ...query, after: query.after ?? 0 })),
    head: sync("head", () => ops().head()),
  };
};

/** A transaction's reads and writes over the driver's `ops` for it. */
const txOver = (
  sync: <A>(operation: string, body: () => A) => Read<A>,
  ops: Ops,
  now: number,
  /** Where the events it appends go, for the feeds once it commits. */
  appended: Array<Events.Stored>,
): Tx => {
  const reads = readsOver(sync, () => ops, Effect.succeed(now));
  const runExists = (run: string) => {
    if (ops.run(run) === undefined) {
      throw new Failure("invalid", `there is no run ${run}`);
    }
  };
  /** Does `f` to a row `owner` holds the lease of; false when it holds none. */
  const withLease = (id: string, owner: string, f: (item: OutboxItem) => void) => {
    const item = ops.outboxItem(id);
    if (item?.lease?.owner !== owner) {
      return false;
    }
    f(item);
    return true;
  };
  return {
    ...reads,
    now,
    append: (stream, events) =>
      Effect.try({
        try: () => {
          const stored = appendWith(ops, now, stream, events);
          appended.push(...stored);
          return stored;
        },
        catch: (cause) =>
          isFailure(cause) && cause.taken !== undefined
            ? cause.taken
            : storeErrorOf("append", cause),
      }),
    runs: {
      ...reads.runs,
      acquireLease: ({ run, owner, ttl }) =>
        sync("runs.acquireLease", () => {
          runExists(run);
          const held = ops.runLease(run);
          if (held !== undefined && held.owner !== owner && held.expiresAt > now) {
            return false;
          }
          ops.putRunLease({ run, owner, expiresAt: now + millisOf(ttl) });
          return true;
        }),
      renewLeases: ({ owner, ttl }) =>
        sync("runs.renewLeases", () => {
          const held = ops.runLeases({ owner });
          for (const lease of held) {
            ops.putRunLease({ ...lease, expiresAt: now + millisOf(ttl) });
          }
          return held.length;
        }),
      releaseLease: ({ run, owner }) =>
        sync("runs.releaseLease", () => {
          const held = ops.runLease(run);
          if (held?.owner !== owner) {
            return false;
          }
          ops.deleteRunLease(run);
          return true;
        }),
    },
    waits: {
      ...reads.waits,
      arm: (wait) =>
        sync("waits.arm", () => {
          runExists(wait.run);
          ops.putWait(wait);
        }),
      clear: (run) =>
        sync("waits.clear", () => {
          const wait = Option.fromUndefinedOr(ops.wait(run));
          if (Option.isSome(wait)) {
            ops.deleteWait(run);
          }
          return wait;
        }),
    },
    outbox: {
      ...reads.outbox,
      add: ({ kind, payload, runAt, dedupeKey }) =>
        sync("outbox.add", () => {
          if (dedupeKey !== undefined) {
            const existing = ops.outboxByKey(dedupeKey);
            if (existing !== undefined) {
              return { item: existing, added: false };
            }
          }
          const item: OutboxItem = {
            id: Events.makeId("obx"),
            kind,
            ...(dedupeKey === undefined ? {} : { dedupeKey }),
            runAt: runAt ?? now,
            payload,
            attempts: 0,
            createdAt: isoOf(now),
          };
          ops.putOutbox(item);
          return { item, added: true };
        }),
      claim: ({ owner, lease, limit, kinds }) =>
        sync("outbox.claim", () => {
          const expiresAt = now + millisOf(lease);
          return ops.dueOutbox(now, limit ?? PAGE, kinds).map((item) => {
            const claimed: OutboxItem = {
              ...item,
              lease: { owner, expiresAt },
              attempts: item.attempts + 1,
            };
            ops.putOutbox(claimed);
            return claimed;
          });
        }),
      complete: ({ id, owner }) =>
        sync("outbox.complete", () => withLease(id, owner, () => ops.deleteOutbox(id))),
      fail: ({ id, owner, error, retryAt, failure }) =>
        sync("outbox.fail", () =>
          withLease(id, owner, (item) => {
            const { lease: _lease, ...rest } = item;
            ops.putOutbox({
              ...rest,
              runAt: retryAt ?? now,
              lastError: error,
              ...(failure === false ? {} : { failures: (item.failures ?? 0) + 1 }),
            });
          }),
        ),
      remove: (id) =>
        sync("outbox.remove", () => {
          const found = ops.outboxItem(id) !== undefined;
          ops.deleteOutbox(id);
          return found;
        }),
      park: ({ id, owner, error }) =>
        sync("outbox.park", () =>
          withLease(id, owner, (item) => {
            const { lease: _lease, dedupeKey, ...rest } = item;
            ops.putOutbox({
              ...rest,
              runAt: PARKED_AT,
              lastError: error,
              // The failure it is parked after counts.
              failures: (item.failures ?? 0) + 1,
              parked: { at: isoOf(now), ...(dedupeKey === undefined ? {} : { dedupeKey }) },
            });
          }),
        ),
    },
    schedules: {
      ...reads.schedules,
      put: (schedule) => sync("schedules.put", () => ops.putSchedule(schedule)),
      remove: (id) =>
        sync("schedules.remove", () => {
          const found = ops.schedule(id) !== undefined;
          ops.deleteSchedule(id);
          return found;
        }),
      putExecution: (execution) =>
        sync("schedules.putExecution", () => ops.putExecution(execution)),
    },
    follows: {
      ...reads.follows,
      put: (follow) => sync("follows.put", () => ops.putFollow(follow)),
      prune: (before) => sync("follows.prune", () => ops.pruneFollows(before)),
    },
    signals: {
      ...reads.signals,
      add: (signal) => sync("signals.add", () => ({ ...signal, seq: ops.insertSignal(signal) })),
      prune: (before) => sync("signals.prune", () => ops.pruneSignals(before)),
    },
    workspaces: {
      ...reads.workspaces,
      put: (record) => sync("workspaces.put", () => ops.putWorkspace(record)),
      remove: (id) =>
        sync("workspaces.remove", () => {
          const found = ops.workspace(id) !== undefined;
          ops.deleteWorkspace(id);
          return found;
        }),
    },
    cooldowns: {
      ...reads.cooldowns,
      set: (cooldown) => sync("cooldowns.set", () => ops.putCooldown(cooldown)),
      clear: (model) => sync("cooldowns.clear", () => ops.deleteCooldown(model)),
    },
    settings: {
      ...reads.settings,
      set: (key, value) => sync("settings.set", () => ops.putSetting({ key, value })),
      clear: (key) => sync("settings.clear", () => ops.deleteSetting(key)),
    },
    worker: {
      ...reads.worker,
      acquire: ({ owner, ttl }) =>
        sync("worker.acquire", () => {
          const held = ops.worker();
          if (held !== undefined && held.owner !== owner && held.expiresAt > now) {
            return { acquired: false, lease: held };
          }
          const lease: WorkerLease = {
            owner,
            expiresAt: now + millisOf(ttl),
            since: held?.owner === owner ? held.since : isoOf(now),
          };
          ops.putWorker(lease);
          return { acquired: true, lease };
        }),
      renew: ({ owner, ttl }) =>
        sync("worker.renew", () => {
          const held = ops.worker();
          if (held?.owner !== owner) {
            return false;
          }
          ops.putWorker({ ...held, expiresAt: now + millisOf(ttl) });
          return true;
        }),
      release: (owner) =>
        sync("worker.release", () => {
          const held = ops.worker();
          if (held?.owner !== owner) {
            return false;
          }
          ops.deleteWorker();
          return true;
        }),
    },
  };
};

/** Where a feed is, and what it gives: moved on past the events that are not its own. */
interface Feed {
  after: number;
  readonly filter: Omit<EventFilter, "after">;
}

/** A feed that has every event there is of its own, and waits for the next. */
interface Waiting extends Feed {
  readonly resume: (how: Effect.Effect<void, StoreError>) => void;
}

/** The store over a driver, open until the scope closes. */
export const make = Effect.fnUntraced(function* (
  driver: Driver,
  options: Options = {},
): Effect.fn.Return<Store["Service"], never, Scope.Scope> {
  const pollMillis = millisOf(options.pollInterval ?? DEFAULT_POLL);
  const busyMillis = millisOf(options.busyTimeout ?? DEFAULT_BUSY);
  const lock = yield* Semaphore.make(1);
  /** This store, as `Within` names it. */
  const token = {};
  let open = true;
  // Closing wakes the feeds that wait, which then end with a `closed` error.
  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.sync(() => {
        open = false;
        driver.close();
        wakeAll(Effect.void);
      }),
    ),
  );

  /** Runs a driver's synchronous code, its failures as the store's errors. */
  const sync = <A>(operation: string, body: () => A): Read<A> =>
    Effect.suspend(() =>
      open
        ? Effect.try({ try: body, catch: (cause) => storeErrorOf(operation, cause) })
        : Effect.fail(new StoreError({ operation, reason: "closed" })),
    );

  // The feeds. Every commit is told to them once, from memory: the events of the last commits, one
  // after another with none missing, which a feed that keeps up reads without asking the driver.
  // Only a feed that has something to give is woken, so that a run that writes costs nothing for
  // the hundred others someone waits on.
  let tail: Array<Events.Stored> = [];
  /** The last event this process knows of: the tail ends there. None until a feed asks. */
  let known: number | undefined;
  const waiting = new Set<Waiting>();
  let seen = driver.changes?.();

  /** Tells the feeds of the events that follow the last one known. */
  const announce = (events: ReadonlyArray<Events.Stored>) => {
    const last = events.at(-1);
    if (last === undefined) {
      return;
    }
    known = last.gseq;
    tail.push(...events);
    if (tail.length > 2 * PAGE) {
      tail = tail.slice(-PAGE);
    }
    for (const feed of waiting) {
      if (events.some((event) => event.gseq > feed.after && matchesEvent(event, feed.filter))) {
        waiting.delete(feed);
        feed.resume(Effect.void);
      } else {
        feed.after = Math.max(feed.after, last.gseq);
      }
    }
  };
  /** Ends every feed's wait: to look again, or to fail. */
  const wakeAll = (how: Effect.Effect<void, StoreError>) => {
    const feeds = [...waiting];
    waiting.clear();
    for (const feed of feeds) {
      feed.resume(how);
    }
  };
  /** Reads what is after the last event known: what other processes committed. */
  const catchUp = () => {
    while (known !== undefined) {
      const found = driver.reader.events({ after: known, limit: PAGE });
      announce(found);
      if (found.length < PAGE) {
        return;
      }
    }
  };
  /** Tells the feeds of a commit of this process, after what others committed before it. */
  const told = (appended: ReadonlyArray<Events.Stored>) => {
    const first = appended[0];
    if (known === undefined || first === undefined) {
      return;
    }
    if (first.gseq === known + 1) {
      announce(appended);
      return;
    }
    try {
      catchUp();
    } catch {
      // Its transaction is committed, whatever this read says: the feeds read it themselves.
      wakeAll(Effect.void);
    }
  };
  /** Looks whether another process committed since this one last looked: once for every feed. */
  const pollChanges = Effect.sync(() => {
    if (!open || waiting.size === 0) {
      return;
    }
    try {
      const current = driver.changes?.();
      if (current !== seen) {
        catchUp();
        seen = current;
      }
    } catch (error) {
      wakeAll(Effect.fail(storeErrorOf("events", error)));
    }
  });
  if (driver.changes !== undefined) {
    yield* Effect.forkScoped(
      Effect.forever(Effect.andThen(Effect.sleep(Duration.millis(pollMillis)), pollChanges)),
    );
  }
  /** The next events of a feed, none when it has them all: from the tail, where it reaches back. */
  const nextOf = (feed: Feed): ReadonlyArray<Events.Stored> => {
    known ??= driver.reader.head();
    const start = tail[0] === undefined ? known : tail[0].gseq - 1;
    if (feed.after >= start) {
      const found = tail
        .slice(firstAfter(tail, feed.after))
        .filter((event) => matchesEvent(event, feed.filter));
      feed.after = Math.max(feed.after, known);
      return found;
    }
    const found = driver.reader.events({ ...feed.filter, after: feed.after, limit: PAGE });
    const last = found.at(-1)?.gseq ?? feed.after;
    // A page that is not full has every one there is: the feed is past all those known.
    feed.after = found.length < PAGE ? Math.max(last, known) : last;
    return found;
  };
  const waitFor = (feed: Feed): Effect.Effect<void, StoreError> =>
    Effect.callback((resume) => {
      // One committed since the feed looked, or the store closed: it looks again.
      if (!open || (known !== undefined && known > feed.after)) {
        resume(Effect.void);
        return undefined;
      }
      const entry: Waiting = Object.assign(feed, { resume });
      waiting.add(entry);
      return Effect.sync(() => {
        waiting.delete(entry);
      });
    });

  /** Takes the write lock, waiting for another process's in turns rather than blocking. */
  const begin = Effect.fnUntraced(function* () {
    const start = yield* Clock.currentTimeMillis;
    let pause = 1;
    while (true) {
      if (!open) {
        return yield* new StoreError({ operation: "transaction", reason: "closed" });
      }
      const ops = yield* Effect.try({
        try: driver.begin,
        catch: (cause) => storeErrorOf("transaction", cause),
      });
      if (ops !== undefined) {
        return ops;
      }
      if ((yield* Clock.currentTimeMillis) - start >= busyMillis) {
        return yield* new StoreError({ operation: "transaction", reason: "busy" });
      }
      yield* Effect.sleep(Duration.millis(pause));
      pause = Math.min(pause * 2, 50);
    }
  });

  /** Runs `f` with the driver's writes in one transaction: commits on success, else rolls back. */
  const transact = <A, E, R>(
    f: (
      ops: Ops,
      now: number,
      inTx: <B>(operation: string, body: () => B) => Read<B>,
      appended: Array<Events.Stored>,
    ) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | StoreError, R> =>
    Effect.flatMap(Within, (within) =>
      within.has(token)
        ? Effect.fail(
            new StoreError({
              operation: "transaction",
              reason: "invalid",
              detail: "a transaction cannot begin inside another of the same store: use its tx",
            }),
          )
        : lock.withPermits(1)(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const ops = yield* restore(begin());
                let active = true;
                const inTx = <B>(operation: string, body: () => B): Read<B> =>
                  Effect.suspend(() =>
                    active
                      ? sync(operation, body)
                      : Effect.fail(new StoreError({ operation, reason: "closed" })),
                  );
                const now = yield* Clock.currentTimeMillis;
                const appended: Array<Events.Stored> = [];
                const exit = yield* Effect.exit(
                  restore(f(ops, now, inTx, appended)).pipe(
                    Effect.provideService(Within, new Set([...within, token])),
                  ),
                );
                active = false;
                if (Exit.isFailure(exit)) {
                  yield* Effect.try({
                    try: driver.rollback,
                    catch: (cause) => storeErrorOf("rollback", cause),
                  });
                  return yield* Effect.failCause(exit.cause);
                }
                const committed = yield* Effect.try({
                  try: driver.commit,
                  catch: (cause) => storeErrorOf("commit", cause),
                }).pipe(Effect.result);
                if (committed._tag === "Failure") {
                  yield* Effect.ignore(
                    Effect.try({ try: driver.rollback, catch: (cause) => cause }),
                  );
                  return yield* committed.failure;
                }
                told(appended);
                return exit.value;
              }),
            ),
          ),
    );

  const transaction = <A, E, R>(
    f: (tx: Tx) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | StoreError, R> =>
    transact((ops, now, inTx, appended) => f(txOver(inTx, ops, now, appended)));

  const events = (filter: EventFilter = {}): Stream.Stream<Events.Stored, StoreError> =>
    Stream.suspend(() => {
      const { after = 0, ...rest } = filter;
      const feed: Feed = { after, filter: rest };
      const page = sync("events", () => nextOf(feed)).pipe(
        Effect.flatMap((found) =>
          found.length > 0 ? Effect.succeed(found) : Effect.as(waitFor(feed), found),
        ),
      );
      return Stream.paginate(undefined, () =>
        Effect.map(page, (found) => [found, Option.some(undefined)] as const),
      );
    });

  const rebuild = transact((ops, _now, inTx) =>
    inTx("rebuild", () => {
      ops.clearProjections();
      const view = viewOf(ops);
      let after = 0;
      while (true) {
        const found = ops.events({ after, limit: PAGE });
        for (const stored of found) {
          const problem = Projection.apply(view, stored, Events.eventOf(stored.event));
          if (problem !== undefined) {
            throw new Failure(
              "corrupt",
              `event ${stored.gseq} no longer folds: ${failureOf(problem).message}`,
            );
          }
        }
        const last = found.at(-1);
        if (last === undefined) {
          return;
        }
        after = last.gseq;
      }
    }),
  );

  return Store.of({
    ...readsOver(sync, () => driver.reader, Clock.currentTimeMillis),
    transaction,
    events,
    rebuild,
    ownedPaths: driver.ownedPaths ?? [],
  });
});

// --- the memory driver -------------------------------------------------------------------------

const GONE = Symbol("gone");

/** A table, and a transaction's writes to it until they commit. */
class Table<V> {
  readonly rows = new Map<string, V>();
  draft: Map<string, V | typeof GONE> | undefined;

  get(key: string): V | undefined {
    const drafted = this.draft?.get(key);
    if (drafted === GONE) {
      return undefined;
    }
    return drafted ?? this.rows.get(key);
  }

  *values(): Generator<V> {
    for (const [key, value] of this.rows) {
      const drafted = this.draft?.get(key);
      if (drafted === undefined) {
        yield value;
      } else if (drafted !== GONE) {
        yield drafted;
      }
    }
    for (const [key, value] of this.draft ?? []) {
      if (value !== GONE && !this.rows.has(key)) {
        yield value;
      }
    }
  }

  set(key: string, value: V): void {
    (this.draft ?? this.rows).set(key, value);
  }

  delete(key: string): void {
    if (this.draft === undefined) {
      this.rows.delete(key);
    } else {
      this.draft.set(key, GONE);
    }
  }

  commit(): void {
    for (const [key, value] of this.draft ?? []) {
      if (value === GONE) {
        this.rows.delete(key);
      } else {
        this.rows.set(key, value);
      }
    }
    this.draft = undefined;
  }
}

/** What committed reads see of a table: its rows, never a draft. */
const committed = <V>(table: Table<V>) => ({
  get: (key: string) => table.rows.get(key),
  values: () => table.rows.values(),
});

const copy = <A>(value: A): A => structuredClone(value);

const limited = <A>(rows: Array<A>, limit: number | undefined) =>
  limit === undefined ? rows : rows.slice(0, limit);

const matchesRun = (run: Run, filter: RunFilter) =>
  (filter.project === undefined || run.project === filter.project) &&
  (filter.agent === undefined || run.agent === filter.agent) &&
  (filter.thread === undefined || run.thread === filter.thread) &&
  (filter.parentRun === undefined || run.parentRun === filter.parentRun) &&
  (filter.rootRun === undefined || run.rootRun === filter.rootRun) &&
  (filter.states === undefined || filter.states.includes(run.state)) &&
  (filter.idempotencyKey === undefined || run.idempotencyKey === filter.idempotencyKey) &&
  (filter.supersede === undefined || run.supersede === filter.supersede) &&
  (filter.since === undefined || run.createdAt >= filter.since);

const matchesEvent = (event: Events.Stored, filter: EventFilter) =>
  (filter.project === undefined || event.project === filter.project) &&
  (filter.thread === undefined || event.thread === filter.thread) &&
  (filter.run === undefined || event.run === filter.run) &&
  (filter.types === undefined || filter.types.includes(event.event.type));

const streamKey = (stream: Events.StreamRef) => `${stream.kind}:${stream.id}`;

/** The first index of `events` (in `gseq` order) whose `gseq` is above `after`. */
const firstAfter = (events: ReadonlyArray<Events.Stored>, after: number) => {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((events[middle]?.gseq ?? 0) <= after) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

/** When an outbox row is next claimable. */
const dueAt = (item: OutboxItem) =>
  item.lease === undefined ? item.runAt : Math.max(item.runAt, item.lease.expiresAt);

const signalKey = (project: string, id: string) => JSON.stringify([project, id]);

const makeMemoryDriver = (): Driver => {
  const events: Array<Events.Stored> = [];
  let pending: Array<Events.Stored> | undefined;
  const lastSeqs = new Table<number>();
  const threads = new Table<Thread>();
  const runs = new Table<Run>();
  const requests = new Table<Request>();
  const steers = new Table<Steer>();
  const runLeases = new Table<RunLease>();
  const waits = new Table<RunWait>();
  const outbox = new Table<OutboxItem>();
  const schedules = new Table<Schedule>();
  const executions = new Table<ScheduleExecution>();
  const follows = new Table<Follow>();
  const signals = new Table<Signal>();
  /** The last signal's `seq`, which outlives the signals. */
  const signalSeqs = new Table<number>();
  const workspaces = new Table<WorkspaceRecord>();
  const cooldowns = new Table<Cooldown>();
  const settings = new Table<Setting>();
  const workers = new Table<WorkerLease>();
  const tables: ReadonlyArray<Table<unknown>> = [
    lastSeqs,
    threads,
    runs,
    requests,
    steers,
    runLeases,
    waits,
    outbox,
    schedules,
    executions,
    follows,
    signals,
    signalSeqs,
    workspaces,
    cooldowns,
    settings,
    workers,
  ];

  interface Source<V> {
    readonly get: (key: string) => V | undefined;
    readonly values: () => Iterable<V>;
  }

  /** Rows read from `source`: the committed rows, or a transaction's view. */
  const opsOver = (
    view: <V>(table: Table<V>) => Source<V>,
    allEvents: () => ReadonlyArray<Events.Stored>,
  ): Ops => {
    const sorted = <V>(table: Table<V>, compare: (a: V, b: V) => number) =>
      [...view(table).values()].toSorted(compare);
    const runsMatching = (filter: RunFilter) => {
      const found = sorted(runs, (a, b) => a.gseq - b.gseq).filter((run) =>
        matchesRun(run, filter),
      );
      return filter.order === "desc" ? found.toReversed() : found;
    };
    return {
      lastSeq: (stream) => view(lastSeqs).get(streamKey(stream)) ?? -1,
      insertEvent: (event) => {
        const all = allEvents();
        const gseq = (all.at(-1)?.gseq ?? 0) + 1;
        (pending ?? events).push(copy({ gseq, ...event }));
        lastSeqs.set(streamKey(event.stream), event.seq);
        return gseq;
      },
      events: (query) => {
        const all = allEvents();
        const found: Array<Events.Stored> = [];
        for (let index = firstAfter(all, query.after); index < all.length; index++) {
          const event = all[index];
          if (event !== undefined && matchesEvent(event, query)) {
            found.push(event);
            if (found.length >= query.limit) {
              break;
            }
          }
        }
        return found;
      },
      streamEvents: (stream, after, limit) =>
        limited(
          allEvents().filter(
            (event) =>
              event.stream.kind === stream.kind &&
              event.stream.id === stream.id &&
              event.seq > after,
          ),
          limit,
        ),
      head: () => allEvents().at(-1)?.gseq ?? 0,

      thread: (id) => view(threads).get(id),
      threadByKey: (project, agent, key) =>
        [...view(threads).values()].find(
          (thread) =>
            thread.project === project &&
            thread.agent === agent &&
            thread.key === key &&
            thread.deletedAt === undefined,
        ),
      threads: (filter) =>
        limited(
          sorted(
            threads,
            (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
          ).filter(
            (thread) =>
              (filter.project === undefined || thread.project === filter.project) &&
              (filter.agent === undefined || thread.agent === filter.agent) &&
              (filter.archived === undefined || thread.archived === filter.archived) &&
              (filter.deleted === true || thread.deletedAt === undefined),
          ),
          filter.limit,
        ),
      putThread: (thread) => threads.set(thread.id, copy(thread)),
      run: (id) => view(runs).get(id),
      runs: (filter) => limited(runsMatching(filter), filter.limit),
      countRuns: (filter) => runsMatching(filter).length,
      activeRun: (thread) => runsMatching({ thread }).find((run) => !Events.isSettled(run.state)),
      putRun: (run) => runs.set(run.id, copy(run)),
      request: (id) => view(requests).get(id),
      requests: (filter) =>
        sorted(requests, (a, b) => a.createdAt.localeCompare(b.createdAt)).filter(
          (request) =>
            (filter.project === undefined || request.project === filter.project) &&
            (filter.thread === undefined || request.thread === filter.thread) &&
            (filter.run === undefined || request.run === filter.run) &&
            (filter.status === undefined || request.status === filter.status),
        ),
      putRequest: (request) => requests.set(request.id, copy(request)),
      steer: (id) => view(steers).get(id),
      steerByKey: (run, key) =>
        [...view(steers).values()].find(
          (steer) => steer.run === run && steer.idempotencyKey === key,
        ),
      steers: (filter) =>
        sorted(steers, (a, b) => a.gseq - b.gseq).filter(
          (steer) =>
            (filter.project === undefined || steer.project === filter.project) &&
            (filter.thread === undefined || steer.thread === filter.thread) &&
            (filter.run === undefined || steer.run === filter.run) &&
            (filter.statuses === undefined || filter.statuses.includes(steer.status)),
        ),
      putSteer: (steer) => steers.set(steer.id, copy(steer)),
      clearProjections: () => {
        for (const id of Array.from(view(threads).values(), (row) => row.id)) {
          threads.delete(id);
        }
        for (const id of Array.from(view(runs).values(), (row) => row.id)) {
          runs.delete(id);
        }
        for (const id of Array.from(view(requests).values(), (row) => row.id)) {
          requests.delete(id);
        }
        for (const id of Array.from(view(steers).values(), (row) => row.id)) {
          steers.delete(id);
        }
      },

      runLease: (run) => view(runLeases).get(run),
      runLeases: (filter) =>
        [...view(runLeases).values()].filter(
          (lease) =>
            (filter.owner === undefined || lease.owner === filter.owner) &&
            (filter.expiredBy === undefined || lease.expiresAt <= filter.expiredBy),
        ),
      putRunLease: (lease) => runLeases.set(lease.run, copy(lease)),
      deleteRunLease: (run) => runLeases.delete(run),

      wait: (run) => view(waits).get(run),
      waiters: (target) =>
        [...view(waits).values()].filter((wait) => wait.targets.includes(target)),
      putWait: (wait) => waits.set(wait.run, copy(wait)),
      deleteWait: (run) => waits.delete(run),

      outboxItem: (id) => view(outbox).get(id),
      outboxByKey: (key) => [...view(outbox).values()].find((item) => item.dedupeKey === key),
      outbox: (filter) =>
        sorted(outbox, (a, b) => a.runAt - b.runAt).filter(
          (item) => filter.kind === undefined || item.kind === filter.kind,
        ),
      dueOutbox: (now, limit, kinds) =>
        limited(
          [...view(outbox).values()]
            .filter(
              (item) =>
                item.runAt <= now &&
                (item.lease === undefined || item.lease.expiresAt <= now) &&
                (kinds === undefined || kinds.includes(item.kind)),
            )
            .toSorted((a, b) => a.runAt - b.runAt),
          limit,
        ),
      nextOutbox: () => {
        let next: number | undefined;
        for (const item of view(outbox).values()) {
          const due = dueAt(item);
          next = next === undefined ? due : Math.min(next, due);
        }
        return next;
      },
      putOutbox: (item) => outbox.set(item.id, copy(item)),
      deleteOutbox: (id) => outbox.delete(id),

      schedule: (id) => view(schedules).get(id),
      schedules: (filter) =>
        sorted(schedules, (a, b) => a.createdAt.localeCompare(b.createdAt)).filter(
          (schedule) =>
            (filter.project === undefined || schedule.project === filter.project) &&
            (filter.thread === undefined || schedule.thread === filter.thread) &&
            (filter.ownerRun === undefined || schedule.ownerRun === filter.ownerRun) &&
            (filter.enabled === undefined || schedule.enabled === filter.enabled),
        ),
      dueSchedules: (now, limit) =>
        limited(
          [...view(schedules).values()]
            .filter(
              (schedule) =>
                schedule.enabled && schedule.nextRunAt !== undefined && schedule.nextRunAt <= now,
            )
            .toSorted((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0)),
          limit,
        ),
      putSchedule: (schedule) => schedules.set(schedule.id, copy(schedule)),
      deleteSchedule: (id) => {
        schedules.delete(id);
        for (const execution of view(executions).values()) {
          if (execution.schedule === id) {
            executions.delete(execution.id);
          }
        }
      },
      execution: (id) => view(executions).get(id),
      executions: (filter) => {
        const found = sorted(executions, (a, b) => a.createdAt.localeCompare(b.createdAt)).filter(
          (execution) =>
            (filter.schedule === undefined || execution.schedule === filter.schedule) &&
            (filter.states === undefined || filter.states.includes(execution.state)),
        );
        return limited(filter.order === "desc" ? found.toReversed() : found, filter.limit);
      },
      putExecution: (execution) => executions.set(execution.id, copy(execution)),

      follow: (id) => view(follows).get(id),
      follows: (filter) =>
        sorted(follows, (a, b) => a.createdAt.localeCompare(b.createdAt)).filter(
          (follow) =>
            (filter.project === undefined || follow.project === filter.project) &&
            (filter.thread === undefined || follow.thread === filter.thread) &&
            (filter.states === undefined || filter.states.includes(follow.state)),
        ),
      putFollow: (follow) => follows.set(follow.id, copy(follow)),
      pruneFollows: (before) => {
        for (const follow of Array.from(view(follows).values())) {
          if (follow.endedAt !== undefined && follow.endedAt < before) {
            follows.delete(follow.id);
          }
        }
      },

      signalById: (project, id) => view(signals).get(signalKey(project, id)),
      signals: (filter) =>
        limited(
          sorted(signals, (a, b) => a.seq - b.seq).filter(
            (signal) =>
              signal.project === filter.project &&
              (filter.name === undefined || signal.name === filter.name) &&
              signal.seq > (filter.after ?? 0),
          ),
          filter.limit,
        ),
      lastSignal: () => view(signalSeqs).get("last") ?? 0,
      insertSignal: (signal) => {
        const seq = (view(signalSeqs).get("last") ?? 0) + 1;
        signalSeqs.set("last", seq);
        signals.set(signalKey(signal.project, signal.id), copy({ ...signal, seq }));
        return seq;
      },
      pruneSignals: (before) => {
        for (const signal of Array.from(view(signals).values())) {
          if (signal.at < before) {
            signals.delete(signalKey(signal.project, signal.id));
          }
        }
      },

      workspace: (id) => view(workspaces).get(id),
      workspaces: (filter) =>
        sorted(workspaces, (a, b) => a.id.localeCompare(b.id)).filter(
          (record) =>
            (filter.thread === undefined || record.thread === filter.thread) &&
            (filter.project === undefined || record.project === filter.project),
        ),
      putWorkspace: (record) => workspaces.set(record.id, copy(record)),
      deleteWorkspace: (id) => workspaces.delete(id),

      cooldowns: (now) =>
        sorted(cooldowns, (a, b) => a.model.localeCompare(b.model)).filter(
          (cooldown) => cooldown.until > now,
        ),
      putCooldown: (cooldown) => cooldowns.set(cooldown.model, copy(cooldown)),
      deleteCooldown: (model) => cooldowns.delete(model),

      setting: (key) => view(settings).get(key),
      settings: (prefix) =>
        sorted(settings, (a, b) => (a.key < b.key ? -1 : 1)).filter(({ key }) =>
          key.startsWith(prefix),
        ),
      putSetting: (setting) => settings.set(setting.key, copy(setting)),
      deleteSetting: (key) => settings.delete(key),

      worker: () => view(workers).get("worker"),
      putWorker: (lease) => workers.set("worker", copy(lease)),
      deleteWorker: () => workers.delete("worker"),
    };
  };

  const reader = opsOver(committed, () => events);
  const writer = opsOver(
    (table) => table,
    () => (pending === undefined ? events : [...events, ...pending]),
  );
  return {
    reader,
    begin: () => {
      pending = [];
      for (const table of tables) {
        table.draft = new Map();
      }
      return writer;
    },
    commit: () => {
      events.push(...(pending ?? []));
      pending = undefined;
      for (const table of tables) {
        table.commit();
      }
    },
    rollback: () => {
      pending = undefined;
      for (const table of tables) {
        table.draft = undefined;
      }
    },
    close: () => undefined,
  };
};

/** The store in memory: gone when the layer is. Nothing is shared with another process. */
export const layerMemory = (options?: Options): Layer.Layer<Store> =>
  Layer.effect(Store, make(makeMemoryDriver(), options));
