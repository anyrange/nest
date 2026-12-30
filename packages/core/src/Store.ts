// What Nest keeps, behind one service: events in streams (a thread's, a run's) with a global
// order, the thread, run, request and steer projections folded from them as they are appended, and the
// operational state written beside them: run leases and waits, the outbox, schedules, workspace
// records, model cooldowns and the worker's lease. Every write is part of a transaction, so a
// caller composes several (settle a child, clear its parent's wait, add the resume) into one.
//
// The service is implemented once here, over the rows (`Rows.ts`) of an adapter's tables
// (`StorageAdapter.ts`): `nest/storage/memory`, `nest/storage/sqlite`, or a host's own.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Backoff from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Events from "./Events.ts";
import * as Migrations from "./Migrations.ts";
import * as Projection from "./Projection.ts";
import type {
  Cooldown,
  EventFilter,
  EventScope,
  ExecutionFilter,
  Follow,
  FollowFilter,
  OutboxItem,
  Request,
  RequestFilter,
  Run,
  RunFilter,
  RunLease,
  RunWait,
  Schedule,
  ScheduleExecution,
  ScheduleFilter,
  Setting,
  Signal,
  SignalFilter,
  Steer,
  SteerFilter,
  Thread,
  ThreadFilter,
  WorkerLease,
  WorkspaceRecord,
} from "./Records.ts";
import { PARKED_AT } from "./Records.ts";
import * as Rows from "./Rows.ts";
import type { StorageAdapter, StorageConnection } from "./StorageAdapter.ts";
import { TABLES } from "./Tables.ts";

export * from "./Records.ts";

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

/** Whether a read came by a value that does not decode: that row's trouble, not the store's. */
export const isDamaged = (error: unknown): boolean =>
  Predicate.isTagged(error, "StoreError") &&
  Predicate.hasProperty(error, "reason") &&
  error.reason === "corrupt";

/**
 * Work on one row of many (`what`), whose own damage, or that of what it belongs to, leaves the
 * others be: it is said once (`told`), and the work is tried again when it is next come to.
 */
