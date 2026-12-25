// Telemetry in a SQLite file of its own, apart from Nest's store, so that what is logged never
// waits for what runs nor holds it up. On Node's own `node:sqlite`, and like the store: one
// connection writes, in `BEGIN IMMEDIATE` transactions that ask for the lock and never wait inside
// SQLite for it, and one reads what is committed. Several processes may have the file open.
//
// `node:sqlite` is synchronous, so what one question may read is bounded: a filter no index serves
// looks at the newest `SCAN` rows of its time, and its page says where the next goes on.
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { definedOf } from "@nest/core/definedOf";

import { nanosOf, seenAgain, severityNumber, severityOf } from "../Records.ts";
import type { Columns, Entry, ErrorSeen, LogRecord, MetricRecord, SpanRecord } from "../Records.ts";
import type {
  Attributes,
  Facet,
  Issue,
  IssueStatus,
  LogRow,
  MetricPoint,
  Score,
  Severity,
  SpanDetail,
  SpanKind,
  SpanRow,
  SpanStatus,
} from "../Schemas.ts";
import * as Schemas from "../Schemas.ts";
import {
  cursorOfLog,
  cursorOfSpan,
  isTelemetryError,
  limitOf,
  TelemetryError,
  TelemetryStore,
} from "../TelemetryStore.ts";
import type {
  Aggregate,
  AggregateOptions,
  Filter,
  Group,
  PruneOptions,
  Written,
} from "../TelemetryStore.ts";

export interface Options {
  /** The database file, from the working directory when relative. Made with its directory. */
  readonly filename: string;
}

const MIGRATIONS: ReadonlyArray<string> = [
  `
  CREATE TABLE spans (
    id INTEGER PRIMARY KEY,
    trace_id TEXT NOT NULL,
    span_id TEXT NOT NULL,
    parent_span_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    service TEXT NOT NULL,
    start_ns INTEGER NOT NULL,
    duration_ns INTEGER NOT NULL,
    status INTEGER NOT NULL,
    status_message TEXT,
    issue TEXT,
    run TEXT,
    thread TEXT,
    project TEXT,
    operation TEXT,
    provider TEXT,
    model TEXT,
    tool TEXT,
    user TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cached_tokens INTEGER,
    cost REAL,
    node TEXT NOT NULL,
    scope TEXT,
    attributes TEXT NOT NULL,
    resource TEXT NOT NULL,
    events TEXT NOT NULL,
    links TEXT NOT NULL,
    UNIQUE (trace_id, span_id)
  );
  CREATE INDEX spans_time ON spans (start_ns);
  CREATE INDEX spans_service ON spans (service, start_ns);
  CREATE INDEX spans_name ON spans (name, start_ns);
  CREATE INDEX spans_error ON spans (start_ns) WHERE status = 2;
  CREATE INDEX spans_run ON spans (run, start_ns) WHERE run IS NOT NULL;
  CREATE INDEX spans_thread ON spans (thread, start_ns) WHERE thread IS NOT NULL;
  CREATE INDEX spans_issue ON spans (issue, start_ns) WHERE issue IS NOT NULL;
  CREATE INDEX spans_failed ON spans (parent_span_id) WHERE issue IS NOT NULL;

  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time_ns INTEGER NOT NULL,
    severity INTEGER NOT NULL,
    service TEXT NOT NULL,
    trace_id TEXT,
    span_id TEXT,
    run TEXT,
    thread TEXT,
    project TEXT,
    issue TEXT,
    body TEXT NOT NULL,
    attributes TEXT NOT NULL,
    resource TEXT NOT NULL
  );
  CREATE INDEX logs_time ON logs (time_ns);
  CREATE INDEX logs_service ON logs (service, time_ns);
  CREATE INDEX logs_trace ON logs (trace_id, time_ns) WHERE trace_id IS NOT NULL;
  CREATE INDEX logs_run ON logs (run, time_ns) WHERE run IS NOT NULL;
  CREATE INDEX logs_thread ON logs (thread, time_ns) WHERE thread IS NOT NULL;
  CREATE INDEX logs_issue ON logs (issue, time_ns) WHERE issue IS NOT NULL;
  CREATE INDEX logs_failed ON logs (span_id) WHERE issue IS NOT NULL;

  CREATE VIRTUAL TABLE logs_fts USING fts5(body, content = 'logs', content_rowid = 'id');
  CREATE TRIGGER logs_written AFTER INSERT ON logs BEGIN
    INSERT INTO logs_fts (rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER logs_deleted AFTER DELETE ON logs BEGIN
    INSERT INTO logs_fts (logs_fts, rowid, body) VALUES ('delete', old.id, old.body);
  END;

  CREATE TABLE series (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    unit TEXT NOT NULL,
    service TEXT NOT NULL,
    delta INTEGER NOT NULL,
    attributes TEXT NOT NULL,
    last_ns INTEGER NOT NULL,
    UNIQUE (name, service, attributes, kind, unit, delta)
  );
  CREATE TABLE points (
    series INTEGER NOT NULL REFERENCES series (id),
    time_ns INTEGER NOT NULL,
    value REAL,
    count INTEGER,
    sum REAL,
    bounds TEXT,
    buckets TEXT,
    PRIMARY KEY (series, time_ns)
  ) WITHOUT ROWID;
  CREATE INDEX points_time ON points (time_ns);

  CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    service TEXT NOT NULL,
    culprit TEXT,
    stack TEXT,
    count INTEGER NOT NULL,
    users INTEGER NOT NULL,
    runs INTEGER NOT NULL,
    first_ns INTEGER NOT NULL,
    last_ns INTEGER NOT NULL,
    last_trace_id TEXT,
    last_span_id TEXT,
    resolved_ns INTEGER
  );
  CREATE INDEX issues_last ON issues (last_ns);
  -- One row for each time an issue was seen.
  CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    issue TEXT NOT NULL,
    time_ns INTEGER NOT NULL,
    trace_id TEXT,
    span_id TEXT,
    run TEXT,
    user TEXT
  );
  CREATE INDEX sightings_issue ON sightings (issue, time_ns);
  CREATE INDEX sightings_time ON sightings (time_ns);
  CREATE INDEX sightings_run ON sightings (issue, run) WHERE run IS NOT NULL;
  CREATE INDEX sightings_user ON sightings (issue, user) WHERE user IS NOT NULL;

  CREATE TABLE scores (
    id TEXT PRIMARY KEY,
    trace_id TEXT NOT NULL,
    span_id TEXT,
    run TEXT,
    name TEXT NOT NULL,
    value REAL NOT NULL,
    comment TEXT,
    source TEXT,
    time_ns INTEGER NOT NULL
  );
  CREATE INDEX scores_time ON scores (time_ns);
  CREATE INDEX scores_trace ON scores (trace_id);
  CREATE INDEX scores_run ON scores (run) WHERE run IS NOT NULL;
  `,
];

const SCHEMA_VERSION = MIGRATIONS.length;

/** How long a write waits for another process's lock, in milliseconds, before it is `busy`. */
const BUSY_MILLIS = 5000;
/** The most rows a question looks at that no index narrows. */
const SCAN = 200_000;
/** The most spans, and logs, of one trace that are given. */
const TRACE_SPANS = 2000;
const TRACE_LOGS = 1000;
/**
 * Pages written to the log before they are put in the file: 32 MB. Ids are random, so each batch
 * touches many pages; by SQLite's own 1000 they were written again and again, at half the speed.
 */
const CHECKPOINT = 8000;
/** Rows deleted in one transaction, and pages given back to the disk after it. */
const PRUNED = 2000;
const VACUUMED = 1000;
/** Rows read at a time where many are. */
const CHUNK = 500;
/** Points read of one series, and the most of them given. */
const POINTS = 10_000;
const MAX_POINTS = 240;
/** The values of a facet. */
const FACET_VALUES = 50;
const TREND = 24;
const MINUTE_NS = nanosOf(60_000);
const SAMPLES = 10;

