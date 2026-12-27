// `nest/storage/postgres`: the store in a Postgres database, over the package `pg`, which the host
// installs. Any process that reaches the database may open it, on any machine: one is the worker and
// the others its clients.
//
// A write transaction holds an advisory lock of the store's own, so there is one at a time. It is
// taken before anything is read, and each statement (READ COMMITTED) sees what was committed as it
// began: what a transaction reads is what the one before it left. The lock goes with the
// transaction, however its connection ends. A commit that wrote says so with `NOTIFY`, for the feeds
// of other processes; they look by themselves too, now and then, for a word that did not arrive.
import { randomUUID } from "node:crypto";

import * as Duration from "effect/Duration";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { AttachmentMeta } from "../Attachments.ts";
import { Failure } from "../Rows.ts";
import type {
  AttachmentStorage,
  Reader,
  Row,
  StorageAdapter,
  StorageConnection,
  StorageTx,
  Table,
  Value,
} from "../StorageAdapter.ts";
import * as Store from "../Store.ts";
import { TABLES } from "../Tables.ts";
import * as Sql from "./sql.ts";

export type { StorageAdapter } from "../StorageAdapter.ts";

// --- what is asked of `pg` -----------------------------------------------------------------------

/** What a column holds, as `pg` gives it. */
export type PostgresValue = bigint | boolean | number | string | Uint8Array | null;

export interface PostgresResult {
  readonly rows: ReadonlyArray<Readonly<Record<string, PostgresValue>>>;
  /** The word of what was done: a `COMMIT` of a failed transaction answers `ROLLBACK`. */
  readonly command: string;
}

/** A client of a pool: what is used of the one of `pg`. */
export interface PostgresClient {
  query(text: string, values?: Array<unknown>): Promise<PostgresResult>;
  on(event: "notification", listener: (message: { payload?: string | undefined }) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  removeListener(event: "error", listener: (error: Error) => void): void;
  /** Gives it back to the pool; with `true`, closes it. */
  release(destroy?: boolean): void;
}

/** A pool: the one of `pg`, or another with its methods, such as Neon's. */
export interface PostgresPool {
  connect(): Promise<PostgresClient>;
  query(text: string, values?: Array<unknown>): Promise<PostgresResult>;
  end(): Promise<void>;
}

// --- options -------------------------------------------------------------------------------------

export interface SchemaOptions {
  /** What the names of its tables and indexes begin with. `nest_` by default. */
  readonly prefix?: string;
  /** The schema its tables are in, which must exist. By default the first of the `search_path`. */
  readonly schema?: string;
}

export interface Options extends SchemaOptions {
  /**
   * Whether it makes the tables it lacks when a Nest starts. True by default. With `false`, a Nest whose
   * database lacks one does not start: run what `schemaSql()` gives with your own migrations.
   */
  readonly migrate?: boolean;
  /** Where the bytes messages carry are kept. By default in a table beside the others. */
  readonly attachments?: AttachmentStorage;
  /** How long a transaction waits for another process's. 5 seconds by default. */
  readonly busyTimeout?: Duration.Input;
  /**
   * How often it looks for what another process wrote, beside being told: all there is behind a pooler
   * without `LISTEN`, such as PgBouncer in transaction mode. 2 seconds by default.
   */
  readonly pollInterval?: Duration.Input;
}

const DEFAULT_BUSY = 5000;
const DEFAULT_POLL = 2000;
/** How long `begin` waits in the database for the lock before it answers that another has it. */
const LOCK_WAIT = 250;
/** How long until it listens again, once the connection it listened on is gone. */
const RELISTEN = 1000;
/** A transaction only reads and writes rows: one idle this long is of a process that is gone. */
const IDLE_IN_TRANSACTION = 30_000;

/** The table of attachments: this adapter's own, as no other holds bytes. */
const ATTACHMENTS = "attachments";

const isName = Schema.is(Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_]{0,29}$/)));

/** How a store's tables are named in its database. */
interface Names {
  readonly dialect: Sql.Dialect;
  readonly index: (name: string) => string;
  /** An index with the schema it is in, to look for it. */
  readonly indexPath: (name: string) => string;
  /** SQL of a text that names the store in its database, for its lock and its channel. */
  readonly store: string;
}

