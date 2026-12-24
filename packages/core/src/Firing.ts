// What the worker does with schedules: fires a due one, starts the executions that waited (behind
// another one, for a retry, or triggered by hand), and tells a thread how one ended. Each is a
// dispatch, checked first and then written in one transaction of the worker's, fenced on its
// lease, with the execution and the schedule as they come to be: so a firing is neither lost nor
// done twice, whichever worker does it.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { withCauses } from "./errorText.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import * as Recurrence from "./Recurrence.ts";
import type { Runtime } from "./Runtime.ts";
import * as Schedules from "./Schedules.ts";
import * as Store from "./Store.ts";

/**
 * What came of a firing: `fired` (a run started, or an execution waits for one), `skipped`
 * (nothing to do, or a time it does not run for), `disabled` (it can fire no more), or `retry`
 * (it failed for now, and nothing was written).
 */
export type Fired = "fired" | "skipped" | "disabled" | "retry";

/** What a dispatch fails with that may pass: the catalog answers differently once it is asked again. */
const TRANSIENT_DISPATCH = new Set([
  "no_harness",
  "unknown_model",
  "access_not_held",
  // A harness that was removed may be set again.
  "unknown_harness",
]);

/**
 * Whether a dispatch's failure is the schedule's own (its agent is gone, its thread is another's
 * or deleted, what it asks is not valid), which disables it; any other (the store, a harness
 * removed, or whose discovery failed, for now) passes, and the worker tries it again.
 */
export const isPermanent = (error: { readonly _tag: string }) =>
  error._tag === "UnknownAgent" ||
  error._tag === "ThreadError" ||
  (Predicate.isTagged(error, "InvalidDispatch") &&
    Predicate.hasProperty(error, "reason") &&
    !TRANSIENT_DISPATCH.has(String(error.reason)));

/** The thread a schedule's next run is on, when there is one already. */
const threadOf = (reads: Pick<Store.Reads, "threads">, schedule: Store.Schedule) =>
  Effect.map(
    schedule.thread !== undefined
      ? reads.threads.get(schedule.thread)
      : schedule.threadKey !== undefined
        ? reads.threads.byKey({
            project: schedule.project,
            agent: schedule.agent,
            key: schedule.threadKey,
          })
        : Effect.succeed(Option.none<Store.Thread>()),
    Option.getOrUndefined,
  );

/** A run of a schedule, checked as any dispatch is, and ready to be written. */
const prepare = Effect.fnUntraced(function* (
  rt: Runtime,
  schedule: Store.Schedule,
  idempotencyKey: string,
) {
  const thread = yield* threadOf(rt.store, schedule);
  // One an agent made runs as its maker could, at most: its access and approvals, and, on its
  // own agent's thread, its toolkits.
  const ceiling = schedule.ceiling;
  const capped =
    ceiling === undefined
      ? {}
      : Delegation.causedOptions(
          rt,
          schedule.agent,
          ceiling,
          {
            agent: schedule.agent,
            ...(schedule.toolkits === undefined ? {} : { toolkits: schedule.toolkits }),
          },
          schedule.access,
        );
  return yield* Commands.prepare(
    rt,
    schedule.agent,
    {
      ...(schedule.thread === undefined ? {} : { thread: schedule.thread }),
      ...(schedule.threadKey === undefined ? {} : { key: schedule.threadKey }),
      project: schedule.project,
      message: schedule.message,
      idempotencyKey,
      // A title is for a thread it makes: one that is there keeps its own.
      ...(schedule.name === undefined || thread !== undefined ? {} : { title: schedule.name }),
      ...(schedule.createdBy === undefined ? {} : { actor: schedule.createdBy }),
      ...(schedule.access === undefined ? {} : { access: schedule.access }),
      ...(schedule.permissions === undefined ? {} : { permissions: schedule.permissions }),
      ...(schedule.model === undefined ? {} : { model: schedule.model }),
      ...(schedule.options === undefined ? {} : { options: schedule.options }),
      ...(schedule.models === undefined ? {} : { models: schedule.models }),
      ...(schedule.instructions === undefined ? {} : { instructions: schedule.instructions }),
      ...(schedule.workspace === undefined ? {} : { workspace: schedule.workspace }),
      ...(schedule.ref === undefined ? {} : { ref: schedule.ref }),
      // Its turns are not cut shorter than the run they are of. The schedule's timeout ends the
      // run: a turn's, at the same moment, could end first and go on to the next model.
      ...(schedule.timeout === undefined ? {} : { turnTimeout: schedule.timeout + TURN_GRACE }),
      ...capped,
    },
    ceiling,
  );
});