// --- the driver ------------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

interface Connection {
  readonly db: DatabaseSync;
  /** Whole numbers come as bigints, as a time does not fit a number. */
  readonly all: (sql: string, ...values: ReadonlyArray<SQLInputValue>) => ReadonlyArray<Row>;
  readonly get: (sql: string, ...values: ReadonlyArray<SQLInputValue>) => Row | undefined;
  readonly run: (
    sql: string,
    ...values: ReadonlyArray<SQLInputValue>
  ) => { readonly changes: number; readonly id: number };
}

/**
 * `node:sqlite`, loaded when a store is opened, without the one warning Node 22 and 24 print as it
 * loads: as the core's own store does.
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

/** Filters make many statements; the least a cache of them needs is a bound. */
const MAX_STATEMENTS = 300;

const connect = (sqlite: typeof NodeSqlite, filename: string): Connection => {
  const db = new sqlite.DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout = ${BUSY_MILLIS}`);
  // Only a new file takes it: what is pruned is given back a little at a time.
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  const mode = db.prepare("PRAGMA journal_mode").get();
  if (!Predicate.hasProperty(mode, "journal_mode") || mode.journal_mode !== "wal") {
    db.exec("PRAGMA journal_mode = WAL");
  }
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`PRAGMA wal_autocheckpoint = ${CHECKPOINT}`);
  db.exec("PRAGMA temp_store = MEMORY");
  db.exec("PRAGMA cache_size = -32000");
  const statements = new Map<string, StatementSync>();
  const statement = (sql: string) => {
    let prepared = statements.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      prepared.setReadBigInts(true);
      if (statements.size >= MAX_STATEMENTS) {
        statements.clear();
      }
      statements.set(sql, prepared);
    }
    return prepared;
  };
  return {
    db,
    all: (sql, ...values) => statement(sql).all(...values),
    get: (sql, ...values) => statement(sql).get(...values),
    run: (sql, ...values) => {
      const { changes, lastInsertRowid } = statement(sql).run(...values);
      return { changes: Number(changes), id: Number(lastInsertRowid) };
    },
  };
};

// --- reading rows ----------------------------------------------------------------------------

const corrupt = (column: string) =>
  new TelemetryError({
    operation: "read",
    reason: "failed",
    detail: `The telemetry file has a row whose ${column} cannot be read.`,
  });

const maybeText = (row: Row, column: string): string | undefined => {
  const value = row[column];
  return typeof value === "string" ? value : undefined;
};

const text = (row: Row, column: string): string => {
  const value = maybeText(row, column);
  if (value === undefined) {
    throw corrupt(column);
  }
  return value;
};

const maybeNumber = (row: Row, column: string): number | undefined => {
  const value = row[column];
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : undefined;
};

/** A number, or 0 for a sum of nothing. */
const number = (row: Row, column: string): number => maybeNumber(row, column) ?? 0;

const nanos = (row: Row, column: string): bigint => {
  const value = row[column];
  if (typeof value !== "bigint") {
    throw corrupt(column);
  }
  return value;
};

/** A column of JSON, written below: `is` holds it to what was written. */
const parsed = <A>(row: Row, column: string, is: (value: unknown) => value is A): A => {
  let value: unknown;
  try {
    value = JSON.parse(text(row, column));
  } catch {
    throw corrupt(column);
  }
  if (!is(value)) {
    throw corrupt(column);
  }
  return value;
};

const isAttributes = (value: unknown): value is Attributes =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumbers = (value: unknown): value is ReadonlyArray<number> => Array.isArray(value);
const isEvents = (value: unknown): value is SpanDetail["events"] => Array.isArray(value);
const isLinks = (value: unknown): value is SpanDetail["links"] => Array.isArray(value);

const attributesOf = (row: Row, column: string): Attributes => parsed(row, column, isAttributes);

const numbersOf = (row: Row, column: string): ReadonlyArray<number> | undefined =>
  row[column] === null ? undefined : parsed(row, column, isNumbers);

const STATUSES: ReadonlyArray<SpanStatus> = Schemas.SpanStatus.literals;
const KINDS = new Set<string>(Schemas.SpanKind.literals);
const isKind = (value: string): value is SpanKind => KINDS.has(value);
const ISSUE_STATUSES = new Set<string>(Schemas.IssueStatus.literals);
const isIssueStatus = (value: string): value is IssueStatus => ISSUE_STATUSES.has(value);

const SPAN_COLUMNS = [
  "trace_id",
  "span_id",
  "parent_span_id",
  "name",
  "kind",
  "service",
  "start_ns",
  "duration_ns",
  "status",
  "status_message",
  "issue",
  "run",
  "thread",
  "project",
  "operation",
  "provider",
  "model",
  "tool",
  "user",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "cost",
]
  .map((column) => `s.${column}`)
  .join(", ");

const spanOf = (row: Row): SpanRow => {
  const kind = text(row, "kind");
  return {
    traceId: text(row, "trace_id"),
    spanId: text(row, "span_id"),
    name: text(row, "name"),
    kind: isKind(kind) ? kind : "internal",
    service: text(row, "service"),
    startNs: nanos(row, "start_ns").toString(),
    durationNs: number(row, "duration_ns"),
    status: STATUSES[number(row, "status")] ?? "unset",
    ...definedOf({
      parentSpanId: maybeText(row, "parent_span_id"),
      statusMessage: maybeText(row, "status_message"),
      issue: maybeText(row, "issue"),
      run: maybeText(row, "run"),
      thread: maybeText(row, "thread"),
      project: maybeText(row, "project"),
      operation: maybeText(row, "operation"),
      provider: maybeText(row, "provider"),
      model: maybeText(row, "model"),
      tool: maybeText(row, "tool"),
      user: maybeText(row, "user"),
      inputTokens: maybeNumber(row, "input_tokens"),
      outputTokens: maybeNumber(row, "output_tokens"),
      cachedTokens: maybeNumber(row, "cached_tokens"),
      cost: maybeNumber(row, "cost"),
    }),
  };
};

const detailOf = (row: Row): SpanDetail => ({
  ...spanOf(row),
  ...definedOf({ scope: maybeText(row, "scope") }),
  attributes: attributesOf(row, "attributes"),
  resource: attributesOf(row, "resource"),
  events: parsed(row, "events", isEvents),
  links: parsed(row, "links", isLinks),
});

const logOf = (row: Row): LogRow => ({
  id: number(row, "id"),
  timeNs: nanos(row, "time_ns").toString(),
  severity: severityOf(number(row, "severity")),
  service: text(row, "service"),
  body: text(row, "body"),
  attributes: attributesOf(row, "attributes"),
  ...definedOf({
    traceId: maybeText(row, "trace_id"),
    spanId: maybeText(row, "span_id"),
    run: maybeText(row, "run"),
    issue: maybeText(row, "issue"),
  }),
});

const statusIn = (row: Row): IssueStatus => {
  const status = text(row, "status");
  if (!isIssueStatus(status)) {
    throw corrupt("status");
  }
  return status;
};

const issueOf = (row: Row): Issue => ({
  id: text(row, "id"),
  status: statusIn(row),
  type: text(row, "type"),
  message: text(row, "message"),
  service: text(row, "service"),
  count: number(row, "count"),
  users: number(row, "users"),
  runs: number(row, "runs"),
  firstSeenNs: nanos(row, "first_ns").toString(),
  lastSeenNs: nanos(row, "last_ns").toString(),
  ...definedOf({
    culprit: maybeText(row, "culprit"),
    lastTraceId: maybeText(row, "last_trace_id"),
    lastSpanId: maybeText(row, "last_span_id"),
  }),
});

const scoreOf = (row: Row): Score => ({
  id: text(row, "id"),
  traceId: text(row, "trace_id"),
  name: text(row, "name"),
  value: number(row, "value"),
  timeNs: nanos(row, "time_ns").toString(),
  ...definedOf({
    spanId: maybeText(row, "span_id"),
    run: maybeText(row, "run"),
    comment: maybeText(row, "comment"),
    source: maybeText(row, "source"),
  }),
});

// --- filters ---------------------------------------------------------------------------------

type Clause = readonly [sql: string, values: ReadonlyArray<SQLInputValue>];

const where = (clauses: ReadonlyArray<Clause | undefined>) => {
  const given = clauses.filter((clause) => clause !== undefined);
  return {
    sql: given.length === 0 ? "" : `WHERE ${given.map(([sql]) => sql).join(" AND ")}`,
    values: given.flatMap(([, values]) => values),
  };
};

const eq = (column: string, value: SQLInputValue | undefined): Clause | undefined =>
  value === undefined ? undefined : [`${column} = ?`, [value]];

const between = (column: string, { fromNs, toNs }: Filter): ReadonlyArray<Clause | undefined> => [
  fromNs === undefined ? undefined : [`${column} >= ?`, [fromNs]],
  toNs === undefined ? undefined : [`${column} < ?`, [toNs]],
];

/**
 * The path of an attribute. Its key is quoted, or one that begins with `$` or `[` would be read as
 * a path itself. None for a key with a quote in it, which older SQLites cannot name.
 */
const pathOf = (key: string): string | undefined =>
  key.includes('"') ? undefined : `$.${JSON.stringify(key)}`;

/**
 * Attributes that are so. JSON's own text of the value is compared, so `true` and `12` are found
 * as what they are, and as a text that says so.
 */
const having = (column: string, { attr = [] }: Filter): ReadonlyArray<Clause> =>
  attr.map(([key, value]) => {
    const path = pathOf(key);
    return path === undefined
      ? ["0", []]
      : [`${column} -> ? IN (?, ?)`, [path, value, JSON.stringify(value)]];
  });

const wordsOf = (q: string | undefined): ReadonlyArray<string> =>
  (q ?? "")
    .replaceAll("\0", " ")
    .split(/\s+/)
    .filter((word) => word !== "");

const containing = (column: string, q: string | undefined): ReadonlyArray<Clause> =>
  wordsOf(q).map((word) => [`instr(lower(${column}), lower(?)) > 0`, [word]]);

const statusNumber = (status: SpanStatus | undefined) =>
  status === undefined ? undefined : STATUSES.indexOf(status);

const spanClauses = (filter: Filter): ReadonlyArray<Clause | undefined> => [
  ...between("s.start_ns", filter),
  eq("s.trace_id", filter.traceId?.toLowerCase()),
  eq("s.service", filter.service),
  eq("s.name", filter.name),
  // As a literal, by which SQLite knows the index of the errors to be for it.
  filter.status === undefined ? undefined : [`s.status = ${statusNumber(filter.status)}`, []],
  eq("s.run", filter.run),
  eq("s.thread", filter.thread),
  eq("s.issue", filter.issue),
  eq("s.project", filter.project),
  eq("s.operation", filter.operation),
  eq("s.provider", filter.provider),
  eq("s.model", filter.model),
  eq("s.tool", filter.tool),
  filter.minNs === undefined ? undefined : ["s.duration_ns >= ?", [filter.minNs]],
  filter.maxNs === undefined ? undefined : ["s.duration_ns <= ?", [filter.maxNs]],
  ...containing("s.name", filter.q),
  ...having("s.attributes", filter),
];

/**
 * A search of the logs' text: each word quoted, so that none is FTS5's syntax, and taken for the
 * beginning of one. A word with no letter or digit has nothing the index knows it by.
 */
const searching = (q: string | undefined): ReadonlyArray<Clause> => {
  const words = wordsOf(q);
  const known = words.filter((word) => /[\p{L}\p{N}]/u.test(word));
  const match = known.map((word) => `"${word.replaceAll('"', '""')}"*`).join(" ");
  return [
    ...(known.length === 0
      ? []
      : [["l.id IN (SELECT rowid FROM logs_fts WHERE logs_fts MATCH ?)", [match]] as const]),
    ...containing("l.body", words.filter((word) => !known.includes(word)).join(" ")),
  ];
};

const logClauses = (filter: Filter): ReadonlyArray<Clause | undefined> => [
  ...between("l.time_ns", filter),
  eq("l.trace_id", filter.traceId?.toLowerCase()),
  eq("l.service", filter.service),
  eq("l.run", filter.run),
  eq("l.thread", filter.thread),
  eq("l.issue", filter.issue),
  eq("l.project", filter.project),
  filter.severity === undefined
    ? undefined
    : ["l.severity >= ?", [severityNumber(filter.severity)]],
  ...searching(filter.q),
  ...having("l.attributes", filter),
];

/** Whether an index leads right to what is asked for, however much there is beside it. */
const isNarrow = ({ traceId, run, thread, issue }: Filter): boolean =>
  traceId !== undefined || run !== undefined || thread !== undefined || issue !== undefined;

/** Which filters are only a time and a page. */
const isPlain = ({ fromNs, toNs, limit, cursor, ...rest }: Filter): boolean =>
  Object.values(rest).every((value) => value === undefined);

/** Where a page goes on from: the last row it gave, by time and by id. */
const cursorIn = (
  cursor: string | undefined,
): readonly [timeNs: bigint, ids: ReadonlyArray<string>] | undefined => {
  if (cursor === undefined) {
    return undefined;
  }
  const [time = "", ...ids] = cursor.split(".");
  if (!/^\d{1,19}$/.test(time) || ids.length === 0) {
    throw new TelemetryError({
      operation: "read",
      reason: "invalid",
      detail: "The cursor is not one a page gave.",
    });
  }
  return [BigInt(time), ids];
};

/** Rows after a page's cursor, the newest first. */
const after = (cursor: string | undefined, columns: ReadonlyArray<string>): Clause | undefined => {
  const at = cursorIn(cursor);
  if (at === undefined) {
    return undefined;
  }
  const [time, ids] = at;
  const values = columns.slice(1).map((column, index) => {
    const id = ids[index] ?? "";
    // The one id that is a number.
    return column === "l.id" ? (/^\d{1,15}$/.test(id) ? Number(id) : 0) : id;
  });
  // The first column by itself too: SQLite finds the time's index by it.
  return [
    `${columns[0]} <= ? AND (${columns.join(", ")}) < (${columns.map(() => "?").join(", ")})`,
    [time, time, ...values],
  ];
};

const paged = <A>(
  rows: ReadonlyArray<A>,
  limit: number,
  cursorOf: (item: A) => string,
  /** Where the rows that were not looked at begin. */
  floor?: bigint,
): { readonly items: ReadonlyArray<A>; readonly next?: string } => {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return rows.length > limit && last !== undefined
    ? { items, next: cursorOf(last) }
    : floor === undefined
      ? { items }
      : { items, next: `${floor}.` };
};

// --- writing ---------------------------------------------------------------------------------

/** The JSON of a resource, which is one object for all that came with it. */
const resources = new WeakMap<Attributes, string>();
const resourceJson = (resource: Attributes): string => {
  let json = resources.get(resource);
  if (json === undefined) {
    json = JSON.stringify(resource);
    resources.set(resource, json);
  }
  return json;
};

interface Sighting {
  readonly error: ErrorSeen;
  readonly service: string;
  readonly timeNs: bigint;
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly run?: string | undefined;
  readonly user?: string | undefined;
}

/** Counts an issue once more; reopens one that was resolved before this time. */
const see = (c: Connection, seen: Sighting): void => {
  const { error, timeNs, traceId = null, spanId = null, run = null, user = null } = seen;
  const id = error.issue;
  const isNew = (column: "run" | "user", value: string | null): number =>
    value !== null &&
    c.get(
      `SELECT 1 AS found FROM sightings WHERE issue = ? AND ${column} = ? LIMIT 1`,
      id,
      value,
    ) === undefined
      ? 1
      : 0;
  const runs = isNew("run", run);
  const users = isNew("user", user);
  c.run(
    "INSERT INTO sightings (issue, time_ns, trace_id, span_id, run, user) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    timeNs,
    traceId,
    spanId,
    run,
    user,
  );
  const found = c.get("SELECT status, last_ns, resolved_ns FROM issues WHERE id = ?", id);
  if (found === undefined) {
    c.run(
      `INSERT INTO issues (id, status, type, message, service, culprit, stack, count, users, runs,
         first_ns, last_ns, last_trace_id, last_span_id)
       VALUES (?, 'open', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      id,
      error.type,
      error.message,
      seen.service,
      error.culprit ?? null,
      error.stack ?? null,
      users,
      runs,
      timeNs,
      timeNs,
      traceId,
      spanId,
    );
    return;
  }
  const status = statusIn(found);
  const resolved = found["resolved_ns"];
  // One that came late was made before it was resolved.
  const next = typeof resolved === "bigint" && timeNs <= resolved ? status : seenAgain(status);
  c.run(
    `UPDATE issues SET status = ?, count = count + 1, users = users + ?, runs = runs + ?,
       first_ns = min(first_ns, ?) WHERE id = ?`,
    next,
    users,
    runs,
    timeNs,
    id,
  );
  if (timeNs >= nanos(found, "last_ns")) {
    c.run(
      `UPDATE issues SET last_ns = ?, message = ?, stack = coalesce(?, stack),
         last_trace_id = ?, last_span_id = ? WHERE id = ?`,
      timeNs,
      error.message,
      error.stack ?? null,
      traceId,
      spanId,
      id,
    );
  }
};

/** Whether a span this one began failed the same way: the error went through it, and is counted. */
const cameThrough = (
  c: Connection,
  traceId: string | undefined,
  spanId: string | undefined,
  issue: string,
): boolean =>
  traceId !== undefined &&
  spanId !== undefined &&
  c.get(
    "SELECT 1 AS found FROM spans WHERE parent_span_id = ? AND trace_id = ? AND issue = ? LIMIT 1",
    spanId,
    traceId,
    issue,
  ) !== undefined;

/** Whether a log within the span told of its error. */
const wasLogged = (c: Connection, span: SpanRecord, issue: string): boolean =>
  c.get(
    "SELECT 1 AS found FROM logs WHERE span_id = ? AND trace_id = ? AND issue = ? LIMIT 1",
    span.spanId,
    span.traceId,
    issue,
  ) !== undefined;

const writeSpan = (
  c: Connection,
  span: SpanRecord,
  columns: Columns,
  error: ErrorSeen | undefined,
): Written | undefined => {
  const durationNs = Number(span.endNs - span.startNs);
  const { changes } = c.run(
    `INSERT INTO spans (trace_id, span_id, parent_span_id, name, kind, service, start_ns,
       duration_ns, status, status_message, issue, run, thread, project, operation, provider, model,
       tool, user, input_tokens, output_tokens, cached_tokens, cost, node, scope, attributes,
       resource, events, links)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (trace_id, span_id) DO NOTHING`,
    span.traceId,
    span.spanId,
    span.parentSpanId ?? null,
    span.name,
    span.kind,
    columns.service,
    span.startNs,
    durationNs,
    STATUSES.indexOf(span.status),
    span.statusMessage ?? null,
    error?.issue ?? null,
    columns.run ?? null,
    columns.thread ?? null,
    columns.project ?? null,
    columns.operation ?? null,
    columns.provider ?? null,
    columns.model ?? null,
    columns.tool ?? null,
    columns.user ?? null,
    columns.inputTokens ?? null,
    columns.outputTokens ?? null,
    columns.cachedTokens ?? null,
    columns.cost ?? null,
    columns.node,
    span.scope ?? null,
    JSON.stringify(span.attributes),
    resourceJson(span.resource),
    JSON.stringify(span.events.map((event) => ({ ...event, timeNs: event.timeNs.toString() }))),
    JSON.stringify(span.links),
  );
  if (changes === 0) {
    return undefined;
  }
  if (
    error !== undefined &&
    !cameThrough(c, span.traceId, span.spanId, error.issue) &&
    !wasLogged(c, span, error.issue)
  ) {
    see(c, {
      error,
      service: columns.service,
      timeNs: span.endNs,
      traceId: span.traceId,
      spanId: span.spanId,
      run: columns.run,
      user: columns.user,
    });
  }
  const { node: _, service, ...known } = columns;
  return {
    type: "span",
    attributes: span.attributes,
    span: {
      traceId: span.traceId,
      spanId: span.spanId,
      name: span.name,
      kind: span.kind,
      service,
      startNs: span.startNs.toString(),
      durationNs,
      status: span.status,
      ...definedOf({
        parentSpanId: span.parentSpanId,
        statusMessage: span.statusMessage,
        issue: error?.issue,
        ...known,
      }),
    },
  };
};

const writeLog = (
  c: Connection,
  log: LogRecord,
  columns: Columns,
  error: ErrorSeen | undefined,
): Written => {
  const { run, thread, project, service } = columns;
  const { id } = c.run(
    `INSERT INTO logs (time_ns, severity, service, trace_id, span_id, run, thread, project, issue,
       body, attributes, resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    log.timeNs,
    log.severity,
    service,
    log.traceId ?? null,
    log.spanId ?? null,
    run ?? null,
    thread ?? null,
    project ?? null,
    error?.issue ?? null,
    log.body,
    JSON.stringify(log.attributes),
    resourceJson(log.resource),
  );
  if (error !== undefined && !cameThrough(c, log.traceId, log.spanId, error.issue)) {
    see(c, {
      error,
      service,
      timeNs: log.timeNs,
      traceId: log.traceId,
      spanId: log.spanId,
      run,
      user: columns.user,
    });
  }
  return {
    type: "log",
    log: {
      id,
      timeNs: log.timeNs.toString(),
      severity: severityOf(log.severity),
      service,
      body: log.body,
      attributes: log.attributes,
      ...definedOf({ traceId: log.traceId, spanId: log.spanId, run, issue: error?.issue }),
    },
    ...definedOf({ thread, project }),
  };
};

/** Attributes in the order of their keys, so that a series is one however they came. */
const ordered = (attributes: Attributes): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(attributes).toSorted(([left], [right]) => (left < right ? -1 : 1)),
    ),
  );

const finite = (value: number | undefined): number | null =>
  value === undefined || !Number.isFinite(value) ? null : value;

const writeMetric = (c: Connection, metric: MetricRecord, service: string): void => {
  const series = c.get(
    `INSERT INTO series (name, kind, unit, service, delta, attributes, last_ns)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (name, service, attributes, kind, unit, delta)
       DO UPDATE SET last_ns = max(last_ns, excluded.last_ns)
     RETURNING id`,
    metric.name,
    metric.kind,
    metric.unit ?? "",
    service,
    metric.delta ? 1 : 0,
    ordered(metric.attributes),
    metric.timeNs,
  );
  if (series === undefined) {
    return;
  }
  const bounds = metric.bounds ?? [];
  // A bound past what a number holds would be read back as none.
  const whole = bounds.every(Number.isFinite) && metric.buckets?.length === bounds.length + 1;
  c.run(
    `INSERT INTO points (series, time_ns, value, count, sum, bounds, buckets)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (series, time_ns) DO UPDATE SET value = excluded.value,
       count = excluded.count, sum = excluded.sum, bounds = excluded.bounds, buckets = excluded.buckets`,
    nanos(series, "id"),
    metric.timeNs,
    finite(metric.value),
    finite(metric.count),
    finite(metric.sum),
    whole ? JSON.stringify(bounds) : null,
    whole ? JSON.stringify(metric.buckets) : null,
  );
};

const endOf = ({ record }: Entry): bigint =>
  record.signal === "span" ? record.endNs : record.timeNs;

const writeBatch = (c: Connection, batch: ReadonlyArray<Entry>): ReadonlyArray<Written> => {
  const written: Array<Written> = [];
  const failed = new Set<string>();
  // What ended first goes first, so that an error is counted where it began.
  const inOrder = batch.toSorted((left, right) => {
    const [a, b] = [endOf(left), endOf(right)];
    return a < b ? -1 : a > b ? 1 : 0;
  });
  for (const entry of inOrder) {
    const { record, columns } = entry;
    if (record.signal === "metric") {
      writeMetric(c, record, columns.service);
      continue;
    }
    const error = "error" in entry ? entry.error : undefined;
    const one =
      record.signal === "span"
        ? writeSpan(c, record, columns, error)
        : writeLog(c, record, columns, error);
    if (one !== undefined) {
      written.push(one);
      if (error !== undefined) {
        failed.add(error.issue);
      }
    }
  }
  for (const id of failed) {
    const row = c.get("SELECT * FROM issues WHERE id = ?", id);
    if (row !== undefined) {
      written.push({ type: "issue", issue: issueOf(row) });
    }
  }
  return written;
};

// --- reading ---------------------------------------------------------------------------------

/** The time the newest `SCAN` rows of a filter's time begin at, where there are more. */
const newest = (c: Connection, table: "spans" | "logs", filter: Filter): bigint | undefined => {
  const column = table === "spans" ? "start_ns" : "time_ns";
  const time = cursorIn(filter.cursor)?.[0];
  const clauses = where([
    ...between(column, filter),
    time === undefined ? undefined : [`${column} <= ?`, [time]],
  ]);
  const row = c.get(
    `SELECT ${column} AS at FROM ${table} ${clauses.sql} ORDER BY ${column} DESC LIMIT 1 OFFSET ${SCAN}`,
    ...clauses.values,
  );
  return row === undefined ? undefined : nanos(row, "at");
};

/** How far back a page looks: all the way, where an index leads it. */
const floorOf = (c: Connection, table: "spans" | "logs", filter: Filter): bigint | undefined =>
  isPlain(filter) || isNarrow(filter) ? undefined : newest(c, table, filter);

/** The filter, over no more than the newest `SCAN` spans of its time. */
const bounded = (c: Connection, filter: Filter): Filter => {
  const floor = isNarrow(filter) ? undefined : newest(c, "spans", filter);
  return floor === undefined ? filter : { ...filter, fromNs: floor };
};

const spansPage = (c: Connection, filter: Filter) => {
  const limit = limitOf(filter);
  const floor = floorOf(c, "spans", filter);
  const clauses = where([
    ...spanClauses(floor === undefined ? filter : { ...filter, fromNs: floor }),
    after(filter.cursor, ["s.start_ns", "s.trace_id", "s.span_id"]),
  ]);
  const rows = c.all(
    `SELECT ${SPAN_COLUMNS} FROM spans s ${clauses.sql}
     ORDER BY s.start_ns DESC, s.trace_id DESC, s.span_id DESC LIMIT ?`,
    ...clauses.values,
    limit + 1,
  );
  return paged(rows.map(spanOf), limit, cursorOfSpan, floor);
};

const logsPage = (c: Connection, filter: Filter) => {
  const limit = limitOf(filter);
  const floor = floorOf(c, "logs", filter);
  const clauses = where([
    ...logClauses(floor === undefined ? filter : { ...filter, fromNs: floor }),
    after(filter.cursor, ["l.time_ns", "l.id"]),
  ]);
  const rows = c.all(
    `SELECT l.* FROM logs l ${clauses.sql} ORDER BY l.time_ns DESC, l.id DESC LIMIT ?`,
    ...clauses.values,
    limit + 1,
  );
  return paged(rows.map(logOf), limit, cursorOfLog, floor);
};

const readTrace = (c: Connection, given: string): Schemas.Trace | undefined => {
  const traceId = given.toLowerCase();
  const whole = c.get(
    `SELECT count(*) AS spans, min(start_ns) AS first, max(start_ns + duration_ns) AS last
     FROM spans WHERE trace_id = ?`,
    traceId,
  );
  const logs = c
    .all("SELECT * FROM logs WHERE trace_id = ? ORDER BY time_ns, id LIMIT ?", traceId, TRACE_LOGS)
    .map(logOf);
  const count = whole === undefined ? 0 : number(whole, "spans");
  if (whole === undefined || count === 0) {
    const [first] = logs;
    const last = logs.at(-1);
    return first === undefined || last === undefined
      ? undefined
      : {
          traceId,
          startNs: first.timeNs,
          durationNs: Number(BigInt(last.timeNs) - BigInt(first.timeNs)),
          services: [...new Set(logs.map(({ service }) => service))],
          spans: [],
          logs,
        };
  }
  const spans = c
    .all(
      "SELECT s.* FROM spans s WHERE s.trace_id = ? ORDER BY s.start_ns, s.id LIMIT ?",
      traceId,
      TRACE_SPANS,
    )
    .map(detailOf);
  return {
    traceId,
    startNs: nanos(whole, "first").toString(),
    durationNs: Number(nanos(whole, "last") - nanos(whole, "first")),
    services: [...new Set(spans.map(({ service }) => service))],
    spans,
    logs,
    ...(count > spans.length ? { truncated: true } : {}),
  };
};

type MutablePoint = { -readonly [K in keyof MetricPoint]: MetricPoint[K] };

const plus = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined ? right : right === undefined ? left : left + right;

/** Fewer points: the last of each stretch of time, or, of one that counts what is new, their sum. */
const thinned = (
  points: ReadonlyArray<MetricPoint>,
  delta: boolean,
): ReadonlyArray<MetricPoint> => {
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined || points.length <= MAX_POINTS) {
    return points;
  }
  const from = BigInt(first.timeNs);
  const width = (BigInt(last.timeNs) - from) / BigInt(MAX_POINTS) + 1n;
  const kept = new Map<bigint, MutablePoint>();
  for (const point of points) {
    const at = (BigInt(point.timeNs) - from) / width;
    const before = kept.get(at);
    if (before === undefined || !delta) {
      kept.set(at, { ...point });
      continue;
    }
    before.timeNs = point.timeNs;
    Object.assign(
      before,
      definedOf({
        value: plus(before.value, point.value),
        count: plus(before.count, point.count),
        sum: plus(before.sum, point.sum),
        buckets:
          before.buckets?.length === point.buckets?.length
            ? before.buckets?.map((count, index) => count + (point.buckets?.[index] ?? 0))
            : point.buckets,
        bounds: point.bounds,
      }),
    );
  }
  return [...kept.values()];
};

