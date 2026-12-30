// The worker of a store: the one process that opens sessions and runs runs. It holds the store's
// worker lease and renews it; it takes queued runs (one at a time per thread, in order), runs the
// outbox (a cancel for a run it runs, a paused run's resume at its reset), hands steers to the
// turns they are for (`Steers`), and recovers the runs a dead worker left by their
// `onInterrupted`. A process that finds a live worker is a client, and becomes the worker when
// that one's lease runs out (`role: "auto"`).
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
import * as Attempt from "./Attempt.ts";
import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { withCauses } from "./errorText.ts";
import { storeCompactError, storeError, WorkerUnavailable } from "./Errors.ts";
import type { RunError } from "./Errors.ts";
import * as Elsewhere from "./Elsewhere.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import * as Jobs from "./Jobs.ts";
import * as Metrics from "./Metrics.ts";
import * as Firing from "./Firing.ts";
import * as Following from "./Following.ts";
import * as Follows from "./Follows.ts";
import type { Cancel, Local, Runtime } from "./Runtime.ts";
import { accessOf } from "./Policy.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import type * as Toolkit from "./Toolkit.ts";
import * as TimeLimits from "./TimeLimits.ts";
import * as Tracing from "./Tracing.ts";
import * as Workspace from "./Workspace.ts";

/** Whether this Nest works runs: `auto` when it can, always (`worker`), or never (`client`). */
export type Role = "auto" | "worker" | "client";

const CancelPayload = Schema.Struct({
  run: Schema.String,
  by: Schema.optional(Events.Actor),
  reason: Schema.optional(Schema.String),
  supersededBy: Schema.optional(Schema.String),
});
const ResumePayload = Schema.Struct({
  run: Schema.String,
  /** For a run waiting for its children: the wait, and why it goes on. */
  wait: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
const CompactPayload = Schema.Struct({
  thread: Schema.String,
  request: Schema.String,
  instructions: Schema.optional(Schema.String),
});
const decodeCancel = Schema.decodeUnknownOption(CancelPayload);
const decodeCompact = Schema.decodeUnknownOption(CompactPayload);
const decodeResume = Schema.decodeUnknownOption(ResumePayload);
const decodeTimeout = Schema.decodeUnknownOption(Executions.TimeoutPayload);

/** The events that give the worker something to do. */
const WATCH: ReadonlyArray<string> = [
  "run.started",
  "run.cancel_requested",
  "run.interrupt_requested",
  "steer.requested",
  "request.resolved",
  ...Events.SETTLE_TYPES,
  "thread.deleted",
];

const OPEN = Commands.OPEN_STATES;

interface Running {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  stopped: Cancel | undefined;
  /** Its lease is another worker's: it ends without writing. */
  lost: boolean;
  readonly done: Deferred.Deferred<void>;
  /** The group it is counted in, of `concurrency`. */
  readonly group: string | undefined;
}

const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) => Effect.logWarning(`Nest: ${withCauses(error)}`)),
  );

/** The outbox rows the worker does. */
const KINDS: ReadonlyArray<string> = [
  "run.cancel",
  "run.interrupt",
  Commands.COMPACT,
  "run.resume",
  Elsewhere.CANCEL,
  "run.wake",
  "child.notify",
  Follows.TELL,
  Follows.EXPIRE,
  "run.release",
  Executions.TIMEOUT,
  Executions.NOTIFY,
  TimeLimits.TIMEOUT,
  TimeLimits.WRAP_UP,
];
/** Those that tell a thread something, once it is free. */
const TOLD: ReadonlySet<string> = new Set(["child.notify", Follows.TELL]);
/** Those that take a run up again, which needs a place under `maxConcurrentRuns` and `concurrency`. */
const RESUMES: ReadonlySet<string> = new Set(["run.resume", "run.wake"]);

/** How soon a row is tried again when its run is still ending here, or its thread is busy. */
const RETRY_SOON = 50;
const RETRY_BUSY = 1000;
/** How often an agent is told to finish at most, where no turn took it. */
const WRAP_UPS = 10;
const WRAP_UP_KEY = "nest:wrap-up:";
/** The least the loop sleeps between passes, whatever is due. */
const MIN_SLEEP = 10;
/** The first pause after a pass, or the feed, failed on the store; it doubles to the interval. */
const FIRST_BACKOFF = 50;
/** The first pause before a failed renewal is tried again. */
const RENEW_FIRST = 10;

/**
 * How the worker tries again what failed: an outbox row's work, from `outboxBackoff` doubling to
 * `outboxBackoffMax` milliseconds, at most `outboxAttempts` times before the row is parked; a
 * schedule whose firing failed, the same way, without end. The defaults suit a server; a test
 * gives smaller ones.
 */
export interface Tuning {
  readonly outboxBackoff: number;
  readonly outboxBackoffMax: number;
  readonly outboxAttempts: number;
}

export const Tuning = Context.Reference<Tuning>("nest/Worker/Tuning", {
  defaultValue: () => ({ outboxBackoff: 1000, outboxBackoffMax: 60_000, outboxAttempts: 10 }),
});

/**
 * Store errors after which a worker cannot go on: the store is closed, or not one it reads. A
 * damaged run, thread or outbox row never comes to this: it is left out, or left alone
 * (`Store.apart`), and `corrupt` here is of what the whole store hangs on, such as its lease.
 */
const isFatal = (error: unknown) =>
  Predicate.isTagged(error, "StoreError") &&
  Predicate.hasProperty(error, "reason") &&
  (error.reason === "closed" || error.reason === "version" || error.reason === "corrupt");

const isLeaseLost = Schema.is(Store.LeaseLost);

/** The worker lease (not a run's) is another process's. */
const isWorkerLeaseLost = (error: unknown) => isLeaseLost(error) && error.run === undefined;

/** How many ended runs' code is kept for what goes on from them. */
const KEPT = 256;

const decodeArmed = Schema.decodeUnknownOption(Events.WaitArmed);

/** A wait survives the loss of its turn, but never follows a failed attempt into a new one. */
const interruptedTurn = (events: ReadonlyArray<Events.Stored>) => {
  let cutOff = false;
  let armed: typeof Events.WaitArmed.Type | undefined;
  for (const { event } of events) {
    switch (event.type) {
      case "run.started":
      case "run.resumed":
        cutOff = false;
        armed = undefined;
        break;
      case "turn.started":
        cutOff = true;
        break;
      case "attempt.started":
      case "attempt.failed":
        armed = undefined;
        break;
      case "run.wait_armed":
        armed = Option.getOrUndefined(decodeArmed(event));
        break;
    }
  }
  return { cutOff, armed };
};

/** The run an outbox row is for, where it names one its failure should end. */
const runOf = (item: Store.OutboxItem) =>
  item.kind === "run.cancel" || item.kind === "run.resume" || item.kind === "run.wake"
    ? Option.getOrUndefined(Option.map(decodeResume(item.payload), ({ run }) => run))
    : undefined;

/** Whether a compaction request has its answer on its thread's stream already. */
const answered = (reads: Pick<Store.Reads, "stream">, thread: string, request: string) =>
  Effect.map(reads.stream(Events.threadStream(thread)), (events) =>
    events.some(
      ({ event }) =>
        (event.type === "compaction.completed" || event.type === "compaction.failed") &&
        event["request"] === request,
    ),
  );

