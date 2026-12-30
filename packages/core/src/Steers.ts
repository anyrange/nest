// Steers: a message for a run's turn in progress, as an operation the store keeps. Any process
// asks for one; the store's worker hands it to the turn's harness; what came of it is written
// once, by whichever process finds out. The rules, each of which is one transaction:
//
// - Asked (`steer.requested`), it is `pending`: no harness was asked, so it can still go another
//   way. No turn takes it: it becomes the message of the thread's next run, which is written with
//   its end (`queued`), so that it is never queued twice, or lost. One asked for with
//   `queue: false` is `not_taken` there instead, whichever process settles it.
// - The worker writes `steer.delivering` before it asks the harness. From then on the harness may
//   have the message: only the harness's own refusal queues it. A worker that is gone, or a
//   harness that gave no answer, leaves it `uncertain`, and it is sent nowhere else.
// - It settles once: the fold refuses a second end, and each writer reads its status first.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { withCauses } from "./errorText.ts";
import { InvalidDispatch, ThreadError } from "./Errors.ts";
import * as Budget from "./Budget.ts";
import * as Events from "./Events.ts";
import type { SteerAnswer } from "./Harness.ts";
import * as Store from "./Store.ts";
import type * as Workspace from "./Workspace.ts";

/**
 * How long a steer may take, in milliseconds: `answer` for a harness to say whether it took one,
 * after which it is `uncertain`; `patience` for a worker to take up a pending one, after which its
 * caller queues it instead (a busy worker);
 * `check` between a waiting caller's looks at whether the worker is still there.
 */
export interface Tuning {
  readonly answer: number;
  readonly patience: number;
  readonly check: number;
}

export const Tuning = Context.Reference<Tuning>("nest/Steers/Tuning", {
  defaultValue: () => ({ answer: 30_000, patience: 30_000, check: 1000 }),
});

type TxError = Store.StoreError | Store.ThreadKeyTaken;

/**
 * The ref the thread's next run goes on at when it is given none: that of its last run that had
 * one, or of the run it began as a copy of.
 */
export const lastRefOf = Effect.fnUntraced(function* (
  tx: Store.Tx,
  thread: Store.Thread,
): Effect.fn.Return<string | undefined, Store.StoreError> {
  const own = (yield* tx.runs.list({ thread: thread.id, order: "desc" })).find(
    (run) => run.ref !== undefined && !Store.isRolledBack(thread, run.id),
  );
  if (own !== undefined || thread.forkedFrom?.run === undefined) {
    return own?.ref;
  }
  const copied = yield* tx.runs.get(thread.forkedFrom.run);
  return Option.isSome(copied) ? copied.value.ref : undefined;
});

const OPEN: ReadonlyArray<Store.Steer["status"]> = ["pending", "delivering"];

const encodeSteered = Schema.encodeSync(Events.TurnSteered);

/** Whether a worker holds a run now, as far as its lease says. */
const isHeld = (
  reads: { readonly runs: Pick<Store.RunReads, "lease">; readonly now: number },
  run: string,
) =>
  Effect.map(
    reads.runs.lease(run),
    (lease) => Option.isSome(lease) && lease.value.expiresAt > reads.now,
  );

/** Whether a run was cancelled, or its worker was asked to cancel it. */
const isCancelling = (tx: Store.Tx, run: Store.Run) =>
  run.state === "cancelled"
    ? Effect.succeed(true)
    : Effect.map(tx.outbox.byKey(`cancel:${run.id}`), Option.isSome);

const settled = (
  tx: Store.Tx,
  steer: Store.Steer,
  fields: Omit<typeof Events.SteerSettled.Type, "type" | "steer">,
) =>
  Effect.asVoid(
    tx.append(Events.threadStream(steer.thread), [
      Events.encode({ type: "steer.settled", steer: steer.id, ...fields }),
    ]),
  );

/** Why a run's tree takes no further run, when it is a tree with limits that is full. */
const fullTree = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run) {
  return isCaused(run) ? yield* Budget.full(tx, run.rootRun, run.limits) : undefined;
});

/** Whether another run caused it: what it starts is in the same tree, under the same limits. */
const isCaused = (run: Store.Run) =>
  run.ceiling !== undefined || run.origin.kind !== "caller" || run.rootRun !== run.id;

