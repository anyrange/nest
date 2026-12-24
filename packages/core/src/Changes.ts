// What changed of the things a settings page shows, so that it need not ask again and again: which
// kind of thing, not what it is now. What is in the store is looked at twice a second while someone
// listens, so another process's change is seen too; what only this process has (what its harnesses
// said of themselves and their plans) is told as it is read.
import * as Effect from "effect/Effect";
import type * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Store from "./Store.ts";

/**
 * - `models`: the saved lists of models.
 * - `favorites`: the models a person marked.
 * - `providers`: the providers a person set up, and with them the catalog.
 * - `cooldowns`: a model hit its limit, or its cooldown ended.
 * - `prices`: the prices of models.
 * - `catalog`: a harness was asked anew, added or removed, by this process.
 * - `limits`: a harness's plan was read anew, by this process.
 * - `auth`: a harness's sign-in went on, in this process.
 */
export const Kind = Schema.Literals([
  "models",
  "favorites",
  "providers",
  "cooldowns",
  "prices",
  "catalog",
  "limits",
  "auth",
]);
export type Kind = typeof Kind.Type;

export const Change = Schema.Struct({ kind: Kind });
export type Change = typeof Change.Type;

const POLL = "500 millis";

const STORED: ReadonlyArray<readonly [Kind, string]> = [
  ["models", "models/"],
  ["favorites", "favorites"],
  ["prices", "prices/"],
  // Both `providers/` and `provider-order`.
  ["providers", "provider"],
  ["catalog", "context-windows/"],
];

const snapshot = (store: Store.Store["Service"]) =>
  Effect.gen(function* () {
    const kinds = new Map<Kind, string>();
    for (const [kind, prefix] of STORED) {
      kinds.set(kind, JSON.stringify(yield* store.settings.list(prefix)));
    }
    kinds.set("cooldowns", JSON.stringify(yield* store.cooldowns.list));
    return kinds;
  });

/** Each change from now on. It does not end. */
export const stream = (
  store: Store.Store["Service"],
  told: PubSub.PubSub<Kind>,
): Stream.Stream<Change, Store.StoreError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      let before = yield* snapshot(store);
      const stored = Stream.fromEffectSchedule(
        Effect.map(snapshot(store), (after) => {
          const changed = [...after.keys()].filter((kind) => after.get(kind) !== before.get(kind));
          before = after;
          return changed;
        }),
        Schedule.spaced(POLL),
      ).pipe(Stream.flattenIterable);
      return Stream.merge(stored, Stream.fromPubSub(told)).pipe(Stream.map((kind) => ({ kind })));
    }),
  );