const pointOf = (row: Row): MetricPoint => ({
  timeNs: nanos(row, "time_ns").toString(),
  ...definedOf({
    value: maybeNumber(row, "value"),
    count: maybeNumber(row, "count"),
    sum: maybeNumber(row, "sum"),
    bounds: numbersOf(row, "bounds"),
    buckets: numbersOf(row, "buckets"),
  }),
});

const metricKindOf = (kind: string) => (kind === "gauge" || kind === "sum" ? kind : "histogram");

const metricsPage = (c: Connection, filter: Filter): Schemas.MetricPage => {
  const limit = limitOf(filter);
  const from = cursorIn(filter.cursor)?.[0];
  const clauses = where([
    filter.fromNs === undefined ? undefined : ["m.last_ns >= ?", [filter.fromNs]],
    from === undefined ? undefined : ["m.id > ?", [from]],
    eq("m.name", filter.name),
    eq("m.service", filter.service),
    ...containing("m.name", filter.q),
    ...having("m.attributes", filter),
  ]);
  const rows = c.all(
    `SELECT m.* FROM series m ${clauses.sql} ORDER BY m.id LIMIT ?`,
    ...clauses.values,
    limit + 1,
  );
  const items = rows.slice(0, limit).map((row): Schemas.MetricSeries => {
    const within = where([["series = ?", [nanos(row, "id")]], ...between("time_ns", filter)]);
    const points = c
      .all(
        `SELECT * FROM points ${within.sql} ORDER BY time_ns DESC LIMIT ?`,
        ...within.values,
        filter.name === undefined ? 1 : POINTS,
      )
      .toReversed()
      .map(pointOf);
    const unit = text(row, "unit");
    return {
      name: text(row, "name"),
      kind: metricKindOf(text(row, "kind")),
      ...(unit === "" ? {} : { unit }),
      service: text(row, "service"),
      attributes: attributesOf(row, "attributes"),
      points: thinned(points, number(row, "delta") === 1),
    };
  });
  const last = rows[limit - 1];
  return rows.length > limit && last !== undefined
    ? { items, next: `${nanos(last, "id")}.` }
    : { items };
};

