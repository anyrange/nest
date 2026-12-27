// What runs used, as sums of the rows a day, a provider and a model have; and where a plan's
// window is going. No component in it: a server may use it too.
import { seriesColor, SERIES } from "@/lib/series";

/** What one model used on one day. */
export interface UsageDayRow {
  /** `2026-06-14`. */
  readonly day: string;
  readonly provider: string;
  readonly model: string;
  readonly runs: number;
  /** What no cache had. */
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** What it wrote, its thinking too. */
  readonly output: number;
  /** Of the output, what was thinking. */
  readonly reasoning: number;
  /** In US dollars; left out where the provider told none. */
  readonly cost?: number | undefined;
  /** The tokens that are in no cost, as nobody told one. */
  readonly uncosted: number;
}

export type UsageSum = Omit<UsageDayRow, "day" | "provider" | "model">;

const NONE: UsageSum = {
  runs: 0,
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
  uncosted: 0,
};

export const addUsage = (a: UsageSum, b: UsageSum): UsageSum => ({
  runs: a.runs + b.runs,
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  reasoning: a.reasoning + b.reasoning,
  cost: a.cost === undefined && b.cost === undefined ? undefined : (a.cost ?? 0) + (b.cost ?? 0),
  uncosted: a.uncosted + b.uncosted,
});

export const sumUsage = (rows: ReadonlyArray<UsageSum>): UsageSum => rows.reduce(addUsage, NONE);

/** Sums by what `keyOf` says of a row, in the order the keys come. */
export const groupUsage = <Row extends UsageSum>(
  rows: ReadonlyArray<Row>,
  keyOf: (row: Row) => string,
): ReadonlyMap<string, UsageSum> => {
  const groups = new Map<string, UsageSum>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, addUsage(groups.get(key) ?? NONE, row));
  }
  return groups;
};

/** All that went into a model, cached or not. */
export const allInput = (sum: UsageSum): number => sum.input + sum.cacheRead + sum.cacheWrite;

export const allTokens = (sum: UsageSum): number => allInput(sum) + sum.output;

/** The providers whose color is theirs wherever they are, near that of their icon. */
const OWN: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:claude|anthropic)\b/, 1],
  [/^(?:codex|openai)\b/, 2],
  [/^(?:antigravity|gemini|google)\b/, 0],
];

/**
 * A color for each provider. Give all there are, not those in view: a provider then keeps its color
 * when others are left out.
 */
export const providerColors = (providers: ReadonlyArray<string>): ReadonlyMap<string, string> => {
  const indexes = new Map<string, number>();
  const taken = new Set<number>();
  for (const provider of providers) {
    const own = OWN.find(([pattern]) => pattern.test(provider))?.[1];
    if (own !== undefined && !taken.has(own)) {
      taken.add(own);
      indexes.set(provider, own);
    }
  }
  // The other ones start past those three, so a new sign-in does not change them.
  const free = [3, 4, 5, 2, 0, 1].filter((index) => !taken.has(index));
  return new Map(
    providers.map((provider) => [
      provider,
      seriesColor(indexes.get(provider) ?? free.shift() ?? SERIES),
    ]),
  );
};

export interface UsageForecast {
  readonly start: number;
  readonly reset: number;
  /** What is left now, from 0 to 100. */
  readonly left: number;
  /** Percent used an hour, on average since the window began. */
  readonly perHour: number;
  /** What is left when it resets, at that pace. */
  readonly leftAtReset: number;
  /** When it runs out, at that pace, where that is before it resets. */
  readonly emptyAt?: number | undefined;
}

const HOUR = 3_600_000;

/**
 * Where a window ends up if it is used as fast as it has been on average. `undefined` when that
 * cannot be told: its times are unknown, or too little of it has passed to say.
 */
export const forecastUsage = (
  window: {
    readonly usedPercent: number;
    readonly resetsAt?: string | number | Date | undefined;
    readonly lengthMs?: number | undefined;
  },
  now: number,
): UsageForecast | undefined => {
  if (window.resetsAt === undefined || window.lengthMs === undefined) {
    return undefined;
  }
  const reset = new Date(window.resetsAt).getTime();
  const start = reset - window.lengthMs;
  const gone = now - start;
  if (!(gone >= window.lengthMs * 0.03) || now >= reset) {
    return undefined;
  }
  const used = Math.min(100, Math.max(0, window.usedPercent));
  const left = 100 - used;
  const leftAtReset = Math.max(0, left - (used / gone) * (reset - now));
  const emptyAt = left === 0 ? now : used === 0 ? Infinity : now + (left / used) * gone;
  return {
    start,
    reset,
    left,
    perHour: (used / gone) * HOUR,
    leftAtReset,
    ...(emptyAt < reset ? { emptyAt } : {}),
  };
};
