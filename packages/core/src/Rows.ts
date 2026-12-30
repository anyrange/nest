// The store's rows, typed, over an adapter's tables (`StorageAdapter`): each decoded with its schema
// as it is read, since another process or another Nest may have written it. `Store.ts` makes its
// service of these and holds the rules; what a row is found by is only here.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import { frozen } from "./frozen.ts";
import * as Records from "./Records.ts";
import type {
  Awaitable,
  Condition,
  Order,
  Query,
  Reader,
  Row,
  StorageTx,
  Where,
} from "./StorageAdapter.ts";
import * as Tables from "./Tables.ts";

// --- failures --------------------------------------------------------------------------------

/** What went wrong with rows, before `Store` says in which of its operations. */
export class Failure extends Error {
  readonly _tag = "StoreFailure";
  readonly reason: "busy" | "corrupt" | "failed" | "invalid" | "version";
  readonly detail: string | undefined;
  constructor(reason: Failure["reason"], detail?: string, options?: { readonly cause?: unknown }) {
    super(detail ?? reason, { cause: options?.cause });
    this.reason = reason;
    this.detail = detail;
  }
}

export const isFailure = (cause: unknown): cause is Failure =>
  Predicate.isTagged(cause, "StoreFailure");

export const failedBy = (cause: unknown): Failure =>
  isFailure(cause) ? cause : new Failure("failed", undefined, { cause });

const corrupt = (what: string, cause?: unknown): Failure =>
  new Failure("corrupt", `a stored ${what} does not decode`, { cause });

export type Read<A> = Effect.Effect<A, Failure>;

/**
 * Asks an adapter, and makes something of its answer. One that answers at once costs no turn of the
 * event loop; one that is waited for is waited for to its end, so that what comes next, a rollback
 * even, never runs beside it.
 */
export const ask = <A, B>(body: () => Awaitable<A>, then: (answer: A) => B): Read<B> =>
  Effect.suspend(() => {
    try {
      const answer = body();
      return Predicate.isPromise(answer)
        ? Effect.uninterruptible(
            Effect.tryPromise({ try: async () => then(await answer), catch: failedBy }),
          )
        : Effect.succeed(then(answer));
    } catch (error) {
      return Effect.fail(failedBy(error));
    }
  });

const nothing = (): void => {};

// --- decoding --------------------------------------------------------------------------------

const decoder = <A>(schema: Schema.Codec<A, unknown>, what: string) => {
  const decode = Schema.decodeUnknownExit(schema);
  return (row: unknown): A => {
    const exit = decode(row);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw corrupt(what, exit.cause);
  };
};

/** The JSON of the rows a reader keeps decoded, in characters, in each half of its cache. */
const KEPT = 4_000_000;

const json = (value: unknown): string => JSON.stringify(value) ?? "null";

interface Docs<A> {
  readonly read: (row: Row) => A;
  /** The JSON of a row Nest made, which is likely to be read next: the row is frozen. */
  readonly write: (value: A) => string;
}

/**
 * Rows of a table that keeps each row's JSON in `doc`, decoded with the row's schema: once for
 * each text, as most rows read are ones read before and decoding costs far more than reading. The
 * text is the key, so a row that changed, here or in another process, is decoded anew. What is
 * given is shared, and so frozen. The cache is in two halves, the older of which
 * goes when the newer is full; a row found in the older moves to the newer.
 */
const docsOf = <A>(schema: Schema.Codec<A, unknown>, what: string): Docs<A> => {
  const decode = decoder(Schema.fromJsonString(schema), what);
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
  const read = ({ doc }: Row): A => {
    if (typeof doc !== "string") {
      throw corrupt(what);
    }
    const found = recent.get(doc);
    if (found !== undefined) {
      return found;
    }
    const value = older.get(doc) ?? frozen(decode(doc));
    keep(doc, value);
    return value;
  };
  return {
    read,
    write: (value) => {
      const text = json(value);
      keep(text, frozen(value));
      return text;
    },
  };
};

