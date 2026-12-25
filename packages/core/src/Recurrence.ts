// When a schedule fires: its times (once, every so long, or by a cron expression on a time zone's
// clock), the next one after a moment, and what a firing that comes late makes of the times that
// passed. Pure functions of epoch milliseconds: the worker decides with them in the transaction
// that moves the schedule on.
import * as Cron from "effect/Cron";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import type { Misfire } from "./Store.ts";

/** A schedule's timing: `runAt`, `every` or `cron`, one of them. */
export interface Timing {
  readonly runAt?: number | undefined;
  readonly every?: number | undefined;
  readonly cron?: string | undefined;
  readonly timezone?: string | undefined;
}

/** A time this late is missed, where missed times are skipped: the worker was not there for it. */
export const GRACE = 60_000;

/** The most missed times `catch-up` fires, the latest of them. */
export const MAX_CATCH_UP = 100;

/** The time zone of the process: what a cron expression given without one is read in. */
export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Whether a name is a time zone of the IANA database (`Asia/Almaty`, `UTC`). */
export const isZone = (name: string): boolean =>
  /^[A-Za-z]/.test(name) && Option.isSome(DateTime.zoneMakeNamed(name));

/**
 * The expression on its zone's clock, or `undefined` when it is not one. Where the clock goes
 * back, a time that comes twice fires at the first, except in an expression that runs through
 * every hour, which goes on firing as often as it did. Where it goes forward, a time that does
 * not come fires that much later: 02:30 at 03:30.
 */
const parse = (cron: string, timezone: string | undefined): Cron.Cron | undefined => {
  const read = (onDstOverlap: "earlier" | "both") =>
    Option.getOrUndefined(Result.getSuccess(Cron.parse(cron, timezone ?? "UTC", { onDstOverlap })));
  const parsed = read("earlier");
  return parsed === undefined || parsed.hours.size > 0 ? parsed : read("both");
};

/** Why a cron expression and its zone cannot be a schedule's, or `undefined`. */
export const problemOf = (cron: string, timezone: string): string | undefined => {
  if (!isZone(timezone)) {
    return `"${timezone}" is not a time zone: name one as the IANA database does, such as Asia/Almaty.`;
  }
  const parsed = Cron.parse(cron, timezone);
  if (Result.isFailure(parsed)) {
    return `"${cron}" is not a cron expression (minute hour day month weekday): ${parsed.failure.message}.`;
  }
  return cronAfter(cron, timezone, Date.now()) === undefined
    ? `"${cron}" names a time that never comes.`
    : undefined;
};

/** A time of the expression as `step` finds it; none where it names a date that never comes. */
const cronTime = (
  cron: string,
  timezone: string | undefined,
  step: (parsed: Cron.Cron) => Date,
): number | undefined => {
  const parsed = parse(cron, timezone);
  if (parsed === undefined) {
    return undefined;
  }
  try {
    return step(parsed).getTime();
  } catch {
    return undefined;
  }
};

/** The first time of the expression after `now`. */
const cronAfter = (cron: string, timezone: string | undefined, now: number) =>
  cronTime(cron, timezone, (parsed) => Cron.next(parsed, now));

/** The last time of the expression at or before `now`. */
const cronBefore = (cron: string, timezone: string | undefined, now: number) =>
  cronTime(cron, timezone, (parsed) => Cron.prev(parsed, now + 1));

/** The time after `now` an `every` schedule due at `due` fires next: once, however many it missed. */
export const nextAfter = (due: number, every: number, now: number): number =>
  due + every * (Math.floor(Math.max(0, now - due) / every) + 1);

/** The first time after `now` of a timing whose times are counted from `due`, one of them. */
const after = (timing: Timing, due: number, now: number): number | undefined =>
  timing.every !== undefined
    ? nextAfter(due, timing.every, now)
    : timing.cron !== undefined
      ? cronAfter(timing.cron, timing.timezone, now)
      : undefined;

/** When a timing given (or enabled again) at `now` first fires. */
export const first = (timing: Timing, now: number): number | undefined =>
  timing.runAt !== undefined
    ? timing.runAt
    : timing.every !== undefined
      ? now + timing.every
      : after(timing, now, now);

/** The last time at or before `now`, not before `due`, which is one that passed. */
const latest = (timing: Timing, due: number, now: number): number =>
  now <= due
    ? due
    : timing.every !== undefined
      ? due + timing.every * Math.floor((now - due) / timing.every)
      : timing.cron !== undefined
        ? Math.max(due, cronBefore(timing.cron, timing.timezone, now) ?? due)
        : due;

/** The earliest time `catch-up` goes back to: of those passed, the latest `MAX_CATCH_UP`. */
const catchUpFrom = (timing: Timing, due: number, now: number): number => {
  let from = latest(timing, due, now);
  if (timing.every !== undefined) {
    return Math.max(due, from - timing.every * (MAX_CATCH_UP - 1));
  }
  for (let count = 1; count < MAX_CATCH_UP && from > due; count++) {
    from = latest(timing, due, from - 1);
  }
  return from;
};

/** What a schedule due at `due` does at `now`. */
export interface Decision {
  /** The time it fires for; none when it skips it. */
  readonly fire: number | undefined;
  /** The first time it skips as missed; none when it skips none. */
  readonly missed: number | undefined;
  /** When it is due next: past already, while it catches up; none for a time that comes once. */
  readonly next: number | undefined;
}

/**
 * What a schedule does with the time it was due at, `due`, and those that passed since:
 *
 * - `once`: fires one time for all of them.
 * - `skip`: fires for the last one, if it has only just passed, and for no other.
 * - `catch-up`: fires for each in turn, the latest `MAX_CATCH_UP` at most.
 *
 * None of them is for a time after `until`.
 */
export const decide = (
  timing: Timing,
  due: number,
  now: number,
  misfire: Misfire,
  until: number = Number.POSITIVE_INFINITY,
): Decision => {
  const end = Math.min(now, until);
  if (misfire === "skip") {
    const last = latest(timing, due, end);
    const next = after(timing, due, now);
    return now - last > GRACE
      ? { fire: undefined, missed: due, next }
      : { fire: last, missed: last === due ? undefined : due, next };
  }
  if (misfire === "catch-up") {
    const from = catchUpFrom(timing, due, end);
    return {
      fire: from,
      missed: from === due ? undefined : due,
      next: after(timing, from, from),
    };
  }
  return { fire: due, missed: undefined, next: after(timing, due, now) };
};

const DAY = 24 * 60 * 60;

/** The values of a cron field: none said is all of them. */
const all = (set: ReadonlySet<number>, count: number) =>
  set.size === 0 ? Array.from({ length: count }, (_, index) => index) : [...set];

/** The shortest time, in seconds, between two firings of a timing; `Infinity` for a single one. */
export const shortestGap = (timing: Timing): number => {
  if (timing.every !== undefined) {
    return timing.every / 1000;
  }
  const parsed = timing.cron === undefined ? undefined : parse(timing.cron, timing.timezone);
  if (parsed === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  // The times of a day, and the first of the next day after its last.
  const times = all(parsed.hours, 24)
    .flatMap((hour) =>
      all(parsed.minutes, 60).flatMap((minute) =>
        all(parsed.seconds, 60).map((second) => hour * 3600 + minute * 60 + second),
      ),
    )
    .toSorted((a, b) => a - b);
  let gap = (times[0] ?? 0) + DAY - (times.at(-1) ?? 0);
  for (let index = 1; index < times.length; index++) {
    gap = Math.min(gap, (times[index] ?? 0) - (times[index - 1] ?? 0));
  }
  return gap;
};
