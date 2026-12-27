// `nest/storage/sqlite`: the store in a SQLite file, on Node's own `node:sqlite`. Several processes
// may open one file: one worker and the clients that write commands for it. Each process holds two
// connections: one that writes, in `BEGIN IMMEDIATE` transactions taken one at a time, and one
// that reads what is committed (WAL lets it read while another connection writes).
//
// `node:sqlite` is synchronous, so a statement runs on the event loop. Three things keep that
// short: a transaction does nothing but its own reads and writes; a feed reads its events in pages;
// and a transaction never waits inside SQLite for another process's write lock. It asks for the
// lock without waiting (`busy_timeout` 0 for the `BEGIN`), and when the lock is held it sleeps a
// few milliseconds on the event loop and asks again, for up to the busy timeout (5 seconds).
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import * as Duration from "effect/Duration";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as Attachments from "../Attachments.ts";
import { Failure } from "../Rows.ts";
import type {
  Query,
  Reader,
  Row,
  StorageAdapter,
  StorageConnection,
  StorageTx,
  Table,
} from "../StorageAdapter.ts";
import * as Store from "../Store.ts";
import * as ModelFirst from "./modelFirst.ts";
import * as Sql from "./sql.ts";

export type { StorageAdapter } from "../StorageAdapter.ts";

export interface Options {
  /** How often it looks for what another process wrote. 200 ms by default. */
  readonly pollInterval?: Duration.Input;
  /** How long a transaction waits for another process's write lock. 5 seconds by default. */
  readonly busyTimeout?: Duration.Input;
}

const DEFAULT_POLL = 200;
const DEFAULT_BUSY = 5000;

