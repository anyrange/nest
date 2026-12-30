// What a store's rows are: the thread, run, request and steer projections, the operational state
// beside them, and what each is listed by. `Store.ts` gives them all again under its own name.
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";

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
  /** Unique in the project among threads not deleted. */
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
      session: Schema.optional(Schema.Struct({ model: Models.ModelSelection, id: Schema.String })),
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
  /** The preset, or the job, it was dispatched with, by its name in Nest; neither for one without. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  /** For a child that runs as its parent's preset does, without its instructions, result and check. */
  asChild: Schema.optional(Schema.Boolean),
  state: Events.RunState,
  previousRun: Schema.optional(Schema.String),
  origin: Events.Origin,
  /** Where its spans belong; none in a run from before Nest kept it. */
  trace: Schema.optional(Events.Trace),
  /** For a child: the run that started it, and the root of its tree. A root is its own root. */
  parentRun: Schema.optional(Schema.String),
  rootRun: Schema.String,
  depth: Schema.Int,
  input: Events.TurnInput,
  /** The models it is tried on, in order; none for a job. */
  models: Schema.Array(Models.ModelSelection),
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
  /** How long the run may work, in milliseconds, from its start, when the dispatch said. */
  timeout: Schema.optional(Schema.Number),
  /** When its agent is told to finish, in milliseconds from its start, and with what words. */
  wrapUp: Schema.optional(Schema.Struct({ after: Schema.Number, message: Schema.String })),
  /** The group it is counted in, of Nest's `concurrency`. */
  concurrency: Schema.optional(Schema.String),
  /** The toolkits its dispatch switched on or off, over its preset's. */
  toolkits: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** For a child: the limits of its tree. */
  limits: Schema.optional(Events.TreeLimits),
  /** What it and all it led to may use, for a run no other led to. */
  budget: Schema.optional(Events.Budget),
  /** For a child started with `notify`: its end starts a run on its parent's thread. */
  notify: Schema.optional(Schema.Boolean),
  /** Instructions its dispatch gave, after its preset's own. */
  instructions: Schema.optional(Schema.String),
  /** What its instructions do to the harness's own system prompt, when its dispatch said. */
  instructionsMode: Schema.optional(Schema.Literals(["append", "replace"])),
  /** What the host knew of the moment, as its dispatch gave it. */
  context: Schema.optional(Schema.String),
  /** Its own data, as its dispatch gave it, for its tools and its check. */
  runData: Schema.optional(Schema.Unknown),
  /** The mode its dispatch asked for, as the harness names its modes. */
  mode: Schema.optional(Schema.String),
  /** The MCP servers its dispatch gave, over its preset's. */
  mcpServers: Schema.optional(Schema.Array(Harness.McpServerConfig)),
  /** Whether its workspace's files are kept before and after it, when its dispatch said. */
  checkpoints: Schema.optional(Schema.Boolean),
  /** The access its dispatch asked for, over its preset's. */
  access: Schema.optional(Events.RunAccess),
  /** The result its dispatch asked for, as JSON Schema. */
  result: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  resultRetries: Schema.optional(Schema.Int),
  onInterrupted: Schema.optional(Schema.Literals(["resume", "report"])),
  /** The skills its dispatch gave, beside its preset's. */
  skills: Schema.optional(Schema.Array(Events.Skill)),
  reportProblems: Schema.optional(Schema.Boolean),
  /** It began a new session, told nothing of the runs before it. */
  freshContext: Schema.optional(Schema.Boolean),
  /** For a run another run caused: the most it may do. */
  ceiling: Schema.optional(Events.Ceiling),
  /** The names of the tools its dispatch gave, in the dispatching process. */
  tools: Schema.optional(Schema.Array(Schema.String)),
  /** The rest of what its dispatch gave that is code, by name (`check`), in the same process. */
  code: Schema.optional(Schema.Array(Schema.String)),
  /** What its next turn takes, once it resumed with an input of its own (`run.resumed`). */
  resumeInput: Schema.optional(Events.TurnInput),
  attempts: Schema.Int,
  /** The model that answered, or the one trying, with its settings, and its session. */
  model: Schema.optional(Models.ModelSelection),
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
   * What each model used, failed attempts and all, whatever state the run is in: `usage`
   * is only what a run that succeeded says of itself. None in a run from before Nest kept it.
   */
  usageByModel: Schema.optional(Schema.Array(Events.ModelUsage)),
  /** The thread's context window as it left it, once it has ended: where a rollback goes back to. */
  contextUsed: Schema.optional(Schema.Number),
  contextSize: Schema.optional(Schema.Number),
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
  /** The preset, or the job, its runs are dispatched with; neither for one without. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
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
  /** Why it is not enabled; none for one that is. */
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
  /** The access and approvals its runs are dispatched with, over the preset's. */
  access: Schema.optional(Events.RunAccess),
  permissions: Schema.optional(Access.Permissions),
  /** What its runs are dispatched with, over the preset's: as a dispatch's. */
  model: Schema.optional(Models.Choice),
  instructions: Schema.optional(Schema.String),
  workspace: Schema.optional(Events.WorkspaceChoice),
  ref: Schema.optional(Schema.String),
  /** How long each run may take in all, in milliseconds, from when it starts to work. */
  timeout: Schema.optional(Schema.Number),
  /**
   * For one an agent made that stands on its own (its toolkit's `scope: "project"`): the thread
   * and the run it made it in. It outlives that run, unlike one with an `ownerRun`.
   */
  madeBy: Schema.optional(Schema.Struct({ thread: Schema.String, run: Schema.String })),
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

const Because = Schema.Literals(["idle", "archived", "merged"]);

/**
 * What came of a cleaning: the worktrees cleaned, and those a rule was true of that were kept, as a
 * run that has not ended is to work in them (`in_use`), as they have changes that are not committed
 * (`uncommitted`) or commits on no branch (`unreachable`), or as they could not be removed (`failed`).
 */
export const Cleaned = Schema.Struct({
  cleaned: Schema.Array(Schema.Struct({ id: Schema.String, because: Because })),
  kept: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      because: Because,
      reason: Schema.Literals(["in_use", "uncommitted", "unreachable", "failed"]),
    }),
  ),
});
export type Cleaned = typeof Cleaned.Type;

/** A model, or every model of an account, is not tried until `until`, after a usage limit. */
export const Cooldown = Schema.Struct({
  /** `provider/model`, or `provider/*` for a limit of the account it is signed in with. */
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
  /** Only archived threads (`true`), or only the others (`false`); both when absent. */
  readonly archived?: boolean;
  /** Deleted threads are left out unless this is `true`. */
  readonly deleted?: boolean;
  readonly limit?: number;
}

export interface RunFilter {
  readonly project?: string;
  readonly preset?: string;
  readonly job?: string;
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
