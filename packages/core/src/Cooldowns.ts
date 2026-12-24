// The models Nest passes over after a usage limit, for a host to show and to take back: a limit of
// the whole account stands for every model of its harness, any other for the one model.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Models from "./Models.ts";
import type { Runtime } from "./Runtime.ts";
import type * as Store from "./Store.ts";

export const Cooldown = Schema.Struct({
  /** `harness/model`, or the harness alone for a limit of its whole account. */
  ref: Schema.String,
  harness: Schema.String,
  /** What is passed over: every model of the account, or this one. */
  scope: Schema.Literals(["account", "model"]),
  /** Until when, as an ISO 8601 time. */
  until: Schema.String,
  /** Which of the plan's windows ran out, where that is known: `five_hour`. */
  window: Schema.optional(Schema.String),
  /** What the harness's failure came to, in Nest's words. */
  reason: Schema.optional(Schema.String),
});
export type Cooldown = typeof Cooldown.Type;

const harnessOf = (ref: string) => ref.split("/", 1)[0] ?? ref;

const publicOf = ({ model, until, reason, window }: Store.Cooldown): Cooldown => {
  const harness = harnessOf(model);
  const account = model === Models.accountRef(harness);
  return {
    ref: account ? harness : model,
    harness,
    scope: account ? "account" : "model",
    until: new Date(until).toISOString(),
    ...(window === undefined ? {} : { window }),
    ...(reason === undefined ? {} : { reason }),
  };
};

export const list = (rt: Pick<Runtime, "store">) =>
  Effect.map(rt.store.cooldowns.list, (rows) => rows.map(publicOf));

/**
 * Ends the cooldown of a model, every one of a harness (its name alone), or all of them, and has the
 * paused runs that could now go on try again. How many it ended.
 */
export const clear = Effect.fn("Nest.cooldowns.clear")(function* (
  rt: Pick<Runtime, "local" | "store">,
  ref?: string,
) {
  const taken = (model: string) =>
    ref === undefined || (ref.includes("/") ? model === ref : harnessOf(model) === ref);
  const ended = yield* rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const over = (yield* tx.cooldowns.list).filter(({ model }) => taken(model));
      if (over.length === 0) {
        return 0;
      }
      for (const { model } of over) {
        yield* tx.cooldowns.clear(model);
      }
      const harnesses = new Set(over.map(({ model }) => harnessOf(model)));
      for (const run of yield* tx.runs.list({ states: ["paused"] })) {
        if (
          !run.models.some((entry) =>
            harnesses.has(harnessOf(typeof entry === "string" ? entry : entry.model)),
          )
        ) {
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