/** Why a schedule can fire no more, as the store has things now. */
const blockOf = Effect.fnUntraced(function* (tx: Store.Tx, schedule: Store.Schedule) {
  const thread = yield* threadOf(tx, schedule);
  if (thread !== undefined && (thread.archived || thread.deletedAt !== undefined)) {
    return {
      reason: "thread" as const,
      detail: `thread ${thread.id} was archived or deleted.`,
    };
  }
  const cancelledBy = yield* Schedules.causeCancelled(tx, schedule);
  if (cancelledBy !== undefined) {
    return { reason: "cancelled" as const, detail: `run ${cancelledBy} was cancelled.` };
  }
  const tree = schedule.tree;
  if (tree !== undefined) {
    // One that belongs to a run fires in that run's tree, and counts against it.
    const runs = yield* tx.runs.count({ rootRun: tree.rootRun });
    if (runs >= tree.limits.maxRuns) {
      return {
        reason: "limit" as const,
        detail: `the tree of run ${tree.rootRun} has ${runs} runs, its limit (maxRuns ${tree.limits.maxRuns}).`,
      };
    }
  }
  return undefined;
});

/** Stops a schedule that can fire no more, with a word in the log. */
const disable = (
  tx: Store.Tx,
  schedule: Store.Schedule,
  reason: "thread" | "cancelled" | "limit" | "error",
  detail: string,
) =>
  Executions.stop(tx, schedule, reason, detail).pipe(
    Effect.andThen(Effect.logWarning(`Nest: schedule ${schedule.id} was disabled: ${detail}`)),
    Effect.as("disabled" as const),
  );

/**
 * How much longer than its schedule's `timeout` a run's turn may go (milliseconds), so that the
 * timeout, which the worker carries out, is what ends it.
 */
const TURN_GRACE = 5000;

const iso = (millis: number) => new Date(millis).toISOString();

const treeOrigin = (schedule: Store.Schedule) => ({
  ...(schedule.ownerRun === undefined ? {} : { ownerRun: schedule.ownerRun }),
  ...(schedule.tree === undefined
    ? {}
    : { rootRun: schedule.tree.rootRun, depth: schedule.tree.depth }),
});

/** Writes an execution's next run, and the schedule's last one; the schedule as it then is. */
const startRun = Effect.fnUntraced(function* (
  tx: Store.Tx,
  plan: Commands.Plan,
  schedule: Store.Schedule,
  execution: Store.ScheduleExecution,
) {
  const { run, created } = yield* Commands.write(tx, plan, {
    origin: {
      kind: "schedule",
      schedule: schedule.id,
      scheduledFor: iso(execution.scheduledFor),
      execution: execution.id,
      ...treeOrigin(schedule),
    },
    ...(schedule.tree === undefined ? {} : { limits: schedule.tree.limits }),
    input: { kind: "schedule", schedule: schedule.id, text: schedule.message },
  });
  if (!created) {
    // Its run is there already: another worker fired it before this store was restored.
    return schedule;
  }
  const { startAt: _start, timedOut: _timedOut, timeout: _timeout, ...rest } = execution;
  yield* tx.schedules.putExecution({
    ...rest,
    state: "running",
    runs: [...execution.runs, run.id],
    ...(schedule.timeout === undefined ? {} : { timeout: schedule.timeout }),
    startedAt: execution.startedAt ?? iso(tx.now),
  });
  const started: Store.Schedule = { ...schedule, lastRunAt: tx.now, lastRun: run.id };
  yield* tx.schedules.put(started);
  return started;
});