// --- rollback reservations -----------------------------------------------------------------------

/**
 * The kind of the outbox row a rollback holds while it puts files back: no worker claims it, and
 * while it is there, no run of its thread is dispatched, and no run of its thread or of its
 * workspace starts. It holds until `expiresAt`, should its process stop before it lets go.
 */
export const ROLLBACK = "thread.rollback";

export const RollbackHold = Schema.Struct({
  thread: Schema.String,
  /** The directory whose files go back, its symbolic links resolved. */
  path: Schema.optional(Schema.String),
  /** Epoch milliseconds. */
  expiresAt: Schema.Number,
});
export type RollbackHold = typeof RollbackHold.Type;

const decodeHold = Schema.decodeUnknownOption(RollbackHold);

/** The key of a thread's rollback row: one rollback of a thread at a time. */
export const rollbackKey = (thread: string) => `rollback:${thread}`;

/** The rollbacks under way, as the store has them at `now`. */
export const rollbackHolds = (reads: Pick<Store.Reads, "outbox">, now: number) =>
  Effect.map(reads.outbox.list({ kind: ROLLBACK }), (rows) =>
    rows.flatMap((row) =>
      Option.toArray(decodeHold(row.payload)).filter((hold) => hold.expiresAt > now),
    ),
  );

/** Whether a rollback of `thread` is under way. */
export const isRollingBack = (tx: Store.Tx, thread: string) =>
  Effect.map(rollbackHolds(tx, tx.now), (holds) => holds.some((hold) => hold.thread === thread));

// --- the run a steer becomes ---------------------------------------------------------------------

/** Whether a choice is a worktree, by its options or by id. */
export const isWorktree = (choice: Workspace.Choice | Events.WorkspaceChoice) =>
  choice === "worktree" || (typeof choice === "object" && !("path" in choice));

/** What a run that goes on from another has of it: all its dispatch gave but its ref and code. */
export const settingsOf = (run: Store.Run) =>
  Struct.pick(run, [
    "preset",
    "job",
    "asChild",
    "models",
    "permissions",
    "cwd",
    "restrictCwd",
    "workspace",
    "turnTimeout",
    "idleTimeout",
    "maxPause",
    "concurrency",
    "toolkits",
    "instructions",
    "instructionsMode",
    "context",
    "runData",
    "mode",
    "result",
    "resultRetries",
    "onInterrupted",
    "skills",
    "reportProblems",
    "mcpServers",
    "checkpoints",
    "access",
    "ceiling",
  ]);

/**
 * Writes a run that says `steer` as its thread's next message, held to all that `run` was: its
 * preset, models, mode, access, approvals, toolkits, instructions, context, data,
 * MCP servers, workspace, time limits, ceiling and (for a caused run) its tree, its limits and whether
 * its parent is told of its end. It is made
 * from the run as the store has it, so any process can write it, whatever presets and providers it
 * has.
 */
const writeRun = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run, steer: Store.Steer) {
  const id = Events.makeRunId();
  const thread = Option.getOrUndefined(yield* tx.threads.get(run.thread));
  // As for any next message: on at the ref of the thread's last run that had one.
  const inWorktree = run.workspace === undefined || isWorktree(run.workspace);
  const ref = inWorktree && thread !== undefined ? yield* lastRefOf(tx, thread) : undefined;
  const caused = isCaused(run);
  const { input } = steer;
  yield* tx.append(Events.runStream(id), [
    Events.encode({
      type: "run.started",
      run: id,
      thread: run.thread,
      project: run.project,
      ...(thread?.lastRun === undefined ? {} : { previousRun: thread.lastRun }),
      origin: caused
        ? run.origin
        : { kind: "caller", ...(steer.by === undefined ? {} : { actor: steer.by }) },
      input: input.kind === "steer" ? { ...input, kind: "message" } : input,
      ...settingsOf(run),
      // It was said for the run it was to steer.
      ...(run.trace === undefined ? {} : { trace: run.trace }),
      ...(ref === undefined ? {} : { ref }),
      ...(caused && run.limits !== undefined ? { limits: run.limits } : {}),
      ...(caused && run.notify === true ? { notify: true } : {}),
    }),
  ]);
  return id;
});

