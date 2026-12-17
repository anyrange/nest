// What follows from a schedule's executions, in whichever transaction it follows: a run that ends
// ends its execution or leaves it to be tried again, an end is counted, suspends a schedule that
// keeps failing and is told to its `notify` thread; and a schedule that stops takes what it had
// waiting with it. Only the store is needed, so any process that may end a run does it whole.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedErrorMessage } from "./Errors.ts";
import * as Events from "./Events.ts";
import type * as Store from "./Store.ts";
import { OPEN_EXECUTION } from "./Store.ts";

/** The outbox rows of this module: a run past its schedule's `timeout`, and an end to tell. */
export const TIMEOUT = "schedule.timeout";
export const NOTIFY = "schedule.notify";

export const TimeoutPayload = Schema.Struct({ run: Schema.String, execution: Schema.String });
export const NotifyPayload = Schema.Struct({ schedule: Schema.String, execution: Schema.String });

/** The longest pause before a retry, however often its delay doubled: a day. */
const MAX_RETRY_DELAY = 24 * 60 * 60 * 1000;

type StopReason = NonNullable<Store.Schedule["stopped"]>["reason"];

/** A schedule that came to its end: what it started still runs its course, retries included. */
const isDone = (reason: StopReason) => reason === "completed" || reason === "expired";
/** One stopped for now, which may still be triggered by hand. */
const isHeld = (reason: StopReason) => reason === "paused" || reason === "failures";

const iso = (millis: number) => new Date(millis).toISOString();

/** Records a time a schedule did not run for. */
export const skip = (
  tx: Store.Tx,
  schedule: Store.Schedule,
  options: {
    readonly scheduledFor: number;
    readonly reason: "overlap" | "missed" | "queue_full";
    readonly trigger?: "manual";
    readonly by?: Events.Actor | undefined;
  },
) => {
  const execution: Store.ScheduleExecution = {
    id: Events.makeId("exe"),
    schedule: schedule.id,
    project: schedule.project,
    trigger: options.trigger ?? "due",
    scheduledFor: options.scheduledFor,
    state: "skipped",
    reason: options.reason,
    runs: [],
    ...(options.by === undefined ? {} : { by: options.by }),
    createdAt: iso(tx.now),
    endedAt: iso(tx.now),
  };
  return Effect.as(tx.schedules.putExecution(execution), execution);
};

/**
 * Ends what a schedule that stopped had waiting: an execution that had not run is skipped, one
 * that waited to be tried again stays the failure it was. A run in progress is left to end.
 */
const endWaiting = (tx: Store.Tx, schedule: string, reason: StopReason) =>
  Effect.gen(function* () {
    const waiting = yield* tx.schedules.executions({ schedule, states: ["queued", "retrying"] });
    for (const { startAt: _start, ...execution } of waiting) {
      if (execution.trigger === "manual" && isHeld(reason)) {
        continue;
      }
      yield* tx.schedules.putExecution(
        execution.state === "queued"
          ? { ...execution, state: "skipped", reason: "paused", endedAt: iso(tx.now) }
          : { ...execution, state: "failed", endedAt: iso(tx.now) },
      );
    }
  });

/** Disables a schedule, with why; unless it came to its end, what it had waiting ends too. */
export const stop = Effect.fnUntraced(function* (
  tx: Store.Tx,
  schedule: Store.Schedule,
  reason: StopReason,
  detail?: string,
  by?: Events.Actor,
) {
  const { nextRunAt: _next, stopped: before, ...rest } = schedule;
  const stopped =
    !schedule.enabled && before !== undefined
      ? before
      : {
          reason,
          ...(detail === undefined ? {} : { detail }),
          ...(by === undefined ? {} : { by }),
          at: iso(tx.now),
        };
  const next: Store.Schedule = { ...rest, enabled: false, stopped };
  yield* tx.schedules.put(next);
  if (!isDone(reason)) {
    yield* endWaiting(tx, schedule.id, reason);
  }
  return next;
});

/** How an execution ended. */
export interface Outcome {
  readonly state: Events.SettledState;
  readonly reason?: string | undefined;
  readonly error?: string | undefined;
}

const isFailure = (state: Events.SettledState) => state === "failed" || state === "interrupted";

/**
 * Ends an execution: counted on its schedule (a cancelled one neither way), which is suspended
 * after `suspendAfter` failures in a row, and told to its `notify` thread by a row for the worker.
 */