/** An execution that has not started: for a time that is due. */
const newExecution = (
  tx: Store.Tx,
  schedule: Store.Schedule,
  scheduledFor: number,
): Store.ScheduleExecution => ({
  id: Events.makeId("exe"),
  schedule: schedule.id,
  project: schedule.project,
  trigger: "due",
  scheduledFor,
  state: "queued",
  runs: [],
  startAt: tx.now,
  createdAt: iso(tx.now),
});

/** The schedule moved on: to its next time, or to its end. */
const advance = (tx: Store.Tx, schedule: Store.Schedule, next: number | undefined) => {
  const { maxExecutions, until, executions = 0 } = schedule;
  if (next === undefined || (maxExecutions !== undefined && executions >= maxExecutions)) {
    return Executions.stop(tx, schedule, "completed");
  }
  return until !== undefined && next > until
    ? Executions.stop(tx, schedule, "expired")
    : tx.schedules.put({ ...schedule, nextRunAt: next });
};

/** The schedule as it is now, while it is still the one that was due: not changed, nor fired. */
const stillDue = Effect.fnUntraced(function* (tx: Store.Tx, schedule: Store.Schedule) {
  const current = Option.getOrUndefined(yield* tx.schedules.get(schedule.id));
  return current !== undefined &&
    current.enabled &&
    current.nextRunAt === schedule.nextRunAt &&
    current.revision === schedule.revision
    ? current
    : undefined;
});

/**
 * Fires a due schedule: decides what its time, and those that passed since, come to (`misfire`,
 * `overlap`), writes the run and its execution, and moves the schedule on (to its next time, or
 * disabled at its end). One whose agent or thread can no longer take it is disabled, its
 * execution failed; one that failed for now is left as it was, for another try.
 */
