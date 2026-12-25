// What a tree of runs may use, and whether it has: a budget is its root's, and what each run of the
// tree used, whatever model it was on, counts. It is looked at before a run is added to the tree and
// before each turn. What a turn uses is known once it has ended, so one under way is let end.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BudgetSpent } from "./Errors.ts";
import type * as Events from "./Events.ts";
import * as Settings from "./Settings.ts";
import type * as Store from "./Store.ts";
import { Price, PRICES, sumOf } from "./UsageReport.ts";

/** The lower of two budgets, each limit apart: a dispatch lowers its preset's, and never raises it. */
export const lower = (
  one: Events.Budget | undefined,
  other: Events.Budget | undefined,
): Events.Budget | undefined => {
  const least = (key: keyof Events.Budget) =>
    Math.min(one?.[key] ?? Number.POSITIVE_INFINITY, other?.[key] ?? Number.POSITIVE_INFINITY);
  const cost = least("cost");
  const tokens = least("tokens");
  const budget = {
    ...(Number.isFinite(cost) ? { cost } : {}),
    ...(Number.isFinite(tokens) ? { tokens } : {}),
  };
  return Object.keys(budget).length === 0 ? undefined : budget;
};

type Reads = Pick<Store.Reads, "settings"> & {
  readonly runs: Pick<Store.Reads["runs"], "count" | "get" | "list">;
};

/** What the runs of a tree used so far. */
const usedBy = Effect.fnUntraced(function* (reads: Reads, rootRun: string) {
  const { total } = sumOf(
    yield* reads.runs.list({ rootRun }),
    "model",
    yield* Settings.all(reads, PRICES, Price),
    () => "",
  );
  return { cost: total.cost ?? 0, tokens: total.totalTokens };
});

/** Why the tree of a run may start no other turn, once it has used its budget. */
export const spentBy = Effect.fnUntraced(function* (reads: Reads, rootRun: string) {
  const root = Option.getOrUndefined(yield* reads.runs.get(rootRun));
  const budget = root?.budget;
  if (budget === undefined) {
    return undefined;
  }
  const { cost, tokens } = yield* usedBy(reads, rootRun);
  return cost >= (budget.cost ?? Number.POSITIVE_INFINITY) ||
    tokens >= (budget.tokens ?? Number.POSITIVE_INFINITY)
    ? new BudgetSpent({ rootRun, budget, spent: { cost, tokens } })
    : undefined;
});

/** More than nothing, as a budget is: a tree that has none left starts no run. */
const rest = (limit: number, used: number) => Math.max(Number.EPSILON, limit - used);

/** What a tree may still use, for a part of it that is counted elsewhere; none for no budget. */
export const left = Effect.fnUntraced(function* (reads: Reads, rootRun: string) {
  const budget = Option.getOrUndefined(yield* reads.runs.get(rootRun))?.budget;
  if (budget === undefined) {
    return undefined;
  }
  const spent = yield* usedBy(reads, rootRun);
  return {
    ...(budget.cost === undefined ? {} : { cost: rest(budget.cost, spent.cost) }),
    ...(budget.tokens === undefined ? {} : { tokens: rest(budget.tokens, spent.tokens) }),
  } satisfies Events.Budget;
});

/** Why a tree takes no further run: it has `maxRuns` of them, or has used its budget. */
export const full = Effect.fnUntraced(function* (
  reads: Reads,
  rootRun: string,
  limits: Events.TreeLimits | undefined,
) {
  if (limits !== undefined) {
    const runs = yield* reads.runs.count({ rootRun });
    if (runs >= limits.maxRuns) {
      return `this tree of runs has ${runs} runs, its limit (maxRuns ${limits.maxRuns}).`;
    }
  }
  return (yield* spentBy(reads, rootRun))?.message;
});