const namesOf = ({ prefix = "nest_", schema }: SchemaOptions): Names => {
  // Both are written into statements, so nothing else is let through.
  for (const name of [
    ...(prefix === "" ? [] : [prefix]),
    ...(schema === undefined ? [] : [schema]),
  ]) {
    if (!isName(name)) {
      throw new TypeError(
        `"${name}" is not a prefix or a schema for postgres(): use lowercase letters, digits and _, 30 at most, with no digit first.`,
      );
    }
  }
  const place = schema === undefined ? "" : `${Sql.quoted(schema)}.`;
  return {
    dialect: {
      table: (name) => `${place}${Sql.quoted(`${prefix}${name}`)}`,
      placeholder: (n) => `$${n}`,
    },
    // An index is in the schema of its table.
    index: (name) => Sql.quoted(`${prefix}${name}`),
    indexPath: (name) => `${place}${Sql.quoted(`${prefix}${name}`)}`,
    store: `${schema === undefined ? "current_schema()" : `'${schema}'`} || '.${prefix}'`,
  };
};

// --- the tables ----------------------------------------------------------------------------------

/** Text is ordered as its bytes are, whatever the database's language. */
const TYPES = { text: 'TEXT COLLATE "C"', integer: "BIGINT" } as const;

/** What makes a table: each statement leaves what is there as it is. */
const statementsOf = ({ dialect, index }: Names, table: Table): ReadonlyArray<string> => {
  const name = dialect.table(table.name);
  const column = (each: string) =>
    Sql.columnOf(table, each, TYPES[table.columns[each]?.type ?? "text"]);
  const columns = Object.keys(table.columns);
  return [
    `CREATE TABLE IF NOT EXISTS ${name} (${[...columns.map(column), Sql.keyOf(table)].join(", ")})`,
    // A column a later Nest added is nullable, so a table from before may take it.
    ...columns
      .filter((each) => table.columns[each]?.nullable === true)
      .map((each) => `ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS ${column(each)}`),
    ...table.indexes.map(
      (each) =>
        `CREATE INDEX IF NOT EXISTS ${index(each.name)} ON ${name} ${Sql.indexOn(each.columns)}`,
    ),
  ];
};

const attachmentsTable = ({ dialect }: Names): string =>
  `CREATE TABLE IF NOT EXISTS ${dialect.table(ATTACHMENTS)} ("id" TEXT COLLATE "C" PRIMARY KEY, "meta" TEXT NOT NULL, "bytes" BYTEA NOT NULL)`;

/**
 * The SQL of the tables, for a host that makes them with its own migrations (`migrate: false`). It makes
 * what is missing and changes nothing that is there: what a later Nest gives runs after it.
 */
export const schemaSql = (options: SchemaOptions = {}): string => {
  const names = namesOf(options);
  return [...TABLES.flatMap((table) => statementsOf(names, table)), attachmentsTable(names)]
    .map((statement) => `${statement};\n`)
    .join("");
};

// --- statements ----------------------------------------------------------------------------------

type Queries = Pick<PostgresPool, "query">;

const isValue = (value: PostgresValue | undefined): value is Value =>
  value === null || typeof value === "string" || typeof value === "number";

/** `pg` gives a BIGINT as text, unless its host said otherwise, since one may be past a number. */
const numberOf = <A extends PostgresValue | undefined>(value: A): A | number =>
  typeof value === "string" || typeof value === "bigint" ? Number(value) : value;

const rowOf = (table: Table, row: PostgresResult["rows"][number]): Row =>
  Object.fromEntries(
    Object.entries(row).map(([name, given]) => {
      const value = table.columns[name]?.type === "integer" ? numberOf(given) : given;
      if (!isValue(value)) {
        throw new Failure("corrupt", `the column ${name} of ${table.name} holds a ${typeof value}`);
      }
      return [name, value];
    }),
  );

const numberIn = ({ rows }: Pick<PostgresResult, "rows">, column: string): number => {
  const value = numberOf(rows[0]?.[column]);
  return typeof value === "number" ? value : 0;
};

const readerOf = (on: Queries, { dialect }: Names, tableOf: (name: string) => Table): Reader => ({
  find: async (name, query) => {
    const table = tableOf(name);
    const { text, values } = Sql.find(dialect, table, query);
    const { rows } = await on.query(text, [...values]);
    return rows.map((row) => rowOf(table, row));
  },
  count: async (table, where) => {
    const { text, values } = Sql.count(dialect, table, where);
    return numberIn(await on.query(text, [...values]), "count");
  },
});

/** Whether it waited for a lock as long as it was told to (Postgres's `lock_not_available`). */
const isLocked = (error: unknown): boolean =>
  Predicate.hasProperty(error, "code") && error.code === "55P03";

const ignored = (): void => {};

// --- the pool --------------------------------------------------------------------------------------

interface PoolOptions {
  readonly connectionString: string;
  readonly connectionTimeoutMillis: number;
  readonly allowExitOnIdle: boolean;
  readonly application_name: string;
}
interface Unheard {
  on(event: "error", listener: (error: Error) => void): void;
}