export const fire = (
  rt: Runtime,
  schedule: Store.Schedule,
): Effect.Effect<Fired, Store.StoreError | Store.LeaseLost> =>
  Effect.gen(function* () {
    const due = schedule.nextRunAt;
    if (due === undefined) {
      return "skipped" as const;
    }
    const owner = rt.local.owner;
    /** It can never be dispatched as it is: a failed execution, and no more of them. */
    const fail = (why: string) =>
      Store.keyNotTaken(
        rt.store.transaction((tx) =>
          Effect.gen(function* () {
            yield* Store.holdsWorker(tx, owner);
            const current = yield* stillDue(tx, schedule);
            if (current === undefined) {
              return "skipped" as const;
            }
            const block = yield* blockOf(tx, current);
            if (block !== undefined) {
              return yield* disable(tx, current, block.reason, block.detail);
            }
            yield* tx.schedules.put({ ...current, executions: (current.executions ?? 0) + 1 });
            yield* Executions.finish(tx, newExecution(tx, current, due), {
              state: "failed",
              reason: "dispatch",
              error: why,
            });
            const after = Option.getOrUndefined(yield* tx.schedules.get(schedule.id));
            return after === undefined
              ? ("skipped" as const)
              : yield* disable(tx, after, "error", why);
          }),
        ),
      );
    const later = (why: string) =>
      Effect.as(
        Effect.logWarning(`Nest: schedule ${schedule.id} did not fire; it is tried again: ${why}`),
        "retry" as const,
      );
    const plan = yield* Effect.result(prepare(rt, schedule, `schedule:${schedule.id}:${due}`));
    if (plan._tag === "Failure") {
      const why = withCauses(plan.failure);
      return yield* isPermanent(plan.failure) ? fail(why) : later(why);
    }
    const fired = yield* Effect.result(
      Store.keyNotTaken(
        rt.store.transaction((tx) =>
          Effect.gen(function* () {
            yield* Store.holdsWorker(tx, owner);
            const current = yield* stillDue(tx, schedule);
            if (current === undefined) {
              return "skipped" as const;
            }
            const block = yield* blockOf(tx, current);
            if (block !== undefined) {
              return yield* disable(tx, current, block.reason, block.detail);
            }
            const decision = Recurrence.decide(
              Schedules.timingOf(current),
              due,
              tx.now,
              current.misfire ?? "once",
              current.until,
            );
            if (decision.missed !== undefined) {
              yield* Executions.skip(tx, current, {
                scheduledFor: decision.missed,
                reason: "missed",
              });
            }
            if (decision.fire === undefined) {
              yield* advance(tx, current, decision.next);
              return "skipped" as const;
            }
            const scheduledFor = decision.fire;
            const overlap = current.overlap ?? "allow";
            const open = overlap === "allow" ? [] : yield* Executions.openOf(tx, current.id);
            const refused =
              open.length === 0
                ? undefined
                : overlap === "skip"
                  ? ("overlap" as const)
                  : open.filter(({ state }) => state === "queued").length >= Schedules.MAX_QUEUED
                    ? ("queue_full" as const)
                    : undefined;
            if (refused !== undefined) {
              yield* Executions.skip(tx, current, { scheduledFor, reason: refused });
              yield* advance(tx, current, decision.next);
              return "skipped" as const;
            }
            const counted = { ...current, executions: (current.executions ?? 0) + 1 };
            const execution = newExecution(tx, current, scheduledFor);
            if (open.length > 0) {
              yield* tx.schedules.putExecution(execution);
              yield* advance(tx, counted, decision.next);
              return "fired" as const;
            }
            yield* advance(
              tx,
              yield* startRun(tx, plan.success, counted, execution),
              decision.next,
            );
            return "fired" as const;
          }),
        ),
      ),
    );
    if (fired._tag === "Success") {
      return fired.success;
    }
    // The store failing, or the lease lost, is the worker's to handle; anything else is the
    // schedule's.
    const failure = fired.failure;
    if (failure._tag === "StoreError" || failure._tag === "LeaseLost") {
      return yield* Effect.fail(failure);
    }
    const why = withCauses(failure);
    return yield* isPermanent(failure) ? fail(why) : later(why);
  });

/** An execution that waits for its run, with its schedule. */
export interface Waiting {
  readonly schedule: Store.Schedule;
  readonly execution: Store.ScheduleExecution;
}

/**
 * The executions that wait for a time, not for another execution: queued ones whose turn it is,
 * and those to be tried again. The first of each schedule that runs one at a time.
 */
export const waiting = Effect.fnUntraced(function* (store: Runtime["store"]) {
  const found: Array<Waiting> = [];
  const all = yield* store.schedules.executions({ states: ["queued", "retrying"] });
  const seen = new Map<
    string,
    {
      readonly schedule: Store.Schedule | undefined;
      readonly open: ReadonlyArray<Store.ScheduleExecution>;
    }
  >();
  for (const execution of all) {
    const known = seen.get(execution.schedule) ?? {
      schedule: Option.getOrUndefined(yield* store.schedules.get(execution.schedule)),
      open: yield* Executions.openOf(store, execution.schedule),
    };
    seen.set(execution.schedule, known);
    if (known.schedule !== undefined && Executions.isFree(known.schedule, execution, known.open)) {
      found.push({ schedule: known.schedule, execution });
    }
  }
  return found;
});

