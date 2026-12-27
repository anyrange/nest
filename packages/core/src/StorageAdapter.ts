// What a database must do for Nest to keep its store in it: rows of a few tables, found by simple
// conditions, written in transactions. Nest does the rest over it (events, projections, leases, the
// outbox), the same on every database, so an adapter holds no rule of Nest's. There is no Effect type
// here: a method answers with its value or with a Promise of it.
//
// Four rules hold a store together, and `nest/testing/storage` checks an adapter for them:
//
// 1. One write transaction at a time, of every process that opens the store.
// 2. A read outside a transaction sees what is committed, all of it, and nothing else.
// 3. A transaction that is rolled back, or whose commit fails, leaves nothing.
// 4. Text compares by code points, as UTF-8 bytes do, and by no language's rules.
import type { AttachmentMeta } from "./Attachments.ts";
import type { Table } from "./Tables.ts";

export type { Column, Index, Table } from "./Tables.ts";

/** A value, or a Promise of one: an adapter over a synchronous database need not wait. */
export type Awaitable<A> = A | Promise<A>;

/** What a column holds. An integer is a JavaScript number, up to `Number.MAX_SAFE_INTEGER`. */
export type Value = string | number | null;

/** A row, by the names of its columns. */
export type Row = Readonly<Record<string, Value>>;

/** What a column must be: every condition given. None but `isNull` holds of a null. */
export interface Condition {
  readonly eq?: string | number;
  /** One of these; of an empty list, none. */
  readonly in?: ReadonlyArray<string | number>;
  readonly gt?: string | number;
  readonly gte?: string | number;
  readonly lt?: string | number;
  readonly lte?: string | number;
  readonly isNull?: boolean;
}

/** The rows whose columns are all as said; every row, for `{}`. */
export type Where = Readonly<Record<string, Condition>>;

export interface Order {
  readonly column: string;
  readonly desc?: boolean;
}

export interface Query {
  readonly where?: Where;
  /** By the first of these, then the next. Nest gives an order whenever it needs one. */
  readonly orderBy?: ReadonlyArray<Order>;
  readonly limit?: number;
  /** The columns it needs. A row may have others too. */
  readonly columns?: ReadonlyArray<string>;
}

/** Reads rows. A table is named as in `Tables`. */
export interface Reader {
  find(table: string, query: Query): Awaitable<ReadonlyArray<Row>>;
  count(table: string, where: Where): Awaitable<number>;
}

/** A write transaction: its reads see its own writes. Nest calls one method of it at a time. */
export interface StorageTx extends Reader {
  /** Adds a row, or replaces the one with its key. Every column of the table is given. */
  put(table: string, row: Row): Awaitable<void>;
  /** Deletes the rows that match. */
  delete(table: string, where: Where): Awaitable<void>;
  /** Makes its writes seen. When it fails, Nest calls `rollback`. */
  commit(): Awaitable<void>;
  rollback(): Awaitable<void>;
}

/** An open store. Its own `find` and `count` are outside any transaction. */
export interface StorageConnection extends Reader {
  /**
   * Makes the tables, columns and indexes that are not there yet, and changes nothing that is. Called
   * once, before anything else. Processes may call it at one time.
   */
  prepare(tables: ReadonlyArray<Table>): Awaitable<void>;
  /**
   * Begins the one write transaction. `undefined` when another holds it: Nest asks again shortly, up
   * to `busyTimeout`. It may wait a little for it first.
   */
  begin(): Awaitable<StorageTx | undefined>;
  /**
   * Calls `wake` when another process may have committed: too often does no harm. Gives what stops
   * it. For a store several processes open; without it, one process alone may.
   */
  watch?(wake: () => void): () => void;
  /**
   * The time now, in epoch milliseconds, where several machines open the store: leases are compared
   * by it. Without it, this process's clock is taken.
   */
  now?(): Awaitable<number>;
  close(): Awaitable<void>;
}

/** What a message carries: what is known of it, and its bytes. */
export interface StoredAttachment {
  readonly meta: AttachmentMeta;
  readonly bytes: Uint8Array;
}

/**
 * Where the bytes of what messages carry are kept: a bucket, a directory. Nest makes the ids and
 * checks what it reads against the attachment's `sha256`.
 */
export interface AttachmentStorage {
  /** Keeps it whole or not at all, under `attachment.meta.id`. */
  put(attachment: StoredAttachment): Awaitable<void>;
  get(id: string): Awaitable<StoredAttachment | undefined>;
  /** What is known of one, without its bytes. */
  meta(id: string): Awaitable<AttachmentMeta | undefined>;
  /** Every one, in any order. */
  list(): Awaitable<ReadonlyArray<AttachmentMeta>>;
  /** Whether there was one to remove. */
  remove(id: string): Awaitable<boolean>;
}

/** The version of this contract: a Nest refuses an adapter of another. */
export const CONTRACT = 1;

/**
 * Where a Nest keeps its store: `createNest({ storage })`. `memory()` and `sqlite(file)` give one,
 * and `defineStorage` types one of your own. It opens nothing until a Nest starts.
 */
export interface StorageAdapter {
  /** The version of the contract it is written to: 1. */
  readonly contract: typeof CONTRACT;
  /** What it is called in an error: `sqlite`, `postgres`. */
  readonly name: string;
  connect(): Awaitable<StorageConnection>;
  /**
   * Where what messages carry goes. `"memory"` loses it when the process ends, though the messages
   * stay: say so only for a store that goes with the process, or messages without attachments.
   */
  readonly attachments: AttachmentStorage | "memory";
  /** Whether what it keeps goes when the process ends. */
  readonly ephemeral?: boolean;
  /** How long a transaction waits for another process's, in milliseconds. 5000 by default. */
  readonly busyTimeout?: number;
  /** A directory for what Nest keeps beside the store, such as its telemetry. */
  readonly directory?: string;
  /**
   * The files and directories it keeps itself in, as absolute paths. A workspace that holds one
   * leaves it out of its checkpoints.
   */
  readonly paths?: ReadonlyArray<string>;
}