export const apart =
  (told: Set<string>, what: string) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
    work.pipe(
      Effect.asVoid,
      Effect.catchIf(isDamaged, (error) =>
        Effect.suspend(() => {
          if (told.has(what)) {
            return Effect.void;
          }
          told.add(what);
          return Effect.logError(
            `Nest: ${what} is left as it is: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    );

/** A thread's key is taken: another thread of the project, not deleted, has it. */
export class ThreadKeyTaken extends Schema.TaggedError<ThreadKeyTaken>()("ThreadKeyTaken", {
  project: Schema.String,
  key: Schema.String,
  /** The thread that has it. */
  thread: Schema.String,
}) {
  override get message(): string {
    return `The key "${this.key}" names thread ${this.thread} in ${this.project} already.`;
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

// --- the service -------------------------------------------------------------------------------

type Read<A> = Effect.Effect<A, StoreError>;

export interface ThreadReads {
  readonly get: (id: string) => Read<Option.Option<Thread>>;
  /** The thread of a key, among threads not deleted. */
  readonly byKey: (key: {
    readonly project: string;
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
  /** Run leases, of an owner where one is given, whether or not they ran out. */
  readonly leases: (filter?: { readonly owner?: string }) => Read<ReadonlyArray<RunLease>>;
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
}

export interface OutboxWrites {
  /** Adds a row, unless one with its `dedupeKey` is there: then that one, `added: false`. */
  readonly add: (item: {
    readonly kind: string;
    readonly payload: unknown;
    readonly runAt?: number;
    readonly dedupeKey?: string;
  }) => Read<{ readonly item: OutboxItem; readonly added: boolean }>;
  /** Leases the rows due now and not leased (or whose lease expired), earliest first: a page. */
  readonly claim: (claim: {
    readonly owner: string;
    readonly lease: Duration.Input;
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

/**
 * Runs `effect` again while it fails with a transient store error, pausing 10 ms doubling to a
 * second: for a write that must not be dropped. It ends when it succeeds, fails otherwise, or is
 * interrupted (its worker stopped, or lost the lease it wrote under).
 */
export const retryTransient = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(effect, {
    while: isTransient,
    schedule: Backoff.min([Backoff.exponential("10 millis"), Backoff.spaced("1 second")]),
  });

/** The stores whose transaction the current fiber is in: a nested one would wait for itself. */
const Within = Context.Reference<ReadonlySet<object>>("nest/Store/Within", {
  defaultValue: () => new Set(),
});

// --- failures ----------------------------------------------------------------------------------

const PAGE = 256;
const DEFAULT_BUSY = 5000;
/** The longest pause before a transaction asks for the write lock again. */
const MAX_PAUSE = 50;

const storeErrorOf = (operation: string, { reason, detail, cause }: Rows.Failure): StoreError =>
  new StoreError({
    operation,
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

const invalid = (detail: string) => Effect.fail(new Rows.Failure("invalid", detail));

const millisOf = (ttl: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(ttl));
const isoOf = (millis: number) => new Date(millis).toISOString();

// --- appending ---------------------------------------------------------------------------------

/** An event's fields as JSON: what is stored, the same on every database. */
const jsonFields = (fields: Events.Fields): Events.Fields | undefined => {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- not a copy, but the fields as JSON has them: no `undefined`, a date as its text.
  const read: unknown = JSON.parse(JSON.stringify(fields));
  return Events.isFields(read) ? read : undefined;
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
const subagentEnds = Effect.fnUntraced(function* (
  rows: Rows.Rows,
  stream: Events.StreamRef,
  event: Events.Fields,
): Effect.fn.Return<ReadonlyArray<Events.Fields>, Rows.Failure> {
  if (stream.kind !== "run" || !ENDS_SUBAGENTS.has(event.type)) {
    return [];
  }
  const running = new Map<unknown, boolean>();
  const told = yield* rows.events({
    run: stream.id,
    types: ["subagent.updated", "workflow.updated"],
    after: 0,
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
});

const takenOf = ({ key, project, thread }: Projection.Problem & { readonly reason: "key_taken" }) =>
  new ThreadKeyTaken({ project, key, thread });

/** Fails with what a fold refuses an event for. */
const refuse = (problem: Projection.Problem): Effect.Effect<never, Rows.Failure | ThreadKeyTaken> =>
  problem.reason === "invalid" ? invalid(problem.detail) : Effect.fail(takenOf(problem));

/**
 * Appends events to `rows`, folding each as it goes, with what ends a run's subagents before
 * an event none of them works after.
 */
const appendWith = Effect.fnUntraced(function* (
  rows: Rows.Rows,
  now: number,
  stream: Events.StreamRef,
  events: ReadonlyArray<Events.Fields>,
) {
  const at = isoOf(now);
  let seq = yield* rows.lastSeq(stream);
  const stored: Array<Events.Stored> = [];
  const append = Effect.fnUntraced(function* (given: Events.Fields) {
    const fields = jsonFields(given);
    if (fields === undefined) {
      return yield* invalid("an event is not JSON");
    }
    const event = Events.eventOf(fields);
    if (event === undefined && Events.isKnownType(fields.type)) {
      return yield* invalid(`the ${fields.type} event does not match its schema`);
    }
    seq += 1;
    const owner = yield* Projection.ownerOf(rows, stream, fields, event, seq);
    if (Projection.isProblem(owner)) {
      return yield* refuse(owner);
    }
    const added: Rows.NewEvent = {
      stream,
      seq,
      at,
      project: owner.project,
      thread: owner.thread,
      ...(owner.run === undefined ? {} : { run: owner.run }),
      event: fields,
    };
    const one: Events.Stored = { gseq: yield* rows.insertEvent(added), ...added };
    const problem = yield* Projection.apply(rows, one, event);
    if (problem !== undefined) {
      return yield* refuse(problem);
    }
    stored.push(one);
  });
  for (const event of events) {
    for (const end of yield* subagentEnds(rows, stream, event)) {
      yield* append(end);
    }
    yield* append(event);
  }
  return stored;
});

// --- the service over rows ---------------------------------------------------------------------

/** Runs what an operation does with rows, its failures as the store's errors. */
type Operation = <A, E>(
  operation: string,
  body: Effect.Effect<A, E | Rows.Failure>,
) => Effect.Effect<A, StoreError | Exclude<E, Rows.Failure>>;

/** The store's reads over `rows`, with `now` for those that depend on the time. */
const readsOver = (run: Operation, rows: Rows.Reads, now: Rows.Read<number>): Reads => {
  const found = <A>(operation: string, body: Rows.Read<A | undefined>) =>
    run(operation, Effect.map(body, Option.fromUndefinedOr));
  const timed = <A>(operation: string, body: (now: number) => Rows.Read<A>) =>
    run(operation, Effect.flatMap(now, body));
  return {
    threads: {
      get: (id) => found("threads.get", rows.thread(id)),
      byKey: ({ project, key }) => found("threads.byKey", rows.threadByKey(project, key)),
      list: (filter = {}) => run("threads.list", rows.threads(filter)),
    },
    runs: {
      get: (id) => found("runs.get", rows.run(id)),
      list: (filter = {}) => run("runs.list", rows.runs(filter)),
      count: (filter) => run("runs.count", rows.countRuns(filter)),
      lease: (run) => found("runs.lease", rows.runLease(run)),
      leases: (filter = {}) => run("runs.leases", rows.runLeases(filter)),
    },
    waits: {
      get: (run) => found("waits.get", rows.wait(run)),
      waiters: (target) => run("waits.waiters", rows.waiters(target)),
    },
    requests: {
      get: (id) => found("requests.get", rows.request(id)),
      list: (filter = {}) => run("requests.list", rows.requests(filter)),
    },
    steers: {
      get: (id) => found("steers.get", rows.steer(id)),
      byKey: ({ run, idempotencyKey }) =>
        found("steers.byKey", rows.steerByKey(run, idempotencyKey)),
      list: (filter = {}) => run("steers.list", rows.steers(filter)),
    },
    outbox: {
      get: (id) => found("outbox.get", rows.outboxItem(id)),
      byKey: (key) => found("outbox.byKey", rows.outboxByKey(key)),
      list: (filter = {}) => run("outbox.list", rows.outbox(filter)),
    },
    schedules: {
      get: (id) => found("schedules.get", rows.schedule(id)),
      list: (filter = {}) => run("schedules.list", rows.schedules(filter)),
      due: (options = {}) =>
        timed("schedules.due", (millis) => rows.dueSchedules(millis, options.limit ?? PAGE)),
      execution: (id) => found("schedules.execution", rows.execution(id)),
      executions: (filter = {}) => run("schedules.executions", rows.executions(filter)),
    },
    follows: {
      get: (id) => found("follows.get", rows.follow(id)),
      list: (filter = {}) => run("follows.list", rows.follows(filter)),
    },
    signals: {
      byId: ({ project, id }) => found("signals.byId", rows.signalById(project, id)),
      list: (filter) => run("signals.list", rows.signals(filter)),
    },
    workspaces: {
      get: (id) => found("workspaces.get", rows.workspace(id)),
      list: (filter = {}) => run("workspaces.list", rows.workspaces(filter)),
    },
    cooldowns: {
      list: timed("cooldowns.list", (millis) => rows.cooldowns(millis)),
    },
    settings: {
      get: (key) => found("settings.get", rows.setting(key)),
      list: (prefix) => run("settings.list", rows.settings(prefix)),
    },
    worker: {
      holder: timed("worker.holder", (millis) =>
        Effect.map(rows.worker, (lease) =>
          lease === undefined || lease.expiresAt <= millis ? Option.none() : Option.some(lease),
        ),
      ),
    },
    stream: (stream, options = {}) =>
      run("stream", rows.streamEvents(stream, options.after ?? -1, options.limit)),
    page: (query) => run("page", rows.events({ ...query, after: query.after ?? 0 })),
    head: run("head", rows.head),
  };
};

/** Deletes what is there; false when nothing is. */
const removed = <A>(found: Rows.Read<A | undefined>, remove: Rows.Read<void>) =>
  Effect.flatMap(found, (row) => Effect.as(remove, row !== undefined));

/** A transaction's reads and writes over its rows. */
const txOver = (
  run: Operation,
  rows: Rows.Rows,
  now: number,
  /** Where the events it appends go, for the feeds once it commits. */
  appended: Array<Events.Stored>,
): Tx => {
  const reads = readsOver(run, rows, Effect.succeed(now));
  const runExists = (id: string) =>
    Effect.flatMap(rows.run(id), (found) =>
      found === undefined ? invalid(`there is no run ${id}`) : Effect.void,
    );
  /** Does `f` to a row `owner` holds the lease of; false when it holds none. */
  const withLease = (id: string, owner: string, f: (item: OutboxItem) => Rows.Read<void>) =>
    Effect.flatMap(rows.outboxItem(id), (item) =>
      item?.lease?.owner === owner ? Effect.as(f(item), true) : Effect.succeed(false),
    );
  return {
    ...reads,
    now,
    append: (stream, events) =>
      run(
        "append",
        Effect.tap(appendWith(rows, now, stream, events), (stored) =>
          Effect.sync(() => {
            appended.push(...stored);
          }),
        ),
      ),
    runs: {
      ...reads.runs,
      acquireLease: ({ run: id, owner, ttl }) =>
        run(
          "runs.acquireLease",
          Effect.gen(function* () {
            yield* runExists(id);
            const held = yield* rows.runLease(id);
            if (held !== undefined && held.owner !== owner && held.expiresAt > now) {
              return false;
            }
            yield* rows.putRunLease({ run: id, owner, expiresAt: now + millisOf(ttl) });
            return true;
          }),
        ),
      renewLeases: ({ owner, ttl }) =>
        run(
          "runs.renewLeases",
          Effect.gen(function* () {
            const held = yield* rows.runLeases({ owner });
            for (const lease of held) {
              yield* rows.putRunLease({ ...lease, expiresAt: now + millisOf(ttl) });
            }
            return held.length;
          }),
        ),
      releaseLease: ({ run: id, owner }) =>
        run(
          "runs.releaseLease",
          Effect.flatMap(rows.runLease(id), (held) =>
            held?.owner === owner
              ? Effect.as(rows.deleteRunLease(id), true)
              : Effect.succeed(false),
          ),
        ),
    },
    waits: {
      ...reads.waits,
      arm: (wait) => run("waits.arm", Effect.andThen(runExists(wait.run), rows.putWait(wait))),
      clear: (id) =>
        run(
          "waits.clear",
          Effect.flatMap(rows.wait(id), (wait) =>
            wait === undefined
              ? Effect.succeedNone
              : Effect.as(rows.deleteWait(id), Option.some(wait)),
          ),
        ),
    },
    outbox: {
      ...reads.outbox,
      add: ({ kind, payload, runAt, dedupeKey }) =>
        run(
          "outbox.add",
          Effect.gen(function* () {
            const existing =
              dedupeKey === undefined ? undefined : yield* rows.outboxByKey(dedupeKey);
            if (existing !== undefined) {
              return { item: existing, added: false };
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
            yield* rows.putOutbox(item);
            return { item, added: true };
          }),
        ),
      claim: ({ owner, lease, kinds }) =>
        run(
          "outbox.claim",
          Effect.gen(function* () {
            const expiresAt = now + millisOf(lease);
            const claimed: Array<OutboxItem> = [];
            for (const due of yield* rows.dueOutbox(now, PAGE, kinds)) {
              const item: OutboxItem = {
                ...due,
                lease: { owner, expiresAt },
                attempts: due.attempts + 1,
              };
              yield* rows.putOutbox(item);
              claimed.push(item);
            }
            return claimed;
          }),
        ),
      complete: ({ id, owner }) =>
        run(
          "outbox.complete",
          withLease(id, owner, () => rows.deleteOutbox(id)),
        ),
      fail: ({ id, owner, error, retryAt, failure }) =>
        run(
          "outbox.fail",
          withLease(id, owner, ({ lease: _lease, ...item }) =>
            rows.putOutbox({
              ...item,
              runAt: retryAt ?? now,
              lastError: error,
              ...(failure === false ? {} : { failures: (item.failures ?? 0) + 1 }),
            }),
          ),
        ),
      remove: (id) => run("outbox.remove", removed(rows.outboxItem(id), rows.deleteOutbox(id))),
      park: ({ id, owner, error }) =>
        run(
          "outbox.park",
          withLease(id, owner, ({ lease: _lease, dedupeKey, ...item }) =>
            rows.putOutbox({
              ...item,
              runAt: PARKED_AT,
              lastError: error,
              // The failure it is parked after counts.
              failures: (item.failures ?? 0) + 1,
              parked: { at: isoOf(now), ...(dedupeKey === undefined ? {} : { dedupeKey }) },
            }),
          ),
        ),
    },
    schedules: {
      ...reads.schedules,
      put: (schedule) => run("schedules.put", rows.putSchedule(schedule)),
      remove: (id) => run("schedules.remove", removed(rows.schedule(id), rows.deleteSchedule(id))),
      putExecution: (execution) => run("schedules.putExecution", rows.putExecution(execution)),
    },
    follows: {
      ...reads.follows,
      put: (follow) => run("follows.put", rows.putFollow(follow)),
      prune: (before) => run("follows.prune", rows.pruneFollows(before)),
    },
    signals: {
      ...reads.signals,
      add: (signal) =>
        run(
          "signals.add",
          Effect.map(rows.insertSignal(signal), (seq) => ({ ...signal, seq })),
        ),
      prune: (before) => run("signals.prune", rows.pruneSignals(before)),
    },
    workspaces: {
      ...reads.workspaces,
      put: (record) => run("workspaces.put", rows.putWorkspace(record)),
      remove: (id) =>
        run("workspaces.remove", removed(rows.workspace(id), rows.deleteWorkspace(id))),
    },
    cooldowns: {
      ...reads.cooldowns,
      set: (cooldown) => run("cooldowns.set", rows.putCooldown(cooldown)),
      clear: (model) => run("cooldowns.clear", rows.deleteCooldown(model)),
    },
    settings: {
      ...reads.settings,
      set: (key, value) => run("settings.set", rows.putSetting({ key, value })),
      clear: (key) => run("settings.clear", rows.deleteSetting(key)),
    },
    worker: {
      ...reads.worker,
      acquire: ({ owner, ttl }) =>
        run(
          "worker.acquire",
          Effect.gen(function* () {
            const held = yield* rows.worker;
            if (held !== undefined && held.owner !== owner && held.expiresAt > now) {
              return { acquired: false, lease: held };
            }
            const lease: WorkerLease = {
              owner,
              expiresAt: now + millisOf(ttl),
              since: held?.owner === owner ? held.since : isoOf(now),
            };
            yield* rows.putWorker(lease);
            return { acquired: true, lease };
          }),
        ),
      renew: ({ owner, ttl }) =>
        run(
          "worker.renew",
          Effect.flatMap(rows.worker, (held) =>
            held?.owner === owner
              ? Effect.as(rows.putWorker({ ...held, expiresAt: now + millisOf(ttl) }), true)
              : Effect.succeed(false),
          ),
        ),
      release: (owner) =>
        run(
          "worker.release",
          Effect.flatMap(rows.worker, (held) =>
            held?.owner === owner ? Effect.as(rows.deleteWorker(), true) : Effect.succeed(false),
          ),
        ),
    },
  };
};

// --- feeds -------------------------------------------------------------------------------------

/** Whether an event, stored or live, is one a filter asks for, wherever the filter starts. */
export const matchesEvent = (event: Events.FeedEvent, filter: EventScope): boolean =>
  (filter.project === undefined || event.project === filter.project) &&
  (filter.thread === undefined || event.thread === filter.thread) &&
  (filter.run === undefined || event.run === filter.run) &&
  (filter.types === undefined || filter.types.includes(event.event.type));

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

/** Where a feed is, and what it gives: moved on past the events that are not its own. */
interface Feed {
  after: number;
  readonly filter: EventScope;
}

/** A feed that has every event there is of its own, and waits for the next. */
interface Waiting extends Feed {
  readonly resume: (how: Effect.Effect<void, StoreError>) => void;
}

/**
 * The feeds of a store. Every commit is told to them once, from memory: the events of the last
 * commits, one after another with none missing, which a feed that keeps up reads without asking the
 * database. Only a feed that has something to give is woken, so that a run that writes costs nothing
 * for the hundred others someone waits on.
 */
const feedsOf = Effect.fnUntraced(function* (
  connection: StorageConnection,
  rows: Rows.Reads,
  run: Operation,
  isOpen: () => boolean,
) {
  const scope = yield* Effect.scope;
  let tail: Array<Events.Stored> = [];
  /** The last event this process knows of: the tail ends there. None until a feed asks. */
  let known: number | undefined;
  const waiting = new Set<Waiting>();
  /** What moves `known` on takes turns: a commit here, and a look at what others committed. */
  const turn = yield* Semaphore.make(1);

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
  const catchUp = Effect.gen(function* () {
    while (known !== undefined) {
      const found = yield* rows.events({ after: known, limit: PAGE });
      announce(found);
      if (found.length < PAGE) {
        return;
      }
    }
  });
  /** Tells the feeds of a commit of this process, after what others committed before it. */
  const told = (appended: ReadonlyArray<Events.Stored>) =>
    appended.length === 0
      ? Effect.void
      : turn.withPermits(1)(
          Effect.suspend(() => {
            if (known === undefined) {
              return Effect.void;
            }
            const last = known;
            // A look at what others committed may have found some of these already.
            const fresh = appended.filter(({ gseq }) => gseq > last);
            if (fresh[0]?.gseq === last + 1) {
              announce(fresh);
              return Effect.void;
            }
            // The transaction is committed, whatever this read says: the feeds look again, and the
            // next look reads what this could not.
            return Effect.catch(catchUp, () => Effect.sync(() => wakeAll(Effect.void)));
          }),
        );

  /** Looks whether others committed since: once for every feed, and only for one that waits. */
  const look = Effect.suspend(() =>
    isOpen() && waiting.size > 0
      ? Effect.catch(turn.withPermits(1)(catchUp), (error) =>
          Effect.sync(() => wakeAll(Effect.fail(storeErrorOf("events", error)))),
        )
      : Effect.void,
  );

  let watching = false;
  const watch = Effect.gen(function* () {
    if (watching || connection.watch === undefined) {
      return;
    }
    const woken = yield* Queue.sliding<void>(1);
    const stop = yield* Rows.ask(
      () => connection.watch?.(() => Queue.offerUnsafe(woken, undefined)),
      (stops) => stops,
    );
    watching = true;
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => stop?.()),
    );
    yield* Effect.forkIn(Effect.forever(Effect.andThen(Queue.take(woken), look)), scope);
  });
  /** What a feed begins with. It watches before it reads the last event, to miss none between. */
  const begin = turn.withPermits(1)(
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (known === undefined) {
          yield* watch;
          known = yield* rows.head;
        }
      }),
    ),
  );

  /** The next events of a feed, none when it has them all: from the tail, where it reaches back. */
  const nextOf = Effect.fnUntraced(function* (feed: Feed) {
    if (known === undefined) {
      yield* begin;
    }
    // As it is before the read below: what is committed meanwhile may not be in its answer.
    const last = known ?? 0;
    const start = tail[0] === undefined ? last : tail[0].gseq - 1;
    if (feed.after >= start) {
      const found = tail
        .slice(firstAfter(tail, feed.after))
        .filter((event) => matchesEvent(event, feed.filter));
      feed.after = Math.max(feed.after, last);
      return found;
    }
    const found = yield* rows.events({ ...feed.filter, after: feed.after, limit: PAGE });
    const end = found.at(-1)?.gseq ?? feed.after;
    // A page that is not full has every one there was: the feed is past all those known then.
    feed.after = found.length < PAGE ? Math.max(end, last) : end;
    return found;
  });
  const waitFor = (feed: Feed): Effect.Effect<void, StoreError> =>
    Effect.callback((resume) => {
      // One committed since the feed looked, or the store closed: it looks again.
      if (!isOpen() || (known !== undefined && known > feed.after)) {
        resume(Effect.void);
        return undefined;
      }
      const entry: Waiting = Object.assign(feed, { resume });
      waiting.add(entry);
      return Effect.sync(() => {
        waiting.delete(entry);
      });
    });

  const events = (filter: EventFilter = {}): Stream.Stream<Events.Stored, StoreError> =>
    Stream.suspend(() => {
      const { after = 0, ...rest } = filter;
      const feed: Feed = { after, filter: rest };
      const page = run("events", nextOf(feed)).pipe(
        Effect.flatMap((found) =>
          found.length > 0 ? Effect.succeed(found) : Effect.as(waitFor(feed), found),
        ),
      );
      return Stream.paginate(undefined, () =>
        Effect.map(page, (found) => [found, Option.some(undefined)] as const),
      );
    });

  return { events, told, wakeAll };
});

// --- the store ---------------------------------------------------------------------------------

/** What a transaction gives what runs in it. */
interface InTx {
  readonly rows: Rows.Rows;
  readonly now: number;
  readonly run: Operation;
  readonly appended: Array<Events.Stored>;
}

/** The counter that holds the version of the rows. */
const VERSION = "version";

const opening = <A>(body: Rows.Read<A>) =>
  Effect.mapError(body, (failure) => storeErrorOf("open", failure));

/** The store in what an adapter opens, until the scope closes. */
export const make = Effect.fnUntraced(function* (
  adapter: StorageAdapter,
): Effect.fn.Return<Store["Service"], StoreError, Scope.Scope> {
  const busyMillis = adapter.busyTimeout ?? DEFAULT_BUSY;
  const connection = yield* Effect.acquireRelease(
    opening(
      Rows.ask(
        () => adapter.connect(),
        (opened) => opened,
      ),
    ),
    (opened) =>
      Effect.ignore(
        Rows.ask(
          () => opened.close(),
          () => {},
        ),
      ),
  );
  yield* opening(
    Rows.ask(
      () => connection.prepare(TABLES),
      () => {},
    ),
  );

  const lock = yield* Semaphore.make(1);
  /** This store, as `Within` names it. */
  const token = {};
  let open = true;
  /** The time the store compares leases by: the database's, where it has one. */
  const clock: Rows.Read<number> = Effect.suspend(() =>
    connection.now === undefined
      ? Clock.currentTimeMillis
      : Rows.ask(
          () => connection.now?.() ?? 0,
          (now) => now,
        ),
  );

  /** An operation outside a transaction. */
  const run: Operation = <A, E>(operation: string, body: Effect.Effect<A, E | Rows.Failure>) =>
    Effect.suspend(() =>
      open
        ? Effect.mapError(body, (error): StoreError | Exclude<E, Rows.Failure> =>
            Rows.isFailure(error)
              ? storeErrorOf(operation, error)
              : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the guard took `Failure` out, which TypeScript does not follow of a generic
                (error as Exclude<E, Rows.Failure>),
          )
        : Effect.fail(new StoreError({ operation, reason: "closed" })),
    );

  const reader = Rows.readsOf(connection);
  const feeds = yield* feedsOf(connection, reader, run, () => open);
  // Closing wakes the feeds that wait, which then end with a `closed` error.
  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.sync(() => {
        open = false;
        feeds.wakeAll(Effect.void);
      }),
    ),
  );

  /**
   * Takes the write lock, waiting for another process's in turns rather than blocking. Only the
   * wait is interrupted (`restore`): one that has the lock says so, to be committed or rolled back.
   */
  const begin = Effect.fnUntraced(function* (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const start = yield* Clock.currentTimeMillis;
    let pause = 1;
    while (true) {
      const tx = yield* run(
        "transaction",
        Rows.ask(
          () => connection.begin(),
          (begun) => begun,
        ),
      );
      if (tx !== undefined) {
        return tx;
      }
      if ((yield* Clock.currentTimeMillis) - start >= busyMillis) {
        return yield* new StoreError({ operation: "transaction", reason: "busy" });
      }
      yield* restore(Effect.sleep(Duration.millis(pause)));
      pause = Math.min(pause * 2, MAX_PAUSE);
    }
  });

  /** Runs `f` with the rows of one transaction: commits on success, else rolls back. */
  const transact = <A, E, R>(
    f: (inTx: InTx) => Effect.Effect<A, E, R>,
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
                const tx = yield* begin(restore);
                const rollback = run(
                  "rollback",
                  Rows.ask(
                    () => tx.rollback(),
                    () => {},
                  ),
                );
                let active = true;
                // One operation at a time, each to its end: an adapter that waits for its database
                // would else have the parts of two of them mixed.
                const turn = Semaphore.makeUnsafe(1);
                const appended: Array<Events.Stored> = [];
                const exit = yield* Effect.exit(
                  Effect.gen(function* () {
                    const now = yield* run("transaction", clock);
                    return yield* restore(
                      f({
                        rows: Rows.rowsOf(tx),
                        now,
                        run: (operation, body) =>
                          turn.withPermits(1)(
                            Effect.uninterruptible(
                              Effect.suspend(() =>
                                active
                                  ? run(operation, body)
                                  : Effect.fail(new StoreError({ operation, reason: "closed" })),
                              ),
                            ),
                          ),
                        appended,
                      }),
                    );
                  }).pipe(Effect.provideService(Within, new Set([...within, token]))),
                );
                active = false;
                if (Exit.isFailure(exit)) {
                  yield* rollback;
                  return yield* Effect.failCause(exit.cause);
                }
                yield* run(
                  "commit",
                  Rows.ask(
                    () => tx.commit(),
                    () => {},
                  ),
                ).pipe(Effect.tapError(() => Effect.ignore(rollback)));
                yield* feeds.told(appended);
                return exit.value;
              }),
            ),
          ),
    );

  const rebuild = transact(({ rows, run: inTx }) =>
    inTx(
      "rebuild",
      Effect.gen(function* () {
        yield* rows.clearProjections();
        let after = 0;
        while (true) {
          const found = yield* rows.events({ after, limit: PAGE });
          for (const stored of found) {
            const problem = yield* Projection.apply(rows, stored, Events.eventOf(stored.event));
            if (problem !== undefined) {
              const detail =
                problem.reason === "invalid" ? problem.detail : "the thread's key is taken";
              return yield* Effect.fail(
                new Rows.Failure("corrupt", `event ${stored.gseq} no longer folds: ${detail}`),
              );
            }
          }
          const last = found.at(-1);
          if (last === undefined) {
            return undefined;
          }
          after = last.gseq;
        }
      }),
    ),
  );

  const version = yield* run("open", reader.counter(VERSION));
  if (version > Migrations.VERSION) {
    return yield* new StoreError({
      operation: "open",
      reason: "version",
      detail: `it is at version ${version}; this Nest reads up to ${Migrations.VERSION}`,
    });
  }
  if (version < Migrations.VERSION) {
    yield* transact(({ rows, run: inTx }) =>
      inTx(
        "open",
        Effect.gen(function* () {
          // Read again: another process may have done it meanwhile. A store at 0 is new, and empty.
          const at = yield* rows.counter(VERSION);
          for (const migration of at === 0 ? [] : Migrations.MIGRATIONS.slice(at - 1)) {
            yield* migration(rows);
          }
          yield* rows.setCounter(VERSION, Math.max(at, Migrations.VERSION));
        }),
      ),
    );
  }

  return Store.of({
    ...readsOver(run, reader, clock),
    transaction: (f) =>
      transact(({ rows, run: inTx, now, appended }) => f(txOver(inTx, rows, now, appended))),
    events: feeds.events,
    rebuild,
  });
});

/** The store of an adapter. */
export const layer = (adapter: StorageAdapter): Layer.Layer<Store, StoreError> =>
  Layer.effect(Store, make(adapter));
