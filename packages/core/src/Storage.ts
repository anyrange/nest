// Where Nest keeps its store: an adapter given as `storage`, chosen by import subpath.
// `nest/storage/memory` keeps it in memory, the default when none is given; `nest/storage/sqlite`
// in a SQLite file, which a worker and its clients share; and a host writes its own for any other
// database (`StorageAdapter.ts`).
import * as Predicate from "effect/Predicate";

import { CONTRACT } from "./StorageAdapter.ts";
import type { StorageAdapter } from "./StorageAdapter.ts";

export { CONTRACT } from "./StorageAdapter.ts";
export type * from "./StorageAdapter.ts";

/** Types an adapter of your own: `createNest({ storage: defineStorage({ ... }) })`. */
export const defineStorage = (adapter: StorageAdapter): StorageAdapter => adapter;

/**
 * What is wrong with a value given as `storage`; `undefined` for an adapter of the contract this
 * Nest has. One made by another copy of the package is one too.
 */
export const problemOf = (value: unknown): string | undefined => {
  if (
    !Predicate.hasProperty(value, "contract") ||
    !Predicate.hasProperty(value, "connect") ||
    typeof value.connect !== "function"
  ) {
    return "it is not a storage: use memory(), sqlite(file), or an adapter of defineStorage.";
  }
  return value.contract === CONTRACT
    ? undefined
    : `it is written to version ${String(value.contract)} of the storage contract, and this Nest has ${CONTRACT}.`;
};
