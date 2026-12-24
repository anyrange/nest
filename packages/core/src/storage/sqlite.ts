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
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Attachments from "../Attachments.ts";
import * as Events from "../Events.ts";
import * as Storage from "../Storage.ts";
import * as Store from "../Store.ts";

export interface Options extends Store.Options {
  /** The database file, from the working directory when relative. Made with its directory. */
  readonly filename: string;
}

/** The schema version this Nest writes; a store at a later one is refused. */
export const SCHEMA_VERSION = 7;

const MIGRATIONS: ReadonlyArray<string> = [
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
];

const BUSY_MILLIS = 5000;

// --- rows --------------------------------------------------------------------------------------

const LeaseRow = Schema.Struct({
  run_id: Schema.String,
  owner: Schema.String,
  expires_at: Schema.Number,
});
const CooldownRow = Schema.Struct({
  model: Schema.String,
  until: Schema.Number,
  reason: Schema.NullOr(Schema.String),
  window: Schema.NullOr(Schema.String),
});
const WorkerRow = Schema.Struct({
  owner: Schema.String,
  expires_at: Schema.Number,
  since: Schema.String,
});
const SignalRow = Schema.Struct({
  seq: Schema.Number,
  id: Schema.String,
  project: Schema.String,
  name: Schema.String,
  payload: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
  at: Schema.String,
});
const NumberRow = Schema.Struct({ value: Schema.NullOr(Schema.Number) });

const readLease = Store.rowDecoder(LeaseRow, "run lease");
const readCooldown = Store.rowDecoder(CooldownRow, "cooldown");
const readSignal = Store.rowDecoder(SignalRow, "signal");
const readWorker = Store.rowDecoder(WorkerRow, "worker lease");
const readNumber = Store.rowDecoder(NumberRow, "number");

/** The JSON of the rows a reader keeps decoded, in characters, in each half of its cache. */
const KEPT = 4_000_000;

/**
 * Rows of a table that keeps each row's JSON in `doc`, decoded with the row's schema: once for
 * each text, as most rows read are ones read before and decoding costs far more than reading. The
 * text is the key, so a row that changed, here or in another process, is decoded anew. What is
 * given is shared: nobody changes a row in place. The cache is in two halves, the older of which
 * goes when the newer is full; a row found in the older moves to the newer.
 */
const docReader = <A>(schema: Schema.Codec<{ readonly doc: A }, unknown>, what: string) => {
  const decode = Store.rowDecoder(schema, what);
  let recent = new Map<string, A>();
  let older = new Map<string, A>();
  let size = 0;
  const keep = (text: string, value: A) => {
    size += text.length;
    if (size > KEPT) {
      older = recent;
      recent = new Map();
      size = text.length;
    }
    recent.set(text, value);
  };
  const read = (row: Row): A => {
    const { doc } = row;
    if (typeof doc !== "string") {
      return decode(row).doc;
    }
    const found = recent.get(doc);
    if (found !== undefined) {
      return found;
    }
    const value = older.get(doc) ?? decode(row).doc;
    keep(doc, value);
    return value;
  };
  return {
    one: (row: Row | undefined): A | undefined => (row === undefined ? undefined : read(row)),
    all: (rows: ReadonlyArray<Row>): Array<A> => rows.map(read),
    /** The JSON of a row written now, which is likely to be read next. */
    write: (value: A): string => {
      const text = json(value);
      keep(text, value);
      return text;
    },
  };
};

const threadDocs = docReader(Schema.Struct({ doc: Schema.fromJsonString(Store.Thread) }), "thread");
const runDocs = docReader(Schema.Struct({ doc: Schema.fromJsonString(Store.Run) }), "run");
const requestDocs = docReader(
  Schema.Struct({ doc: Schema.fromJsonString(Store.Request) }),
  "request",
);
const steerDocs = docReader(Schema.Struct({ doc: Schema.fromJsonString(Store.Steer) }), "steer");
const waitDocs = docReader(Schema.Struct({ doc: Schema.fromJsonString(Store.RunWait) }), "wait");
const outboxDocs = docReader(
  Schema.Struct({ doc: Schema.fromJsonString(Store.OutboxItem) }),
  "outbox row",
);
const scheduleDocs = docReader(
  Schema.Struct({ doc: Schema.fromJsonString(Store.Schedule) }),
  "schedule",
);
const executionDocs = docReader(
  Schema.Struct({ doc: Schema.fromJsonString(Store.ScheduleExecution) }),
  "schedule execution",
);
const followDocs = docReader(Schema.Struct({ doc: Schema.fromJsonString(Store.Follow) }), "follow");
const workspaceDocs = docReader(
  Schema.Struct({ doc: Schema.fromJsonString(Store.WorkspaceRecord) }),
  "workspace",
);

