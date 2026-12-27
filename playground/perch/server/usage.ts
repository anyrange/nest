// What the runs used, by day, provider and model together. `nest.usage.totals` sums by one of them
// at a time (FINDINGS.md), so the runs are added up here, and not in the window: a run's record has
// its whole input and answer.
import type { RunInfo, UsageTotals } from "nest";

import type { UsageReport, UsageRow } from "../shared/api.ts";

const DAY = 24 * 60 * 60 * 1000;

type Used = Omit<UsageRow, "day" | "provider" | "model" | "runs">;

const partsOf = (usage: UsageTotals): Used => {
  const cacheRead = usage.cachedReadTokens ?? 0;
  const cacheWrite = usage.cachedWriteTokens ?? 0;
  const given = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  // Some harnesses count what was cached in the input, some beside it: their total tells which.
  const isInside =
    cacheRead + cacheWrite > 0 &&
    usage.totalTokens !== undefined &&
    usage.totalTokens <= given + output;
  const input = isInside ? Math.max(0, given - cacheRead - cacheWrite) : given;
  const cost = usage.cost?.currency === "USD" ? usage.cost.amount : undefined;
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning: Math.min(output, usage.reasoningTokens ?? 0),
    ...(cost === undefined ? {} : { cost }),
    uncosted: cost === undefined ? input + cacheRead + cacheWrite + output : 0,
  };
};

/** What each model a run tried used, the one that answered last. */
const usedBy = (run: RunInfo) =>
  run.usageByModel ??
  (run.usage === undefined || run.model === undefined
    ? []
    : [{ provider: run.model.provider, model: run.model.model, usage: run.usage }]);

/** The last `count` days up to `now` on a zone's clock, oldest first, and what tells a time's day. */
const calendar = (count: number, timeZone: string, now: number) => {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const today = Date.parse(format.format(now));
  return {
    dayOf: (at: string) => format.format(Date.parse(at)),
    days: Array.from({ length: count }, (_, index) =>
      new Date(today - (count - 1 - index) * DAY).toISOString().slice(0, 10),
    ),
  };
};

/** When to read runs from: before the first of the days begins, wherever the clock is. */
export const usageSince = (count: number, now: number) =>
  new Date(now - (count + 1) * DAY).toISOString();

/** Sums runs over the last `count` days. Throws a `RangeError` for a time zone there is none of. */
export const usageReport = (
  runs: ReadonlyArray<RunInfo>,
  count: number,
  timeZone: string,
  now: number,
): UsageReport => {
  const { days, dayOf } = calendar(count, timeZone, now);
  const shown = new Set(days);
  const rows = new Map<string, UsageRow>();
  for (const run of runs) {
    const day = dayOf(run.createdAt);
    if (!shown.has(day)) {
      continue;
    }
    const used = usedBy(run);
    for (const [index, { provider, model, usage }] of used.entries()) {
      const key = `${day}/${provider}/${model}`;
      const more = partsOf(usage);
      const row = rows.get(key);
      const cost =
        row?.cost === undefined && more.cost === undefined
          ? undefined
          : (row?.cost ?? 0) + (more.cost ?? 0);
      rows.set(key, {
        day,
        provider,
        model,
        // A run is counted once, for the model it ended on.
        runs: (row?.runs ?? 0) + (index === used.length - 1 ? 1 : 0),
        input: (row?.input ?? 0) + more.input,
        cacheRead: (row?.cacheRead ?? 0) + more.cacheRead,
        cacheWrite: (row?.cacheWrite ?? 0) + more.cacheWrite,
        output: (row?.output ?? 0) + more.output,
        reasoning: (row?.reasoning ?? 0) + more.reasoning,
        ...(cost === undefined ? {} : { cost }),
        uncosted: (row?.uncosted ?? 0) + more.uncosted,
      });
    }
  }
  return { days, rows: [...rows.values()] };
};
