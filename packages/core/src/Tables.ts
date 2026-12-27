// The tables of a store, as data: what an adapter (`StorageAdapter`) makes and finds rows in. A row's
// own value is JSON in `doc`; its other columns repeat what it is found and ordered by.
//
// A table or column added here is made by each adapter's `prepare` in a store that lacks it, so a
// column added to a table that shipped must be `nullable`. What rows then need is a migration of
// `Migrations.ts`.

export interface Column {
  readonly type: "text" | "integer";
  readonly nullable?: boolean;
}

/** An index. None is unique: Nest checks what must be, inside its transaction. */
export interface Index {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
}

export interface Table {
  readonly name: string;
  readonly columns: Readonly<Record<string, Column>>;
  /** The columns that name one row. */
  readonly key: ReadonlyArray<string>;
  readonly indexes: ReadonlyArray<Index>;
}

const text: Column = { type: "text" };
const integer: Column = { type: "integer" };
const optionalText: Column = { type: "text", nullable: true };
const optionalInteger: Column = { type: "integer", nullable: true };

const table = (
  name: string,
  key: ReadonlyArray<string>,
  columns: Readonly<Record<string, Column>>,
  indexes: Readonly<Record<string, ReadonlyArray<string>>> = {},
): Table => ({
  name,
  key,
  columns,
  indexes: Object.entries(indexes).map(([suffix, of]) => ({
    name: `${name}_${suffix}`,
    columns: of,
  })),
});

export const events = table(
  "events",
  ["gseq"],
  {
    gseq: integer,
    stream_kind: text,
    stream_id: text,
    seq: integer,
    type: text,
    at: text,
    project: text,
    thread_id: text,
    run_id: optionalText,
    payload: text,
  },
  {
    stream: ["stream_kind", "stream_id", "seq"],
    project: ["project", "gseq"],
    thread: ["thread_id", "gseq"],
    run: ["run_id", "gseq"],
  },
);

export const threads = table(
  "threads",
  ["id"],
  {
    id: text,
    project: text,
    key: optionalText,
    archived: integer,
    deleted_at: optionalText,
    status: text,
    created_at: text,
    updated_at: text,
    doc: text,
  },
  { key: ["project", "key"], updated: ["updated_at"] },
);

export const runs = table(
  "runs",
  ["id"],
  {
    id: text,
    thread_id: text,
    project: text,
    preset: optionalText,
    job: optionalText,
    state: text,
    parent_run: optionalText,
    root_run: text,
    depth: integer,
    idempotency_key: optionalText,
    supersede_key: optionalText,
    gseq: integer,
    created_at: text,
    updated_at: text,
    ended_at: optionalText,
    doc: text,
  },
  {
    thread: ["thread_id", "gseq"],
    parent: ["parent_run"],
    root: ["root_run"],
    state: ["state"],
    gseq: ["gseq"],
    created: ["created_at", "gseq"],
    key: ["idempotency_key", "gseq"],
  },
);

export const steers = table(
  "steers",
  ["id"],
  {
    id: text,
    run_id: text,
    thread_id: text,
    project: text,
    status: text,
    idempotency_key: optionalText,
    gseq: integer,
    doc: text,
  },
  {
    key: ["run_id", "idempotency_key"],
    run: ["run_id", "gseq"],
    thread: ["thread_id", "gseq"],
    status: ["status", "gseq"],
  },
);

// `place` is where a row comes among those made before and after it, whatever the clock said.

export const requests = table(
  "requests",
  ["id"],
  {
    id: text,
    run_id: text,
    thread_id: text,
    project: text,
    kind: text,
    status: text,
    created_at: text,
    place: integer,
    doc: text,
  },
  { run: ["run_id", "status"], thread: ["thread_id", "status"] },
);

export const runLeases = table(
  "run_leases",
  ["run_id"],
  { run_id: text, owner: text, expires_at: integer },
  { owner: ["owner"] },
);

export const runWaits = table("run_waits", ["run_id"], {
  run_id: text,
  wait_id: text,
  mode: text,
  fail_fast: integer,
  timeout_at: optionalInteger,
  doc: text,
});

export const runWaitTargets = table(
  "run_wait_targets",
  ["target_run", "waiter_run"],
  { target_run: text, waiter_run: text },
  { waiter: ["waiter_run"] },
);

export const outbox = table(
  "outbox",
  ["id"],
  {
    id: text,
    kind: text,
    dedupe_key: optionalText,
    run_at: integer,
    lease_owner: optionalText,
    /** 0 for one nobody leases. */
    lease_expires_at: integer,
    attempts: integer,
    last_error: optionalText,
    place: integer,
    doc: text,
  },
  { due: ["run_at"], dedupe: ["dedupe_key"] },
);

export const schedules = table(
  "schedules",
  ["id"],
  {
    id: text,
    project: text,
    thread_id: optionalText,
    enabled: integer,
    next_run_at: optionalInteger,
    owner_run: optionalText,
    created_at: text,
    place: integer,
    doc: text,
  },
  { due: ["enabled", "next_run_at"] },
);

export const scheduleExecutions = table(
  "schedule_executions",
  ["id"],
  { id: text, schedule_id: text, state: text, place: integer, doc: text },
  { schedule: ["schedule_id", "state"], state: ["state"] },
);

export const follows = table(
  "follows",
  ["id"],
  {
    id: text,
    project: text,
    thread_id: text,
    state: text,
    ended_at: optionalText,
    place: integer,
    doc: text,
  },
  { state: ["state"], ended: ["ended_at"] },
);

export const signals = table(
  "signals",
  ["project", "id"],
  { project: text, id: text, seq: integer, name: text, payload: optionalText, at: text },
  { name: ["project", "name", "seq"], at: ["at"] },
);

export const workspaces = table(
  "workspaces",
  ["id"],
  { id: text, thread_id: text, project: text, doc: text },
  { thread: ["thread_id"] },
);

export const cooldowns = table("model_cooldowns", ["model"], {
  model: text,
  until: integer,
  reason: optionalText,
  window: optionalText,
});

export const settings = table("settings", ["key"], { key: text, doc: text });

export const workers = table("workers", ["id"], {
  id: integer,
  owner: text,
  expires_at: integer,
  since: text,
});

/** Numbers that only go up: the last `place` and signal given, and the version of the rows. */
export const counters = table("counters", ["name"], { name: text, value: integer });

/** Every table of a store. */
export const TABLES: ReadonlyArray<Table> = [
  events,
  threads,
  runs,
  steers,
  requests,
  runLeases,
  runWaits,
  runWaitTargets,
  outbox,
  schedules,
  scheduleExecutions,
  follows,
  signals,
  workspaces,
  cooldowns,
  settings,
  workers,
  counters,
];