/**
 * No turn takes it: queues it, or says why it cannot be, or, for one that is not to be queued,
 * that none took it. The caller checked that it is open.
 */
const queue = Effect.fnUntraced(function* (
  tx: Store.Tx,
  run: Store.Run,
  steer: Store.Steer,
  reason: string,
) {
  if (steer.queue === false) {
    return yield* settled(tx, steer, { outcome: "not_taken", reason });
  }
  if (yield* isRollingBack(tx, run.thread)) {
    return yield* settled(tx, steer, {
      outcome: "failed",
      reason: "thread_busy",
      detail: "The thread is rolling back.",
    });
  }
  const full = yield* fullTree(tx, run);
  if (full !== undefined) {
    return yield* settled(tx, steer, { outcome: "failed", reason: "max_runs", detail: full });
  }
  const queuedRun = yield* writeRun(tx, run, steer);
  return yield* settled(tx, steer, { outcome: "queued", queuedRun, reason });
});

/**
 * What follows when no turn takes an open steer: it is queued (or `not_taken`), unless its run was cancelled after
 * it was asked for, which cancels it too: a cancel starts no new work.
 */
const fallBack = Effect.fnUntraced(function* (tx: Store.Tx, steer: Store.Steer, reason: string) {
  const run = Option.getOrUndefined(yield* tx.runs.get(steer.run));
  if (run === undefined) {
    return;
  }
  if (yield* isCancelling(tx, run)) {
    return yield* settled(tx, steer, { outcome: "cancelled", reason: "run_cancelled" });
  }
  return yield* queue(tx, run, steer, reason);
});

/** A run ended, in this transaction: its steers no harness was asked to take go another way. */
export const onRunEnd = (tx: Store.Tx, run: string): Effect.Effect<void, TxError> =>
  Effect.flatMap(tx.steers.list({ run, statuses: ["pending"] }), (pending) =>
    Effect.forEach(pending, (steer) => fallBack(tx, steer, "run_ended"), { discard: true }),
  );

/** A thread is about to be deleted, in this transaction: nothing can be written on it after. */
export const onThreadDelete = (tx: Store.Tx, thread: string): Effect.Effect<void, TxError> =>
  Effect.flatMap(tx.steers.list({ thread, statuses: OPEN }), (open) =>
    Effect.forEach(
      open,
      (steer) =>
        settled(tx, steer, {
          outcome: steer.status === "pending" ? "cancelled" : "uncertain",
          reason: "thread_deleted",
        }),
      { discard: true },
    ),
  );

/**
 * Settles a steer its worker will not: one that worker was handing over when it went, and a
 * pending one whose run no worker holds, or that waited longer than `patience`.
 */
const settleLeft = Effect.fnUntraced(function* (tx: Store.Tx, id: string, patience: number) {
  const steer = Option.getOrUndefined(yield* tx.steers.get(id));
  if (steer === undefined || !Store.isOpenSteer(steer)) {
    return;
  }
  if (steer.status === "delivering") {
    const holder = Option.getOrUndefined(yield* tx.worker.holder);
    if (holder?.owner !== steer.worker) {
      yield* settled(tx, steer, { outcome: "uncertain", reason: "worker_lost" });
    }
    return;
  }
  const run = Option.getOrUndefined(yield* tx.runs.get(steer.run));
  const working = run?.state === "running" && (yield* isHeld(tx, steer.run));
  if (!working) {
    yield* fallBack(tx, steer, "no_turn");
  } else if (tx.now - Date.parse(steer.createdAt) > patience) {
    yield* fallBack(tx, steer, "not_taken");
  }
});

// --- asking --------------------------------------------------------------------------------------

export interface Ask<E = never> {
  readonly input: Extract<Events.TurnInput, { readonly kind: "steer" }>;
  readonly by: Events.Actor;
  readonly idempotencyKey: string | undefined;
  /** `false`: a turn takes it, or it is `not_taken`. */
  readonly queue?: boolean | undefined;
  /** Checked first, in the transaction that records it: a failure records nothing. */
  readonly guard?: ((tx: Store.Tx) => Effect.Effect<void, E>) | undefined;
}

type Reads = Store.Store["Service"];

