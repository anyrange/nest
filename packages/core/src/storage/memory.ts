// `nest/storage/memory`: the store in memory, gone when Nest closes. The default when Nest is
// given no storage. Nothing is shared with another process, and a restart forgets every thread.
import * as Storage from "../Storage.ts";
import * as Store from "../Store.ts";

export type { Storage } from "../Storage.ts";

/** The store in memory: `createNest({ storage: memory() })`, which is also the default. */
export const memory = (): Storage.Storage =>
  Storage.make("memory", false, Store.layerMemory(), undefined, []);

/** The `Store` service in memory, for an Effect program that builds its own layers. */
export const layer = Store.layerMemory;