/** Starts the run of an execution that waited, as its schedule now is. */
export const start = (
  rt: Runtime,
  { schedule, execution }: Waiting,
): Effect.Effect<Fired, Store.StoreError | Store.LeaseLost> =>
  Effect.gen(function* () {
    const owner = rt.local.owner;
    const read = Effect.fnUntraced(function* (tx: Store.Tx) {
      yield* Store.holdsWorker(tx, owner);
      const current = Option.getOrUndefined(yield* tx.schedules.get(schedule.id));
      const now = Option.getOrUndefined(yield* tx.schedules.execution(execution.id));
      return current !== undefined &&
        current.revision === schedule.revision &&
        now !== undefined &&
        now.state === execution.state &&
        now.runs.length === execution.runs.length &&
        Executions.isFree(current, now, yield* Executions.openOf(tx, schedule.id))
        ? { current, now }
        : undefined;
    });
    const fail = (why: string) =>
      Store.keyNotTaken(
        rt.store.transaction((tx) =>
          Effect.gen(function* () {
            const found = yield* read(tx);
            if (found === undefined) {
              return "skipped" as const;
            }
            yield* Executions.finish(tx, found.now, {
              state: "failed",
              reason: "dispatch",
              error: why,
            });
            return "fired" as const;
          }),
        ),
      );
    const later = (why: string) =>
      Effect.as(
        Effect.logWarning(
          `Nest: execution ${execution.id} of schedule ${schedule.id} did not start; it is tried again: ${why}`,
        ),
        "retry" as const,
      );
    const plan = yield* Effect.result(
      prepare(rt, schedule, `schedule:${execution.id}:${execution.runs.length}`),
    );
    if (plan._tag === "Failure") {
      const why = withCauses(plan.failure);
      return yield* isPermanent(plan.failure) ? fail(why) : later(why);
    }
    const started = yield* Effect.result(
      Store.keyNotTaken(
        rt.store.transaction((tx) =>
          Effect.gen(function* () {
            const found = yield* read(tx);
            if (found === undefined) {
              return "skipped" as const;
            }
            const block = yield* blockOf(tx, found.current);
            if (block !== undefined) {
              return yield* disable(tx, found.current, block.reason, block.detail);
            }
            yield* startRun(tx, plan.success, found.current, found.now);
            return "fired" as const;
          }),
        ),
      ),
    );
    if (started._tag === "Success") {
      return started.success;
    }
    const failure = started.failure;
    if (failure._tag === "StoreError" || failure._tag === "LeaseLost") {
      return yield* Effect.fail(failure);
    }
    const why = withCauses(failure);
    return yield* isPermanent(failure) ? fail(why) : later(why);
  });

const decodeNotify = Schema.decodeUnknownOption(Executions.NotifyPayload);

/** The most of a run's answer a notification quotes, in characters. */
const MAX_QUOTED = 4000;

/** How an execution ended, in words: what the `notify` thread is told. */
const tell = (
  schedule: Store.Schedule,
  execution: Store.ScheduleExecution,
  run: Store.Run | undefined,
): string => {
  const name = schedule.name === undefined ? schedule.id : `"${schedule.name}" (${schedule.id})`;
  const tries = execution.runs.length > 1 ? `, after ${execution.runs.length} runs` : "";
  const answer = run?.state === "succeeded" ? (run.text ?? "") : "";
  const failures = schedule.consecutiveFailures ?? 0;
  return [
    `Schedule ${name} ${execution.state}${execution.reason === undefined ? "" : ` (${execution.reason})`}${tries}.`,
    ...(execution.error === undefined ? [] : [`Error: ${execution.error}`]),
    `It was ${execution.trigger === "manual" ? "triggered" : "due"} at ${iso(execution.scheduledFor)}, for agent ${schedule.agent}${run === undefined ? "" : `; its run is ${run.id}, on thread ${run.thread}`}.`,
    ...(schedule.stopped?.reason === "failures"
      ? [`It is suspended: ${schedule.stopped.detail ?? ""} It fires again once it is resumed.`]
      : failures > 1
        ? [`${failures} executions in a row failed.`]
        : []),
    ...(answer === ""
      ? []
      : [
          `Its answer:\n\n${answer.length > MAX_QUOTED ? `${answer.slice(0, MAX_QUOTED)}\n[cut: the run has the rest]` : answer}`,
        ]),
  ].join("\n");
};