/**
 * Records a steer, or finds the one its key names. One for a run no worker is working (or whose
 * cancel was asked for already: this came after it) is queued at once, in the same transaction.
 */
const request = <E>(store: Reads, runId: string, ask: Ask<E>) =>
  store.transaction((tx) =>
    Effect.gen(function* () {
      if (ask.guard !== undefined) {
        yield* ask.guard(tx);
      }
      const run = Option.getOrUndefined(yield* tx.runs.get(runId));
      if (run === undefined) {
        return yield* Effect.die(new Error(`there is no run ${runId}`));
      }
      if (ask.idempotencyKey !== undefined) {
        const prior = yield* tx.steers.byKey({ run: runId, idempotencyKey: ask.idempotencyKey });
        if (Option.isSome(prior)) {
          return prior.value;
        }
      }
      const thread = Option.getOrUndefined(yield* tx.threads.get(run.thread));
      if (thread?.deletedAt !== undefined) {
        return yield* new ThreadError({ thread: run.thread, reason: "deleted" });
      }
      if (yield* isRollingBack(tx, run.thread)) {
        return yield* new ThreadError({ thread: run.thread, reason: "busy" });
      }
      const id = Events.makeId("str");
      yield* tx.append(Events.threadStream(run.thread), [
        Events.encode({
          type: "steer.requested",
          steer: id,
          run: runId,
          input: ask.input,
          ...(ask.idempotencyKey === undefined ? {} : { idempotencyKey: ask.idempotencyKey }),
          by: ask.by,
          ...(ask.queue === false ? { queue: false } : {}),
        }),
      ]);
      const read = Effect.flatMap(
        tx.steers.get(id),
        Option.match({
          onNone: () => Effect.die(new Error(`steer ${id} was not folded`)),
          onSome: Effect.succeed,
        }),
      );
      const steer = yield* read;
      const working =
        run.state === "running" && (yield* isHeld(tx, runId)) && !(yield* isCancelling(tx, run));
      if (working) {
        return steer;
      }
      // Refused outright, nothing is recorded, so that the caller may ask again.
      const full = ask.queue === false ? undefined : yield* fullTree(tx, run);
      if (full !== undefined) {
        return yield* new InvalidDispatch({
          reason: "invalid_toolkits",
          ...(run.preset === undefined ? {} : { preset: run.preset }),
          thread: run.thread,
          issues: full,
        });
      }
      yield* queue(tx, run, steer, Events.isSettled(run.state) ? "run_ended" : "no_turn");
      return yield* read;
    }),
  );

/**
 * Waits until a steer has settled, and settles it here when its worker will not: the caller of a
 * steer whose worker died has its answer once that worker's lease is out, with or without another
 * worker.
 */
const awaitSettled = Effect.fnUntraced(function* (store: Reads, asked: Store.Steer) {
  const tuning = yield* Tuning;
  let steer = asked;
  while (Store.isOpenSteer(steer)) {
    yield* store.events({ thread: steer.thread, types: ["steer.settled"], after: steer.gseq }).pipe(
      Stream.filter(({ event }) => event["steer"] === steer.id),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(tuning.check)),
    );
    const now = yield* store.steers.get(steer.id);
    if (Option.isSome(now) && Store.isOpenSteer(now.value)) {
      // Looked at without the write lock first: nearly always there is nothing to settle.
      if (yield* isLeft(store, now.value, tuning.patience)) {
        yield* store.transaction((tx) => settleLeft(tx, steer.id, tuning.patience));
      }
    }
    steer = Option.getOrElse(yield* store.steers.get(steer.id), () => steer);
  }
  return steer;
});

/** Whether `settleLeft` would likely settle it, from what is committed. */
const isLeft = Effect.fnUntraced(function* (store: Reads, steer: Store.Steer, patience: number) {
  if (steer.status === "delivering") {
    const holder = Option.getOrUndefined(yield* store.worker.holder);
    return holder?.owner !== steer.worker;
  }
  const now = yield* Clock.currentTimeMillis;
  const run = Option.getOrUndefined(yield* store.runs.get(steer.run));
  return (
    run?.state !== "running" ||
    !(yield* isHeld({ runs: store.runs, now }, steer.run)) ||
    now - Date.parse(steer.createdAt) > patience
  );
});

