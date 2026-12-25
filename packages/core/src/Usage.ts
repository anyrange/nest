// What the runs used, summed: by model, provider, preset, project, thread or day. It is read from the
// runs themselves, each of which has what every model it tried used (`Run.usageByModel`). A price
// set for a model makes its cost, where its harness tells none or tells another.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { InvalidOptions } from "./Errors.ts";
import * as Models from "./Models.ts";
import type { Runtime } from "./Runtime.ts";
import * as Settings from "./Settings.ts";
import { Price, PRICES, sumOf } from "./UsageReport.ts";
import type { Grouping } from "./UsageReport.ts";

export * from "./UsageReport.ts";

/** The options both shapes take alike: no Effect type here. */
export interface PlainTotalsOptions {
  /** What a row is of. Default `model`. */
  readonly by?: Grouping | undefined;
  /** Runs dispatched before this ISO 8601 time. */
  readonly until?: string | undefined;
  readonly project?: string | undefined;
  readonly preset?: string | undefined;
  readonly thread?: string | undefined;
  /** A run and all the runs it led to. */
  readonly rootRun?: string | undefined;
  /** Whose days `day` counts, as an IANA name. Default: this machine's. */
  readonly timeZone?: string | undefined;
}

export interface TotalsOptions extends PlainTotalsOptions {
  /** Runs dispatched since an ISO 8601 time, or in the last while (`7 days`). Default: all. */
  readonly since?: Duration.Input | string | undefined;
}

/** The time `since` names: a duration back from `now`, or a time. */
const sinceOf = (since: Duration.Input | string, now: number): number | undefined => {
  const length = Duration.fromInput(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- words that are no duration give none.
    since as Duration.Input,
  );
  if (Option.isSome(length)) {
    return now - Duration.toMillis(length.value);
  }
  const at = typeof since === "string" ? Date.parse(since) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
};

const invalid = (name: string, problem: string) =>
  new InvalidOptions({ reason: "bad_usage", name, problem });

/** The day a time is on, on a zone's clock: `2026-01-31`. */
const dayIn = (timeZone: string | undefined) =>
  Effect.try({
    try: () => {
      const format = new Intl.DateTimeFormat("en-CA", {
        ...(timeZone === undefined ? {} : { timeZone }),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      return (at: string) => format.format(new Date(at));
    },
    catch: () => invalid("timeZone", `"${timeZone ?? ""}" is not a time zone.`),
  });

export const totals = Effect.fn("Nest.usage.totals")(function* (
  rt: Pick<Runtime, "store">,
  options: TotalsOptions = {},
) {
  const now = yield* Clock.currentTimeMillis;
  const since = options.since === undefined ? undefined : sinceOf(options.since, now);
  if (options.since !== undefined && since === undefined) {
    return yield* invalid("since", "it is a time (ISO 8601) or a length of time (`7 days`).");
  }
  const until = options.until === undefined ? undefined : Date.parse(options.until);
  if (until !== undefined && Number.isNaN(until)) {
    return yield* invalid("until", "it is a time (ISO 8601).");
  }
  const dayOf = yield* dayIn(options.timeZone);
  const runs = yield* rt.store.runs.list({
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.preset === undefined ? {} : { preset: options.preset }),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
    ...(options.rootRun === undefined ? {} : { rootRun: options.rootRun }),
    ...(since === undefined || Number.isNaN(new Date(since).getTime())
      ? {}
      : { since: new Date(since).toISOString() }),
  });
  return sumOf(
    until === undefined ? runs : runs.filter((run) => Date.parse(run.createdAt) < until),
    options.by ?? "model",
    yield* Settings.all(rt.store, PRICES, Price),
    dayOf,
  );
});

/** A model a price is of: whatever its settings, it costs the same. */
export interface Priced {
  readonly provider: string;
  readonly model: string;
}

/** The prices set, each with its model. */
export const prices = (rt: Pick<Runtime, "store">) =>
  Effect.map(Settings.all(rt.store, PRICES, Price), (all): ReadonlyArray<Priced & Price> =>
    [...all].flatMap(([key, price]) => {
      const priced = Models.parse(key);
      return priced === undefined
        ? []
        : [{ provider: priced.provider, model: priced.model, ...price }];
    }),
  );

const decodePrice = Schema.decodeUnknownEffect(Price);

export const setPrice = Effect.fn("Nest.usage.setPrice")(function* (
  rt: Pick<Runtime, "store">,
  model: Priced,
  price: Price,
) {
  if (model.provider === "" || model.provider.includes("/") || model.model === "") {
    return yield* invalid("model", "a price is of a model: { provider, model }.");
  }
  const checked = yield* decodePrice(price).pipe(
    Effect.mapError(() =>
      invalid("price", "a price is dollars for a million tokens, 0 or more: { input, output }."),
    ),
  );
  yield* rt.store.transaction((tx) => tx.settings.set(PRICES + Models.keyOf(model), checked));
});

export const clearPrice = (rt: Pick<Runtime, "store">, model: Priced) =>
  rt.store.transaction((tx) => tx.settings.clear(PRICES + Models.keyOf(model)));