/** What brought files of before to the tables of `Tables.ts`: each ran on somebody's file. */
const MIGRATIONS: ReadonlyArray<string | ((rows: ModelFirst.Rows) => void)> = [
  `
  CREATE TABLE events (
    gseq INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_kind TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    at TEXT NOT NULL,
    project TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    payload TEXT NOT NULL,
    UNIQUE (stream_kind, stream_id, seq)
  );
  CREATE INDEX events_project ON events (project, gseq);
  CREATE INDEX events_thread ON events (thread_id, gseq);
  CREATE INDEX events_run ON events (run_id, gseq) WHERE run_id IS NOT NULL;

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    agent TEXT NOT NULL,
    key TEXT,
    archived INTEGER NOT NULL,
    deleted_at TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE UNIQUE INDEX threads_key ON threads (project, agent, key)
    WHERE key IS NOT NULL AND deleted_at IS NULL;
  CREATE INDEX threads_updated ON threads (updated_at);

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id) DEFERRABLE INITIALLY DEFERRED,
    project TEXT NOT NULL,
    agent TEXT NOT NULL,
    state TEXT NOT NULL,
    parent_run TEXT,
    root_run TEXT NOT NULL,
    depth INTEGER NOT NULL,
    idempotency_key TEXT,
    supersede_key TEXT,
    gseq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT,
    doc TEXT NOT NULL
  );
  CREATE INDEX runs_thread ON runs (thread_id, gseq);
  CREATE INDEX runs_parent ON runs (parent_run) WHERE parent_run IS NOT NULL;
  CREATE INDEX runs_root ON runs (root_run);
  CREATE INDEX runs_state ON runs (state);

  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
    thread_id TEXT NOT NULL,
    project TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX requests_run ON requests (run_id, status);
  CREATE INDEX requests_thread ON requests (thread_id, status);

  CREATE TABLE run_leases (
    run_id TEXT PRIMARY KEY REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX run_leases_owner ON run_leases (owner);

  CREATE TABLE run_waits (
    run_id TEXT PRIMARY KEY REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
    wait_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    fail_fast INTEGER NOT NULL,
    timeout_at INTEGER,
    doc TEXT NOT NULL
  );
  CREATE TABLE run_wait_targets (
    target_run TEXT NOT NULL,
    waiter_run TEXT NOT NULL REFERENCES run_waits (run_id) ON DELETE CASCADE,
    PRIMARY KEY (target_run, waiter_run)
  );
  CREATE INDEX run_wait_targets_waiter ON run_wait_targets (waiter_run);

  CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    dedupe_key TEXT UNIQUE,
    run_at INTEGER NOT NULL,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    attempts INTEGER NOT NULL,
    last_error TEXT,
    doc TEXT NOT NULL
  );
  CREATE INDEX outbox_due ON outbox (run_at);

  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    agent TEXT NOT NULL,
    thread_id TEXT,
    enabled INTEGER NOT NULL,
    next_run_at INTEGER,
    owner_run TEXT,
    created_at TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX schedules_due ON schedules (enabled, next_run_at);

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    project TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX workspaces_thread ON workspaces (thread_id);

  CREATE TABLE model_cooldowns (
    model TEXT PRIMARY KEY,
    until INTEGER NOT NULL,
    reason TEXT
  );

  CREATE TABLE workers (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    since TEXT NOT NULL
  );
  `,
  // 2: steers, as operations of their own.
  `
  CREATE TABLE steers (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
    thread_id TEXT NOT NULL,
    project TEXT NOT NULL,
    status TEXT NOT NULL,
    idempotency_key TEXT,
    gseq INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE UNIQUE INDEX steers_key ON steers (run_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  CREATE INDEX steers_run ON steers (run_id, gseq);
  CREATE INDEX steers_thread ON steers (thread_id, gseq);
  CREATE INDEX steers_status ON steers (status, gseq);
  `,
  // 3: what came of each time a schedule was due. A schedule's own new fields are in its `doc`; the
  // version keeps out an older worker, which would read past them and fire it as something else.
  `
  CREATE TABLE schedule_executions (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    state TEXT NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX schedule_executions_schedule ON schedule_executions (schedule_id, state);
  CREATE INDEX schedule_executions_state ON schedule_executions (state);
  `,
  // 4: the model saved as the default.
  `
  CREATE TABLE default_model (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    doc TEXT NOT NULL
  );
  `,
  // 5: runs in dispatch order, since a time and by idempotency key, each found without reading
  // every run.
  `
  CREATE INDEX runs_gseq ON runs (gseq);
  CREATE INDEX runs_created ON runs (created_at, gseq);
  CREATE INDEX runs_key ON runs (idempotency_key, gseq) WHERE idempotency_key IS NOT NULL;
  `,
  // 6: what people set, by key. The one saved default model becomes the list of models of that name
  // (`Lineups.ts`); and which of a plan's windows a cooldown is for.
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    doc TEXT NOT NULL
  );
  INSERT INTO settings (key, doc)
    SELECT 'models/default', CASE
      WHEN json_type(doc, '$.options') IS NULL
        THEN json_object('models', json_array(json_extract(doc, '$.model')))
      ELSE json_object(
        'models', json_array(json_extract(doc, '$.model')),
        'options', json_extract(doc, '$.options')
      )
    END FROM default_model;
  DROP TABLE default_model;
  ALTER TABLE model_cooldowns ADD COLUMN window TEXT;
  `,
  // 7: who is told once something is over, and what the host said happened outside Nest. A
  // signal's number is never used again, though the signal goes.
  `
  CREATE TABLE follows (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    ended_at TEXT,
    doc TEXT NOT NULL
  );
  CREATE INDEX follows_state ON follows (state);
  CREATE INDEX follows_ended ON follows (ended_at) WHERE ended_at IS NOT NULL;
  CREATE TABLE signals (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    project TEXT NOT NULL,
    name TEXT NOT NULL,
    payload TEXT,
    at TEXT NOT NULL,
    UNIQUE (project, id)
  );
  CREATE INDEX signals_name ON signals (project, name, seq);
  CREATE INDEX signals_at ON signals (at);
  `,
  // 8: models as selections, presets and jobs in the place of agents, and keys of the project.
  ModelFirst.migrate,
  // 9: the tables as every adapter has them (`Tables.ts`). `place` keeps the order rows were made
  // in, which was their `rowid`; the number of the last signal was in `sqlite_sequence`.
  `
  ALTER TABLE requests ADD COLUMN place INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE outbox ADD COLUMN place INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE schedules ADD COLUMN place INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE schedule_executions ADD COLUMN place INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE follows ADD COLUMN place INTEGER NOT NULL DEFAULT 0;
  UPDATE requests SET place = rowid;
  UPDATE outbox SET place = rowid;
  UPDATE schedules SET place = rowid;
  UPDATE schedule_executions SET place = rowid;
  UPDATE follows SET place = rowid;
  UPDATE outbox SET lease_expires_at = 0 WHERE lease_expires_at IS NULL;
  CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT INTO counters (name, value)
    SELECT 'place', COALESCE(MAX(place), 0) FROM (
      SELECT place FROM requests UNION ALL SELECT place FROM outbox UNION ALL
      SELECT place FROM schedules UNION ALL SELECT place FROM schedule_executions UNION ALL
      SELECT place FROM follows
    );
  INSERT INTO counters (name, value)
    SELECT 'signals', COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = 'signals';
  INSERT INTO counters (name, value) VALUES ('version', 1);
  `,
];

/**
 * The version of a file's own schema, the last there is: from here on the tables of `Tables.ts` are
 * made as they are missing (`prepare`), and rows change by `Migrations.ts`, as in any database.
 */
export const SCHEMA_VERSION = MIGRATIONS.length;

// --- loading node:sqlite -----------------------------------------------------------------------

/**
 * `node:sqlite`, loaded when a store is opened rather than when this module is. Node 22 and 24
 * print an ExperimentalWarning the first time it loads; that one warning is left out, since the
 * module is what this backend is built on and the warning would be printed by every command.
 */
const loadSqlite = (): typeof NodeSqlite => {
  const emit = process.emitWarning.bind(process);
  process.emitWarning = (warning: string | Error, ...rest: Array<unknown>): void => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (!/SQLite is an experimental feature/.test(text)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- passed on as Node gave them.
      emit(...([warning, ...rest] as Parameters<typeof emit>));
    }
  };
  try {
    return process.getBuiltinModule("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
};

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** Whether SQLite refused because another connection holds the lock. */
const isBusy = (error: unknown) =>
  Predicate.hasProperty(error, "errcode") &&
  typeof error.errcode === "number" &&
  ((error.errcode & 0xff) === SQLITE_BUSY || (error.errcode & 0xff) === SQLITE_LOCKED);

// --- a connection ------------------------------------------------------------------------------

type SqliteRow = ReturnType<StatementSync["all"]>[number];

/** One of a file's two connections, with its statements prepared once. */
interface Connection {
  readonly db: DatabaseSync;
  readonly all: (sql: string, ...values: Array<SQLInputValue>) => ReadonlyArray<SqliteRow>;
  readonly get: (sql: string, ...values: Array<SQLInputValue>) => SqliteRow | undefined;
  readonly run: (sql: string, ...values: Array<SQLInputValue>) => void;
}

const connect = (sqlite: typeof NodeSqlite, filename: string, busyMillis: number): Connection => {
  const db = new sqlite.DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout = ${busyMillis}`);
  // WAL is kept in the file: only the first open of a new file switches it, which takes the
  // file's lock (and may wait for it, synchronously, up to the busy timeout).
  const mode = db.prepare("PRAGMA journal_mode").get();
  if (!Predicate.hasProperty(mode, "journal_mode") || mode.journal_mode !== "wal") {
    db.exec("PRAGMA journal_mode = WAL");
  }
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  const statements = new Map<string, StatementSync>();
  const statement = (sql: string) => {
    let prepared = statements.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };
  return {
    db,
    all: (sql, ...values) => statement(sql).all(...values),
    get: (sql, ...values) => statement(sql).get(...values),
    run: (sql, ...values) => {
      statement(sql).run(...values);
    },
  };
};

