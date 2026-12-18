// Where Nest keeps its store: a value given to Nest as `storage`, chosen by import subpath.
// `nest/storage/memory` keeps it in memory, the default when none is given; `nest/storage/sqlite`
// in a SQLite file, which a worker and its clients share.
import type * as Layer from "effect/Layer";

import type * as Attachments from "./Attachments.ts";
import type * as Store from "./Store.ts";

const TypeId = "~nest/Storage";

export interface Storage {
  readonly [TypeId]: typeof TypeId;
  /** `memory`, `sqlite`, or another backend's name. */
  readonly kind: string;
  /** Whether other processes can open the same store: a worker and its clients. */
  readonly shared: boolean;
  /**
   * The files and directories it keeps the store and its attachments in, as absolute paths: none
   * in memory. A workspace holding one leaves them out of what it captures and restores.
   */
  readonly ownedPaths: ReadonlyArray<string>;
}

/** The layer that opens the store. */
export type Backend = Layer.Layer<Store.Store, Store.StoreError>;

const backends = new WeakMap<object, Backend>();
const attachments = new WeakMap<object, () => Attachments.Attachments>();

/**
 * A storage value from the layer that gives its `Store`. `attachmentsIn` makes the store of what
 * messages carry, beside it: one that outlives the process when the store does. Without it, they
 * are kept in memory. `ownedPaths` are the files both are kept in.
 */
export const make = (
  kind: string,
  shared: boolean,
  backend: Backend,
  attachmentsIn?: () => Attachments.Attachments,
  ownedPaths: ReadonlyArray<string> = [],
): Storage => {
  const storage: Storage = { [TypeId]: TypeId, kind, shared, ownedPaths };
  backends.set(storage, backend);
  if (attachmentsIn !== undefined) {
    attachments.set(storage, attachmentsIn);
  }
  return storage;
};

export const isStorage = (value: unknown): value is Storage =>
  typeof value === "object" && value !== null && backends.has(value);

/** The layer of a storage value. */
export const backendOf = (storage: Storage): Backend | undefined => backends.get(storage);

/** The attachments a storage value keeps beside its store, where it has a place for them. */
export const attachmentsOf = (storage: Storage): Attachments.Attachments | undefined =>
  attachments.get(storage)?.();