const threadDocs = docsOf(Records.Thread, "thread");
const runDocs = docsOf(Records.Run, "run");
const requestDocs = docsOf(Records.Request, "request");
const steerDocs = docsOf(Records.Steer, "steer");
const waitDocs = docsOf(Records.RunWait, "wait");
const outboxDocs = docsOf(Records.OutboxItem, "outbox row");
const scheduleDocs = docsOf(Records.Schedule, "schedule");
const executionDocs = docsOf(Records.ScheduleExecution, "schedule execution");
const followDocs = docsOf(Records.Follow, "follow");
const workspaceDocs = docsOf(Records.WorkspaceRecord, "workspace");

const NumberIn = (column: string) => {
  const read = decoder(Schema.Struct({ [column]: Schema.Number }), column);
  return (row: Row): number => read(row)[column] ?? 0;
};
const gseqIn = NumberIn("gseq");
const seqIn = NumberIn("seq");
const placeIn = NumberIn("place");
const valueIn = NumberIn("value");

const readLease = decoder(
  Schema.Struct({ run_id: Schema.String, owner: Schema.String, expires_at: Schema.Number }),
  "run lease",
);
const leaseOf = (row: Row): Records.RunLease => {
  const { run_id: run, owner, expires_at: expiresAt } = readLease(row);
  return { run, owner, expiresAt };
};

const readCooldown = decoder(
  Schema.Struct({
    model: Schema.String,
    until: Schema.Number,
    reason: Schema.NullOr(Schema.String),
    window: Schema.NullOr(Schema.String),
  }),
  "cooldown",
);
const cooldownOf = (row: Row): Records.Cooldown => {
  const { model, until, reason, window } = readCooldown(row);
  return {
    model,
    until,
    ...(reason === null ? {} : { reason }),
    ...(window === null ? {} : { window }),
  };
};

const readWorker = decoder(
  Schema.Struct({ owner: Schema.String, expires_at: Schema.Number, since: Schema.String }),
  "worker lease",
);
const workerOf = (row: Row): Records.WorkerLease => {
  const { owner, expires_at: expiresAt, since } = readWorker(row);
  return { owner, expiresAt, since };
};

const readSignal = decoder(
  Schema.Struct({
    seq: Schema.Number,
    id: Schema.String,
    project: Schema.String,
    name: Schema.String,
    payload: Schema.NullOr(Schema.fromJsonString(Schema.Unknown)),
    at: Schema.String,
  }),
  "signal",
);
const signalOf = (row: Row): Records.Signal => {
  const { payload, ...signal } = readSignal(row);
  return { ...signal, ...(row["payload"] === null ? {} : { payload }) };
};

const readSetting = decoder(
  Schema.Struct({ key: Schema.String, doc: Schema.fromJsonString(Schema.Unknown) }),
  "setting",
);
const settingOf = (row: Row): Records.Setting => {
  const { key, doc: value } = readSetting(row);
  return { key, value };
};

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
    throw corrupt("event");
  }
  return frozen({
    gseq,
    stream: { kind, id },
    seq,
    at,
    project,
    thread: thread_id,
    ...(run_id === null ? {} : { run: run_id }),
    event: payloadOf(row["payload"]),
  });
};

const payloadOf = (text: string): Events.Fields => {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch (error) {
    throw corrupt("event", error);
  }
  if (!Events.isFields(read)) {
    throw corrupt("event");
  }
  return read;
};

// --- conditions ------------------------------------------------------------------------------

/** The conditions that are asked for: a filter leaves out what it does not mind. */
const whereOf = (conditions: Readonly<Record<string, Condition | undefined>>): Where =>
  Object.fromEntries(
    Object.entries(conditions).flatMap(([column, condition]) =>
      condition === undefined ? [] : [[column, condition] as const],
    ),
  );

const is = (value: string | number | undefined): Condition | undefined =>
  value === undefined ? undefined : { eq: value };
const oneOf = (values: ReadonlyArray<string> | undefined): Condition | undefined =>
  values === undefined ? undefined : { in: values };
const flag = (value: boolean): number => (value ? 1 : 0);
const flagIs = (value: boolean | undefined): Condition | undefined =>
  value === undefined ? undefined : { eq: flag(value) };

const DOC = ["doc"];
const ONE = 1;
const limitOf = (limit: number | undefined): Pick<Query, "limit"> =>
  limit === undefined ? {} : { limit };