/** An issue is of every run, thread and project it was seen in: its spans and its logs say which. */
const seenIn = (
  column: "run" | "thread" | "project",
  value: string | undefined,
): Clause | undefined =>
  value === undefined
    ? undefined
    : [
        `(EXISTS (SELECT 1 FROM spans s WHERE s.issue = issues.id AND s.${column} = ?)
          OR EXISTS (SELECT 1 FROM logs l WHERE l.issue = issues.id AND l.${column} = ?))`,
        [value, value],
      ];

const issuesPage = (c: Connection, filter: Filter): Schemas.IssuePage => {
  const limit = limitOf(filter);
  const clauses = where([
    ...between("last_ns", filter),
    eq("id", filter.issue),
    eq("service", filter.service),
    eq("status", filter.state),
    seenIn("run", filter.run),
    seenIn("thread", filter.thread),
    seenIn("project", filter.project),
    ...containing("type || ' ' || message", filter.q),
    after(filter.cursor, ["last_ns", "id"]),
  ]);
  const rows = c.all(
    `SELECT * FROM issues ${clauses.sql} ORDER BY last_ns DESC, id DESC LIMIT ?`,
    ...clauses.values,
    limit + 1,
  );
  return paged(rows.map(issueOf), limit, ({ lastSeenNs, id }) => `${lastSeenNs}.${id}`);
};