/** `pg`, loaded when a store is first used: only a host that keeps one in Postgres installs it. */
const loadPool = async (connectionString: string): Promise<PostgresPool> => {
  let pg: unknown;
  try {
    pg = (await import("pg")).default;
  } catch (error) {
    throw new Failure("failed", "postgres() needs the package pg: install it beside this one", {
      cause: error,
    });
  }
  if (!Predicate.hasProperty(pg, "Pool") || typeof pg.Pool !== "function") {
    throw new Failure("failed", "the package pg has no Pool: postgres() needs pg 8 or later");
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `Pool` as pg 8 has it, checked by the tests.
  const { Pool } = pg as { readonly Pool: new (options: PoolOptions) => PostgresPool & Unheard };
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 10_000,
    // What idles in it does not keep the process from ending.
    allowExitOnIdle: true,
    application_name: "nest",
  });
  // One that idles and is cut off is replaced. Unheard, its error would end the process.
  pool.on("error", ignored);
  return pool;
};

/** The pool of an adapter: the host's, which stays open, or one of its own while it is used. */
const poolOf = (given: PostgresPool | string) => {
  let own: Promise<PostgresPool> | undefined;
  let users = 0;
  const get = async (): Promise<PostgresPool> => {
    if (typeof given !== "string") {
      return given;
    }
    const pool = (own ??= loadPool(given));
    try {
      return await pool;
    } catch (error) {
      own = undefined;
      throw error;
    }
  };
  return {
    get,
    /** For as long as a connection of the store is open. */
    use: async (): Promise<{ readonly pool: PostgresPool; readonly done: () => Promise<void> }> => {
      const pool = await get();
      users += 1;
      return {
        pool,
        done: async () => {
          users -= 1;
          if (users === 0 && own !== undefined) {
            own = undefined;
            await pool.end();
          }
        },
      };
    },
  };
};

// --- attachments ---------------------------------------------------------------------------------

const metaOf = Schema.decodeUnknownSync(Schema.fromJsonString(AttachmentMeta));

const makeAttachments = async (pool: PostgresPool, names: Names): Promise<void> => {
  const table = { name: ATTACHMENTS, columns: { id: { type: "text" } }, indexes: [] } as const;
  if ((await missingIn(pool, names, [table])).length > 0) {
    await makeAlone(pool, names, [attachmentsTable(names)]);
  }
};

/** The bytes messages carry, each in a row of its own. */
const attachmentsIn = (
  pool: () => Promise<PostgresPool>,
  names: Names,
  migrate: boolean,
): AttachmentStorage => {
  const table = names.dialect.table(ATTACHMENTS);
  let ready: Promise<void> | undefined;
  // It may be used with no store open, so its table is made here.
  const run = async (text: string, values: Array<unknown> = []) => {
    const on = await pool();
    if (migrate) {
      ready ??= makeAttachments(on, names);
      try {
        await ready;
      } catch (error) {
        ready = undefined;
        throw error;
      }
    }
    return on.query(text, values);
  };
  return {
    put: async ({ meta, bytes }) => {
      await run(
        `INSERT INTO ${table} ("id", "meta", "bytes") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "meta" = excluded."meta", "bytes" = excluded."bytes"`,
        [meta.id, JSON.stringify(meta), Buffer.from(bytes)],
      );
    },
    get: async (id) => {
      const { rows } = await run(`SELECT "meta", "bytes" FROM ${table} WHERE "id" = $1`, [id]);
      const [row] = rows;
      if (row === undefined) {
        return undefined;
      }
      const { bytes } = row;
      if (!Predicate.isUint8Array(bytes)) {
        throw new Failure("corrupt", `the attachment ${id} has no bytes`);
      }
      return { meta: metaOf(row["meta"]), bytes: Uint8Array.from(bytes) };
    },
    meta: async (id) => {
      const { rows } = await run(`SELECT "meta" FROM ${table} WHERE "id" = $1`, [id]);
      return rows[0] === undefined ? undefined : metaOf(rows[0]["meta"]);
    },
    list: async () => {
      const { rows } = await run(`SELECT "meta" FROM ${table}`);
      return rows.map(({ meta }) => metaOf(meta));
    },
    remove: async (id) => {
      const { rows } = await run(`DELETE FROM ${table} WHERE "id" = $1 RETURNING "id"`, [id]);
      return rows.length > 0;
    },
  };
};

// --- transactions --------------------------------------------------------------------------------

