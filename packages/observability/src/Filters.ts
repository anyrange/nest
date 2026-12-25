// What a filter says, read: `Schemas.Filter`, as a query's text or a tool's input has it, as the
// store takes it.
import * as Effect from "effect/Effect";

import { definedOf } from "@nest/core/definedOf";

import * as Ingest from "./Ingest.ts";
import { nanosOf } from "./Records.ts";
import type * as Schemas from "./Schemas.ts";
import { TelemetryError } from "./TelemetryStore.ts";
import type { Filter } from "./TelemetryStore.ts";

const invalid = (detail: string) =>
  new TelemetryError({ operation: "filter", reason: "invalid", detail });

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** How long ago the longest is that can be asked for, in milliseconds: a hundred years. */
const LONGEST = 100 * 366 * 86_400_000;

/** A time: an ISO date, how long ago, or nanoseconds since the epoch as an answer has them. */
const timeOf = (name: string, text: string, now: bigint): bigint => {
  const said = text.trim();
  const ago = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/.exec(said);
  if (ago !== null) {
    const millis = Number(ago[1]) * (UNITS[ago[2] ?? ""] ?? 0);
    const at = now - nanosOf(Math.min(LONGEST, millis));
    return at < 0n ? 0n : at;
  }
  if (/^\d{16,19}$/.test(said)) {
    return BigInt(said);
  }
  const millis = said === "now" ? undefined : Date.parse(said);
  if (millis === undefined) {
    return now;
  }
  if (Number.isNaN(millis) || millis < 0) {
    throw invalid(`${name} is not a time: give an ISO date, or how long ago (15m, 1h, 7d).`);
  }
  return nanosOf(millis);
};

const pairOf = (text: string): readonly [string, string] => {
  const at = text.indexOf("=");
  if (at < 1) {
    throw invalid(`attr takes key=value, not "${text}".`);
  }
  return [text.slice(0, at), text.slice(at + 1)];
};

const millisOf = (value: number | undefined): number | undefined =>
  value === undefined ? undefined : Math.max(0, value) * 1e6;

/** What the charts are of when they are not told since when. */
export const DAY = "24h";

const read = (given: Schemas.IssueFilter, now: bigint): Filter => {
  const { from, to, minMs, maxMs, attr, ...rest } = given;
  const fromNs = from === undefined ? undefined : timeOf("from", from, now);
  const toNs = to === undefined ? undefined : timeOf("to", to, now);
  if (fromNs !== undefined && toNs !== undefined && fromNs > toNs) {
    throw invalid("from is after to.");
  }
  return {
    ...rest,
    ...definedOf({
      fromNs,
      toNs,
      minNs: millisOf(minMs),
      maxNs: millisOf(maxMs),
      attr: attr?.map(pairOf),
    }),
  };
};

const reading = <A>(body: (now: bigint) => A): Effect.Effect<A, TelemetryError> =>
  Effect.flatMap(Ingest.now, (now) =>
    Effect.try({
      try: () => body(now),
      catch: (error) => (error instanceof TelemetryError ? error : invalid(String(error))),
    }),
  );

/** The filter as the store takes it. */
export const of = (given: Schemas.IssueFilter): Effect.Effect<Filter, TelemetryError> =>
  reading((now) => read(given, now));

/** One with a beginning and an end, for what is computed: the last day, unless it says. */
export interface Range extends Filter {
  readonly fromNs: bigint;
  readonly toNs: bigint;
}

const ranged = (given: Schemas.IssueFilter, now: bigint): Range => {
  const filter = read({ from: DAY, ...given }, now);
  return {
    ...filter,
    fromNs: filter.fromNs ?? 0n,
    // What is of this moment is in it.
    toNs: filter.toNs ?? now + 1n,
  };
};

export const range = (given: Schemas.IssueFilter): Effect.Effect<Range, TelemetryError> =>
  reading((now) => ranged(given, now));

/** A selection, and the time it is compared with. */
export const outliers = (
  given: Schemas.OutliersFilter,
): Effect.Effect<{ readonly selection: Range; readonly base: Range }, TelemetryError> =>
  reading((now) => {
    const { baseFrom, baseTo, ...filter } = given;
    const selection = ranged(filter, now);
    const { fromNs, toNs } = selection;
    const length = toNs - fromNs;
    const earlier = fromNs > length ? fromNs - length : 0n;
    return {
      selection,
      base: {
        ...selection,
        // What a selection is made by is not asked of what it is compared with.
        minNs: undefined,
        maxNs: undefined,
        status: undefined,
        traceId: undefined,
        run: undefined,
        issue: undefined,
        fromNs: baseFrom === undefined ? earlier : timeOf("baseFrom", baseFrom, now),
        toNs: baseTo === undefined ? toNs + length : timeOf("baseTo", baseTo, now),
      },
    };
  });