const readIssue = (c: Connection, id: string, now: bigint): Schemas.IssueDetail | undefined => {
  const row = c.get("SELECT * FROM issues WHERE id = ?", id);
  if (row === undefined) {
    return undefined;
  }
  const oldest = c.get("SELECT min(time_ns) AS first FROM sightings WHERE issue = ?", id);
  const first = oldest === undefined || oldest["first"] === null ? now : nanos(oldest, "first");
  const until = nanos(row, "last_ns") > now ? nanos(row, "last_ns") : now;
  // Whole minutes, and the last bucket has the last moment.
  const minutes = (until - first) / (MINUTE_NS * BigInt(TREND)) + 1n;
  const width = minutes * MINUTE_NS;
  const start = until - width * BigInt(TREND) + 1n;
  const counts = new Map(
    c
      .all(
        `SELECT (time_ns - ?) / ? AS bucket, count(*) AS count FROM sightings
         WHERE issue = ? AND time_ns >= ? GROUP BY 1`,
        start,
        width,
        id,
        start,
      )
      .map((each) => [number(each, "bucket"), number(each, "count")]),
  );
  const samples = c
    .all(
      `SELECT ${SPAN_COLUMNS} FROM spans s JOIN (
         SELECT trace_id, span_id, max(time_ns) AS at FROM (
           SELECT * FROM sightings WHERE issue = ? AND span_id IS NOT NULL
           ORDER BY time_ns DESC LIMIT 100
         ) GROUP BY trace_id, span_id ORDER BY at DESC LIMIT ?
       ) e ON s.trace_id = e.trace_id AND s.span_id = e.span_id ORDER BY e.at DESC`,
      id,
      SAMPLES,
    )
    .map(spanOf);
  return {
    ...issueOf(row),
    ...definedOf({ stack: maybeText(row, "stack") }),
    trend: Array.from({ length: TREND }, (_, bucket) => ({
      startNs: (start + width * BigInt(bucket)).toString(),
      count: counts.get(bucket) ?? 0,
    })),
    samples,
  };
};