/** SQL that takes the store's lock until the transaction ends. */
const lockOf = ({ store }: Names): string => `pg_advisory_xact_lock(hashtextextended(${store}, 0))`;

/** A client of the pool in a transaction, until it ends: what is broken does not go back. */
const beginOn = async (pool: PostgresPool) => {
  const client = await pool.connect();
  let broken = false;
  // A client that is cut off says so with an event, which unheard would end the process. What
  // was asked of it fails.
  const onError = () => {
    broken = true;
  };
  client.on("error", onError);
  let over = false;
  const release = () => {
    if (!over) {
      over = true;
      client.removeListener("error", onError);
      client.release(broken);
    }
  };
  const rollback = async () => {
    if (over) {
      return;
    }
    try {
      await client.query("ROLLBACK");
    } catch {
      // Closed instead, which rolls back what it began.
      broken = true;
    } finally {
      release();
    }
  };
  const commit = async () => {
    const { command } = await client.query("COMMIT");
    release();
    if (command !== "COMMIT") {
      throw new Failure("failed", "the transaction had failed, and was rolled back");
    }
  };
  return { client, commit, rollback };
};

/** Runs statements that make tables, one process at a time. */
const makeAlone = async (
  pool: PostgresPool,
  names: Names,
  statements: ReadonlyArray<string>,
): Promise<void> => {
  const { client, commit, rollback } = await beginOn(pool);
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
    await client.query(`SELECT ${lockOf(names)}`);
    for (const statement of statements) {
      await client.query(statement);
    }
    await commit();
  } catch (error) {
    await rollback();
    throw error;
  }
};

/** What `tables` need that the database does not have: the names of columns and indexes. */
const missingIn = async (
  on: Pick<PostgresPool, "query">,
  { dialect, indexPath }: Names,
  tables: ReadonlyArray<Pick<Table, "columns" | "indexes" | "name">>,
): Promise<ReadonlyArray<string>> => {
  const { rows } = await on.query(
    `SELECT t.name || '.' || a.attname AS "there"
     FROM unnest($1::text[], $2::text[]) AS t(name, path)
     JOIN pg_attribute a ON a.attrelid = to_regclass(t.path) AND a.attnum > 0 AND NOT a.attisdropped
     UNION ALL
     SELECT i.name FROM unnest($3::text[], $4::text[]) AS i(name, path) WHERE to_regclass(i.path) IS NOT NULL`,
    [
      tables.map(({ name }) => name),
      tables.map(({ name }) => dialect.table(name)),
      tables.flatMap(({ indexes }) => indexes.map(({ name }) => name)),
      tables.flatMap(({ indexes }) => indexes.map(({ name }) => indexPath(name))),
    ],
  );
  const there = new Set(rows.map((row) => row["there"]));
  return tables
    .flatMap(({ name, columns, indexes }) => [
      ...Object.keys(columns).map((column) => `${name}.${column}`),
      ...indexes.map((index) => index.name),
    ])
    .filter((each) => !there.has(each));
};

// --- telling other processes ---------------------------------------------------------------------

/**
 * Calls `wake` as other connections of the store commit. The channel is asked of the database, as the
 * schema may be the one of its `search_path`.
 */
const listen = (
  pool: PostgresPool,
  channel: string,
  self: string,
  wake: () => void,
): (() => void) => {
  let stopped = false;
  let again: NodeJS.Timeout | undefined;
  let release: (() => void) | undefined;
  const later = () => {
    if (!stopped) {
      again = setTimeout(start, RELISTEN);
      again.unref();
    }
  };
  const start = () => {
    void (async () => {
      let client: PostgresClient;
      try {
        client = await pool.connect();
      } catch {
        later();
        return;
      }
      let gone = false;
      // It is closed rather than given back: whoever had it next would hear the channel too.
      const drop = () => {
        if (!gone) {
          gone = true;
          release = undefined;
          client.release(true);
        }
      };
      release = drop;
      client.on("error", () => {
        drop();
        later();
      });
      client.on("notification", ({ payload }) => {
        if (!gone && payload !== self) {
          wake();
        }
      });
      try {
        await client.query(`LISTEN ${Sql.quoted(channel)}`);
        // What was committed while nobody listened.
        wake();
      } catch {
        drop();
        later();
        return;
      }
      if (stopped) {
        drop();
      }
    })();
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(again);
    release?.();
  };
};

// --- opening -------------------------------------------------------------------------------------

