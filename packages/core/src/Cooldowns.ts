// The models Nest passes over after a usage limit, for a host to show and to take back: a limit of
// the whole account stands for every model of its provider, any other for the one model.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Models from "./Models.ts";
import type { Runtime } from "./Runtime.ts";
import type * as Store from "./Store.ts";

export const Cooldown = Schema.Struct({
  provider: Schema.String,
  /** The model that is passed over. Left out, it is every one of the provider's account. */
  model: Schema.optional(Schema.String),
  /** Until when, as an ISO 8601 time. */
  until: Schema.String,
  /** Which of the plan's windows ran out, where that is known: `five_hour`. */
  window: Schema.optional(Schema.String),
  /** What the harness's failure came to, in Nest's words. */
  reason: Schema.optional(Schema.String),
});
export type Cooldown = typeof Cooldown.Type;

/** The provider a cooldown's key is of: what is before its `/`, or all of it. */
const providerOf = (key: string): string => key.split("/", 1)[0] ?? key;

const publicOf = ({ model, until, reason, window }: Store.Cooldown): Cooldown => {
  const provider = providerOf(model);
  return {
    provider,
    ...(model === Models.accountKey(provider)
      ? {}
      : { model: model.slice(provider.length + 1) || Models.DEFAULT }),
    until: new Date(until).toISOString(),
    ...(window === undefined ? {} : { window }),
    ...(reason === undefined ? {} : { reason }),
  };
};

export const list = (rt: Pick<Runtime, "store">) =>
  Effect.map(rt.store.cooldowns.list, (rows) => rows.map(publicOf));

/** What to end the cooldowns of: a provider's one model, or, with no `model`, all of them. */
export interface Target {
  readonly provider: string;
  readonly model?: string | undefined;
}

/**
 * Ends the cooldown of a model, every one of a provider, or all of them, and has the
 * paused runs that could now go on try again. How many it ended.
 */
export const clear = Effect.fn("Nest.cooldowns.clear")(function* (
  rt: Pick<Runtime, "local" | "store">,
  target?: Target,
) {
  const taken = (key: string) =>
    target === undefined ||
    (target.model === undefined
      ? providerOf(key) === target.provider
      : key === Models.keyOf({ provider: target.provider, model: target.model }));
  const ended = yield* rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const over = (yield* tx.cooldowns.list).filter(({ model }) => taken(model));
      if (over.length === 0) {
        return 0;
      }
      for (const { model } of over) {
        yield* tx.cooldowns.clear(model);
      }
      const providers = new Set(over.map(({ model }) => providerOf(model)));
      for (const run of yield* tx.runs.list({ states: ["paused"] })) {
        if (!run.models.some(({ provider }) => providers.has(provider))) {
          continue;
        }
        const dedupeKey = `resume:${run.id}`;
        const resume = yield* tx.outbox.byKey(dedupeKey);
        if (Option.isSome(resume) && resume.value.runAt > tx.now) {
          yield* tx.outbox.remove(resume.value.id);
          yield* tx.outbox.add({ kind: "run.resume", payload: { run: run.id }, dedupeKey });
        }
      }
      return over.length;
    }),
  );
  if (ended > 0) {
    rt.local.wake();
  }
  return ended;
});
