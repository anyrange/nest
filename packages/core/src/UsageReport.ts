// What the runs used, summed by model, provider, preset, project, thread or day: its shape, and the
// sum itself, a fold of the runs a browser may do too. `Usage` reads the runs and the prices.
import * as Schema from "effect/Schema";

import type * as Events from "./Events.ts";
import * as Models from "./Models.ts";
import type * as Store from "./Store.ts";

/** Where the prices set are among the settings, each by its model (`Models.keyOf`). */
export const PRICES = "prices/";

const Rate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** What a model costs, in US dollars for a million tokens. */
export const Price = Schema.Struct({
  input: Rate,
  output: Rate,
  /** Left out, a cached token costs what an input token does. */
  cachedRead: Schema.optional(Rate),
  cachedWrite: Schema.optional(Rate),
});
export type Price = typeof Price.Type;

export const Grouping = Schema.Literals([
  "model",
  "provider",
  "preset",
  "project",
  "thread",
  "day",
]);
export type Grouping = typeof Grouping.Type;

const sums = {
  /** How many runs used it. One that tried two models is in both. */
  runs: Schema.Int,
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cachedReadTokens: Schema.Number,
  cachedWriteTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  /** All of them, as the harnesses count them. */
  totalTokens: Schema.Number,
  /** In US dollars; none where nothing told a cost. */
  cost: Schema.optional(Schema.Number),
  /** Whether some of it is in no cost: its harness told none, and its model has no price. */
  partialCost: Schema.Boolean,
};

/** What was used, in all. */
export const Sum = Schema.Struct(sums);
export type Sum = typeof Sum.Type;

/**
 * What was used under one key: a model (`provider/model`, with the two of it beside), a preset's or
 * a job's name (`default` for runs of neither), a day (`2026-01-31`).
 */
export const Row = Schema.Struct({
  key: Schema.String,
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  ...sums,
});
export type Row = typeof Row.Type;

export const Totals = Schema.Struct({
  by: Grouping,
  total: Sum,
  /** The most tokens first; days in order. */
  rows: Schema.Array(Row),
});
export type Totals = typeof Totals.Type;

/** What went into a model, by where it came from: `fresh` is what no cache had. */
const inputOf = (usage: Events.UsageTotals) => {
  const read = usage.cachedReadTokens ?? 0;
  const write = usage.cachedWriteTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  // Some harnesses count what was cached in the input, some beside it: their total tells which.
  const inside =
    read + write > 0 && usage.totalTokens !== undefined && usage.totalTokens <= input + output;
  return { read, write, fresh: inside ? Math.max(0, input - read - write) : input };
};

/** All the tokens that went into a model, cached or not, whichever way its harness counts. */
export const allInputOf = (usage: Events.UsageTotals): number | undefined => {
  if (usage.inputTokens === undefined) {
    return undefined;
  }
  const { fresh, read, write } = inputOf(usage);
  return fresh + read + write;
};

/** The cost of what a model used, by its price, else as its harness told it. */
const costOf = (usage: Events.UsageTotals, price: Price | undefined): number | undefined => {
  if (price === undefined) {
    return usage.cost?.currency === "USD" ? usage.cost.amount : undefined;
  }
  const { fresh, read, write } = inputOf(usage);
  return (
    (fresh * price.input +
      (usage.outputTokens ?? 0) * price.output +
      read * (price.cachedRead ?? price.input) +
      write * (price.cachedWrite ?? price.input)) /
    1_000_000
  );
};

const EMPTY: Sum = {
  runs: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  partialCost: false,
};

const tokensOf = (usage: Events.UsageTotals) =>
  usage.totalTokens ??
  (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cachedReadTokens ?? 0) +
    (usage.cachedWriteTokens ?? 0);

const add = (sum: Sum, usage: Events.UsageTotals, cost: number | undefined, runs: number): Sum => {
  const totalTokens = tokensOf(usage);
  const total = cost === undefined ? sum.cost : (sum.cost ?? 0) + cost;
  return {
    runs: sum.runs + runs,
    inputTokens: sum.inputTokens + (usage.inputTokens ?? 0),
    outputTokens: sum.outputTokens + (usage.outputTokens ?? 0),
    cachedReadTokens: sum.cachedReadTokens + (usage.cachedReadTokens ?? 0),
    cachedWriteTokens: sum.cachedWriteTokens + (usage.cachedWriteTokens ?? 0),
    reasoningTokens: sum.reasoningTokens + (usage.reasoningTokens ?? 0),
    totalTokens: sum.totalTokens + totalTokens,
    ...(total === undefined ? {} : { cost: total }),
    partialCost: sum.partialCost || (cost === undefined && totalTokens > 0),
  };
};

/** What each model a run tried used. A run from before Nest kept that has its answer's alone. */
const usedBy = (run: Store.Run): ReadonlyArray<Events.ModelUsage> =>
  run.usageByModel ??
  (run.usage === undefined || run.model === undefined
    ? []
    : [{ provider: run.model.provider, model: run.model.model, usage: run.usage }]);

/** Sums runs, by `keyOf` of each with the model. */
export const sumOf = (
  runs: ReadonlyArray<Store.Run>,
  by: Grouping,
  prices: ReadonlyMap<string, Price>,
  dayOf: (at: string) => string,
): Totals => {
  let total = EMPTY;
  const rows = new Map<string, Omit<Row, "key">>();
  for (const run of runs) {
    const seen = new Set<string>();
    for (const { provider, model, usage } of usedBy(run)) {
      const ref = Models.keyOf({ provider, model });
      const key = {
        model: ref,
        provider,
        preset: run.preset ?? run.job ?? "default",
        project: run.project,
        thread: run.thread,
        day: by === "day" ? dayOf(run.createdAt) : "",
      }[by];
      const cost = costOf(usage, prices.get(ref));
      total = add(total, usage, cost, seen.size === 0 ? 1 : 0);
      rows.set(key, {
        ...(by === "model" ? { provider, model } : {}),
        ...add(rows.get(key) ?? EMPTY, usage, cost, seen.has(key) ? 0 : 1),
      });
      seen.add(key);
    }
  }
  return {
    by,
    total,
    rows: [...rows]
      .map(([key, sum]) => ({ key, ...sum }))
      .toSorted((a, b) =>
        by === "day" ? a.key.localeCompare(b.key) : b.totalTokens - a.totalTokens,
      ),
  };
};