/** Starts the worker, or the client that may become it, in the caller's scope. */
export const make = Effect.fnUntraced(function* (
  rt: Omit<Runtime, "local">,
  role: Role,
  /** Nest's runtime once it is made: what toolkits' tools and notify deliveries run on. */
  full: () => Runtime,
) {
  const { store, config } = rt;
  const tuning = yield* Tuning;
  const owner = Events.makeId("wrk");
  const ttl = Duration.millis(config.leaseMillis);
  const interval = Math.min(5000, Math.max(20, Math.floor(config.leaseMillis / 3)));
  const scope = yield* Effect.scope;
  let worker = false;
  let everWorker = false;
  /** Until when this process's worker lease holds, by its own clock. */
  let expiresAt = 0;
  const running = new Map<string, Running>();
  /**
   * The compactions this worker does for other processes, by request: their rows stay leased to
   * it until each has written what came of it, and a worker that stops being one stops them.
   */
  const compacting = new Map<string, Fiber.Fiber<unknown, unknown>>();

  /**
   * The schedules whose firing failed, and the executions whose run did not start: when each is
   * tried again, and how many times it failed.
   */
  const scheduleRetry = new Map<string, { readonly at: number; readonly failures: number }>();
  const wake = yield* Queue.sliding<void>(1);
  const signal = () => {
    Queue.offerUnsafe(wake, undefined);
  };
  /** Whether as many runs work here as may at once: a run that paused or waits is not one. */
  const isFull = () => running.size >= config.maxConcurrentRuns;
  /**
   * Whether a run had to wait for a place in this pass. No later one starts in the same pass then,
   * though a place may free up meanwhile: the next pass, which that wakes, gives it in order.
   */
  let turnedAway = false;
  /** The groups a run had to wait for a place of in this pass. */
  const awayOf = new Set<string>();
  /** The rows of runs to take up again that found no place in this pass. */
  let turned: Array<Store.OutboxItem> = [];
  /** Those of them that wait for a place of their group. */
  const awaiting = new Map<string, string>();
  /** Whether as many runs of a group work here as may at once. */
  const isGroupFull = (group: string) => {
    const most = config.concurrency.get(group);
    if (most === undefined) {
      return false;
    }
    let working = 0;
    for (const entry of running.values()) {
      working += entry.group === group ? 1 : 0;
    }
    return working >= most;
  };
  /** Whether the row of a run to take up again waits for its group, which has no place still. */
  const waitsForGroup = (id: string) => {
    const group = awaiting.get(id);
    return group !== undefined && isGroupFull(group);
  };
  /** Whether there is a place for `run`: of its group first, so that it takes none of the others'. */
  const hasPlace = (run?: Store.Run) => {
    const group = run?.concurrency;
    if (group !== undefined && !turnedAway) {
      if (awayOf.has(group) || isGroupFull(group)) {
        awayOf.add(group);
        return false;
      }
    }
    turnedAway ||= isFull();
    return !turnedAway;
  };

  // Released last, once the runs are stopped: the next worker recovers them at once, and the
  // rows this one claimed are tried again at once.
  yield* Effect.addFinalizer(() =>
    everWorker
      ? store
          .transaction((tx) =>
            Effect.gen(function* () {
              for (const lease of yield* tx.runs.leases({ owner })) {
                yield* tx.runs.releaseLease({ run: lease.run, owner });
              }
              for (const item of yield* tx.outbox.list()) {
                if (item.lease?.owner === owner) {
                  yield* tx.outbox.fail({
                    id: item.id,
                    owner,
                    error: item.lastError ?? "its worker stopped",
                    retryAt: item.runAt,
                    failure: false,
                  });
                }
              }
              yield* tx.worker.release(owner);
            }),
          )
          .pipe(Effect.ignore)
      : Effect.void,
  );

  // The sessions close after the runs that use them stop: each in its own scope, the runs'
  // made last so that it closes first.
  const sessions = yield* Scope.fork(scope);
  const executor = yield* Attempt.make(rt, full, owner).pipe(Scope.provide(sessions));
  const runs = yield* Scope.fork(scope);
  const jobs = Jobs.make(rt, full, owner);

  // Asked for by any process; delivered apart from the loop, which a slow harness must not hold up.
  const steers = yield* Steers.makeDelivery({
    store,
    owner,
    works: (run) => running.has(run),
    target: executor.steerTarget,
    scope: runs,
  });

  /**
   * Stops every run of this process, and the compactions it does for others; each ends without
   * writing what it came to.
   */
  const stopAll = Effect.suspend(() =>
    Effect.forEach(
      [...[...running.values()].map((entry) => entry.fiber), ...compacting.values()],
      (fiber) => Fiber.interrupt(fiber),
      { discard: true, concurrency: "unbounded" },
    ),
  );

  /** Stops working: the runs stop, and whoever takes the lease recovers them. */
  const lose = (why: string) =>
    Effect.suspend(() => {
      if (!worker) {
        return Effect.void;
      }
      worker = false;
      return Effect.logWarning(`Nest: this process is no longer the store's worker: ${why}`).pipe(
        Effect.andThen(stopAll),
        Effect.andThen(Effect.sync(signal)),
      );
    });

  /** A fenced write for one of this worker's runs found the run's lease gone: it stops. */
  const lostRun = (id: string) =>
    Effect.suspend(() => {
      const entry = running.get(id);
      if (entry === undefined || entry.lost) {
        return Effect.void;
      }
      entry.lost = true;
      return Effect.logWarning(
        `Nest: run ${id} is no longer this worker's: another worker took it.`,
      ).pipe(Effect.andThen(Effect.forkIn(Fiber.interrupt(entry.fiber), scope)), Effect.asVoid);
    });

  /** A transaction of this worker's own: it holds the worker lease, or it fails. */
  const asWorker = <A, E>(f: (tx: Store.Tx) => Effect.Effect<A, E>) =>
    store.transaction((tx) => Effect.andThen(Store.holdsWorker(tx, owner), f(tx)));

  /** Counts a run this worker saw end, once its end is written. */
  const countEnd = (run: string) =>
    store.runs.get(run).pipe(
      Effect.flatMap((ended) =>
        Option.isSome(ended) && Events.isSettled(ended.value.state)
          ? Metrics.runEnded(ended.value)
          : Effect.void,
      ),
      Effect.ignore,
    );

  /**
   * Writes how a run this worker holds ended, unless it has already: tried again while the store
   * fails, until it is written or the run's lease is another's.
   */
  const settle = (
    run: string,
    fields: ReadonlyArray<Events.Fields>,
    more?: (tx: Store.Tx) => Effect.Effect<unknown, Store.StoreError>,
  ) =>
    logged(
      Store.retryTransient(
        Store.keyNotTaken(
          store.transaction((tx) =>
            Effect.gen(function* () {
              yield* Store.holdsRun(tx, run, owner);
              const current = yield* tx.runs.get(run);
              if (Option.isNone(current) || Events.isSettled(current.value.state)) {
                return false;
              }
              yield* tx.append(Events.runStream(run), fields);
              yield* tx.runs.releaseLease({ run, owner });
              if (more !== undefined) {
                yield* more(tx);
              }
              // Its waiters, its children when it was cancelled, its parent when it notifies.
              yield* Commands.afterSettle(tx, run);
              return true;
            }),
          ),
        ),
      ).pipe(Effect.tap((written) => (written ? countEnd(run) : Effect.void))),
    );

  /** A run's events of one type, without reading the rest of what it did. */
  const ofType = (run: string, type: string) =>
    store.page({ run, types: [type], limit: Number.MAX_SAFE_INTEGER });

  /** Whether this worker still holds a live lease on `run`. */
  const stillHolds = (run: string) =>
    Store.retryTransient(
      store.transaction((tx) =>
        Effect.map(
          tx.runs.lease(run),
          (lease) =>
            Option.isSome(lease) && lease.value.owner === owner && lease.value.expiresAt > tx.now,
        ),
      ),
    );

  /**
   * Removes a worktree kept for one run, as the run ends, only while this worker still holds the
   * run's lease. Returns `false` if the lease was lost before removal.
   */
  const dropRetained = (run: string, thread: string, id: string) =>
    Effect.gen(function* () {
      if (!(yield* stillHolds(run))) {
        return false;
      }
      const record = yield* Store.retryTransient(store.workspaces.get(id));
      if (Option.isNone(record)) {
        return true;
      }
      yield* executor.closeThreads([thread]);
      yield* rt.worktrees.remove(id, record.value.details, true);
      return yield* Store.retryTransient(
        store.transaction((tx) =>
          Effect.gen(function* () {
            yield* Store.holdsRun(tx, run, owner);
            yield* tx.workspaces.remove(id);
          }),
        ),
      ).pipe(
        Effect.as(true),
        Effect.catchTag("LeaseLost", () => Effect.succeed(false)),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Nest: ${withCauses(error)}`).pipe(Effect.as(true)),
      ),
    );

  const decodeRunWorktree = Schema.decodeUnknownOption(Events.RunWorktree);

  /**
   * What a run did in its worktree, from the commit it first took it at (`run.worktree`): none
   * for a run in no worktree, or one whose worktree is gone or cannot be read.
   */
  const worktreeReport = (run: string) =>
    Effect.gen(function* () {
      const stored = yield* Store.retryTransient(ofType(run, "run.worktree"));
      const first = stored.map(({ event }) => decodeRunWorktree(event)).find(Option.isSome);
      if (first === undefined) {
        return undefined;
      }
      const { id, path, head } = first.value;
      const report = yield* rt.worktrees.report(id, path, head);
      return {
        worktree: id,
        ...report,
        commits: [...report.commits],
      } satisfies Events.WorktreeReport;
    }).pipe(
      Effect.catch((error) =>
        Effect.as(Effect.logWarning(`Nest: no worktree report: ${withCauses(error)}`), undefined),
      ),
    );

  const finish = (
    run: Store.Run,
    exit: Exit.Exit<Attempt.Outcome, RunError>,
    entry: { stopped: Cancel | undefined; lost: boolean },
    retained: { id: string | undefined },
  ) =>
    Effect.gen(function* () {
      if (entry.lost) {
        // Another worker has the run: what this one came to is not written.
        return;
      }
      const cut = Exit.hasInterrupts(exit) && entry.stopped === undefined;
      const paused =
        Exit.isSuccess(exit) && (exit.value.kind === "paused" || exit.value.kind === "waiting");
      if (!cut && !paused && !(yield* stillHolds(run.id))) {
        entry.lost = true;
        return;
      }
      // What the run did in its worktree, read before a worktree kept for the run goes.
      const report = cut || paused ? undefined : yield* worktreeReport(run.id);
      const reported = report === undefined ? {} : { worktree: report };
      yield* Effect.annotateCurrentSpan(
        "nest.run.state",
        entry.stopped !== undefined
          ? "cancelled"
          : cut
            ? "interrupted"
            : Exit.isSuccess(exit)
              ? exit.value.kind === "answered"
                ? "succeeded"
                : exit.value.kind
              : "failed",
      );
      // A worktree kept for the run goes before the run ends, so the thread's next run makes a
      // new one. Not when the worker stops or the run pauses: the run goes on in it.
      if (retained.id !== undefined && !cut && !paused) {
        if (!(yield* dropRetained(run.id, run.thread, retained.id))) {
          entry.lost = true;
          return;
        }
      }
      if (entry.stopped !== undefined) {
        return yield* settle(run.id, [
          Events.encode({
            type: "run.cancelled",
            ...Commands.cancelFields(entry.stopped),
            ...reported,
          }),
        ]);
      }
      if (cut) {
        // The worker is stopping, or lost its lease: the run stays, for the next worker.
        return yield* logged(
          store.transaction((tx) => tx.runs.releaseLease({ run: run.id, owner })),
        );
      }
      if (Exit.isSuccess(exit)) {
        const outcome = exit.value;
        if (outcome.kind === "waiting") {
          // `run.waiting` is written, and its lease given up, in the transaction that armed it.
          return;
        }
        if (outcome.kind === "paused") {
          return yield* settle(
            run.id,
            [
              Events.encode({
                type: "run.paused",
                reason: "usage_limit",
                until: new Date(outcome.until).toISOString(),
              }),
            ],
            (tx) =>
              tx.outbox.add({
                kind: "run.resume",
                payload: { run: run.id },
                runAt: outcome.until,
                dedupeKey: `resume:${run.id}`,
              }),
          );
        }
        const usage = Attempt.usageOf(yield* Store.retryTransient(ofType(run.id, "usage")));
        return yield* settle(run.id, [
          Events.encode({
            type: "run.succeeded",
            text: outcome.text,
            ...(outcome.model === undefined ? {} : { model: outcome.model }),
            ...(outcome.output === undefined ? {} : { output: outcome.output }),
            ...(usage === undefined ? {} : { usage }),
            ...reported,
          }),
        ]);
      }
      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      return yield* settle(run.id, [
        Events.encode({ type: "run.failed", error: storeError(error), ...reported }),
      ]);
    }).pipe(Effect.catch((error) => Effect.logWarning(`Nest: ${withCauses(error)}`)));

  /**
   * Runs a run whose lease this worker took, in its own fiber. `cutOff` when a turn of it was
   * under way as its last worker stopped.
   */
  const launch = (run: Store.Run, cutOff: boolean) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      const entry = {
        stopped: undefined as Cancel | undefined,
        lost: false,
        group: run.concurrency,
      };
      const retained: { id: string | undefined } = { id: undefined };
      const job = Jobs.asJob(Presets.baseOf(rt, run));
      const lost = lostRun(run.id);
      const work =
        job === undefined
          ? executor.execute(run, { cutOff, retained, lost })
          : jobs.execute(run, job, { lost });
      const body = work.pipe(
        Effect.onExit((exit) => finish(run, exit, entry, retained)),
        Effect.ensuring(
          Effect.sync(() => {
            running.delete(run.id);
            signal();
          }),
        ),
        Effect.ensuring(Effect.suspend(() => Metrics.runsRunning(running.size))),
        Effect.ensuring(Deferred.succeed(done, undefined)),
        // Its session, and then the run itself, let go of a harness replaced meanwhile.
        Effect.ensuring(executor.closeRetired),
        Effect.scoped,
        Tracing.runSpan(run, rt.config.captureContent, store.stream(Events.runStream(run.id))),
      );
      const fiber = yield* Effect.forkIn(body, runs, { startImmediately: false });
      running.set(run.id, Object.assign(entry, { fiber, done }));
      yield* Metrics.runsRunning(running.size);
    });

  /** Takes a queued run, or a paused one at its reset (`resume`). */
  const start = (run: Store.Run, resume: boolean) =>
    Effect.gen(function* () {
      const taken = yield* asWorker((tx) =>
        Effect.gen(function* () {
          const current = yield* tx.runs.get(run.id);
          if (Option.isNone(current) || current.value.state !== (resume ? "paused" : "queued")) {
            return Option.none<Store.Run>();
          }
          // Not while a rollback puts its thread's or its workspace's files back.
          if (yield* Commands.heldBack(rt, tx, current.value)) {
            return "held" as const;
          }
          if (!(yield* tx.runs.acquireLease({ run: run.id, owner, ttl }))) {
            return Option.none<Store.Run>();
          }
          if (resume) {
            yield* tx.append(Events.runStream(run.id), [
              Events.encode({ type: "run.resumed", reason: "limit_reset" }),
            ]);
          } else {
            yield* Executions.onRunStart(tx, current.value);
            yield* TimeLimits.onRunStart(tx, current.value);
          }
          return yield* tx.runs.get(run.id);
        }),
      ).pipe(Store.keyNotTaken);
      if (taken === "held") {
        return "held" as const;
      }
      if (Option.isSome(taken)) {
        if (!resume) {
          yield* Metrics.runStarted(taken.value);
        }
        yield* launch(taken.value, false);
      }
      return "done" as const;
    });

  /**
   * A run whose worker died: resumed or reported, by its `onInterrupted`. One whose
   * agent did nothing since it last (re)started (no turn began) is resumed whatever it says:
   * running it again repeats nothing. One to resume waits, as it is, while there is no place.
   */
  const recover = (run: Store.Run) =>
    Effect.gen(function* () {
      const spec = Presets.of(rt, run);
      const policy = spec === undefined ? "report" : Preset.onInterruptedOf(spec);
      let interrupted = false;
      const taken = yield* asWorker((tx) =>
        Effect.gen(function* () {
          const current = yield* tx.runs.get(run.id);
          if (Option.isNone(current) || current.value.state !== "running") {
            return Option.none<{ run: Store.Run; cutOff: boolean }>();
          }
          const { cutOff, armed } = interruptedTurn(yield* tx.stream(Events.runStream(run.id)));
          const reported = spec === undefined || (policy === "report" && cutOff);
          // One to resume waits for a place, and for a rollback that puts its files back.
          if (
            !reported &&
            (!hasPlace(current.value) || (yield* Commands.heldBack(rt, tx, current.value)))
          ) {
            return Option.none<{ run: Store.Run; cutOff: boolean }>();
          }
          if (!(yield* tx.runs.acquireLease({ run: run.id, owner, ttl }))) {
            return Option.none<{ run: Store.Run; cutOff: boolean }>();
          }
          // Its requests were asked by a turn that is gone; a job's go on waiting for its code.
          const asked =
            run.job === undefined ? yield* tx.requests.list({ run: run.id, status: "open" }) : [];
          for (const request of asked) {
            yield* tx.append(Events.runStream(run.id), [
              Events.encode({
                type: "request.cancelled",
                request: request.id,
                reason: "worker_lost",
              }),
            ]);
          }
          if (reported) {
            yield* tx.append(Events.runStream(run.id), [
              Events.encode({ type: "run.interrupted" }),
            ]);
            yield* tx.runs.releaseLease({ run: run.id, owner });
            yield* Commands.afterSettle(tx, run.id);
            interrupted = true;
            return Option.none<{ run: Store.Run; cutOff: boolean }>();
          }
          if (armed !== undefined) {
            // Finish the wait transition in this transaction, just as the live turn would.
            const next = yield* Delegation.suspendOrContinue(tx, run.id, armed, owner);
            return next.kind === "suspended"
              ? Option.none<{ run: Store.Run; cutOff: boolean }>()
              : Option.map(yield* tx.runs.get(run.id), (found) => ({ run: found, cutOff: false }));
          }
          yield* tx.append(Events.runStream(run.id), [
            Events.encode({ type: "run.resumed", reason: "recovery" }),
          ]);
          return Option.map(yield* tx.runs.get(run.id), (found) => ({ run: found, cutOff }));
        }),
      ).pipe(Store.keyNotTaken);
      if (Option.isSome(taken)) {
        yield* launch(taken.value.run, taken.value.cutOff);
      } else {
        yield* interrupted ? countEnd(run.id) : Effect.void;
      }
    });

  /**
   * Takes a run that waits again: for an agent, its children's outcomes as its next turn's input,
   * in the transaction that writes `run.resumed`; a job looks at what it waited for itself.
   * `retry` while its last turn is still ending here.
   */
  const resumeWaiting = (id: string, wait: string | undefined, reason: string) =>
    Effect.gen(function* () {
      if (running.has(id)) {
        return "retry" as const;
      }
      const taken = yield* asWorker((tx) =>
        Effect.gen(function* () {
          const current = Option.getOrUndefined(yield* tx.runs.get(id));
          const waiting = current?.waiting;
          if (
            current === undefined ||
            waiting === undefined ||
            (wait !== undefined && waiting.wait !== wait)
          ) {
            return Option.none<Store.Run>();
          }
          if (yield* Commands.heldBack(rt, tx, current)) {
            return "held" as const;
          }
          if (!(yield* tx.runs.acquireLease({ run: id, owner, ttl }))) {
            return Option.none<Store.Run>();
          }
          const isJob = current.job !== undefined;
          const targets = isJob ? [] : yield* Commands.runsIn(tx, waiting.targets);
          const input = isJob
            ? undefined
            : yield* Commands.childrenInput(
                tx,
                waiting.wait,
                waiting.mode,
                targets,
                yield* Commands.askingOf(tx, id, targets),
              );
          yield* tx.waits.clear(id);
          for (const key of [`wake:${id}`, `children:${id}`]) {
            yield* Follows.dropRow(tx, key);
          }
          yield* tx.append(Events.runStream(id), [
            Events.encode({
              type: "run.resumed",
              reason,
              ...(input === undefined ? {} : { input }),
            }),
          ]);
          return yield* tx.runs.get(id);
        }),
      ).pipe(Store.keyNotTaken);
      if (taken === "held") {
        return "retry" as const;
      }
      if (Option.isSome(taken)) {
        yield* launch(taken.value, false);
      }
      return "done" as const;
    });

  /**
   * Stops a run this worker runs, and answers whether it has ended: one cancelled just as it
   * paused, or began to wait, is not running any more and still has to be cancelled.
   */
  const stop = (run: string, cancel: Cancel): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const entry = running.get(run);
      if (entry === undefined) {
        return Effect.succeed(false);
      }
      entry.stopped ??= cancel;
      return Fiber.interrupt(entry.fiber).pipe(
        Effect.andThen(Deferred.await(entry.done)),
        Effect.andThen(Store.retryTransient(store.runs.get(run))),
        Effect.map((ended) => Option.isNone(ended) || Events.isSettled(ended.value.state)),
        Effect.orElseSucceed(() => false),
      );
    });

  /**
   * Cancels a run this worker does not run: settled at once, unless another worker's lease on it
   * is live (`retry`, until it runs out and the run is this worker's to recover).
   */
  const cancelUnheld = (run: string, cancel: Cancel) =>
    asWorker((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.runs.get(run);
        if (Option.isNone(current) || Events.isSettled(current.value.state)) {
          return "done" as const;
        }
        const lease = yield* tx.runs.lease(run);
        if (Option.isSome(lease) && lease.value.owner !== owner && lease.value.expiresAt > tx.now) {
          return "retry" as const;
        }
        yield* tx.append(Events.runStream(run), [
          Events.encode({ type: "run.cancelled", ...Commands.cancelFields(cancel) }),
        ]);
        yield* Commands.afterSettle(tx, run);
        return "ended" as const;
      }),
    ).pipe(
      Store.keyNotTaken,
      Effect.tap((came) => (came === "ended" ? countEnd(run) : Effect.void)),
      Effect.map((came) => (came === "ended" ? "done" : came)),
    );

  /**
   * Compacts a thread's context for another process, which reads what came of it on its stream:
   * written with the row's end, as this worker, while it still holds the row. A compaction
   * stopped part way writes nothing, and the next worker does it again.
   */
  const compactFor = (
    item: Store.OutboxItem,
    { thread, request, instructions }: typeof CompactPayload.Type,
  ) => {
    const answer = (event: Events.Fields) =>
      logged(
        Store.retryTransient(
          Store.keyNotTaken(
            asWorker((tx) =>
              Effect.gen(function* () {
                const row = yield* tx.outbox.get(item.id);
                // Another worker holds the row now: what it comes to is its own to write.
                if (Option.isSome(row) && row.value.lease?.owner !== owner) {
                  return;
                }
                if (!(yield* answered(tx, thread, request))) {
                  yield* tx.append(Events.threadStream(thread), [event]);
                }
                if (Option.isSome(row)) {
                  yield* tx.outbox.remove(item.id);
                }
              }),
            ),
          ),
        ),
      );
    return executor.compact(thread, instructions, request).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          answer(
            Events.encode({ type: "compaction.failed", request, error: storeCompactError(error) }),
          ),
        onSuccess: (result) =>
          answer(Events.encode({ type: "compaction.completed", ...result, request })),
      }),
      Effect.ensuring(Effect.sync(() => compacting.delete(request))),
    );
  };

  /** The runs whose like on another machine is being cancelled. */
  const cancelling = new Set<string>();
  const cancelThere = (item: Store.OutboxItem, run: string) =>
    Elsewhere.cancelThere(full(), run).pipe(
      // Refused, or a machine this Nest reaches no more: nothing is to be done about it.
      Effect.catch((error) =>
        Effect.logWarning(
          `Nest: run ${run} was cancelled, and the one on its machine may go on: ${withCauses(error)}`,
        ),
      ),
      Effect.andThen(
        logged(Store.retryTransient(asWorker((tx) => Effect.asVoid(tx.outbox.remove(item.id))))),
      ),
      Effect.ensuring(Effect.sync(() => cancelling.delete(run))),
    );

  /**
   * Tells the agent of a run past its `wrapUp.after` to finish, by a steer of the turn it is in; with
   * none to steer (it waits, or its turn has just begun), a little later.
   */
  const wrapUp = (run: Store.Run) =>
    Effect.gen(function* () {
      const later = { later: Date.now() + RETRY_BUSY };
      const asked = (yield* store.steers.list({ run: run.id })).filter(
        ({ idempotencyKey }) => idempotencyKey?.startsWith(WRAP_UP_KEY) === true,
      );
      const last = asked.at(-1);
      if (last !== undefined && last.status !== "not_taken") {
        return Store.isOpenSteer(last) ? later : ("done" as const);
      }
      if (asked.length >= WRAP_UPS) {
        yield* Effect.logWarning(`Nest: no turn of run ${run.id} took its wrapUp's message.`);
        return "done" as const;
      }
      if (run.wrapUp !== undefined && executor.steerTarget(run.id) !== undefined) {
        // What came of it is seen the next time: the loop does not wait for a harness.
        yield* Steers.tell(store, run.id, {
          input: { kind: "steer", text: run.wrapUp.message },
          by: Commands.SYSTEM,
          idempotencyKey: `${WRAP_UP_KEY}${asked.length}`,
          queue: false,
        }).pipe(Effect.catchTag("ThreadError", () => Effect.void));
      }
      return later;
    });

  /**
   * Does an outbox row: a cancel; an interrupt; a compaction another process asked for; a resume
   * (of a paused run, or of one whose children have
   * ended); a wait's timeout; a child's outcome for its parent's thread; a scheduled run past its
   * schedule's timeout, or its own, or one whose agent is to be told to finish; a schedule's outcome for the thread it tells. `retry` gives it back
   * for later (`later`: for then), without counting it as failed, and `no_place` for when a run ends; a failure is
   * tried again, later and later.
   */
  const handle = (
    item: Store.OutboxItem,
  ): Effect.Effect<"done" | "retry" | "no_place" | "held" | { readonly later: number }, unknown> =>
    Effect.gen(function* () {
      if (item.kind === "run.cancel") {
        const payload = decodeCancel(item.payload);
        if (Option.isNone(payload)) {
          return "done";
        }
        const cancel: Cancel = {
          by: payload.value.by,
          reason: payload.value.reason,
          supersededBy: payload.value.supersededBy,
        };
        if (yield* stop(payload.value.run, cancel)) {
          return "done";
        }
        return yield* cancelUnheld(payload.value.run, cancel);
      }
      if (item.kind === "run.interrupt") {
        const payload = decodeCancel(item.payload);
        // One that runs here no more has no turn left to end. Its request is on its run already.
        if (Option.isSome(payload)) {
          const { run, by, reason } = payload.value;
          yield* executor.interrupt(run, { by, reason }, true);
        }
        return "done";
      }
      if (item.kind === Commands.COMPACT) {
        const payload = Option.getOrUndefined(decodeCompact(item.payload));
        if (payload === undefined) {
          return "done";
        }
        // Claimed again while it runs (its lease ran out): it is still this worker's.
        if (compacting.has(payload.request)) {
          return "held";
        }
        if (yield* answered(store, payload.thread, payload.request)) {
          return "done";
        }
        // Apart from the loop: it takes the harness a turn of the model. The row stays leased.
        compacting.set(payload.request, yield* Effect.forkIn(compactFor(item, payload), runs));
        return "held";
      }
      if (item.kind === "run.resume" || item.kind === "run.wake") {
        const payload = decodeResume(item.payload);
        if (Option.isNone(payload)) {
          return "done";
        }
        const run = yield* store.runs.get(payload.value.run);
        const waits = Option.isSome(run) && run.value.waiting !== undefined;
        if (Option.isSome(run) && (run.value.state === "paused" || waits) && !hasPlace(run.value)) {
          const group = run.value.concurrency;
          if (group !== undefined) {
            awaiting.set(item.id, group);
          }
          return "no_place";
        }
        if (Option.isSome(run) && run.value.state === "paused") {
          if ((yield* start(run.value, true)) === "held") {
            return "retry";
          }
        } else if (Option.isSome(run) && waits) {
          return yield* resumeWaiting(
            run.value.id,
            payload.value.wait,
            item.kind === "run.wake" ? "timeout" : (payload.value.reason ?? "children"),
          );
        }
        return "done";
      }
      if (item.kind === "child.notify") {
        return (yield* Delegation.deliver(full(), item)) === "busy" ? "retry" : "done";
      }
      if (item.kind === Follows.TELL) {
        return (yield* Following.tell(full(), item)) === "busy" ? "retry" : "done";
      }
      if (item.kind === Follows.EXPIRE) {
        yield* Following.expire(full(), item);
        return "done";
      }
      if (item.kind === Executions.NOTIFY) {
        yield* Firing.notify(full(), item);
        return "done";
      }
      if (item.kind === Executions.TIMEOUT) {
        const payload = Option.getOrUndefined(decodeTimeout(item.payload));
        // Marked first: however the run ends then, its execution knows why it was stopped.
        if (
          payload === undefined ||
          !(yield* asWorker((tx) => Executions.timedOut(tx, payload.execution, payload.run)))
        ) {
          return "done";
        }
        const cancel: Cancel = { by: Commands.SYSTEM, reason: "timeout", supersededBy: undefined };
        return (yield* stop(payload.run, cancel))
          ? "done"
          : yield* cancelUnheld(payload.run, cancel);
      }
      if (item.kind === TimeLimits.TIMEOUT || item.kind === TimeLimits.WRAP_UP) {
        const due = yield* TimeLimits.look(store, item, Date.now());
        if (due === undefined) {
          return "done";
        }
        if (due.run === undefined) {
          return { later: due.later };
        }
        if (item.kind === TimeLimits.WRAP_UP) {
          return yield* wrapUp(due.run);
        }
        const cancel: Cancel = { by: Commands.SYSTEM, reason: "timeout", supersededBy: undefined };
        return (yield* stop(due.run.id, cancel)) ? "done" : yield* cancelUnheld(due.run.id, cancel);
      }
      if (item.kind === Elsewhere.CANCEL) {
        const payload = Option.getOrUndefined(decodeResume(item.payload));
        if (payload === undefined) {
          return "done";
        }
        // Apart from the loop, as the machine may be away for long: the row stays until it knows.
        if (!cancelling.has(payload.run)) {
          cancelling.add(payload.run);
          yield* Effect.forkIn(cancelThere(item, payload.run), runs);
        }
        return "held";
      }
      if (item.kind === "run.release") {
        const payload = decodeResume(item.payload);
        if (Option.isSome(payload)) {
          yield* release(payload.value.run);
        }
        return "done";
      }
      return "done";
    });

  /**
   * Gives up on a row that failed too often: kept in the outbox, never due again; the run it was
   * for, when there is one that has not ended, fails with why.
   */
  const park = (item: Store.OutboxItem, failures: number, error: string) =>
    Effect.gen(function* () {
      const run = runOf(item);
      const reason = `the worker gave up on its ${item.kind} after ${failures} tries: ${error}`;
      yield* Effect.logError(`Nest: outbox row ${item.id}: ${reason}`);
      const stopHere = run !== undefined && running.has(run);
      yield* Store.retryTransient(
        Store.keyNotTaken(
          asWorker((tx) =>
            Effect.gen(function* () {
              yield* tx.outbox.park({ id: item.id, owner, error });
              if (run === undefined || stopHere) {
                return undefined;
              }
              // One that cannot be read is why, or cannot be told: the row is parked all the same.
              const current = yield* tx.runs
                .get(run)
                .pipe(Effect.catchIf(Store.isDamaged, () => Effect.succeedNone));
              if (Option.isNone(current) || Events.isSettled(current.value.state)) {
                return undefined;
              }
              yield* tx.append(Events.runStream(run), [
                Events.encode({
                  type: "run.failed",
                  error: storeError(
                    new Store.StoreError({
                      operation: `outbox ${item.kind}`,
                      reason: "failed",
                      detail: reason,
                    }),
                  ),
                }),
              ]);
              yield* Commands.afterSettle(tx, run);
              return run;
            }),
          ),
        ),
      ).pipe(Effect.tap((ended) => (ended === undefined ? Effect.void : countEnd(ended))));
      if (stopHere && run !== undefined) {
        yield* stop(run, { by: Commands.SYSTEM, reason, supersededBy: undefined });
      }
    });

  /** Writes what came of a row: fenced on the row's lease, which `tx.outbox` checks. */
  const write = (f: (tx: Store.Tx) => Effect.Effect<boolean, Store.StoreError>) =>
    logged(Store.retryTransient(store.transaction(f)));

  /** Works one claimed row, and writes what came of it: done, later, failed, or parked. */
  const work = (item: Store.OutboxItem) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(handle(item));
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
        return yield* Effect.interrupt;
      }
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      if (isWorkerLeaseLost(error)) {
        return yield* Effect.fail(new Store.LeaseLost({ owner }));
      }
      if (Exit.isSuccess(exit)) {
        const came = exit.value;
        // Its work goes on apart, and writes its end itself.
        if (came === "held") {
          return;
        }
        // Given back at the end of the pass, so that what is due after it is claimed too.
        if (came === "no_place") {
          turned.push(item);
          return;
        }
        return yield* came === "done"
          ? write((tx) =>
              Effect.tap(tx.outbox.complete({ id: item.id, owner }), () =>
                // A thread with word still to be told was not over; it may be, if none came of it.
                TOLD.has(item.kind) ? Follows.look(tx) : Effect.void,
              ),
            )
          : write((tx) =>
              tx.outbox.fail({
                id: item.id,
                owner,
                error: "not yet",
                retryAt:
                  typeof came === "object"
                    ? came.later
                    : Date.now() + (TOLD.has(item.kind) ? RETRY_BUSY : RETRY_SOON),
                failure: false,
              }),
            );
      }
      const failures = (item.failures ?? 0) + 1;
      const why = withCauses(error);
      if (failures >= tuning.outboxAttempts) {
        return yield* logged(park(item, failures, why));
      }
      const pause = Math.min(tuning.outboxBackoffMax, tuning.outboxBackoff * 2 ** (failures - 1));
      yield* Effect.logWarning(
        `Nest: outbox row ${item.id} (${item.kind}) failed, try ${failures}; again in ${pause} ms: ${why}`,
      );
      yield* write((tx) =>
        tx.outbox.fail({ id: item.id, owner, error: why, retryAt: Date.now() + pause }),
      );
    });

  /** Lets go of the code of a run that ended, but for that of the last ones. */
  const keep = (id: string) => {
    const inline = rt.inline.get(id);
    if (inline === undefined) {
      return;
    }
    rt.inline.delete(id);
    rt.kept.set(id, inline);
    for (const oldest of rt.kept.keys()) {
      if (rt.kept.size <= KEPT) {
        break;
      }
      rt.kept.delete(oldest);
    }
  };

  /**
   * What follows a run's end in the worker, however and wherever it ended: the code its dispatch
   * gave goes, and each of its toolkits' `release` runs, with the scope of its last turn.
   */
  const release = (id: string) =>
    Effect.gen(function* () {
      const found = yield* store.runs.get(id);
      const spec = Option.isSome(found) ? Presets.of(rt, found.value) : undefined;
      keep(id);
      if (Option.isNone(found) || spec === undefined) {
        return;
      }
      const run = found.value;
      const switched = Delegation.toolkitsOf(spec, run);
      const kits = full().toolkits;
      const mounted = [...switched].flatMap(([name, kitOptions]) => {
        const kit = kits.get(name);
        return kit === undefined ? [] : [{ kit, options: kitOptions }];
      });
      if (mounted.length === 0) {
        return;
      }
      const thread = Option.getOrUndefined(yield* store.threads.get(run.thread));
      const data =
        thread === undefined
          ? undefined
          : yield* Presets.decodeData(spec, thread.id, thread.data).pipe(
              Effect.orElseSucceed(() => undefined),
            );
      const runData = yield* Presets.decodeRunData(spec, run).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const where =
        run.workspace !== undefined && typeof run.workspace === "object" && "path" in run.workspace
          ? { id: undefined, kind: "path" as const, path: run.workspace.path }
          : thread?.workspace !== undefined
            ? { id: thread.workspace.id, kind: "worktree" as const, path: thread.workspace.path }
            : { id: undefined, kind: "current" as const, path: rt.config.root };
      const workspace = Workspace.onHost(
        Context.get(rt.services, ChildProcessSpawner.ChildProcessSpawner),
        Context.get(rt.services, Path.Path),
        where,
      );
      const scope: Toolkit.AgentCaller = {
        kind: "agent",
        project: run.project,
        preset: run.preset,
        thread: run.thread,
        run: run.id,
        turn: 0,
        data,
        runData,
        workspace,
        access: accessOf(spec, run.permissions),
        rootRun: run.rootRun,
        depth: run.depth,
        limits: Delegation.limitsOf(run, switched.get(Delegation.DELEGATION)),
        dispatchedBy: run.origin.kind === "caller" ? run.origin.actor : undefined,
        actor: { kind: "agent", id: run.id, label: Presets.labelOf(run) },
      };
      // Each runs whatever came of the others; then a failed one gives the row back, to be tried again.
      const released = yield* Effect.forEach(mounted, ({ kit, options }) =>
        Effect.exit(kit.release(scope, options)),
      );
      yield* Effect.all(released, { discard: true });
    });

  /**
   * Fires a due schedule, or starts an execution that waited; one that failed waits its turn to
   * be tried again, later and later.
   */
  const firing = <E>(id: string, fire: Effect.Effect<Firing.Fired, E>) =>
    Effect.gen(function* () {
      const retry = scheduleRetry.get(id);
      if (retry !== undefined && retry.at > Date.now()) {
        return;
      }
      const fired = yield* Effect.result(fire);
      if (fired._tag === "Success" && fired.success !== "retry") {
        scheduleRetry.delete(id);
        return;
      }
      if (fired._tag === "Failure" && isWorkerLeaseLost(fired.failure)) {
        return yield* Effect.fail(fired.failure);
      }
      const failures = (retry?.failures ?? 0) + 1;
      scheduleRetry.set(id, {
        failures,
        at:
          Date.now() +
          Math.min(tuning.outboxBackoffMax, tuning.outboxBackoff * 2 ** (failures - 1)),
      });
      if (fired._tag === "Failure") {
        yield* Effect.logWarning(`Nest: schedule ${id}: ${withCauses(fired.failure)}`);
      }
    });

  /** The runs left as they are, as something of them does not decode: each is said once. */
  const damaged = new Set<string>();

  /** Starts, recovers or resumes the first open run of a thread, as its state asks. */
  const takeUp = (run: Store.Run) =>
    Effect.gen(function* () {
      // Read before the run is taken: every event of a run is folded into its thread too, so on one
      // that does not decode the run could begin and never end.
      yield* store.threads.get(run.thread);
      if (run.state === "queued") {
        if (hasPlace(run)) {
          yield* start(run, false);
        }
      } else if (run.state === "running") {
        const lease = yield* store.runs.lease(run.id);
        if (
          Option.isSome(lease) &&
          lease.value.owner !== owner &&
          lease.value.expiresAt > Date.now()
        ) {
          return;
        }
        yield* recover(run);
      } else if (run.state === "paused") {
        // A pause written without its resume (an older Nest): resumed at its reset.
        const resume = yield* store.outbox.byKey(`resume:${run.id}`);
        if (Option.isNone(resume)) {
          const until = run.pausedUntil === undefined ? Date.now() : Date.parse(run.pausedUntil);
          yield* asWorker((tx) =>
            tx.outbox.add({
              kind: "run.resume",
              payload: { run: run.id },
              runAt: Number.isFinite(until) ? until : Date.now(),
              dedupeKey: `resume:${run.id}`,
            }),
          );
        }
      }
    });

  /**
   * One pass: the steers asked for, the outbox, then the schedules that are due and the executions
   * that waited for their run, then each thread's run in turn. The runs to take up again come from
   * the outbox, so they get a free place before the queued ones.
   */
  const tick = Effect.gen(function* () {
    turnedAway = false;
    awayOf.clear();
    awaiting.clear();
    turned = [];
    yield* steers.sweep;
    for (let away = -1; away < turned.length;) {
      away = turned.length;
      // With no place, the runs to take up again stay due: the end of a run wakes the next pass.
      const kinds = hasPlace() ? KINDS : KINDS.filter((kind) => !RESUMES.has(kind));
      const items = yield* asWorker((tx) =>
        tx.outbox.claim({ owner, lease: Duration.minutes(1), kinds }),
      );
      for (const item of items) {
        yield* work(item);
      }
    }
    // Still due, before those due after them.
    for (const { id, runAt } of turned) {
      yield* write((tx) =>
        tx.outbox.fail({ id, owner, error: "not yet", retryAt: runAt, failure: false }),
      );
    }
    // The schedules that are due, each fired once; then what waited, for a place or a retry.
    for (const schedule of yield* store.schedules.due({ limit: 100 })) {
      yield* firing(schedule.id, Firing.fire(full(), schedule));
    }
    for (const waiting of yield* Firing.waiting(store)) {
      if ((waiting.execution.startAt ?? 0) <= Date.now()) {
        yield* firing(waiting.execution.id, Firing.start(full(), waiting));
      }
    }
    const open = yield* store.runs.list({ states: OPEN });
    const seen = new Set<string>();
    for (const run of open) {
      // Each thread runs its runs one at a time, in order: only its first open run is looked at.
      if (seen.has(run.thread)) {
        continue;
      }
      seen.add(run.thread);
      if (!running.has(run.id)) {
        yield* takeUp(run).pipe(Store.apart(damaged, `run ${run.id}`));
      }
    }
  });

  /**
   * When there is next something to do: the earliest outbox row of a kind the worker does (not
   * parked, nor a run to take up again while there is no place, of its group's or at all), and the earliest schedule or
   * execution that waits, after the pause of one whose firing failed.
   */
  const nextDue = Effect.gen(function* () {
    let due: number | undefined;
    const consider = (at: number) => {
      due = due === undefined ? at : Math.min(due, at);
    };
    for (const item of yield* store.outbox.list()) {
      if (
        KINDS.includes(item.kind) &&
        item.parked === undefined &&
        !(RESUMES.has(item.kind) && (isFull() || waitsForGroup(item.id)))
      ) {
        consider(
          item.lease === undefined ? item.runAt : Math.max(item.runAt, item.lease.expiresAt),
        );
      }
    }
    for (const { execution } of yield* Firing.waiting(store)) {
      consider(Math.max(execution.startAt ?? 0, scheduleRetry.get(execution.id)?.at ?? 0));
    }
    for (const schedule of yield* store.schedules.list({ enabled: true })) {
      if (schedule.nextRunAt !== undefined) {
        consider(Math.max(schedule.nextRunAt, scheduleRetry.get(schedule.id)?.at ?? 0));
      }
    }
    return due;
  });

  /** Takes the worker lease, when it is free. */
  const acquire = Effect.gen(function* () {
    const before = Date.now();
    const taken = yield* store.transaction((tx) => tx.worker.acquire({ owner, ttl }));
    if (taken.acquired) {
      worker = true;
      everWorker = true;
      expiresAt = before + config.leaseMillis;
    }
    return taken;
  });

  if (role !== "client") {
    const taken = yield* acquire;
    if (!taken.acquired && role === "worker") {
      return yield* new WorkerUnavailable({
        owner: taken.lease.owner,
        until: new Date(taken.lease.expiresAt).toISOString(),
      });
    }
  }

  /** Waits for a wake-up, or `millis`. */
  const sleep = (millis: number) =>
    Effect.raceFirst(Queue.take(wake), Effect.sleep(Duration.millis(millis)));

  // What wakes the worker: the events that give it something to do; answers go to the turns
  // that wait for them. A store error stops the feed only for a while: it goes on from the last
  // event it saw, so an answer is never missed.
  const watch = Effect.gen(function* () {
    let after = yield* Store.retryTransient(store.head);
    let pause = FIRST_BACKOFF;
    for (;;) {
      const exit = yield* Effect.exit(
        store.events({ after, types: WATCH }).pipe(
          Stream.runForEach((event) =>
            Effect.andThen(
              event.event.type === "request.resolved"
                ? Effect.andThen(executor.resolved(event), jobs.noticed(event))
                : Events.SETTLE_TYPES.includes(event.event.type)
                  ? jobs.noticed(event)
                  : event.event.type === "steer.requested"
                    ? // At once, whatever the loop is at; the next pass tries again what fails.
                      logged(Effect.suspend(() => (worker ? steers.sweep : Effect.void)))
                    : Effect.void,
              Effect.sync(() => {
                after = event.gseq;
                pause = FIRST_BACKOFF;
                signal();
              }),
            ),
          ),
        ),
      );
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
        return;
      }
      if (isFatal(error)) {
        return yield* Effect.logWarning(`Nest: the worker's feed stopped: ${withCauses(error)}`);
      }
      yield* Effect.logWarning(
        `Nest: the worker's feed failed; it goes on in ${pause} ms: ${withCauses(error)}`,
      );
      yield* Effect.sleep(Duration.millis(pause));
      pause = Math.min(pause * 2, interval);
      signal();
    }
  });
  if (role !== "client") {
    yield* Effect.forkIn(watch, scope);
  }

  /**
   * Renews the worker lease and its runs' every `interval`, on its own fiber, so nothing the loop
   * does holds it up. A renewal that fails is tried again until the lease runs out; then, or
   * when another process has the lease, this process stops working.
   */
  const renewal = Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(Duration.millis(interval));
      let pause = RENEW_FIRST;
      while (worker) {
        const before = Date.now();
        const renewed = yield* Effect.result(
          store.transaction((tx) =>
            Effect.gen(function* () {
              const held = yield* tx.worker.renew({ owner, ttl });
              if (held) {
                yield* tx.runs.renewLeases({ owner, ttl });
              }
              return held;
            }),
          ),
        );
        if (renewed._tag === "Success") {
          if (renewed.success) {
            expiresAt = before + config.leaseMillis;
          } else {
            yield* lose("another process took the store's worker lease");
          }
          break;
        }
        if (isFatal(renewed.failure)) {
          yield* lose(`it cannot renew its lease: ${withCauses(renewed.failure)}`);
          break;
        }
        if (Date.now() + pause >= expiresAt) {
          yield* lose(
            `it could not renew its lease before it ran out: ${withCauses(renewed.failure)}`,
          );
          break;
        }
        yield* Effect.sleep(Duration.millis(pause));
        pause = Math.min(pause * 2, interval);
      }
    }
  });

  /** One pass of the loop: the lease when it is free, the work, and how long to sleep. */
  const pass = Effect.gen(function* () {
    if (!worker && role === "auto") {
      yield* acquire;
    }
    // Also once it is no longer the worker: its sessions outlive that.
    yield* executor.closeIdle;
    if (!worker) {
      return interval;
    }
    yield* tick;
    const due = Math.min(
      (yield* nextDue) ?? Number.POSITIVE_INFINITY,
      executor.nextIdle() ?? Number.POSITIVE_INFINITY,
    );
    return Math.min(interval, Math.max(MIN_SLEEP, due - Date.now()));
  });

  // The loop: a pass, then a sleep until something is due or the feed wakes it. A pass the store
  // failed is tried again, later and later; one that finds the lease another's stops the work.
  const loop = Effect.gen(function* () {
    let pause = FIRST_BACKOFF;
    for (;;) {
      const exit = yield* Effect.exit(pass);
      if (Exit.isSuccess(exit)) {
        pause = FIRST_BACKOFF;
        yield* sleep(exit.value);
        continue;
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return yield* Effect.interrupt;
      }
      const error = Cause.squash(exit.cause);
      if (isWorkerLeaseLost(error)) {
        yield* lose("another process holds the store's worker lease");
        // Not woken from: it is woken as it stops, and would take a lease as short again at once.
        yield* Effect.sleep(Duration.millis(FIRST_BACKOFF));
        continue;
      }
      if (isFatal(error)) {
        yield* Effect.logError(`Nest: the worker stops for good: ${withCauses(error)}`);
        yield* lose(withCauses(error));
        return;
      }
      yield* Effect.logWarning(
        `Nest: the worker's pass failed; it tries again in ${pause} ms: ${withCauses(error)}`,
      );
      yield* sleep(pause);
      pause = Math.min(pause * 2, interval);
    }
  });

  const local: Local = {
    owner,
    wake: signal,
    stop,
    interrupt: executor.interrupt,
    forkSession: executor.forkSession,
    compact: executor.compact,
    closeThreads: executor.closeThreads,
    closeRetired: executor.closeRetired,
    isWorker: () => worker,
    armWait: executor.armWait,
  };
  return {
    local,
    /** Starts the loop, once the runtime `full` gives is made: the loop's work runs on it. */
    start:
      role === "client"
        ? Effect.void
        : Effect.all([Effect.forkIn(loop, scope), Effect.forkIn(renewal, scope)], {
            discard: true,
          }),
  };
});