const scoresPage = (c: Connection, filter: Filter): Schemas.ScorePage => {
  const limit = limitOf(filter);
  const clauses = where([
    ...between("time_ns", filter),
    eq("trace_id", filter.traceId?.toLowerCase()),
    eq("run", filter.run),
    eq("name", filter.name),
    after(filter.cursor, ["time_ns", "id"]),
  ]);
  const rows = c.all(
    `SELECT * FROM scores ${clauses.sql} ORDER BY time_ns DESC, id DESC LIMIT ?`,
    ...clauses.values,
    limit + 1,
  );
  return paged(rows.map(scoreOf), limit, ({ timeNs, id }) => `${timeNs}.${id}`);
};

/** The facets that are columns of a span; any other is an attribute. */
const FACET_COLUMNS = new Set([
  "service",
  "name",
  "status",
  "kind",
  "operation",
  "provider",
  "model",
  "tool",
  "project",
  "user",
  "run",
  "thread",
  "issue",
]);

/** An attribute's JSON as a filter takes it back: a text without its quotes. */
const plainValue = (json: string): string => {
  if (!json.startsWith('"')) {
    return json;
  }
  const value: unknown = JSON.parse(json);
  return typeof value === "string" ? value : json;
};

const readFacet = (c: Connection, filter: Filter, key: string): Facet => {
  if (key === "severity") {
    const clauses = where(logClauses(filter));
    const counts = new Map<Severity, number>();
    for (const row of c.all(
      `SELECT l.severity AS value, count(*) AS count FROM logs l ${clauses.sql} GROUP BY 1`,
      ...clauses.values,
    )) {
      const severity = severityOf(number(row, "value"));
      counts.set(severity, (counts.get(severity) ?? 0) + number(row, "count"));
    }
    return { key, values: [...counts].map(([value, count]) => ({ value, count })) };
  }
  const isColumn = FACET_COLUMNS.has(key);
  const path = pathOf(key);
  if (!isColumn && path === undefined) {
    return { key, values: [] };
  }
  const clauses = where(spanClauses(filter));
  const rows = c.all(
    `SELECT value, count(*) AS count FROM (
       SELECT ${isColumn ? `s.${key}` : "s.attributes -> ?"} AS value FROM spans s ${clauses.sql}
     ) WHERE value IS NOT NULL GROUP BY value ORDER BY count DESC, value LIMIT ${FACET_VALUES}`,
    ...(isColumn || path === undefined ? [] : [path]),
    ...clauses.values,
  );
  return {
    key,
    values: rows.map((row) => ({
      value:
        key === "status"
          ? (STATUSES[number(row, "value")] ?? "unset")
          : isColumn
            ? text(row, "value")
            : plainValue(text(row, "value")),
      count: number(row, "count"),
    })),
  };
};

/**
 * What called a span: its parent's node. What a service does within a call of its own, of a model or
 * a tool, is not called by that: it is the service's still.
 */
const CALLER = `coalesce(
  (SELECT CASE WHEN p.service = s.service AND s.node LIKE 'service:%' THEN s.node ELSE p.node END
   FROM spans p WHERE p.trace_id = s.trace_id AND p.span_id = s.parent_span_id),
  CASE WHEN s.node LIKE 'service:%' THEN NULL ELSE 'service:' || s.service END)`;

const GROUPS: Readonly<Record<Group, string>> = {
  service: "s.service",
  node: "s.node",
  caller: CALLER,
  provider: "s.provider",
  model: "s.model",
  tool: "s.tool",
};