export const finish = Effect.fnUntraced(function* (
  tx: Store.Tx,
  execution: Store.ScheduleExecution,
  outcome: Outcome,
) {
  const {
    startAt: _start,
    timedOut: _timedOut,
    error: _error,
    reason: _reason,
    ...kept
  } = execution;
  const said = {
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  };
  yield* tx.schedules.putExecution({
    ...kept,
    ...said,
    state: outcome.state,
    endedAt: iso(tx.now),
  });
  const schedule = Option.getOrUndefined(yield* tx.schedules.get(execution.schedule));
  if (schedule === undefined) {
    return;
  }
  const failed = isFailure(outcome.state);
  const before = schedule.consecutiveFailures ?? 0;
  const failures = failed ? before + 1 : outcome.state === "succeeded" ? 0 : before;
  const counted: Store.Schedule = {
    ...schedule,
    consecutiveFailures: failures,
    lastOutcome: { execution: execution.id, state: outcome.state, ...said, at: iso(tx.now) },
  };
  if (
    failed &&
    schedule.enabled &&
    schedule.suspendAfter !== undefined &&
    failures >= schedule.suspendAfter
  ) {
    yield* stop(tx, counted, "failures", `${failures} executions in a row failed.`);
  } else {
    yield* tx.schedules.put(counted);
  }
  const on = schedule.notify?.on;
  if (on === "always" || (on === "failure" && failed)) {
    yield* tx.outbox.add({
      kind: NOTIFY,
      payload: { schedule: schedule.id, execution: execution.id },
      dedupeKey: `told:${execution.id}`,
    });
  }
});

/** The execution a run is the current run of; none for a steered run's follow-up, or a notify. */
const executionOf = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run) {
  const { origin } = run;
  if (origin.kind !== "schedule" || origin.execution === undefined || origin.notify === true) {
    return undefined;
  }
  const execution = Option.getOrUndefined(yield* tx.schedules.execution(origin.execution));
  return execution?.state === "running" && execution.runs.at(-1) === run.id ? execution : undefined;
});

const outcomeOf = (run: Store.Run, execution: Store.ScheduleExecution): Outcome => {
  switch (run.state) {
    case "succeeded":
      return { state: "succeeded" };
    case "cancelled":
      return execution.timedOut === true
        ? {
            state: "failed",
            reason: "timeout",
            error: `it took longer than its timeout (${(execution.timeout ?? 0) / 1000} seconds).`,
          }
        : {
            state: "cancelled",
            ...(run.cancelReason === undefined ? {} : { error: run.cancelReason }),
          };
    case "interrupted":
      return { state: "interrupted", error: "its worker stopped while it ran." };
    default:
      return { state: "failed", error: storedErrorMessage(run.error) };
  }
};

/**
 * What a run's end makes of its execution, in the transaction that ended the run: another try,
 * where it failed and the schedule has one left, or its end.
 */
export const onRunEnd = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run) {
  const execution = yield* executionOf(tx, run);
  if (execution === undefined) {
    return;
  }
  const outcome = outcomeOf(run, execution);
  const schedule = Option.getOrUndefined(yield* tx.schedules.get(execution.schedule));
  const retry = schedule?.retry;
  const goesOn =
    schedule !== undefined &&
    (schedule.enabled ||
      (schedule.stopped !== undefined &&
        (isDone(schedule.stopped.reason) ||
          (execution.trigger === "manual" && isHeld(schedule.stopped.reason)))));
  if (
    goesOn &&
    retry !== undefined &&
    isFailure(outcome.state) &&
    execution.runs.length <= retry.max
  ) {
    const { timedOut: _timedOut, ...rest } = execution;
    yield* tx.schedules.putExecution({
      ...rest,
      state: "retrying",
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      startAt: tx.now + Math.min(MAX_RETRY_DELAY, retry.delay * 2 ** (execution.runs.length - 1)),
    });
    return;
  }
  yield* finish(tx, execution, outcome);
});

/** A scheduled run leaves the queue: its schedule's `timeout` counts from now. */
export const onRunStart = Effect.fnUntraced(function* (tx: Store.Tx, run: Store.Run) {
  const execution = yield* executionOf(tx, run);
  if (execution?.timeout === undefined) {
    return;
  }
  yield* tx.outbox.add({
    kind: TIMEOUT,
    payload: { run: run.id, execution: execution.id },
    runAt: tx.now + execution.timeout,
    dedupeKey: `timeout:${run.id}`,
  });
});

/** Marks an execution as past its time, before its run is stopped; false when it has ended. */
export const timedOut = Effect.fnUntraced(function* (tx: Store.Tx, id: string, run: string) {
  const execution = Option.getOrUndefined(yield* tx.schedules.execution(id));
  if (execution?.state !== "running" || execution.runs.at(-1) !== run) {
    return false;
  }
  yield* tx.schedules.putExecution({ ...execution, timedOut: true });
  return true;
});

/** Whether a schedule's queued or retrying execution may start: nothing of it before it is open. */
export const isFree = (
  schedule: Store.Schedule,
  execution: Store.ScheduleExecution,
  open: ReadonlyArray<Store.ScheduleExecution>,
): boolean =>
  execution.state === "retrying" ||
  (schedule.overlap ?? "allow") === "allow" ||
  open[0]?.id === execution.id;

/** The executions of a schedule that have not ended, oldest first. */
export const openOf = (reads: Pick<Store.Reads, "schedules">, schedule: string) =>
  reads.schedules.executions({ schedule, states: OPEN_EXECUTION });