const numberOf = (row: SqliteRow | undefined, column: string): number => {
  const value = row?.[column];
  return typeof value === "number" ? value : 0;
};

// --- statements --------------------------------------------------------------------------------

const isRange = (query: Query, column: string): boolean => {
  const { gt, gte, lt, lte } = query.where?.[column] ?? {};
  return [gt, gte, lt, lte].some((bound) => bound !== undefined);
};

const DIALECT: Sql.Dialect = {
  table: Sql.quoted,
  placeholder: () => "?",
  // SQLite, left to choose, walks every run in the order asked for and looks at its time, where an
  // index on the time has the few that match: the `+` keeps it from the order's index.
  ordered: (column, query) => {
    const columns = Object.keys(query.where ?? {});
    const byRange =
      !isRange(query, column) &&
      columns.some((each) => isRange(query, each)) &&
      columns.every((each) => query.where?.[each]?.eq === undefined);
    return `${byRange ? "+" : ""}${Sql.quoted(column)}`;
  },
};

/** A value SQLite gave as the store takes it: no table has a blob, nor an integer past a number. */
const rowsOf = (rows: ReadonlyArray<SqliteRow>): ReadonlyArray<Row> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as said above; the store decodes each row.
  rows as ReadonlyArray<Row>;

const readerOf = (c: Connection, tableOf: (name: string) => Table): Reader => ({
  find: (table, query) => {
    const { text, values } = Sql.find(DIALECT, tableOf(table), query);
    if (query.limit !== 1) {
      return rowsOf(c.all(text, ...values));
    }
    // Most reads are of one row, by its key: `get` costs less than half of `all`.
    const row = c.get(text, ...values);
    return row === undefined ? [] : rowsOf([row]);
  },
  count: (table, where) => {
    const { text, values } = Sql.count(DIALECT, table, where);
    return numberOf(c.get(text, ...values), "count");
  },
});