/** The most groups an answer has: the largest, where it is not of buckets. */
const MAX_GROUPS = 1000;

/** The nearest rank: the duration of the span so far among its group. */
const at = (percent: number): string =>
  `max(CASE WHEN place = (total * ${percent} + 99) / 100 THEN d END) AS p${percent}`;

const readAggregate = (
  c: Connection,
  filter: Filter,
  { by = [], bucketNs, originNs = 0n, bounds = [], only }: AggregateOptions,
): ReadonlyArray<Aggregate> => {
  const keys = by.map((_, index) => `k${index}`);
  const group = [...keys, "bucket"].join(", ");
  const clauses = where([
    ...spanClauses(filter),
    only === "models" ? ["s.node >= 'model:' AND s.node < 'model;'", []] : undefined,
    only === "tools" ? ["s.node >= 'tool:' AND s.node < 'tool;'", []] : undefined,
  ]);
  const cells = [...bounds, undefined].map((_, index) =>
    index === 0
      ? "sum(d <= ?) AS c0"
      : index === bounds.length
        ? `sum(d > ?) AS c${index}`
        : `sum(d > ? AND d <= ?) AS c${index}`,
  );
  const cellValues = bounds.flatMap((bound) => [bound, bound]);
  // The one scan of the table, then the place of each span among those of its group by duration.
  const rows = c.all(
    `WITH scan AS MATERIALIZED (
       SELECT ${by.map((each, index) => `${GROUPS[each]} AS k${index}, `).join("")}
         ${only === "entries" ? `${CALLER} AS caller, s.node AS node,` : ""}
         ${bucketNs === undefined ? "0" : "(s.start_ns - ?) / ?"} AS bucket,
         s.duration_ns AS d, s.status AS status, s.input_tokens AS input, s.output_tokens AS output,
         s.cached_tokens AS cached, s.cost AS cost
       FROM spans s ${clauses.sql}
     ), placed AS (
       SELECT *, row_number() OVER (PARTITION BY ${group} ORDER BY d) AS place,
         count(*) OVER (PARTITION BY ${group}) AS total
       FROM scan ${only === "entries" ? "WHERE caller IS NOT node" : ""}
     )
     SELECT ${group}, count(*) AS count, sum(status = 2) AS errors, ${at(50)}, ${at(95)}, ${at(99)},
       sum(input) AS input, sum(output) AS output, sum(cached) AS cached, sum(cost) AS cost
       ${bounds.length === 0 ? "" : `, ${cells.join(", ")}`}
     FROM placed GROUP BY ${group} ORDER BY bucket, count(*) DESC, ${group} LIMIT ${MAX_GROUPS}`,
    ...(bucketNs === undefined ? [] : [originNs, bucketNs]),
    ...clauses.values,
    ...cellValues,
  );
  return rows.map((row) => ({
    keys: keys.map((key) => maybeText(row, key)),
    bucket: number(row, "bucket"),
    count: number(row, "count"),
    errors: number(row, "errors"),
    p50: number(row, "p50"),
    p95: number(row, "p95"),
    p99: number(row, "p99"),
    inputTokens: number(row, "input"),
    outputTokens: number(row, "output"),
    cachedTokens: number(row, "cached"),
    cost: number(row, "cost"),
    cells: bounds.length === 0 ? [] : cells.map((_, index) => number(row, `c${index}`)),
  }));
};

/** A page of what is known of spans, for `attributes`: `before` is where the last one ended. */
const readAttributes = (
  c: Connection,
  filter: Filter,
  except: Filter | undefined,
  before: string | undefined,
  limit: number,
  resourcesRead: Map<string, Attributes>,
) => {
  const excluded = except === undefined ? undefined : where(spanClauses(except));
  const clauses = where([
    ...spanClauses(filter),
    excluded === undefined
      ? undefined
      : // NULL where a column it asks of has nothing: that is not a match either.
        [`(${excluded.sql.replace(/^WHERE /, "") || "1"}) IS NOT TRUE`, excluded.values],
    after(before, ["s.start_ns", "s.trace_id", "s.span_id"]),
  ]);
  const rows = c.all(
    `SELECT s.start_ns, s.trace_id, s.span_id, s.service, s.name, s.kind, s.status, s.attributes,
       s.resource
     FROM spans s ${clauses.sql}
     ORDER BY s.start_ns DESC, s.trace_id DESC, s.span_id DESC LIMIT ?`,
    ...clauses.values,
    limit,
  );
  const last = rows.at(-1);
  return {
    items: rows.map((row): Attributes => {
      const json = text(row, "resource");
      let resource = resourcesRead.get(json);
      if (resource === undefined) {
        resource = attributesOf(row, "resource");
        resourcesRead.set(json, resource);
      }
      return {
        ...resource,
        ...attributesOf(row, "attributes"),
        service: text(row, "service"),
        name: text(row, "name"),
        kind: text(row, "kind"),
        status: STATUSES[number(row, "status")] ?? "unset",
      };
    }),
    next:
      last === undefined || rows.length < limit
        ? undefined
        : cursorOfSpan({
            startNs: nanos(last, "start_ns").toString(),
            traceId: text(last, "trace_id"),
            spanId: text(last, "span_id"),
          }),
  };
};

// --- opening ---------------------------------------------------------------------------------

const failed = (operation: string) => (cause: unknown) =>
  isTelemetryError(cause)
    ? cause
    : new TelemetryError({ operation, reason: isBusy(cause) ? "busy" : "failed", cause });

/** Takes the write lock, or says that another has it. */
const begin = (c: Connection): boolean => {
  try {
    c.db.exec("BEGIN IMMEDIATE");
    return true;
  } catch (error) {
    if (isBusy(error)) {
      return false;
    }
    throw error;
  }
};

/**
 * One write transaction. The lock is asked for without waiting inside SQLite, and asked for again
 * after a pause on the event loop, for `BUSY_MILLIS` in all.
 */
const transaction = <A>(
  c: Connection,
  operation: string,
  body: () => A,
): Effect.Effect<A, TelemetryError> => {
  const attempt = Effect.try({
    try: () => {
      if (!begin(c)) {
        return Option.none<A>();
      }
      try {
        const value = body();
        c.db.exec("COMMIT");
        return Option.some(value);
      } catch (error) {
        if (c.db.isTransaction) {
          c.db.exec("ROLLBACK");
        }
        throw error;
      }
    },
    catch: failed(operation),
  });
  const next = (waited: number): Effect.Effect<A, TelemetryError> =>
    Effect.flatMap(attempt, (done) => {
      if (Option.isSome(done)) {
        return Effect.succeed(done.value);
      }
      const pause = Math.min(100, 5 + waited / 4);
      return waited >= BUSY_MILLIS
        ? Effect.fail(
            new TelemetryError({
              operation,
              reason: "busy",
              detail: "Another process holds the telemetry file's lock.",
            }),
          )
        : Effect.flatMap(Effect.sleep(pause), () => next(waited + pause));
    });
  return next(0);
};

const migrate = (c: Connection, filename: string) =>
  transaction(c, "open", () => {
    const row = c.get("SELECT user_version AS version FROM pragma_user_version");
    const version = row === undefined ? 0 : number(row, "version");
    if (version > SCHEMA_VERSION) {
      throw new TelemetryError({
        operation: "open",
        reason: "version",
        detail: `${filename} is at version ${version}; this Nest reads up to ${SCHEMA_VERSION}.`,
      });
    }
    for (const migration of MIGRATIONS.slice(version)) {
      c.db.exec(migration);
    }
    c.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });

/** Its tables with a time, in the order they are pruned, and what a row is found by. */
const PRUNABLE = [
  ["spans", "start_ns", "id"],
  ["logs", "time_ns", "id"],
  ["points", "time_ns", "series, time_ns"],
  ["sightings", "time_ns", "id"],
  ["scores", "time_ns", "id"],
  ["issues", "last_ns", "id"],
] as const;
/** Those there are many rows of, which `keep` is for. */
const MANY = new Set<string>(["spans", "logs", "points", "sightings"]);