const open = async (
  pools: ReturnType<typeof poolOf>,
  names: Names,
  migrate: boolean,
  pollMillis: number,
): Promise<StorageConnection> => {
  const { pool, done } = await pools.use();
  /** This connection's name, by which it knows its own commits. */
  const self = randomUUID();
  let tables: ReadonlyMap<string, Table> = new Map();
  const tableOf = (name: string): Table => {
    const table = tables.get(name);
    if (table === undefined) {
      throw new Error(`There is no table ${name}.`);
    }
    return table;
  };
  let channel = "";
  /** How far the database's clock is ahead of this process's: asked with each transaction. */
  let ahead = 0;
  const NOW = `(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "now"`;

  const begin = async (): Promise<StorageTx | undefined> => {
    const { client, commit, rollback } = await beginOn(pool);
    try {
      await client.query(
        `BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SET LOCAL lock_timeout = ${LOCK_WAIT}; SET LOCAL idle_in_transaction_session_timeout = ${IDLE_IN_TRANSACTION}`,
      );
      ahead = numberIn(await client.query(`SELECT ${lockOf(names)}, ${NOW}`), "now") - Date.now();
    } catch (error) {
      await rollback();
      if (isLocked(error)) {
        return undefined;
      }
      throw error;
    }
    let wrote = false;
    const write = async ({ text, values }: Sql.Statement) => {
      wrote = true;
      await client.query(text, [...values]);
    };
    return {
      ...readerOf(client, names, tableOf),
      put: async (name, row) => write(Sql.put(names.dialect, tableOf(name), row)),
      delete: async (name, where) => write(Sql.remove(names.dialect, name, where)),
      commit: async () => {
        if (wrote) {
          await client.query("SELECT pg_notify($1, $2)", [channel, self]);
        }
        await commit();
      },
      rollback,
    };
  };

  return {
    ...readerOf(pool, names, tableOf),
    prepare: async (all) => {
      const { rows } = await pool.query(
        `SELECT current_setting('server_encoding') AS "encoding", 'nest_' || md5(${names.store}) AS "channel", ${NOW}`,
      );
      const [found] = rows;
      if (String(found?.["encoding"]).toLowerCase() !== "utf8") {
        throw new Failure(
          "failed",
          `the database's encoding is ${String(found?.["encoding"])}: a store needs one of UTF8`,
        );
      }
      if (typeof found?.["channel"] !== "string") {
        throw new Failure(
          "failed",
          "the connection has no schema to make tables in: name one, as in postgres(url, { schema })",
        );
      }
      channel = found["channel"];
      ahead = numberIn({ rows }, "now") - Date.now();
      // Looked at first: a statement that changes a table waits for every reader of it, and has every
      // later one wait, though there is nothing to change.
      const missing = await missingIn(pool, names, all);
      if (missing.length > 0 && !migrate) {
        throw new Failure(
          "version",
          `the database lacks ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}: run what schemaSql() of nest/storage/postgres gives`,
        );
      }
      if (missing.length > 0) {
        await makeAlone(
          pool,
          names,
          all.flatMap((table) => statementsOf(names, table)),
        );
      }
      tables = new Map(all.map((table) => [table.name, table]));
    },
    begin,
    watch: (wake) => {
      const stop = listen(pool, channel, self, wake);
      const timer = setInterval(wake, pollMillis);
      timer.unref();
      return () => {
        clearInterval(timer);
        stop();
      };
    },
    now: () => Date.now() + ahead,
    close: done,
  };
};

const millisOf = (given: Duration.Input): number =>
  Duration.toMillis(Duration.fromInputUnsafe(given));

/**
 * The store in a Postgres database: `createNest({ storage: postgres(process.env.DATABASE_URL) })`. It
 * takes a connection string, for which `pg` is loaded, or a pool of your own, which stays open when
 * Nest closes and needs room for 3 clients at least. Nothing connects until a Nest starts. It needs
 * Postgres 11 or later.
 */
export const postgres = (
  connection: PostgresPool | string,
  { attachments, busyTimeout, migrate = true, pollInterval, ...schema }: Options = {},
): StorageAdapter => {
  const names = namesOf(schema);
  const pools = poolOf(connection);
  const pollMillis = millisOf(pollInterval ?? DEFAULT_POLL);
  return {
    contract: 1,
    name: "postgres",
    busyTimeout: millisOf(busyTimeout ?? DEFAULT_BUSY),
    attachments: attachments ?? attachmentsIn(pools.get, names, migrate),
    connect: async () => open(pools, names, migrate, pollMillis),
  };
};

/** The `Store` service in a Postgres database, for an Effect program that builds its own layers. */
export const layer = (
  connection: PostgresPool | string,
  options: Options = {},
): Layer.Layer<Store.Store, Store.StoreError> => Store.layer(postgres(connection, options));