const by = (...columns: ReadonlyArray<string>): ReadonlyArray<Order> =>
  columns.map((column) => ({ column }));

const ACTIVE = Events.RunState.literals.filter((state) => !Events.isSettled(state));

const runWhere = (filter: Records.RunFilter): Where =>
  whereOf({
    project: is(filter.project),
    preset: is(filter.preset),
    job: is(filter.job),
    thread_id: is(filter.thread),
    parent_run: is(filter.parentRun),
    root_run: is(filter.rootRun),
    idempotency_key: is(filter.idempotencyKey),
    supersede_key: is(filter.supersede),
    created_at: filter.since === undefined ? undefined : { gte: filter.since },
    state: oneOf(filter.states),
  });

// --- reads -----------------------------------------------------------------------------------

/** What `events` asks for: matching events after `after`, at most `limit`, in order. */
export interface EventQuery extends Records.EventFilter {
  readonly after: number;
  readonly limit?: number;
}

/** The damaged rows said so far: each once, however often it is come by. */
const told = new Set<string>();

const tellDamaged = (damaged: ReadonlyArray<string>) =>
  Effect.forEach(
    damaged.filter((row) => !told.has(row)),
    (row) => {
      told.add(row);
      return Effect.logError(`Nest: a damaged row of the store is left out: ${row}`);
    },
    { discard: true },
  );

