// How much of each harness's plan is used, kept for a minute: a harness is a program that has to
// start to say it, and a page, a failover and a reserve all ask.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import type { UnknownHarness } from "./Errors.ts";
import * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Models from "./Models.ts";

/** One harness's plan, as it was last read. */
export const Limits = Schema.Struct({
  /** The harness's name: what a model ref names before the `/`. */
  harness: Schema.String,
  label: Schema.String,
  usage: Harness.PlanUsage,
});
export type Limits = typeof Limits.Type;

export interface Options {
  /** Read again, rather than answer from what was read in the last minute. */
  readonly refresh?: boolean | undefined;
}

export interface Service {
  /** Every harness's, in Nest's order. Never fails. */
  readonly list: (options?: Options) => Effect.Effect<ReadonlyArray<Limits>>;
  /**
   * Every harness's at once, however old: those older than a minute are read again meanwhile, and
   * told as they are. Waits for one that was never read.
   */
  readonly recent: Effect.Effect<ReadonlyArray<Limits>>;
  readonly read: (name: string, options?: Options) => Effect.Effect<Limits, UnknownHarness>;
}

const MAX_AGE = 60_000;

/** The plans of these harnesses, each read in the caller's scope: whoever asked first may go. */
export const make = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  onRead: () => void,
) {
  const scope = yield* Effect.scope;
  // By its slot, not its name: what a replaced harness said goes with it.
  const kept = new WeakMap<Harnesses.Slot, { readonly at: number; readonly limits: Limits }>();
  /** The reads under way, so that callers at once start one program. */
  const asking = new WeakMap<Harnesses.Slot, Fiber.Fiber<Limits, UnknownHarness>>();

  const ask = (name: string, slot: Harnesses.Slot) =>
    Effect.gen(function* () {
      const { harness } = yield* slot.use;
      const usage = yield* (
        harness.planUsage ??
        Harness.noPlanUsage("unsupported", `${harness.label} cannot tell its plan's usage.`)
      );
      const limits: Limits = { harness: name, label: harness.label, usage };
      kept.set(slot, { at: yield* Clock.currentTimeMillis, limits });
      onRead();
      return limits;
    }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => asking.delete(slot))));

  const read: Service["read"] = Effect.fnUntraced(function* (name, options = {}) {
    const slot = harnesses.current(name);
    if (slot === undefined) {
      return yield* Effect.map(Effect.scoped(harnesses.use(name)), ({ harness }): Limits => ({
        harness: name,
        label: harness.label,
        usage: {
          available: false,
          checkedAt: new Date(0).toISOString(),
          reason: "failed",
          message: `${harness.label} was replaced.`,
        },
      }));
    }
    const last = kept.get(slot);
    if (
      options.refresh !== true &&
      last !== undefined &&
      (yield* Clock.currentTimeMillis) - last.at < MAX_AGE
    ) {
      return last.limits;
    }
    const under = asking.get(slot);
    if (under !== undefined) {
      return yield* Fiber.join(under);
    }
    const one = yield* Effect.forkIn(ask(name, slot), scope);
    asking.set(slot, one);
    return yield* Fiber.join(one);
  });

  const each = (readOne: (name: string) => Effect.Effect<Limits, UnknownHarness>) =>
    Effect.suspend(() =>
      Effect.forEach(harnesses.names(), (name) => Effect.option(readOne(name)), {
        concurrency: "unbounded",
      }),
    ).pipe(Effect.map((all) => all.flatMap((one) => (one._tag === "Some" ? [one.value] : []))));

  const service: Service = {
    read,
    list: (options) => each((name) => read(name, options)),
    recent: each((name) =>
      Effect.suspend(() => {
        const slot = harnesses.current(name);
        const last = slot === undefined ? undefined : kept.get(slot);
        return last === undefined
          ? read(name)
          : Effect.as(Effect.forkIn(Effect.ignore(read(name)), scope), last.limits);
      }),
    ),
  };
  return service;
});

/** How much of the plan a model has left, by the fullest window that counts it: 0 to 100. */
export const leftFor = (
  usage: Harness.PlanUsage,
  model: string | undefined,
): number | undefined => {
  if (!usage.available) {
    return undefined;
  }
  const used = usage.windows
    .filter(({ id }) => Models.windowCovers(id, model))
    .map(({ usedPercent }) => usedPercent);
  return used.length === 0 ? undefined : 100 - Math.max(...used);
};

/** The window that keeps a model from running: used up, and of those the last to reset. */
export const spentWindow = (
  usage: Harness.PlanUsage,
  model: string | undefined,
): Harness.UsageWindow | undefined =>
  usage.available
    ? usage.windows
        .filter(({ id, usedPercent }) => usedPercent >= 100 && Models.windowCovers(id, model))
        .toSorted((a, b) => Date.parse(b.resetsAt ?? "") - Date.parse(a.resetsAt ?? "") || 0)[0]
    : undefined;
