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

/** A model passed over: it, or its account, still cools. */
const skippedOf = ({ ref }: Models.ModelRef, until: number): Models.Attempt => ({
  model: ref,
  kind: "cooling",
  reason: "skipped after a usage limit",
  until: new Date(until).toISOString(),
});

/**
 * Failover over the store's cooldowns: a model that hit its usage limit is recorded there until
 * it resets, so whichever process is the worker next skips it too.
 */
const make = (cooldownMillis: number) =>
  Effect.gen(function* () {
    const store = yield* Store.Store;
    /**
     * Until when a model cools, by itself or with its whole account; a store that cannot be read
     * cools nothing.
     */
    const coolingNow = store.cooldowns.list.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.model, row.until]))),
      Effect.orElseSucceed(() => new Map<string, number>()),
      Effect.map(
        (until) => (model: Models.ModelRef) =>
          Math.max(until.get(model.ref) ?? 0, until.get(Models.accountRef(model.harness)) ?? 0),
      ),
    );
    const cool = (cooldown: Store.Cooldown) =>
      store.transaction((tx) => tx.cooldowns.set(cooldown)).pipe(Effect.ignore);

    const run = Effect.fn("Failover.run")(function* <M extends Models.ModelRef, A, E, R>(
      models: ReadonlyArray<M>,
      attempt: (model: M) => Effect.Effect<A, E | HarnessError, R>,
      onFailover?: (from: string, to: string, reason: string) => void,
    ): Effect.fn.Return<A, E | HarnessError | Models.ModelsExhausted, R> {
      const now = yield* Clock.currentTimeMillis;
      const coolingUntil = yield* coolingNow;
      const ready = models.filter((model) => coolingUntil(model) <= now);
      // With every model cooling, waiting is worse than asking again.
      const order = ready.length === 0 ? models : ready;
      const attempts: Array<Models.Attempt> = models
        .values()
        .filter((model) => !order.includes(model))
        .map((model) => skippedOf(model, coolingUntil(model)))
        .toArray();
      /** The harnesses whose account hit its limit in this run: their other models wait too. */
      const spent = new Map<string, number>();

      for (const [index, model] of order.entries()) {
        const spentUntil = spent.get(model.harness);
        if (spentUntil !== undefined) {
          attempts.push(skippedOf(model, spentUntil));
          continue;
        }
        const outcome = yield* Effect.result(attempt(model));
        if (outcome._tag === "Success") {
          return outcome.success;
        }
        const error = outcome.failure;
        if (!isHarnessError(error) || error.kind === "cancelled") {
          return yield* Effect.fail(error);
        }
        let until: number | undefined;
        if (error.kind === "usage_limit") {
          const at = yield* Clock.currentTimeMillis;
          const { window } = error;
          until = Models.coolUntil(at, error.resetsAt, cooldownMillis);
          const account = window !== undefined && Models.isAccountWindow(window);
          if (account) {
            spent.set(model.harness, until);
          }
          yield* cool({
            model: account ? Models.accountRef(model.harness) : model.ref,
            until,
            reason: error.message,
            ...(window === undefined ? {} : { window }),
          });
        }
        attempts.push({
          model: model.ref,
          kind: error.kind,
          reason: error.message,
          ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
          cause: error,
        });
        const next = order.slice(index + 1).find(({ harness }) => !spent.has(harness));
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
        const until = models.map(coolingUntil);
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
