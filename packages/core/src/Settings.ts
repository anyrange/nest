// What people set and the store keeps, read through a schema: each module that has settings of its
// own (`Lineups`, `Usage`) has their keys and schemas.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Store from "./Store.ts";

/** A key's value by its schema; one that does not decode fails as a corrupt row does. */
const decodeWith =
  <A>(schema: Schema.Codec<A, unknown>, key: string) =>
  (value: unknown): Effect.Effect<A, Store.StoreError> =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError(
        (cause) =>
          new Store.StoreError({
            operation: "settings.get",
            reason: "corrupt",
            detail: `the setting ${key} does not decode`,
            cause,
          }),
      ),
    );

/** What is set at `key`; none when nothing is. */
export const get = <A>(
  reads: Pick<Store.Reads, "settings">,
  key: string,
  schema: Schema.Codec<A, unknown>,
): Effect.Effect<Option.Option<A>, Store.StoreError> =>
  Effect.flatMap(reads.settings.get(key), (found) =>
    Option.isNone(found)
      ? Effect.succeedNone
      : Effect.asSome(decodeWith(schema, key)(found.value.value)),
  );

/** Everything set under `prefix`, by the rest of its key. */
export const all = <A>(
  reads: Pick<Store.Reads, "settings">,
  prefix: string,
  schema: Schema.Codec<A, unknown>,
): Effect.Effect<ReadonlyMap<string, A>, Store.StoreError> =>
  Effect.flatMap(reads.settings.list(prefix), (rows) =>
    Effect.forEach(rows, ({ key, value }) =>
      Effect.map(
        decodeWith(schema, key)(value),
        (decoded) => [key.slice(prefix.length), decoded] as const,
      ),
    ).pipe(Effect.map((entries) => new Map(entries))),
  );