/** Asks for a steer of `run`, and does not wait for what comes of it: for the worker itself. */
export const tell = (store: Reads, run: string, given: Ask) =>
  Store.keyNotTaken(request(store, run, given));

/**
 * Asks for a steer of `run` and waits until it has settled. Asked for, it goes on whatever becomes
 * of the caller; its key finds it again.
 */
export const ask = Effect.fn("Nest.steer")(function* <E = never>(
  store: Reads,
  run: Store.Run,
  given: Ask<E>,
) {
  const asked = yield* Store.keyNotTaken(request(store, run.id, given));
  // Recorded: a store error that may pass does not cut the wait short.
  return yield* Store.retryTransient(Store.keyNotTaken(awaitSettled(store, asked)));
});

// --- the worker's side -----------------------------------------------------------------------------

/** A turn in progress that can take a message: its harness's id of it, and how to hand one over. */
export interface Target {
  readonly turn: string;
  readonly send: (steer: Pick<Store.Steer, "input" | "by">) => Effect.Effect<SteerAnswer>;
}

/** The steer, while it is still as `status` says. */
const current = (tx: Store.Tx, id: string, status: Store.Steer["status"]) =>
  Effect.map(
    tx.steers.get(id),
    Option.filter((steer) => steer.status === status),
  );

/**
 * What delivers steers in the worker. `sweep` takes up every open one: those of a run with a turn
 * here are handed over, in the order they were asked for and one at a time a run, each run's in a
 * fiber of `scope`, so a harness that does not answer holds up nothing else; the rest are settled
 * when their worker will not. It is run when one is asked for, and on each pass of the worker.
 */