const prune = Effect.fnUntraced(function* (
  writer: Connection,
  { before, keep }: PruneOptions,
): Effect.fn.Return<number, TelemetryError> {
  let deleted = 0;
  for (const [table, time, key] of PRUNABLE) {
    let limit = before;
    if (keep !== undefined && MANY.has(table)) {
      const oldest = yield* Effect.try({
        try: () =>
          writer.get(
            `SELECT ${time} AS at FROM ${table} ORDER BY ${time} DESC LIMIT 1 OFFSET ?`,
            keep,
          ),
        catch: failed("prune"),
      });
      const at = oldest === undefined ? undefined : nanos(oldest, "at") + 1n;
      limit = at === undefined || at < limit ? limit : at;
    }
    while (true) {
      const { changes } = yield* transaction(writer, "prune", () =>
        writer.run(
          `DELETE FROM ${table} WHERE (${key}) IN
             (SELECT ${key} FROM ${table} WHERE ${time} < ? ORDER BY ${time} LIMIT ?)`,
          limit,
          PRUNED,
        ),
      );
      deleted += changes;
      if (changes > 0) {
        // The disk gets it back when it can: never a reason to fail.
        yield* Effect.ignore(
          Effect.try(() => {
            writer.db.exec(`PRAGMA incremental_vacuum(${VACUUMED})`);
          }),
        );
      }
      if (changes < PRUNED) {
        break;
      }
      // Whatever waits in this process goes between two transactions, and other processes too.
      yield* Effect.sleep(5);
    }
  }
  yield* transaction(writer, "prune", () =>
    writer.run(
      "DELETE FROM series WHERE last_ns < ? AND NOT EXISTS (SELECT 1 FROM points WHERE series = series.id)",
      before,
    ),
  );
  return deleted;
});

const read = <A>(operation: string, body: () => A): Effect.Effect<A, TelemetryError> =>
  Effect.try({ try: body, catch: failed(operation) });

const IN_MEMORY = ":memory:";

/** Opens the file, or a database in memory, and brings it to this version. */
const openConnections = Effect.fnUntraced(function* (filename: string) {
  const path = filename === IN_MEMORY ? filename : resolve(filename);
  const connections = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (path !== IN_MEMORY) {
          mkdirSync(dirname(path), { recursive: true });
        }
        const sqlite = loadSqlite();
        const writer = connect(sqlite, path);
        if (path === IN_MEMORY) {
          // Each connection to it would be a database of its own.
          return { writer, reader: writer };
        }
        try {
          return { writer, reader: connect(sqlite, path) };
        } catch (error) {
          writer.db.close();
          throw error;
        }
      },
      catch: failed("open"),
    }),
    ({ writer, reader }) =>
      Effect.sync(() => {
        for (const { db } of new Set([reader, writer])) {
          db.close();
        }
      }),
  );
  // From here a transaction asks for the lock without waiting for it inside SQLite.
  connections.writer.db.exec("PRAGMA busy_timeout = 0");
  yield* migrate(connections.writer, path);
  return connections;
});

export const open: (
  options: Options,
) => Effect.Effect<TelemetryStore["Service"], TelemetryError, Scope.Scope> = Effect.fnUntraced(
  function* ({ filename }: Options) {
    const { writer, reader } = yield* openConnections(filename);

    return TelemetryStore.of({
      insert: (batch) => transaction(writer, "insert", () => writeBatch(writer, batch)),
      spans: (filter) => read("spans", () => spansPage(reader, filter)),
      trace: (traceId) => read("trace", () => Option.fromUndefinedOr(readTrace(reader, traceId))),
      logs: (filter) => read("logs", () => logsPage(reader, filter)),
      metrics: (filter) => read("metrics", () => metricsPage(reader, filter)),
      issues: (filter) => read("issues", () => issuesPage(reader, filter)),
      issue: (id, now) => read("issue", () => Option.fromUndefinedOr(readIssue(reader, id, now))),
      setIssue: (id, status, now) =>
        transaction(writer, "setIssue", () => {
          writer.run(
            "UPDATE issues SET status = ?, resolved_ns = ? WHERE id = ?",
            status,
            status === "resolved" ? now : null,
            id,
          );
          const row = writer.get("SELECT * FROM issues WHERE id = ?", id);
          return row === undefined ? Option.none() : Option.some(issueOf(row));
        }),
      score: (input) =>
        transaction(writer, "score", () => {
          const found =
            input.traceId === undefined && input.run !== undefined
              ? writer.get(
                  "SELECT trace_id FROM spans WHERE run = ? ORDER BY start_ns DESC LIMIT 1",
                  input.run,
                )
              : undefined;
          const traceId =
            input.traceId?.toLowerCase() ??
            (found === undefined ? undefined : text(found, "trace_id"));
          if (traceId === undefined) {
            throw new TelemetryError({
              operation: "score",
              reason: input.run === undefined ? "invalid" : "not_found",
              detail:
                input.run === undefined
                  ? "A score is of a trace or a run: give its traceId, or run."
                  : `There is no trace of run ${input.run}.`,
            });
          }
          const { id, timeNs, name, value, spanId, run, comment, source } = input;
          writer.run(
            `INSERT INTO scores (id, trace_id, span_id, run, name, value, comment, source, time_ns)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            traceId,
            spanId ?? null,
            run ?? null,
            name,
            value,
            comment ?? null,
            source ?? null,
            timeNs,
          );
          return {
            id,
            traceId,
            name,
            value,
            timeNs: timeNs.toString(),
            ...definedOf({ spanId, run, comment, source }),
          };
        }),
      scores: (filter) => read("scores", () => scoresPage(reader, filter)),
      facets: (filter, keys) =>
        Effect.flatMap(
          read("facets", () => bounded(reader, filter)),
          (within) =>
            Effect.forEach(keys, (key) =>
              // Each a scan: what else waits goes between them.
              Effect.andThen(
                Effect.yieldNow,
                read("facets", () => readFacet(reader, within, key)),
              ),
            ),
        ),
      aggregate: (filter, options) =>
        // A view asks for two: what else waits goes between them.
        Effect.andThen(
          Effect.yieldNow,
          read("aggregate", () => readAggregate(reader, bounded(reader, filter), options)),
        ),
      attributes: (filter, { except, limit }) => {
        const resourcesRead = new Map<string, Attributes>();
        return Stream.unwrap(
          Effect.map(
            read("attributes", () => bounded(reader, filter)),
            (within) =>
              Stream.paginate(
                { before: undefined as string | undefined, left: limit },
                ({ before, left }) =>
                  Effect.andThen(
                    Effect.yieldNow,
                    read("attributes", () => {
                      const { items, next } = readAttributes(
                        reader,
                        within,
                        except,
                        before,
                        Math.min(CHUNK, left),
                        resourcesRead,
                      );
                      const rest = left - items.length;
                      return [
                        [items],
                        next === undefined || rest <= 0
                          ? Option.none()
                          : Option.some({ before: next, left: rest }),
                      ] as const;
                    }),
                  ),
              ),
          ),
        );
      },
      count: read("count", () => {
        const row = reader.get(
          `SELECT (SELECT count(*) FROM spans) AS spans, (SELECT count(*) FROM logs) AS logs,
             (SELECT count(*) FROM points) AS metrics, (SELECT count(*) FROM issues) AS issues`,
        );
        const of = (column: string) => (row === undefined ? 0 : number(row, column));
        return {
          spans: of("spans"),
          logs: of("logs"),
          metrics: of("metrics"),
          issues: of("issues"),
        };
      }),
      prune: (options) => prune(writer, options),
    });
  },
);

export const layer = (options: Options): Layer.Layer<TelemetryStore, TelemetryError> =>
  Layer.effect(TelemetryStore, open(options));