/**
 * Does a `schedule.notify` row: a run on the schedule's `notify` thread that says how an
 * execution ended, queued behind what the thread has. It may do what the thread's own runs may;
 * for a schedule an agent made, no more than that agent could when it made it. None for a
 * schedule or a thread that is gone, or one whose run was cancelled.
 */
export const notify = (rt: Runtime, item: Store.OutboxItem) =>
  Effect.gen(function* () {
    const payload = Option.getOrUndefined(decodeNotify(item.payload));
    if (payload === undefined) {
      return;
    }
    const schedule = Option.getOrUndefined(yield* rt.store.schedules.get(payload.schedule));
    const execution = Option.getOrUndefined(yield* rt.store.schedules.execution(payload.execution));
    const told = schedule?.notify;
    if (schedule === undefined || execution === undefined || told === undefined) {
      return;
    }
    const thread = Option.getOrUndefined(yield* rt.store.threads.get(told.thread));
    const drop = (why: string) =>
      Effect.logWarning(
        `Nest: the end of schedule ${schedule.id}'s execution ${execution.id} was not told to thread ${told.thread}: ${why}`,
      );
    if (thread === undefined || thread.archived || thread.deletedAt !== undefined) {
      return yield* drop("it was archived or deleted.");
    }
    const lastRun = execution.runs.at(-1);
    const run =
      lastRun === undefined ? undefined : Option.getOrUndefined(yield* rt.store.runs.get(lastRun));
    const text = tell(schedule, execution, run);
    const plan = yield* Effect.result(
      Commands.prepare(
        rt,
        thread.agent,
        {
          thread: thread.id,
          message: text,
          actor: Commands.SYSTEM,
          idempotencyKey: `told:${execution.id}`,
          idempotency: "once",
          ...(told.ceiling === undefined
            ? {}
            : Delegation.causedOptions(rt, thread.agent, told.ceiling, {
                agent: thread.agent,
                ...(thread.agent !== schedule.agent || schedule.toolkits === undefined
                  ? {}
                  : { toolkits: schedule.toolkits }),
              })),
        },
        told.ceiling,
      ),
    );
    if (plan._tag === "Failure") {
      return yield* isPermanent(plan.failure)
        ? drop(withCauses(plan.failure))
        : Effect.fail(plan.failure);
    }
    yield* Store.keyNotTaken(
      rt.store.transaction((tx) =>
        Effect.gen(function* () {
          yield* Store.holdsWorker(tx, rt.local.owner);
          const now = Option.getOrUndefined(yield* tx.threads.get(thread.id));
          if (now === undefined || now.archived || now.deletedAt !== undefined) {
            return yield* drop("it was archived or deleted.");
          }
          if ((yield* Schedules.causeCancelled(tx, schedule)) !== undefined) {
            return yield* drop("the run the schedule belongs to was cancelled.");
          }
          const tree = schedule.tree;
          if (
            tree !== undefined &&
            (yield* tx.runs.count({ rootRun: tree.rootRun })) >= tree.limits.maxRuns
          ) {
            return yield* drop(
              `the tree of run ${tree.rootRun} is at its limit (maxRuns ${tree.limits.maxRuns}).`,
            );
          }
          yield* Commands.write(tx, plan.success, {
            origin: {
              kind: "schedule",
              schedule: schedule.id,
              scheduledFor: iso(execution.scheduledFor),
              execution: execution.id,
              notify: true,
              ...treeOrigin(schedule),
            },
            ...(tree === undefined ? {} : { limits: tree.limits }),
            input: { kind: "system", reason: "schedule", text },
          });
        }),
      ),
    );
  });
