// What the rows of a store need when a Nest changes what it keeps in them: one list, for every
// database. New tables and columns are none of it, as an adapter's `prepare` makes those from
// `Tables.ts`. Before this list, a SQLite file had migrations of its own (`storage/sqlite.ts`).
import type { Rows } from "./Rows.ts";

/** Each in its transaction, in order; one that shipped never changes. None is needed yet. */
export const MIGRATIONS: ReadonlyArray<(rows: Rows) => ReturnType<Rows["clearProjections"]>> = [];

/** The version of the rows this Nest writes. A store at a later one is refused. */
export const VERSION = 1 + MIGRATIONS.length;
