// Failover, with its cooldowns in the store: a model that hit its usage limit is skipped until it
// resets, by whichever process is the store's worker then.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { HarnessError } from "./Harness.ts";
import * as Models from "./Models.ts";
import * as Store from "./Store.ts";

const isHarnessError = Schema.is(HarnessError);

/**
 * Failover over the store's cooldowns: a model that hit its usage limit is recorded there until
 * it resets, so whichever process is the worker next skips it too.
 */
const make = (cooldownMillis: number) =>
  Effect.gen(function* () {
    const store = yield* Store.Store;
    /** Until when each model cools, by its ref; a store that cannot be read cools nothing. */
    const coolingNow = store.cooldowns.list.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.model, row.until]))),
      Effect.orElseSucceed(() => new Map<string, number>()),
    );
    const cool = (model: string, until: number, reason: string) =>
      store.transaction((tx) => tx.cooldowns.set({ model, until, reason })).pipe(Effect.ignore);

    const run = Effect.fn("Failover.run")(function* <M extends Models.ModelRef, A, E, R>(
      models: ReadonlyArray<M>,
      attempt: (model: M) => Effect.Effect<A, E | HarnessError, R>,
      onFailover?: (from: string, to: string, reason: string) => void,
    ): Effect.fn.Return<A, E | HarnessError | Models.ModelsExhausted, R> {
      const now = yield* Clock.currentTimeMillis;
      const coolingUntil = yield* coolingNow;
      const ready = models.filter(({ ref }) => (coolingUntil.get(ref) ?? 0) <= now);
      // With every model cooling, waiting is worse than asking again.
      const order = ready.length === 0 ? models : ready;
      const attempts: Array<Models.Attempt> = models
        .values()
        .filter((model) => !order.includes(model))
        .map(({ ref }): Models.Attempt => ({
          model: ref,
          kind: "cooling",
          reason: "skipped after a usage limit",
        }))
        .toArray();

      for (const [index, model] of order.entries()) {
        const outcome = yield* Effect.result(attempt(model));
        if (outcome._tag === "Success") {
          return outcome.success;
        }
        const error = outcome.failure;
        if (!isHarnessError(error) || error.kind === "cancelled") {
          return yield* Effect.fail(error);
        }
        if (error.kind === "usage_limit") {
          const at = yield* Clock.currentTimeMillis;
          yield* cool(
            model.ref,
            Models.coolUntil(at, error.resetsAt, cooldownMillis),
            error.message,
          );
        }
        attempts.push({ model: model.ref, kind: error.kind, reason: error.message, cause: error });
        const next = order[index + 1];
        if (next !== undefined) {
          onFailover?.(model.ref, next.ref, error.message);
        }
      }
      return yield* new Models.ModelsExhausted({ attempts });
    });

    const cooling = (models: ReadonlyArray<Models.ModelRef>) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const coolingUntil = yield* coolingNow;
        const until = models.map(({ ref }) => coolingUntil.get(ref) ?? 0);
        return until.length > 0 && until.every((time) => time > now)
          ? Math.min(...until)
          : undefined;
      });

    return Models.Failover.of({ run, cooling });
  });

/** Failover, with its cooldowns in the store in context. */
export const layer = (
  options: { readonly cooldownMillis?: number } = {},
): Layer.Layer<Models.Failover, never, Store.Store> =>
  Layer.effect(Models.Failover, make(options.cooldownMillis ?? Models.COOLDOWN_MILLIS));