export const makeDelivery = Effect.fnUntraced(function* (options: {
  readonly store: Reads;
  readonly owner: string;
  /** Whether this worker runs the run now. */
  readonly works: (run: string) => boolean;
  readonly target: (run: string) => Target | undefined;
  readonly scope: Scope.Scope;
}) {
  const { store, owner } = options;
  const tuning = yield* Tuning;
  /** The runs whose steers are being delivered; `again` when one was asked for meanwhile. */
  const busy = new Map<string, { again: boolean }>();
  /** The steers this worker is asking a harness to take. */
  const asking = new Set<string>();
  /** The steers left as they are, as their run or thread does not decode: each is said once. */
  const damaged = new Set<string>();

  /** Tried again while the store fails: what came of a steer must not be dropped. */
  const write = <A, E>(f: (tx: Store.Tx) => Effect.Effect<A, E | Store.ThreadKeyTaken>) =>
    Store.retryTransient(Store.keyNotTaken(store.transaction(f)));

  /** Before the harness is asked, as this run's worker: whether it may be. */
  const claim = (steer: Store.Steer, turn: string) =>
    write((tx) =>
      Effect.gen(function* () {
        yield* Store.holdsWorker(tx, owner);
        yield* Store.holdsRun(tx, steer.run, owner);
        const pending = yield* current(tx, steer.id, "pending");
        const run = yield* tx.runs.get(steer.run);
        if (Option.isNone(pending) || Option.isNone(run)) {
          return false;
        }
        if (yield* isCancelling(tx, run.value)) {
          yield* settled(tx, pending.value, { outcome: "cancelled", reason: "run_cancelled" });
          return false;
        }
        yield* tx.append(Events.threadStream(steer.thread), [
          Events.encode({ type: "steer.delivering", steer: steer.id, worker: owner, turn }),
        ]);
        return true;
      }),
    );

  /** What the harness said, unless the steer was settled meanwhile. */
  const conclude = (steer: Store.Steer, turn: string, answer: SteerAnswer) =>
    write((tx) =>
      Effect.gen(function* () {
        const found = yield* current(tx, steer.id, "delivering");
        if (Option.isNone(found) || found.value.worker !== owner) {
          return;
        }
        const holder = Option.getOrUndefined(yield* tx.worker.holder);
        if (holder?.owner !== owner) {
          return yield* settled(tx, found.value, { outcome: "uncertain", reason: "worker_lost" });
        }
        if (answer === "declined") {
          return yield* fallBack(tx, found.value, "declined");
        }
        if (answer === "uncertain") {
          return yield* settled(tx, found.value, { outcome: "uncertain", reason: "no_answer" });
        }
        // Part of the run's own events too, while it is this worker's to write for.
        const run = Option.getOrUndefined(yield* tx.runs.get(steer.run));
        const lease = Option.getOrUndefined(yield* tx.runs.lease(steer.run));
        if (run !== undefined && !Events.isSettled(run.state) && lease?.owner === owner) {
          yield* tx.append(Events.runStream(run.id), [
            encodeSteered({
              type: "turn.steered",
              turn,
              input: steer.input,
              ...(steer.by === undefined ? {} : { by: steer.by }),
              steer: steer.id,
            }),
          ]);
        }
        return yield* settled(tx, found.value, { outcome: "accepted" });
      }),
    );

  const deliver = Effect.fn("Nest.deliverSteer")(function* (steer: Store.Steer) {
    const target = options.target(steer.run);
    if (target === undefined) {
      return yield* write((tx) =>
        Effect.gen(function* () {
          yield* Store.holdsWorker(tx, owner);
          const pending = yield* current(tx, steer.id, "pending");
          if (Option.isSome(pending)) {
            yield* fallBack(tx, pending.value, "no_turn");
          }
        }),
      );
    }
    asking.add(steer.id);
    return yield* Effect.gen(function* () {
      if (!(yield* claim(steer, target.turn))) {
        return;
      }
      const exit = yield* target
        .send(steer)
        .pipe(Effect.timeoutOption(Duration.millis(tuning.answer)), Effect.exit);
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          // This worker is stopping: the next one, or the caller, finds it gone.
          return yield* Effect.interrupt;
        }
        yield* Effect.logWarning(`Nest: a harness's steer failed: ${withCauses(exit.cause)}`);
      }
      const answer = Exit.isSuccess(exit)
        ? Option.getOrElse(exit.value, () => "uncertain" as const)
        : "uncertain";
      yield* conclude(steer, target.turn, answer);
    }).pipe(Effect.ensuring(Effect.sync(() => asking.delete(steer.id))));
  });

  /** Delivers a run's pending steers, in order, until there is none. */
  const drain = (run: string, state: { again: boolean }) =>
    Effect.gen(function* () {
      for (;;) {
        state.again = false;
        const pending = yield* store.steers.list({ run, statuses: ["pending"] });
        for (const steer of pending) {
          yield* deliver(steer);
        }
        // Nothing runs between this look and the delete, so a sweep either sees no one here, or
        // has said `again`.
        if (pending.length === 0 && !state.again) {
          busy.delete(run);
          return;
        }
      }
    }).pipe(
      // What failed is taken up again by the next sweep.
      Effect.catch((error) =>
        Effect.logWarning(`Nest: steers of run ${run}: ${withCauses(error)}`),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (busy.get(run) === state) {
            busy.delete(run);
          }
        }),
      ),
    );

  /** A sweep's own writes: one that fails is the next sweep's to do. */
  const once = <A, E>(f: (tx: Store.Tx) => Effect.Effect<A, E | Store.ThreadKeyTaken>) =>
    Store.keyNotTaken(store.transaction(f));

  const sweep = Effect.gen(function* () {
    const open = yield* store.steers.list({ statuses: OPEN });
    for (const steer of open) {
      if (steer.status === "pending" && options.works(steer.run)) {
        const working = busy.get(steer.run);
        if (working !== undefined) {
          working.again = true;
          continue;
        }
        const state = { again: false };
        busy.set(steer.run, state);
        yield* Effect.forkIn(drain(steer.run, state), options.scope);
      } else if (steer.status === "delivering" && steer.worker === owner) {
        if (!asking.has(steer.id)) {
          yield* once((tx) =>
            Effect.flatMap(current(tx, steer.id, "delivering"), (left) =>
              Option.isSome(left) && !asking.has(steer.id)
                ? settled(tx, left.value, { outcome: "uncertain", reason: "no_answer" })
                : Effect.void,
            ),
          ).pipe(Store.apart(damaged, `steer ${steer.id}`));
        }
      } else {
        yield* once((tx) => settleLeft(tx, steer.id, Number.POSITIVE_INFINITY)).pipe(
          Store.apart(damaged, `steer ${steer.id}`),
        );
      }
    }
  });

  return { sweep };
});