/** Rows read from an adapter: a connection's committed ones, or a transaction's. */
export const readsOf = (reader: Reader) => {
  const all = <A>(table: Tables.Table, query: Query, of: (row: Row) => A) =>
    ask(
      () => reader.find(table.name, query),
      (rows): ReadonlyArray<A> => rows.map(of),
    );
  const first = <A>(table: Tables.Table, query: Query, of: (row: Row) => A) =>
    ask(
      () => reader.find(table.name, { ...query, limit: ONE }),
      ([row]): A | undefined => (row === undefined ? undefined : of(row)),
    );
  const doc = <A>(table: Tables.Table, docs: Docs<A>, where: Where) =>
    first(table, { where, columns: DOC }, docs.read);
  /**
   * The rows of a list that decode. One that does not is that row's trouble alone: it is left out
   * and said once, so that it stops nothing else. Read by itself (`doc`), it fails.
   */
  const list = <A>(
    table: Tables.Table,
    docs: Docs<A>,
    where: Where,
    orderBy: ReadonlyArray<Order>,
    limit?: number,
  ): Read<ReadonlyArray<A>> => {
    const [key = ""] = table.key;
    const damaged: Array<string> = [];
    const read = (row: Row): ReadonlyArray<A> => {
      try {
        return [docs.read(row)];
      } catch (error) {
        if (!isFailure(error) || error.reason !== "corrupt") {
          throw error;
        }
        damaged.push(`${table.name} ${String(row[key])}: ${error.message}`);
        return [];
      }
    };
    return ask(
      () => reader.find(table.name, { where, orderBy, ...limitOf(limit), columns: [key, ...DOC] }),
      (rows) => rows.flatMap(read),
    ).pipe(Effect.tap(() => tellDamaged(damaged)));
  };

  return {
    lastSeq: (stream: Events.StreamRef) =>
      Effect.map(
        first(
          Tables.events,
          {
            where: { stream_kind: { eq: stream.kind }, stream_id: { eq: stream.id } },
            orderBy: [{ column: "seq", desc: true }],
            columns: ["seq"],
          },
          seqIn,
        ),
        (seq) => seq ?? -1,
      ),
    /** The last event's `gseq`, 0 before the first. */
    head: Effect.map(
      first(
        Tables.events,
        { orderBy: [{ column: "gseq", desc: true }], columns: ["gseq"] },
        gseqIn,
      ),
      (gseq) => gseq ?? 0,
    ),
    events: (query: EventQuery) =>
      all(
        Tables.events,
        {
          where: whereOf({
            gseq: { gt: query.after },
            project: is(query.project),
            thread_id: is(query.thread),
            run_id: is(query.run),
            type: oneOf(query.types),
          }),
          orderBy: by("gseq"),
          ...limitOf(query.limit),
        },
        eventOf,
      ),
    streamEvents: (stream: Events.StreamRef, after: number, limit: number | undefined) =>
      all(
        Tables.events,
        {
          where: {
            stream_kind: { eq: stream.kind },
            stream_id: { eq: stream.id },
            seq: { gt: after },
          },
          orderBy: by("seq"),
          ...limitOf(limit),
        },
        eventOf,
      ),

    thread: (id: string) => doc(Tables.threads, threadDocs, { id: { eq: id } }),
    threadByKey: (project: string, key: string) =>
      doc(Tables.threads, threadDocs, {
        project: { eq: project },
        key: { eq: key },
        deleted_at: { isNull: true },
      }),
    threads: (filter: Records.ThreadFilter) =>
      list(
        Tables.threads,
        threadDocs,
        whereOf({
          project: is(filter.project),
          archived: flagIs(filter.archived),
          deleted_at: filter.deleted === true ? undefined : { isNull: true },
        }),
        [{ column: "updated_at", desc: true }, { column: "id" }],
        filter.limit,
      ),
    run: (id: string) => doc(Tables.runs, runDocs, { id: { eq: id } }),
    runs: (filter: Records.RunFilter) =>
      list(
        Tables.runs,
        runDocs,
        runWhere(filter),
        [{ column: "gseq", desc: filter.order === "desc" }],
        filter.limit,
      ),
    countRuns: (filter: Records.RunFilter) =>
      ask(
        () => reader.count(Tables.runs.name, runWhere(filter)),
        (count) => count,
      ),
    /** The thread's earliest run that has not ended: the one holding its slot. */
    activeRun: (thread: string) =>
      first(
        Tables.runs,
        {
          where: { thread_id: { eq: thread }, state: { in: ACTIVE } },
          orderBy: by("gseq"),
          columns: DOC,
        },
        runDocs.read,
      ),
    request: (id: string) => doc(Tables.requests, requestDocs, { id: { eq: id } }),
    requests: (filter: Records.RequestFilter) =>
      list(
        Tables.requests,
        requestDocs,
        whereOf({
          project: is(filter.project),
          thread_id: is(filter.thread),
          run_id: is(filter.run),
          status: is(filter.status),
        }),
        by("created_at", "place"),
      ),
    steer: (id: string) => doc(Tables.steers, steerDocs, { id: { eq: id } }),
    steerByKey: (run: string, key: string) =>
      doc(Tables.steers, steerDocs, { run_id: { eq: run }, idempotency_key: { eq: key } }),
    steers: (filter: Records.SteerFilter) =>
      list(
        Tables.steers,
        steerDocs,
        whereOf({
          project: is(filter.project),
          thread_id: is(filter.thread),
          run_id: is(filter.run),
          status: oneOf(filter.statuses),
        }),
        by("gseq"),
      ),

    runLease: (run: string) => first(Tables.runLeases, { where: { run_id: { eq: run } } }, leaseOf),
    runLeases: (filter: { readonly owner?: string }) =>
      all(
        Tables.runLeases,
        { where: whereOf({ owner: is(filter.owner) }), orderBy: by("run_id") },
        leaseOf,
      ),

    wait: (run: string) => doc(Tables.runWaits, waitDocs, { run_id: { eq: run } }),
    /** The waits `target` is one of the runs of. */
    waiters: (target: string) =>
      Effect.flatMap(
        all(
          Tables.runWaitTargets,
          { where: { target_run: { eq: target } }, columns: ["waiter_run"] },
          ({ waiter_run: waiter }) => String(waiter),
        ),
        (waiting) =>
          waiting.length === 0
            ? Effect.succeed([])
            : list(Tables.runWaits, waitDocs, { run_id: { in: waiting } }, by("run_id")),
      ),

    outboxItem: (id: string) => doc(Tables.outbox, outboxDocs, { id: { eq: id } }),
    outboxByKey: (key: string) => doc(Tables.outbox, outboxDocs, { dedupe_key: { eq: key } }),
    outbox: (filter: { readonly kind?: string }) =>
      list(Tables.outbox, outboxDocs, whereOf({ kind: is(filter.kind) }), by("run_at", "place")),
    /** Rows with `runAt <= now` and no lease, or one that ended by `now`; by `runAt`, then age. */
    dueOutbox: (now: number, limit: number, kinds: ReadonlyArray<string> | undefined) =>
      list(
        Tables.outbox,
        outboxDocs,
        whereOf({ run_at: { lte: now }, lease_expires_at: { lte: now }, kind: oneOf(kinds) }),
        by("run_at", "place"),
        limit,
      ),

    schedule: (id: string) => doc(Tables.schedules, scheduleDocs, { id: { eq: id } }),
    schedules: (filter: Records.ScheduleFilter) =>
      list(
        Tables.schedules,
        scheduleDocs,
        whereOf({
          project: is(filter.project),
          thread_id: is(filter.thread),
          owner_run: is(filter.ownerRun),
          enabled: flagIs(filter.enabled),
        }),
        by("created_at", "place"),
      ),
    dueSchedules: (now: number, limit: number) =>
      list(
        Tables.schedules,
        scheduleDocs,
        { enabled: { eq: 1 }, next_run_at: { lte: now } },
        by("next_run_at", "place"),
        limit,
      ),
    execution: (id: string) => doc(Tables.scheduleExecutions, executionDocs, { id: { eq: id } }),
    executions: (filter: Records.ExecutionFilter) =>
      list(
        Tables.scheduleExecutions,
        executionDocs,
        whereOf({ schedule_id: is(filter.schedule), state: oneOf(filter.states) }),
        [{ column: "place", desc: filter.order === "desc" }],
        filter.limit,
      ),

    follow: (id: string) => doc(Tables.follows, followDocs, { id: { eq: id } }),
    follows: (filter: Records.FollowFilter) =>
      list(
        Tables.follows,
        followDocs,
        whereOf({
          project: is(filter.project),
          thread_id: is(filter.thread),
          state: oneOf(filter.states),
        }),
        by("place"),
      ),

    signalById: (project: string, id: string) =>
      first(Tables.signals, { where: { project: { eq: project }, id: { eq: id } } }, signalOf),
    signals: (filter: Records.SignalFilter) =>
      all(
        Tables.signals,
        {
          where: whereOf({
            project: { eq: filter.project },
            name: is(filter.name),
            seq: filter.after === undefined ? undefined : { gt: filter.after },
          }),
          orderBy: by("seq"),
          ...limitOf(filter.limit),
        },
        signalOf,
      ),

    workspace: (id: string) => doc(Tables.workspaces, workspaceDocs, { id: { eq: id } }),
    workspaces: (filter: { readonly thread?: string; readonly project?: string }) =>
      list(
        Tables.workspaces,
        workspaceDocs,
        whereOf({ thread_id: is(filter.thread), project: is(filter.project) }),
        by("id"),
      ),

    cooldowns: (now: number) =>
      all(Tables.cooldowns, { where: { until: { gt: now } }, orderBy: by("model") }, cooldownOf),

    setting: (key: string) => first(Tables.settings, { where: { key: { eq: key } } }, settingOf),
    settings: (prefix: string) =>
      all(
        Tables.settings,
        // Every text that begins with it, as text is ordered by code points.
        { where: { key: { gte: prefix, lt: `${prefix}\u{10FFFF}` } }, orderBy: by("key") },
        settingOf,
      ),

    worker: first(Tables.workers, { where: { id: { eq: 1 } } }, workerOf),

    /** One of the counters, 0 before it is first moved. */
    counter: (name: string) =>
      Effect.map(
        first(Tables.counters, { where: { name: { eq: name } } }, valueIn),
        (value) => value ?? 0,
      ),
  };
};