const SettingRow = Schema.Struct({
  key: Schema.String,
  doc: Schema.fromJsonString(Schema.Unknown),
});
const readSetting = Store.rowDecoder(SettingRow, "setting");
const settingOf = (row: Row): Store.Setting => {
  const { key, doc } = readSetting(row);
  return { key, value: doc };
};

const json = (value: unknown): string => JSON.stringify(value) ?? "null";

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

// --- the driver --------------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

interface Connection {
  readonly db: DatabaseSync;
  readonly all: (sql: string, ...values: Array<SQLInputValue>) => ReadonlyArray<Row>;
  readonly get: (sql: string, ...values: Array<SQLInputValue>) => Row | undefined;
  readonly run: (sql: string, ...values: Array<SQLInputValue>) => number;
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
    run: (sql, ...values) => Number(statement(sql).run(...values).lastInsertRowid),
  };
};

/** `IN (?, ?, ...)` for a list. */
const placeholders = (values: ReadonlyArray<unknown>) => values.map(() => "?").join(", ");

/** A `WHERE` from the clauses that apply, and their values. */
const where = (
  clauses: ReadonlyArray<readonly [string, ReadonlyArray<SQLInputValue>] | undefined>,
) => {
  const given = clauses.filter((clause) => clause !== undefined);
  return {
    sql: given.length === 0 ? "" : `WHERE ${given.map(([sql]) => sql).join(" AND ")}`,
    values: given.flatMap(([, values]) => values),
  };
};

const eq = (column: string, value: string | number | undefined) =>
  value === undefined ? undefined : ([`${column} = ?`, [value]] as const);

const runWhere = (filter: Store.RunFilter) =>
  where([
    eq("project", filter.project),
    eq("agent", filter.agent),
    eq("thread_id", filter.thread),
    eq("parent_run", filter.parentRun),
    eq("root_run", filter.rootRun),
    eq("idempotency_key", filter.idempotencyKey),
    eq("supersede_key", filter.supersede),
    // The first such run bounds the walk in dispatch order: SQLite, left to choose, reads every
    // run in that order and looks at its time (the `+` keeps it from doing so for the
    // minimum too). A clock set back leaves earlier ones past it.
    filter.since === undefined
      ? undefined
      : [
          "gseq >= (SELECT MIN(+gseq) FROM runs WHERE created_at >= ?) AND created_at >= ?",
          [filter.since, filter.since],
        ],
    filter.states === undefined
      ? undefined
      : [`state IN (${placeholders(filter.states)})`, filter.states],
  ]);

const SETTLED = "('succeeded', 'failed', 'cancelled', 'interrupted')";

