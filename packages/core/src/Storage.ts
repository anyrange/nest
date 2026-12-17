// Where Nest keeps its store: a value given to Nest as `storage`, chosen by import subpath.
// `nest/storage/memory` keeps it in memory, the default when none is given; `nest/storage/sqlite`
// in a SQLite file, which a worker and its clients share.
import type * as Layer from "effect/Layer";

import type * as Store from "./Store.ts";

const TypeId = "~nest/Storage";

export interface Storage {
  readonly [TypeId]: typeof TypeId;
  /** `memory`, `sqlite`, or another backend's name. */
  readonly kind: string;
  /** Whether other processes can open the same store: a worker and its clients. */
  readonly shared: boolean;
}

/** The layer that opens the store. */
export type Backend = Layer.Layer<Store.Store, Store.StoreError>;

const backends = new WeakMap<object, Backend>();

/** A storage value from the layer that gives its `Store`. */
export const make = (kind: string, shared: boolean, backend: Backend): Storage => {
  const storage: Storage = { [TypeId]: TypeId, kind, shared };
  backends.set(storage, backend);
  return storage;
};

export const isStorage = (value: unknown): value is Storage =>
  typeof value === "object" && value !== null && backends.has(value);

/** The layer of a storage value. */
export const backendOf = (storage: Storage): Backend | undefined => backends.get(storage);