export type Reads = ReturnType<typeof readsOf>;

// --- writes ----------------------------------------------------------------------------------

/** An event to add: all but its `gseq`, which it is given as it is added. */
export type NewEvent = Omit<Events.Stored, "gseq">;

/** The rows of a transaction, read and written. */
export const rowsOf = (tx: StorageTx) => {
  const reads = readsOf(tx);
  const put = (table: Tables.Table, row: Row) => ask(() => tx.put(table.name, row), nothing);
  const remove = (table: Tables.Table, where: Where) =>
    ask(() => tx.delete(table.name, where), nothing);

  const setCounter = (name: string, value: number) => put(Tables.counters, { name, value });
  const count = Effect.fnUntraced(function* (name: string) {
    const next = (yield* reads.counter(name)) + 1;
    yield* setCounter(name, next);
    return next;
  });
  /** The place a row has, which it keeps, or the next one for a row that is new. */
  const placeOf = Effect.fnUntraced(function* (table: Tables.Table, id: string) {
    const [row] = yield* ask(
      () => tx.find(table.name, { where: { id: { eq: id } }, columns: ["place"], limit: ONE }),
      (rows) => rows,
    );
    return row === undefined
      ? yield* count("place")
      : yield* ask(
          () => row,
          (found) => placeIn(found),
        );
  });

  // Only this transaction adds events while it is open: the last is read once.
  let head: number | undefined;

  return {
    ...reads,
    insertEvent: Effect.fnUntraced(function* (event: NewEvent) {
      const gseq = (head ?? (yield* reads.head)) + 1;
      yield* put(Tables.events, {
        gseq,
        stream_kind: event.stream.kind,
        stream_id: event.stream.id,
        seq: event.seq,
        type: event.event.type,
        at: event.at,
        project: event.project,
        thread_id: event.thread,
        run_id: event.run ?? null,
        payload: json(event.event),
      });
      head = gseq;
      return gseq;
    }),

    putThread: (thread: Records.Thread) =>
      put(Tables.threads, {
        id: thread.id,
        project: thread.project,
        key: thread.key ?? null,
        archived: flag(thread.archived),
        deleted_at: thread.deletedAt ?? null,
        status: thread.status,
        created_at: thread.createdAt,
        updated_at: thread.updatedAt,
        doc: threadDocs.write(thread),
      }),
    putRun: (run: Records.Run) =>
      put(Tables.runs, {
        id: run.id,
        thread_id: run.thread,
        project: run.project,
        preset: run.preset ?? null,
        job: run.job ?? null,
        state: run.state,
        parent_run: run.parentRun ?? null,
        root_run: run.rootRun,
        depth: run.depth,
        idempotency_key: run.idempotencyKey ?? null,
        supersede_key: run.supersede ?? null,
        gseq: run.gseq,
        created_at: run.createdAt,
        updated_at: run.updatedAt,
        ended_at: run.endedAt ?? null,
        doc: runDocs.write(run),
      }),
    putRequest: (request: Records.Request) =>
      Effect.flatMap(placeOf(Tables.requests, request.id), (place) =>
        put(Tables.requests, {
          id: request.id,
          run_id: request.run,
          thread_id: request.thread,
          project: request.project,
          kind: request.kind,
          status: request.status,
          created_at: request.createdAt,
          place,
          doc: requestDocs.write(request),
        }),
      ),
    putSteer: (steer: Records.Steer) =>
      put(Tables.steers, {
        id: steer.id,
        run_id: steer.run,
        thread_id: steer.thread,
        project: steer.project,
        status: steer.status,
        idempotency_key: steer.idempotencyKey ?? null,
        gseq: steer.gseq,
        doc: steerDocs.write(steer),
      }),
    /** Removes every thread, run, request and steer projection, for a rebuild. */
    clearProjections: () =>
      Effect.forEach(
        [Tables.steers, Tables.requests, Tables.runs, Tables.threads],
        (table) => remove(table, {}),
        { discard: true },
      ),

    putRunLease: (lease: Records.RunLease) =>
      put(Tables.runLeases, { run_id: lease.run, owner: lease.owner, expires_at: lease.expiresAt }),
    deleteRunLease: (run: string) => remove(Tables.runLeases, { run_id: { eq: run } }),

    putWait: Effect.fnUntraced(function* (wait: Records.RunWait) {
      yield* put(Tables.runWaits, {
        run_id: wait.run,
        wait_id: wait.wait,
        mode: wait.mode,
        fail_fast: flag(wait.failFast),
        timeout_at: wait.timeoutAt ?? null,
        doc: json(wait),
      });
      yield* remove(Tables.runWaitTargets, { waiter_run: { eq: wait.run } });
      for (const target of new Set(wait.targets)) {
        yield* put(Tables.runWaitTargets, { target_run: target, waiter_run: wait.run });
      }
    }),
    deleteWait: Effect.fnUntraced(function* (run: string) {
      yield* remove(Tables.runWaitTargets, { waiter_run: { eq: run } });
      yield* remove(Tables.runWaits, { run_id: { eq: run } });
    }),

    putOutbox: (item: Records.OutboxItem) =>
      Effect.flatMap(placeOf(Tables.outbox, item.id), (place) =>
        put(Tables.outbox, {
          id: item.id,
          kind: item.kind,
          dedupe_key: item.dedupeKey ?? null,
          run_at: item.runAt,
          lease_owner: item.lease?.owner ?? null,
          lease_expires_at: item.lease?.expiresAt ?? 0,
          attempts: item.attempts,
          last_error: item.lastError ?? null,
          place,
          doc: json(item),
        }),
      ),
    deleteOutbox: (id: string) => remove(Tables.outbox, { id: { eq: id } }),

    putSchedule: (schedule: Records.Schedule) =>
      Effect.flatMap(placeOf(Tables.schedules, schedule.id), (place) =>
        put(Tables.schedules, {
          id: schedule.id,
          project: schedule.project,
          thread_id: schedule.thread ?? null,
          enabled: flag(schedule.enabled),
          next_run_at: schedule.nextRunAt ?? null,
          owner_run: schedule.ownerRun ?? null,
          created_at: schedule.createdAt,
          place,
          doc: json(schedule),
        }),
      ),
    /** Its executions go with it. */
    deleteSchedule: (id: string) =>
      Effect.andThen(
        remove(Tables.schedules, { id: { eq: id } }),
        remove(Tables.scheduleExecutions, { schedule_id: { eq: id } }),
      ),
    putExecution: (execution: Records.ScheduleExecution) =>
      Effect.flatMap(placeOf(Tables.scheduleExecutions, execution.id), (place) =>
        put(Tables.scheduleExecutions, {
          id: execution.id,
          schedule_id: execution.schedule,
          state: execution.state,
          place,
          doc: json(execution),
        }),
      ),

    putFollow: (follow: Records.Follow) =>
      Effect.flatMap(placeOf(Tables.follows, follow.id), (place) =>
        put(Tables.follows, {
          id: follow.id,
          project: follow.project,
          thread_id: follow.thread,
          state: follow.state,
          ended_at: follow.endedAt ?? null,
          place,
          doc: json(follow),
        }),
      ),
    pruneFollows: (before: string) => remove(Tables.follows, { ended_at: { lt: before } }),

    /** Adds a signal: its number, never used again though the signal goes. */
    insertSignal: Effect.fnUntraced(function* (signal: Omit<Records.Signal, "seq">) {
      const seq = yield* count("signals");
      yield* put(Tables.signals, {
        project: signal.project,
        id: signal.id,
        seq,
        name: signal.name,
        payload: signal.payload === undefined ? null : json(signal.payload),
        at: signal.at,
      });
      return seq;
    }),
    pruneSignals: (before: string) => remove(Tables.signals, { at: { lt: before } }),

    putWorkspace: (record: Records.WorkspaceRecord) =>
      put(Tables.workspaces, {
        id: record.id,
        thread_id: record.thread,
        project: record.project,
        doc: json(record),
      }),
    deleteWorkspace: (id: string) => remove(Tables.workspaces, { id: { eq: id } }),

    putCooldown: (cooldown: Records.Cooldown) =>
      put(Tables.cooldowns, {
        model: cooldown.model,
        until: cooldown.until,
        reason: cooldown.reason ?? null,
        window: cooldown.window ?? null,
      }),
    deleteCooldown: (model: string) => remove(Tables.cooldowns, { model: { eq: model } }),

    putSetting: ({ key, value }: Records.Setting) =>
      put(Tables.settings, { key, doc: json(value) }),
    deleteSetting: (key: string) => remove(Tables.settings, { key: { eq: key } }),

    putWorker: (lease: Records.WorkerLease) =>
      put(Tables.workers, {
        id: 1,
        owner: lease.owner,
        expires_at: lease.expiresAt,
        since: lease.since,
      }),
    deleteWorker: () => remove(Tables.workers, { id: { eq: 1 } }),

    setCounter,
  };
};

export type Rows = ReturnType<typeof rowsOf>;