// --- opening -----------------------------------------------------------------------------------

/** Runs `BEGIN IMMEDIATE` without waiting: false when another connection has the write lock. */
const beginNow = (c: Connection): boolean => {
  try {
    c.run("BEGIN IMMEDIATE");
    return true;
  } catch (error) {
    if (isBusy(error)) {
      return false;
    }
    throw error;
  }
};

const TYPES = { text: "TEXT", integer: "INTEGER" } as const;

/** Makes what is missing of the tables: whole tables, columns and indexes. */
const makeMissing = (c: Connection, tables: ReadonlyArray<Table>): void => {
  for (const table of tables) {
    const name = Sql.quoted(table.name);
    const columns = Object.keys(table.columns);
    const column = (each: string) =>
      Sql.columnOf(table, each, TYPES[table.columns[each]?.type ?? "text"]);
    const there = new Set(
      c.all("SELECT name FROM pragma_table_info(?)", table.name).map((row) => row["name"]),
    );
    if (there.size === 0) {
      c.db.exec(`CREATE TABLE ${name} (${[...columns.map(column), Sql.keyOf(table)].join(", ")})`);
    } else {
      for (const each of columns.filter((one) => !there.has(one))) {
        c.db.exec(`ALTER TABLE ${name} ADD COLUMN ${column(each)}`);
      }
    }
    // An index of a file from before may have another name, or be of a UNIQUE.
    const indexed = new Set(
      c
        .all(
          `SELECT (SELECT group_concat(name, ',') FROM (SELECT name FROM pragma_index_info(l.name) ORDER BY seqno)) AS "columns"
           FROM pragma_index_list(?) AS l`,
          table.name,
        )
        .map((row) => row["columns"]),
    );
    for (const index of table.indexes.filter((each) => !indexed.has(each.columns.join(",")))) {
      c.db.exec(
        `CREATE INDEX IF NOT EXISTS ${Sql.quoted(index.name)} ON ${name} ${Sql.indexOn(index.columns)}`,
      );
    }
  }
};

/** Brings the file to this Nest's tables, in one transaction; refuses a later one. */
const migrate = async (
  c: Connection,
  filename: string,
  busyMillis: number,
  tables: ReadonlyArray<Table>,
): Promise<void> => {
  const start = Date.now();
  while (!beginNow(c)) {
    if (Date.now() - start >= busyMillis) {
      throw new Failure("busy", filename);
    }
    await sleep(10);
  }
  try {
    const version = numberOf(
      c.get("SELECT user_version AS value FROM pragma_user_version"),
      "value",
    );
    if (version > SCHEMA_VERSION) {
      throw new Failure(
        "version",
        `${filename} is at schema version ${version}; this Nest reads up to ${SCHEMA_VERSION}`,
      );
    }
    for (const migration of MIGRATIONS.slice(version)) {
      if (typeof migration === "string") {
        c.db.exec(migration);
      } else {
        migration(c);
      }
    }
    c.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    makeMissing(c, tables);
    c.db.exec("COMMIT");
  } catch (error) {
    if (c.db.isTransaction) {
      c.db.exec("ROLLBACK");
    }
    throw error;
  }
};