const opsOf = (c: Connection): Store.Ops => ({
  lastSeq: (stream) =>
    readNumber(
      c.get(
        "SELECT MAX(seq) AS value FROM events WHERE stream_kind = ? AND stream_id = ?",
        stream.kind,
        stream.id,
      ),
    ).value ?? -1,
  insertEvent: (event) =>
    c.run(
      `INSERT INTO events (stream_kind, stream_id, seq, type, at, project, thread_id, run_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.stream.kind,
      event.stream.id,
      event.seq,
      event.event.type,
      event.at,
      event.project,
      event.thread,
      event.run ?? null,
      json(event.event),
    ),
  events: (query) => {
    const filter = where([
      ["gseq > ?", [query.after]],
      eq("project", query.project),
      eq("thread_id", query.thread),
      eq("run_id", query.run),
      query.types === undefined
        ? undefined
        : [`type IN (${placeholders(query.types)})`, query.types],
    ]);
    return c
      .all(
        `SELECT * FROM events ${filter.sql} ORDER BY gseq LIMIT ?`,
        ...filter.values,
        query.limit,
      )
      .map(eventOf);
  },
  streamEvents: (stream, after, limit) =>
    c
      .all(
        "SELECT * FROM events WHERE stream_kind = ? AND stream_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        stream.kind,
        stream.id,
        after,
        limit ?? -1,
      )
      .map(eventOf),
  head: () => readNumber(c.get("SELECT MAX(gseq) AS value FROM events")).value ?? 0,

  thread: (id) => threadDocs.one(c.get("SELECT doc FROM threads WHERE id = ?", id)),
  threadByKey: (project, agent, key) =>
    threadDocs.one(
      c.get(
        "SELECT doc FROM threads WHERE project = ? AND agent = ? AND key = ? AND deleted_at IS NULL",
        project,
        agent,
        key,
      ),
    ),
  threads: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("agent", filter.agent),
      filter.archived === undefined ? undefined : ["archived = ?", [filter.archived ? 1 : 0]],
      filter.deleted === true ? undefined : ["deleted_at IS NULL", []],
    ]);
    return threadDocs.all(
      c.all(
        `SELECT doc FROM threads ${clauses.sql} ORDER BY updated_at DESC, id LIMIT ?`,
        ...clauses.values,
        filter.limit ?? -1,
      ),
    );
  },
  putThread: (thread) => {
    c.run(
      `INSERT INTO threads (id, project, agent, key, archived, deleted_at, status, created_at, updated_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET project = excluded.project, agent = excluded.agent,
         key = excluded.key, archived = excluded.archived, deleted_at = excluded.deleted_at,
         status = excluded.status, created_at = excluded.created_at,
         updated_at = excluded.updated_at, doc = excluded.doc`,
      thread.id,
      thread.project,
      thread.agent,
      thread.key ?? null,
      thread.archived ? 1 : 0,
      thread.deletedAt ?? null,
      thread.status,
      thread.createdAt,
      thread.updatedAt,
      threadDocs.write(thread),
    );
  },
  run: (id) => runDocs.one(c.get("SELECT doc FROM runs WHERE id = ?", id)),
  runs: (filter) => {
    const clauses = runWhere(filter);
    return runDocs.all(
      c.all(
        `SELECT doc FROM runs ${clauses.sql} ORDER BY gseq ${filter.order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
        ...clauses.values,
        filter.limit ?? -1,
      ),
    );
  },
  countRuns: (filter) => {
    const clauses = runWhere(filter);
    return (
      readNumber(c.get(`SELECT COUNT(*) AS value FROM runs ${clauses.sql}`, ...clauses.values))
        .value ?? 0
    );
  },
  activeRun: (thread) =>
    runDocs.one(
      c.get(
        `SELECT doc FROM runs WHERE thread_id = ? AND state NOT IN ${SETTLED} ORDER BY gseq LIMIT 1`,
        thread,
      ),
    ),
  putRun: (run) => {
    c.run(
      `INSERT INTO runs (id, thread_id, project, agent, state, parent_run, root_run, depth,
         idempotency_key, supersede_key, gseq, created_at, updated_at, ended_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id, project = excluded.project,
         agent = excluded.agent, state = excluded.state, parent_run = excluded.parent_run,
         root_run = excluded.root_run, depth = excluded.depth,
         idempotency_key = excluded.idempotency_key, supersede_key = excluded.supersede_key,
         gseq = excluded.gseq, created_at = excluded.created_at, updated_at = excluded.updated_at,
         ended_at = excluded.ended_at, doc = excluded.doc`,
      run.id,
      run.thread,
      run.project,
      run.agent,
      run.state,
      run.parentRun ?? null,
      run.rootRun,
      run.depth,
      run.idempotencyKey ?? null,
      run.supersede ?? null,
      run.gseq,
      run.createdAt,
      run.updatedAt,
      run.endedAt ?? null,
      runDocs.write(run),
    );
  },
  request: (id) => requestDocs.one(c.get("SELECT doc FROM requests WHERE id = ?", id)),
  requests: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("thread_id", filter.thread),
      eq("run_id", filter.run),
      eq("status", filter.status),
    ]);
    return requestDocs.all(
      c.all(
        `SELECT doc FROM requests ${clauses.sql} ORDER BY created_at, rowid`,
        ...clauses.values,
      ),
    );
  },
  putRequest: (request) => {
    c.run(
      `INSERT INTO requests (id, run_id, thread_id, project, kind, status, created_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET run_id = excluded.run_id, thread_id = excluded.thread_id,
         project = excluded.project, kind = excluded.kind, status = excluded.status,
         created_at = excluded.created_at, doc = excluded.doc`,
      request.id,
      request.run,
      request.thread,
      request.project,
      request.kind,
      request.status,
      request.createdAt,
      requestDocs.write(request),
    );
  },
  steer: (id) => steerDocs.one(c.get("SELECT doc FROM steers WHERE id = ?", id)),
  steerByKey: (run, key) =>
    steerDocs.one(
      c.get("SELECT doc FROM steers WHERE run_id = ? AND idempotency_key = ?", run, key),
    ),
  steers: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("thread_id", filter.thread),
      eq("run_id", filter.run),
      filter.statuses === undefined
        ? undefined
        : [`status IN (${placeholders(filter.statuses)})`, filter.statuses],
    ]);
    return steerDocs.all(
      c.all(`SELECT doc FROM steers ${clauses.sql} ORDER BY gseq`, ...clauses.values),
    );
  },
  putSteer: (steer) => {
    c.run(
      `INSERT INTO steers (id, run_id, thread_id, project, status, idempotency_key, gseq, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET run_id = excluded.run_id, thread_id = excluded.thread_id,
         project = excluded.project, status = excluded.status,
         idempotency_key = excluded.idempotency_key, gseq = excluded.gseq, doc = excluded.doc`,
      steer.id,
      steer.run,
      steer.thread,
      steer.project,
      steer.status,
      steer.idempotencyKey ?? null,
      steer.gseq,
      steerDocs.write(steer),
    );
  },
  clearProjections: () => {
    c.db.exec("DELETE FROM steers; DELETE FROM requests; DELETE FROM runs; DELETE FROM threads;");
  },

  runLease: (run) => {
    const row = c.get("SELECT * FROM run_leases WHERE run_id = ?", run);
    return row === undefined ? undefined : leaseOf(row);
  },
  runLeases: (filter) => {
    const clauses = where([
      eq("owner", filter.owner),
      filter.expiredBy === undefined ? undefined : ["expires_at <= ?", [filter.expiredBy]],
    ]);
    return c
      .all(`SELECT * FROM run_leases ${clauses.sql} ORDER BY run_id`, ...clauses.values)
      .map(leaseOf);
  },
  putRunLease: (lease) => {
    c.run(
      `INSERT INTO run_leases (run_id, owner, expires_at) VALUES (?, ?, ?)
       ON CONFLICT (run_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at`,
      lease.run,
      lease.owner,
      lease.expiresAt,
    );
  },
  deleteRunLease: (run) => {
    c.run("DELETE FROM run_leases WHERE run_id = ?", run);
  },

  wait: (run) => waitDocs.one(c.get("SELECT doc FROM run_waits WHERE run_id = ?", run)),
  waiters: (target) =>
    waitDocs.all(
      c.all(
        `SELECT w.doc FROM run_wait_targets t JOIN run_waits w ON w.run_id = t.waiter_run
         WHERE t.target_run = ? ORDER BY w.run_id`,
        target,
      ),
    ),
  putWait: (wait) => {
    c.run(
      `INSERT INTO run_waits (run_id, wait_id, mode, fail_fast, timeout_at, doc)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id) DO UPDATE SET wait_id = excluded.wait_id, mode = excluded.mode,
         fail_fast = excluded.fail_fast, timeout_at = excluded.timeout_at, doc = excluded.doc`,
      wait.run,
      wait.wait,
      wait.mode,
      wait.failFast ? 1 : 0,
      wait.timeoutAt ?? null,
      json(wait),
    );
    c.run("DELETE FROM run_wait_targets WHERE waiter_run = ?", wait.run);
    for (const target of new Set(wait.targets)) {
      c.run(
        "INSERT INTO run_wait_targets (target_run, waiter_run) VALUES (?, ?)",
        target,
        wait.run,
      );
    }
  },
  deleteWait: (run) => {
    c.run("DELETE FROM run_waits WHERE run_id = ?", run);
  },

  outboxItem: (id) => outboxDocs.one(c.get("SELECT doc FROM outbox WHERE id = ?", id)),
  outboxByKey: (key) => outboxDocs.one(c.get("SELECT doc FROM outbox WHERE dedupe_key = ?", key)),
  outbox: (filter) => {
    const clauses = where([eq("kind", filter.kind)]);
    return outboxDocs.all(
      c.all(`SELECT doc FROM outbox ${clauses.sql} ORDER BY run_at, rowid`, ...clauses.values),
    );
  },
  dueOutbox: (now, limit, kinds) => {
    const clauses = where([
      ["run_at <= ?", [now]],
      ["(lease_expires_at IS NULL OR lease_expires_at <= ?)", [now]],
      kinds === undefined ? undefined : [`kind IN (${placeholders(kinds)})`, kinds],
    ]);
    return outboxDocs.all(
      c.all(
        `SELECT doc FROM outbox ${clauses.sql} ORDER BY run_at, rowid LIMIT ?`,
        ...clauses.values,
        limit,
      ),
    );
  },
  nextOutbox: () =>
    readNumber(
      c.get("SELECT MIN(MAX(run_at, COALESCE(lease_expires_at, run_at))) AS value FROM outbox"),
    ).value ?? undefined,
  putOutbox: (item) => {
    c.run(
      `INSERT INTO outbox (id, kind, dedupe_key, run_at, lease_owner, lease_expires_at, attempts, last_error, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, dedupe_key = excluded.dedupe_key,
         run_at = excluded.run_at, lease_owner = excluded.lease_owner,
         lease_expires_at = excluded.lease_expires_at, attempts = excluded.attempts,
         last_error = excluded.last_error, doc = excluded.doc`,
      item.id,
      item.kind,
      item.dedupeKey ?? null,
      item.runAt,
      item.lease?.owner ?? null,
      item.lease?.expiresAt ?? null,
      item.attempts,
      item.lastError ?? null,
      json(item),
    );
  },
  deleteOutbox: (id) => {
    c.run("DELETE FROM outbox WHERE id = ?", id);
  },

  schedule: (id) => scheduleDocs.one(c.get("SELECT doc FROM schedules WHERE id = ?", id)),
  schedules: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("thread_id", filter.thread),
      eq("owner_run", filter.ownerRun),
      filter.enabled === undefined ? undefined : ["enabled = ?", [filter.enabled ? 1 : 0]],
    ]);
    return scheduleDocs.all(
      c.all(
        `SELECT doc FROM schedules ${clauses.sql} ORDER BY created_at, rowid`,
        ...clauses.values,
      ),
    );
  },
  dueSchedules: (now, limit) =>
    scheduleDocs.all(
      c.all(
        `SELECT doc FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at LIMIT ?`,
        now,
        limit,
      ),
    ),
  putSchedule: (schedule) => {
    c.run(
      `INSERT INTO schedules (id, project, agent, thread_id, enabled, next_run_at, owner_run, created_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET project = excluded.project, agent = excluded.agent,
         thread_id = excluded.thread_id, enabled = excluded.enabled,
         next_run_at = excluded.next_run_at, owner_run = excluded.owner_run,
         created_at = excluded.created_at, doc = excluded.doc`,
      schedule.id,
      schedule.project,
      schedule.agent,
      schedule.thread ?? null,
      schedule.enabled ? 1 : 0,
      schedule.nextRunAt ?? null,
      schedule.ownerRun ?? null,
      schedule.createdAt,
      json(schedule),
    );
  },
  deleteSchedule: (id) => {
    c.run("DELETE FROM schedules WHERE id = ?", id);
    c.run("DELETE FROM schedule_executions WHERE schedule_id = ?", id);
  },
  execution: (id) =>
    executionDocs.one(c.get("SELECT doc FROM schedule_executions WHERE id = ?", id)),
  executions: (filter) => {
    const clauses = where([
      eq("schedule_id", filter.schedule),
      filter.states === undefined
        ? undefined
        : [`state IN (${placeholders(filter.states)})`, filter.states],
    ]);
    return executionDocs.all(
      c.all(
        `SELECT doc FROM schedule_executions ${clauses.sql}
         ORDER BY rowid ${filter.order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
        ...clauses.values,
        filter.limit ?? -1,
      ),
    );
  },
  putExecution: (execution) => {
    c.run(
      `INSERT INTO schedule_executions (id, schedule_id, state, doc) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, doc = excluded.doc`,
      execution.id,
      execution.schedule,
      execution.state,
      json(execution),
    );
  },

  follow: (id) => followDocs.one(c.get("SELECT doc FROM follows WHERE id = ?", id)),
  follows: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("thread_id", filter.thread),
      filter.states === undefined
        ? undefined
        : [`state IN (${placeholders(filter.states)})`, filter.states],
    ]);
    return followDocs.all(
      c.all(`SELECT doc FROM follows ${clauses.sql} ORDER BY rowid`, ...clauses.values),
    );
  },
  putFollow: (follow) => {
    c.run(
      `INSERT INTO follows (id, project, thread_id, state, ended_at, doc) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, ended_at = excluded.ended_at,
         doc = excluded.doc`,
      follow.id,
      follow.project,
      follow.thread,
      follow.state,
      follow.endedAt ?? null,
      json(follow),
    );
  },
  pruneFollows: (before) => {
    c.run("DELETE FROM follows WHERE ended_at IS NOT NULL AND ended_at < ?", before);
  },

  signalById: (project, id) =>
    signalOf(c.get("SELECT * FROM signals WHERE project = ? AND id = ?", project, id)),
  signals: (filter) => {
    const clauses = where([
      eq("project", filter.project),
      eq("name", filter.name),
      filter.after === undefined ? undefined : ["seq > ?", [filter.after]],
    ]);
    return c
      .all(
        `SELECT * FROM signals ${clauses.sql} ORDER BY seq LIMIT ?`,
        ...clauses.values,
        filter.limit ?? -1,
      )
      .flatMap((row) => signalOf(row) ?? []);
  },
  lastSignal: () =>
    readNumber(
      c.get("SELECT max(seq) AS value FROM sqlite_sequence WHERE name = 'signals'") ?? {
        value: null,
      },
    ).value ?? 0,
  insertSignal: (signal) => {
    c.run(
      "INSERT INTO signals (id, project, name, payload, at) VALUES (?, ?, ?, ?, ?)",
      signal.id,
      signal.project,
      signal.name,
      signal.payload === undefined ? null : json(signal.payload),
      signal.at,
    );
    return readNumber(c.get("SELECT last_insert_rowid() AS value") ?? { value: null }).value ?? 0;
  },
  pruneSignals: (before) => {
    c.run("DELETE FROM signals WHERE at < ?", before);
  },

  workspace: (id) => workspaceDocs.one(c.get("SELECT doc FROM workspaces WHERE id = ?", id)),
  workspaces: (filter) => {
    const clauses = where([eq("thread_id", filter.thread), eq("project", filter.project)]);
    return workspaceDocs.all(
      c.all(`SELECT doc FROM workspaces ${clauses.sql} ORDER BY id`, ...clauses.values),
    );
  },
  putWorkspace: (record) => {
    c.run(
      `INSERT INTO workspaces (id, thread_id, project, doc) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id,
         project = excluded.project, doc = excluded.doc`,
      record.id,
      record.thread,
      record.project,
      json(record),
    );
  },
  deleteWorkspace: (id) => {
    c.run("DELETE FROM workspaces WHERE id = ?", id);
  },

  cooldowns: (now) =>
    c.all("SELECT * FROM model_cooldowns WHERE until > ? ORDER BY model", now).map((row) => {
      const { model, until, reason, window } = readCooldown(row);
      return {
        model,
        until,
        ...(reason === null ? {} : { reason }),
        ...(window === null ? {} : { window }),
      };
    }),
  putCooldown: (cooldown) => {
    c.run(
      `INSERT INTO model_cooldowns (model, until, reason, window) VALUES (?, ?, ?, ?)
       ON CONFLICT (model) DO UPDATE SET until = excluded.until, reason = excluded.reason,
         window = excluded.window`,
      cooldown.model,
      cooldown.until,
      cooldown.reason ?? null,
      cooldown.window ?? null,
    );
  },
  deleteCooldown: (model) => {
    c.run("DELETE FROM model_cooldowns WHERE model = ?", model);
  },

  setting: (key) => {
    const row = c.get("SELECT key, doc FROM settings WHERE key = ?", key);
    return row === undefined ? undefined : settingOf(row);
  },
  settings: (prefix) =>
    c
      .all(
        "SELECT key, doc FROM settings WHERE key >= ? AND key < ? ORDER BY key",
        prefix,
        `${prefix}\u{10FFFF}`,
      )
      .map(settingOf),
  putSetting: ({ key, value }) => {
    c.run(
      `INSERT INTO settings (key, doc) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET doc = excluded.doc`,
      key,
      json(value),
    );
  },
  deleteSetting: (key) => {
    c.run("DELETE FROM settings WHERE key = ?", key);
  },

  worker: () => {
    const row = c.get("SELECT * FROM workers WHERE id = 1");
    if (row === undefined) {
      return undefined;
    }
    const { owner, expires_at, since } = readWorker(row);
    return { owner, expiresAt: expires_at, since };
  },
  putWorker: (lease) => {
    c.run(
      `INSERT INTO workers (id, owner, expires_at, since) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at,
         since = excluded.since`,
      lease.owner,
      lease.expiresAt,
      lease.since,
    );
  },
  deleteWorker: () => {
    c.run("DELETE FROM workers WHERE id = 1");
  },
});

/**
 * An event from its row. A thread's history is thousands of these, so its columns are looked at one
 * by one rather than decoded with `Events.Stored`, which says the same.
 */
const eventOf = (row: Row): Events.Stored => {
  const { gseq, stream_kind: kind, stream_id: id, seq, at, project, thread_id, run_id } = row;
  if (
    typeof gseq !== "number" ||
    typeof seq !== "number" ||
    (kind !== "thread" && kind !== "run") ||
    typeof id !== "string" ||
    typeof at !== "string" ||
    typeof project !== "string" ||
    typeof thread_id !== "string" ||
    (run_id !== null && typeof run_id !== "string") ||
    typeof row["payload"] !== "string"
  ) {
    throw Store.corrupt("event");
  }
  const event = payloadOf(row["payload"]);
  return {
    gseq,
    stream: { kind, id },
    seq,
    at,
    project,
    thread: thread_id,
    ...(run_id === null ? {} : { run: run_id }),
    event,
  };
};

const payloadOf = (text: string): Events.Fields => {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch (error) {
    throw Store.corrupt("event", error);
  }
  if (!Events.isFields(read)) {
    throw Store.corrupt("event");
  }
  return read;
};

const signalOf = (row: Row | undefined): Store.Signal | undefined => {
  if (row === undefined) {
    return undefined;
  }
  const { payload, ...signal } = readSignal(row);
  return { ...signal, ...(row["payload"] === null ? {} : { payload }) };
};

const leaseOf = (row: unknown): Store.RunLease => {
  const lease = readLease(row);
  return { run: lease.run_id, owner: lease.owner, expiresAt: lease.expires_at };
};

const failed =
  (operation: string, reason: Store.StoreError["reason"] = "failed") =>
  (cause: unknown) =>
    new Store.StoreError({ operation, reason, cause });

/** Brings the file to this Nest's schema, in one transaction; refuses a later one. */
const migrate = Effect.fnUntraced(function* (c: Connection, filename: string, busyMillis: number) {
  for (let waited = 0; ; waited += 10) {
    const taken = yield* Effect.try({
      try: () => {
        c.db.exec("PRAGMA busy_timeout = 0");
        try {
          c.db.exec("BEGIN IMMEDIATE");
          return true;
        } catch (error) {
          if (isBusy(error)) {
            return false;
          }
          throw error;
        } finally {
          c.db.exec(`PRAGMA busy_timeout = ${busyMillis}`);
        }
      },
      catch: failed("open"),
    });
    if (taken) {
      break;
    }
    if (waited >= busyMillis) {
      return yield* new Store.StoreError({ operation: "open", reason: "busy", detail: filename });
    }
    yield* Effect.sleep(10);
  }
  return yield* Effect.try({
    try: () => {
      try {
        const version =
          readNumber(c.get("SELECT user_version AS value FROM pragma_user_version")).value ?? 0;
        if (version > MIGRATIONS.length) {
          c.db.exec("ROLLBACK");
          return version;
        }
        for (const migration of MIGRATIONS.slice(version)) {
          c.db.exec(migration);
        }
        c.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
        c.db.exec("COMMIT");
        return version;
      } catch (error) {
        if (c.db.isTransaction) {
          c.db.exec("ROLLBACK");
        }
        throw error;
      }
    },
    catch: failed("open"),
  }).pipe(
    Effect.flatMap((version) =>
      version > MIGRATIONS.length
        ? Effect.fail(
            new Store.StoreError({
              operation: "open",
              reason: "version",
              detail: `${filename} is at schema version ${version}; this Nest reads up to ${MIGRATIONS.length}`,
            }),
          )
        : Effect.void,
    ),
  );
});

/** Opens the file's two connections, migrated, and the driver over them. */
const open = (
  filename: string,
  busyMillis: number,
): Effect.Effect<Store.Driver, Store.StoreError, Scope.Scope> =>
  Effect.gen(function* () {
    const path = resolve(filename);
    const connections = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          mkdirSync(dirname(path), { recursive: true });
          const sqlite = loadSqlite();
          const writer = connect(sqlite, path, busyMillis);
          try {
            return { writer, reader: connect(sqlite, path, busyMillis) };
          } catch (error) {
            writer.db.close();
            throw error;
          }
        },
        catch: failed("open"),
      }),
      ({ writer, reader }) =>
        Effect.sync(() => {
          for (const { db } of [reader, writer]) {
            if (db.isOpen) {
              db.close();
            }
          }
        }),
    );
    const { writer, reader } = connections;
    yield* migrate(writer, path, busyMillis);
    // From here a transaction asks for the write lock without waiting, and holds it from the start.
    writer.db.exec("PRAGMA busy_timeout = 0");
    const begin = writer.db.prepare("BEGIN IMMEDIATE");
    const commit = writer.db.prepare("COMMIT");
    const writes = opsOf(writer);
    return {
      reader: opsOf(reader),
      begin: () => {
        try {
          begin.run();
          return writes;
        } catch (error) {
          if (isBusy(error)) {
            return undefined;
          }
          throw error;
        }
      },
      commit: () => {
        commit.run();
      },
      rollback: () => {
        if (writer.db.isTransaction) {
          writer.db.exec("ROLLBACK");
        }
      },
      // Moves when any other connection commits, this process's writer included.
      changes: () =>
        readNumber(reader.get("SELECT data_version AS value FROM pragma_data_version")).value ?? 0,
      close: () => undefined,
      ownedPaths: ownedPathsOf(filename),
    } satisfies Store.Driver;
  });

/** SQLite's own name for a database with no file, which a store cannot be: see `layer`. */
const IN_MEMORY = ":memory:";

const inMemoryRefused = (): Store.StoreError =>
  new Store.StoreError({
    operation: "open",
    reason: "invalid",
    detail:
      'a SQLite store needs a file, not ":memory:", as its worker and clients each open it; ' +
      "for a store in memory, use memory() from nest/storage/memory",
  });

/**
 * The store in the SQLite file `options.filename`. `:memory:` is refused: each of the store's
 * connections to it would be a database of its own.
 */
export const layer = (options: Options): Layer.Layer<Store.Store, Store.StoreError> =>
  options.filename === IN_MEMORY
    ? Layer.effect(Store.Store, Effect.fail(inMemoryRefused()))
    : Layer.effect(
        Store.Store,
        Effect.flatMap(
          open(
            options.filename,
            options.busyTimeout === undefined
              ? BUSY_MILLIS
              : Duration.toMillis(Duration.fromInputUnsafe(options.busyTimeout)),
          ),
          (driver) => Store.make(driver, options),
        ),
      );

/** Where what messages carry is kept: the directory `<file>-attachments`, beside the store's file. */
export const attachmentsDir = (filename: string): string => `${resolve(filename)}-attachments`;

/**
 * The files a store in `filename` keeps itself in: the database, its write-ahead log and shared
 * memory, and the directory of attachments beside them. Absolute.
 */
export const ownedPathsOf = (filename: string): ReadonlyArray<string> => {
  const file = resolve(filename);
  return [file, `${file}-wal`, `${file}-shm`, attachmentsDir(filename)];
};

/**
 * The store in a SQLite file: `createNest({ storage: sqlite(".nest/nest.db") })`. The file and
 * its directory are made when Nest starts, and `nest.db-attachments` beside it with the first
 * attachment. Several processes may open it: one is the worker, the others its clients.
 * `:memory:` fails when Nest starts, having written nothing: `memory()` from
 * `nest/storage/memory` is the store in memory.
 */
export const sqlite = (filename: string, options: Store.Options = {}): Storage.Storage =>
  filename === IN_MEMORY
    ? Storage.make("sqlite", true, layer({ ...options, filename }), () => Attachments.memory(), [])
    : Storage.make(
        "sqlite",
        true,
        layer({ ...options, filename }),
        () => Attachments.directory(attachmentsDir(filename)),
        ownedPathsOf(filename),
      );