/** Opens the file's two connections: one that writes, and one that reads what is committed. */
const open = (filename: string, busyMillis: number, pollMillis: number): StorageConnection => {
  if (filename === IN_MEMORY) {
    throw new Failure(
      "invalid",
      'a SQLite store needs a file, not ":memory:", as its worker and clients each open it; ' +
        "for a store in memory, use memory() from nest/storage/memory",
    );
  }
  const path = resolve(filename);
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = loadSqlite();
  const writer = connect(sqlite, path, busyMillis);
  let reader: Connection;
  try {
    reader = connect(sqlite, path, busyMillis);
  } catch (error) {
    writer.db.close();
    throw error;
  }
  // A transaction asks for the write lock without waiting, and holds it from the start.
  writer.db.exec("PRAGMA busy_timeout = 0");

  let tables: ReadonlyMap<string, Table> = new Map();
  const tableOf = (name: string): Table => {
    const table = tables.get(name);
    if (table === undefined) {
      throw new Error(`There is no table ${name}.`);
    }
    return table;
  };
  const tx: StorageTx = {
    ...readerOf(writer, tableOf),
    put: (name, row) => {
      const { text, values } = Sql.put(DIALECT, tableOf(name), row);
      writer.run(text, ...values);
    },
    delete: (name, where) => {
      const { text, values } = Sql.remove(DIALECT, name, where);
      writer.run(text, ...values);
    },
    commit: () => writer.run("COMMIT"),
    rollback: () => {
      if (writer.db.isTransaction) {
        writer.db.exec("ROLLBACK");
      }
    },
  };

  /** Moves when any other connection commits, this process's writer included. */
  const changes = () =>
    numberOf(reader.get("SELECT data_version AS value FROM pragma_data_version"), "value");

  return {
    ...readerOf(reader, tableOf),
    prepare: async (all) => {
      await migrate(writer, path, busyMillis, all);
      tables = new Map(all.map((table) => [table.name, table]));
    },
    begin: () => (beginNow(writer) ? tx : undefined),
    watch: (wake) => {
      let seen = changes();
      const timer = setInterval(() => {
        let current: number | undefined;
        try {
          current = changes();
        } catch {
          // The store reads as it wakes, and tells its feeds what is wrong.
        }
        if (current !== seen) {
          seen = current ?? seen;
          wake();
        }
      }, pollMillis);
      timer.unref();
      return () => clearInterval(timer);
    },
    close: () => {
      reader.db.close();
      writer.db.close();
    },
  };
};

/** SQLite's own name for a database with no file, which a store cannot be. */
const IN_MEMORY = ":memory:";

/** Where what messages carry is kept: the directory `<file>-attachments`, beside the store's file. */
export const attachmentsDir = (filename: string): string => `${resolve(filename)}-attachments`;

const millisOf = (given: Duration.Input): number =>
  Duration.toMillis(Duration.fromInputUnsafe(given));

/**
 * The store in a SQLite file: `createNest({ storage: sqlite(".nest/nest.db") })`. The file and
 * its directory are made when Nest starts, and `nest.db-attachments` beside it with the first
 * attachment. Several processes may open it: one is the worker, the others its clients.
 * `:memory:` fails when Nest starts, having written nothing, as each of the store's connections
 * to it would be a database of its own: `memory()` from `nest/storage/memory` is the store in memory.
 */
export const sqlite = (filename: string, options: Options = {}): StorageAdapter => {
  const busyTimeout = millisOf(options.busyTimeout ?? DEFAULT_BUSY);
  const pollMillis = millisOf(options.pollInterval ?? DEFAULT_POLL);
  const base = {
    contract: 1,
    name: "sqlite",
    busyTimeout,
    connect: () => open(filename, busyTimeout, pollMillis),
  } as const;
  if (filename === IN_MEMORY) {
    return { ...base, attachments: "memory" };
  }
  const file = resolve(filename);
  const attachments = attachmentsDir(filename);
  return {
    ...base,
    attachments: Attachments.files(attachments),
    directory: dirname(file),
    // The database, its write-ahead log and shared memory, and the attachments beside them.
    paths: [file, `${file}-wal`, `${file}-shm`, attachments],
  };
};

/** The `Store` service in a SQLite file, for an Effect program that builds its own layers. */
export const layer = ({
  filename,
  ...options
}: Options & { readonly filename: string }): Layer.Layer<Store.Store, Store.StoreError> =>
  Store.layer(sqlite(filename, options));
