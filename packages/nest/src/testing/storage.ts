// `nest/testing/storage`: what a storage must do to hold a Nest's store, as a Vitest suite. An adapter
// of your own runs it in one call, and so do the ones Nest has.
//
// ```ts
// import { runStorageConformance } from "nest/testing/storage";
//
// runStorageConformance("my database", () => myStorage(testUrl), { shared: true });
// ```
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { assert, describe, it } from "vitest";

import * as Events from "@nest/core/Events";
import type * as Models from "@nest/core/Models";
import type {
  AttachmentStorage,
  Query,
  Row,
  StorageAdapter,
  StorageConnection,
  StorageTx,
  Table,
} from "@nest/core/StorageAdapter";
import * as Store from "@nest/core/Store";

import {
  asked,
  attempt,
  caughtUp,
  created,
  R,
  seed,
  started,
  succeeded,
  T,
  take,
} from "./storeEvents.ts";
import type { Service } from "./storeEvents.ts";

export interface ConformanceOptions {
  /**
   * Whether several processes may open the storage at once: it has a `watch`. Each `connect()` of one
   * adapter then stands for a process. Default: false.
   */
  readonly shared?: boolean;
}

type Open = () => Effect.Effect<Service, Store.StoreError, Scope.Scope>;

/** Long enough for a database over a network. */
const TIMEOUT = 30_000;

const live = (name: string, body: () => Effect.Effect<void, unknown>) =>
  it(name, () => Effect.runPromise(body()), TIMEOUT);

/** The store over `adapter`, until the scope closes. */
const opened = (adapter: StorageAdapter) =>
  Effect.map(Layer.build(Store.layer(adapter)), (context) => Context.get(context, Store.Store));

// --- rows ----------------------------------------------------------------------------------------

/** Tables of the suite's own, with a nullable column, words of SQL, and a key of two columns. */
const WORDS: Table = {
  name: "suite_words",
  key: ["key"],
  columns: {
    key: { type: "text" },
    window: { type: "integer", nullable: true },
    until: { type: "text", nullable: true },
  },
  indexes: [{ name: "suite_words_window", columns: ["window", "key"] }],
};
const PAIRS: Table = {
  name: "suite_pairs",
  key: ["left", "right"],
  columns: { left: { type: "text" }, right: { type: "integer" }, doc: { type: "text" } },
  indexes: [],
};

const word = (key: string, window: number | null = null, until: string | null = null): Row => ({
  key,
  window,
  until,
});

/** Begins, asking again while another has the transaction. */
const begin = async (connection: StorageConnection): Promise<StorageTx> => {
  for (let tries = 0; tries < 500; tries += 1) {
    const tx = await connection.begin();
    if (tx !== undefined) {
      return tx;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("begin() gave no transaction, though nothing holds one.");
};

const write = async (connection: StorageConnection, body: (tx: StorageTx) => Promise<void>) => {
  const tx = await begin(connection);
  await body(tx);
  await tx.commit();
};

const add = (connection: StorageConnection, ...rows: ReadonlyArray<Row>) =>
  write(connection, async (tx) => {
    for (const row of rows) {
      await tx.put(WORDS.name, row);
    }
  });

/** The keys of the rows that match, in the order of the answer. */
const keys = async (reader: Pick<StorageConnection, "find">, query: Query = {}) =>
  (await reader.find(WORDS.name, { orderBy: [{ column: "key" }], ...query })).map(({ key }) => key);

const rowCases = (make: Make, shared: boolean) =>
  describe("keeps rows, which", () => {
    /** Runs `body` with a connection to a new storage, and what opens it once more. */
    const connected = (
      name: string,
      body: (
        connection: StorageConnection,
        again: () => Promise<StorageConnection>,
      ) => Promise<void>,
    ) =>
      it(
        name,
        async () => {
          const adapter = await make();
          const open: Array<StorageConnection> = [];
          const connect = async () => {
            const connection = await adapter.connect();
            open.push(connection);
            await connection.prepare([WORDS, PAIRS]);
            return connection;
          };
          try {
            await body(await connect(), connect);
          } finally {
            for (const connection of open) {
              await connection.close();
            }
          }
        },
        TIMEOUT,
      );

    connected("are found by each condition", async (connection) => {
      await add(connection, word("a", 1), word("b", 2, "x"), word("c", 3), word("d"));
      const where = async (conditions: Query["where"] & {}) =>
        keys(connection, { where: conditions });
      assert.deepStrictEqual(await where({}), ["a", "b", "c", "d"]);
      assert.deepStrictEqual(await where({ window: { eq: 2 } }), ["b"]);
      assert.deepStrictEqual(await where({ key: { in: ["d", "a", "q"] } }), ["a", "d"]);
      assert.deepStrictEqual(await where({ key: { in: [] } }), []);
      assert.deepStrictEqual(await where({ window: { gt: 1 } }), ["b", "c"]);
      assert.deepStrictEqual(await where({ window: { gte: 2, lt: 3 } }), ["b"]);
      assert.deepStrictEqual(await where({ window: { lte: 2 } }), ["a", "b"]);
      assert.deepStrictEqual(await where({ window: { isNull: true } }), ["d"]);
      assert.deepStrictEqual(await where({ window: { isNull: false }, until: { eq: "x" } }), ["b"]);
      assert.strictEqual(await connection.count(WORDS.name, { window: { gte: 2 } }), 2);
      assert.strictEqual(await connection.count(WORDS.name, {}), 4);
    });

    connected("are ordered by several columns, and cut to a limit", async (connection) => {
      await add(connection, word("a", 2), word("b", 1), word("c", 2), word("d", 1));
      const orderBy = [{ column: "window", desc: true }, { column: "key" }];
      assert.deepStrictEqual(await keys(connection, { orderBy }), ["a", "c", "b", "d"]);
      assert.deepStrictEqual(await keys(connection, { orderBy, limit: 3 }), ["a", "c", "b"]);
      const some = await connection.find(WORDS.name, {
        where: { key: { eq: "a" } },
        columns: ["window"],
      });
      assert.deepStrictEqual(
        some.map(({ window }) => window),
        [2],
      );
    });

    // A language's order puts `a` before `Z`; UTF-16's puts the emoji before `～`.
    connected("compare text by code points, and by no language's rules", async (connection) => {
      const sorted = ["", "Z", "_", "a", "a b", "é", "～", "😀"];
      await add(connection, ...sorted.toReversed().map((key) => word(key)));
      assert.deepStrictEqual(await keys(connection), sorted);
      assert.deepStrictEqual(await keys(connection, { where: { key: { gt: "é" } } }), ["～", "😀"]);
      assert.deepStrictEqual(
        await keys(connection, { where: { key: { gte: "a", lt: "a\u{10FFFF}" } } }),
        ["a", "a b"],
      );
    });

    connected("come back as they were put", async (connection) => {
      const texts = [
        `it's "quoted" \\ $1 ? :a %_`,
        "two\nlines\t",
        "{}",
        "null",
        "x".repeat(300_000),
      ];
      const numbers = [0, -1, Number.MAX_SAFE_INTEGER, Date.now(), null];
      await write(connection, async (tx) => {
        for (const [index, doc] of texts.entries()) {
          await tx.put(PAIRS.name, { left: "text", right: index, doc });
        }
        for (const [index, window] of numbers.entries()) {
          await tx.put(WORDS.name, word(`n${index}`, window));
        }
      });
      const pairs = await connection.find(PAIRS.name, { orderBy: [{ column: "right" }] });
      assert.deepStrictEqual(
        pairs.map(({ doc }) => doc),
        texts,
      );
      const words = await connection.find(WORDS.name, { orderBy: [{ column: "key" }] });
      assert.deepStrictEqual(
        words.map(({ window }) => window),
        numbers,
      );
    });

    connected("replace the one with their key, all of its columns", async (connection) => {
      await add(connection, word("a", 1, "x"), word("b", 1));
      await add(connection, word("a", 2));
      await write(connection, async (tx) => {
        await tx.put(PAIRS.name, { left: "l", right: 1, doc: "one" });
        await tx.put(PAIRS.name, { left: "l", right: 2, doc: "two" });
        await tx.put(PAIRS.name, { left: "l", right: 1, doc: "again" });
      });
      const [a] = await connection.find(WORDS.name, { where: { key: { eq: "a" } } });
      assert.deepStrictEqual({ ...a }, { ...word("a", 2) });
      const pairs = await connection.find(PAIRS.name, { orderBy: [{ column: "right" }] });
      assert.deepStrictEqual(
        pairs.map(({ doc }) => doc),
        ["again", "two"],
      );
    });

    connected("are deleted as they match, and no others", async (connection) => {
      await add(connection, word("a", 1), word("b", 2), word("c"));
      await write(connection, async (tx) => tx.delete(WORDS.name, { window: { lt: 2 } }));
      assert.deepStrictEqual(await keys(connection), ["b", "c"]);
    });

    connected(
      "are seen by their transaction at once, by others once it commits",
      async (connection) => {
        await add(connection, word("a"));
        const tx = await begin(connection);
        await tx.put(WORDS.name, word("b"));
        await tx.delete(WORDS.name, { key: { eq: "a" } });
        assert.deepStrictEqual(await keys(tx), ["b"]);
        assert.strictEqual(await tx.count(WORDS.name, {}), 1);
        assert.deepStrictEqual(await keys(connection), ["a"]);
        await tx.commit();
        assert.deepStrictEqual(await keys(connection), ["b"]);
      },
    );

    connected("are left as they were by a transaction rolled back", async (connection) => {
      await add(connection, word("a", 1));
      const tx = await begin(connection);
      await tx.put(WORDS.name, word("a", 2));
      await tx.put(WORDS.name, word("b"));
      await tx.rollback();
      const rows = await connection.find(WORDS.name, {});
      assert.deepStrictEqual(
        rows.map((row) => ({ ...row })),
        [{ ...word("a", 1) }],
      );
      // And the next transaction begins.
      await add(connection, word("c"));
      assert.deepStrictEqual(await keys(connection), ["a", "c"]);
    });

    it(
      "are kept when a later Nest opens them, with a column more",
      async () => {
        const adapter = await make();
        if (adapter.ephemeral === true) {
          return;
        }
        const before = await adapter.connect();
        await before.prepare([WORDS, PAIRS]);
        await add(before, word("a", 1));
        await before.close();
        const after = await adapter.connect();
        try {
          await after.prepare([
            {
              ...WORDS,
              columns: { ...WORDS.columns, extra: { type: "text", nullable: true } },
              indexes: [...WORDS.indexes, { name: "suite_words_extra", columns: ["extra"] }],
            },
            PAIRS,
          ]);
          const rows = await after.find(WORDS.name, {});
          assert.deepStrictEqual(
            rows.map((row) => ({ ...row })),
            [{ ...word("a", 1), extra: null }],
          );
        } finally {
          await after.close();
        }
      },
      TIMEOUT,
    );

    if (!shared) {
      return;
    }

    connected("are written by one connection at a time", async (one, again) => {
      const two = await again();
      const tx = await begin(one);
      await tx.put(WORDS.name, word("a", 1));
      assert.isUndefined(await two.begin(), "begin() while another connection has the transaction");
      await tx.commit();
      // What it reads is what the one before it left: no snapshot from before.
      const next = await begin(two);
      assert.deepStrictEqual(await keys(next), ["a"]);
      await next.put(WORDS.name, word("b"));
      await next.commit();
      assert.deepStrictEqual(await keys(one), ["a", "b"]);
    });

    connected("lose no write of two connections that count", async (one, again) => {
      const two = await again();
      const count = async (connection: StorageConnection) => {
        for (let index = 0; index < 20; index += 1) {
          await write(connection, async (tx) => {
            const [row] = await tx.find(WORDS.name, { where: { key: { eq: "n" } } });
            await tx.put(WORDS.name, word("n", Number(row?.["window"] ?? 0) + 1));
          });
        }
      };
      await Promise.all([count(one), count(two)]);
      const [row] = await one.find(WORDS.name, {});
      assert.strictEqual(row?.["window"], 40);
    });

    connected("wake who watches, once another connection commits", async (one, again) => {
      const two = await again();
      assert.property(two, "watch", "a shared storage has a watch");
      let woken = 0;
      const stop = two.watch?.(() => {
        woken += 1;
      });
      await add(one, word("a"));
      for (let tries = 0; tries < 500 && woken === 0; tries += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
      stop?.();
      assert.isAbove(woken, 0);
    });

    it(
      "are in tables several processes may prepare at one time",
      async () => {
        const adapter = await make();
        const all = await Promise.all([1, 2, 3].map(async () => adapter.connect()));
        try {
          await Promise.all(all.map(async (each) => each.prepare([WORDS, PAIRS])));
          assert.strictEqual(await all[0]?.count(WORDS.name, {}), 0);
        } finally {
          await Promise.all(all.map(async (each) => each.close()));
        }
      },
      TIMEOUT,
    );
  });

// --- attachments ---------------------------------------------------------------------------------

const attachmentCases = (make: Make) =>
  it(
    "keeps the bytes of attachments, where it says it does",
    async () => {
      const { attachments: storage } = await make();
      if (storage === "memory") {
        return;
      }
      await checkAttachments(storage);
    },
    TIMEOUT,
  );

const checkAttachments = async (storage: AttachmentStorage) => {
  const bytes = Uint8Array.of(0, 1, 254, 255);
  const meta = (id: string) => ({
    id,
    name: "é.png",
    mediaType: "image/png",
    size: bytes.length,
    sha256: "3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const [one, two] = ["att_AAAAAAAAAAAA", "att_BBBBBBBBBBBB"] as const;
  assert.isUndefined(await storage.get(one));
  assert.isUndefined(await storage.meta(one));
  await storage.put({ meta: meta(one), bytes });
  await storage.put({ meta: meta(two), bytes });
  const found = await storage.get(one);
  assert.deepStrictEqual(found?.meta, meta(one));
  assert.deepStrictEqual([...(found?.bytes ?? [])], [...bytes]);
  assert.deepStrictEqual(await storage.meta(two), meta(two));
  assert.sameMembers(
    (await storage.list()).map(({ id }) => id),
    [one, two],
  );
  assert.isTrue(await storage.remove(one));
  assert.isFalse(await storage.remove(one));
  assert.isUndefined(await storage.get(one));
  assert.deepStrictEqual(
    (await storage.list()).map(({ id }) => id),
    [two],
  );
};

// --- the store -----------------------------------------------------------------------------------

/** What the store does over the storage: Nest's own work, on the adapter's rows. */
const storeCases = (open: Open) =>
  describe("holds the store, which", () => {
    live("lists the runs dispatched since a time, newest first, as many as asked for", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        yield* Effect.sleep("5 millis");
        yield* seed(store, "thr_2", "run_2");
        yield* Effect.sleep("5 millis");
        yield* store.transaction((tx) => tx.append(R("run_3"), [started("run_3", "thr_1")]));
        const second = Option.getOrThrow(yield* store.runs.get("run_2"));
        const list = (filter: Store.RunFilter) =>
          Effect.map(store.runs.list(filter), (runs) => runs.map(({ id }) => id));
        // At the time itself is since it.
        const since = second.createdAt;
        assert.deepStrictEqual(yield* list({ since, order: "desc" }), ["run_3", "run_2"]);
        assert.deepStrictEqual(yield* list({ since, order: "desc", limit: 1 }), ["run_3"]);
        assert.deepStrictEqual(yield* list({ since, thread: "thr_1" }), ["run_3"]);
        assert.deepStrictEqual(yield* list({ since: "9999" }), []);
        assert.deepStrictEqual(yield* list({ limit: 0 }), []);
        assert.strictEqual(yield* store.runs.count({ since }), 2);
      }).pipe(Effect.scoped),
    );

    live("gives out records nobody can change", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        const written = Option.getOrThrow(yield* store.runs.get("run_1"));
        assert.throws(() => Object.assign(written, { state: "failed" }), TypeError);
        assert.throws(() => Object.assign(written.input, { text: "mine" }), TypeError);
        assert.deepInclude(Option.getOrThrow(yield* store.runs.get("run_1")), {
          state: "queued",
          input: { kind: "message", text: "hello" },
        });
      }).pipe(Effect.scoped),
    );

    live("numbers events per stream and in one order, folds them, and keeps unknown types", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const stored = yield* store.transaction((tx) =>
          Effect.gen(function* () {
            const thread = yield* tx.append(T("thr_1"), [created("thr_1")]);
            const run = yield* tx.append(R("run_1"), [
              started("run_1", "thr_1"),
              { type: "someday.added", note: "kept" },
            ]);
            const titled = yield* tx.append(T("thr_1"), [
              { type: "thread.titled", title: "Named" },
            ]);
            return [...thread, ...run, ...titled];
          }),
        );
        assert.deepStrictEqual(
          stored.map(({ gseq, stream, seq, project, thread, run }) => [
            gseq,
            stream.kind,
            seq,
            project,
            thread,
            run,
          ]),
          [
            [1, "thread", 0, "p", "thr_1", undefined],
            [2, "run", 0, "p", "thr_1", "run_1"],
            [3, "run", 1, "p", "thr_1", "run_1"],
            [4, "thread", 1, "p", "thr_1", undefined],
          ],
        );
        assert.strictEqual(yield* store.head, 4);
        const runEvents = yield* store.stream(R("run_1"));
        assert.deepStrictEqual(runEvents[1]?.event, { type: "someday.added", note: "kept" });
        assert.strictEqual(Events.eventOf(runEvents[1]?.event ?? attempt), undefined);
        assert.deepStrictEqual(
          (yield* store.stream(R("run_1"), { after: 0 })).map(({ seq }) => seq),
          [1],
        );

        const thread = Option.getOrThrow(yield* store.threads.get("thr_1"));
        assert.deepInclude(thread, {
          title: "Named",
          runs: 1,
          lastRun: "run_1",
          status: "queued",
          archived: false,
        });
        const run = Option.getOrThrow(yield* store.runs.get("run_1"));
        assert.deepInclude(run, { state: "queued", rootRun: "run_1", depth: 0, gseq: 2 });
        assert.deepStrictEqual(run.input, { kind: "message", text: "hello" });
      }).pipe(Effect.scoped),
    );

    live("refuses events that break the projections' rules", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        const refused = (stream: Events.StreamRef, events: ReadonlyArray<Events.Fields>) =>
          Effect.flip(store.transaction((tx) => tx.append(stream, events)));
        // A run on a thread that does not exist, one in another project than its thread, a thread event on a run, a known type that
        // does not decode, a second run.started, a lifecycle event after the end.
        for (const [stream, events] of [
          [R("run_2"), [started("run_2", "thr_missing")]],
          [R("run_1"), [{ type: "thread.archived" }]],
          [T("thr_1"), [{ type: "message.completed", text: "x" }]],
          [R("run_1"), [{ type: "run.succeeded", text: 3 }]],
          [R("run_1"), [started("run_1", "thr_1")]],
          [R("run_x"), [attempt]],
          [R("run_3"), [started("run_3", "thr_1", { project: "q" })]],
        ] as const) {
          const error = yield* refused(stream, events);
          assert.strictEqual(error._tag, "StoreError");
          assert.strictEqual((error as Store.StoreError).reason, "invalid");
        }
        yield* store.transaction((tx) => tx.append(R("run_1"), [succeeded]));
        // Nothing follows a run's end on its stream: not its lifecycle, nor a turn's events (a
        // worker that lost the run, writing late).
        for (const event of [
          Events.encode({ type: "run.interrupted" }),
          { type: "message.completed", text: "late" },
          attempt,
        ]) {
          const late = yield* refused(R("run_1"), [event]);
          assert.strictEqual((late as Store.StoreError).reason, "invalid");
          assert.match((late as Store.StoreError).message, /has ended/);
        }
        assert.strictEqual(yield* store.head, 3);
      }).pipe(Effect.scoped),
    );

    live("rolls a transaction back whole", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const failed = yield* Effect.flip(
          store.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.append(T("thr_1"), [created("thr_1")]);
              yield* tx.append(R("run_1"), [started("run_1", "thr_1")]);
              yield* tx.outbox.add({ kind: "run.resume", payload: { run: "run_1" } });
              yield* tx.worker.acquire({ owner: "w1", ttl: "1 minute" });
              yield* tx.runs.acquireLease({ run: "run_1", owner: "w1", ttl: "1 minute" });
              // Its own writes are visible inside it.
              assert.isTrue(Option.isSome(yield* tx.runs.get("run_1")));
              return yield* Effect.fail({ _tag: "Boom" } as const);
            }),
          ),
        );
        assert.strictEqual(failed._tag, "Boom");
        // A rule broken late rolls back what came before it too.
        const broken = yield* Effect.flip(
          store.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.append(T("thr_2"), [created("thr_2")]);
              yield* tx.append(R("run_2"), [started("run_2", "thr_missing")]);
            }),
          ),
        );
        assert.strictEqual(broken._tag, "StoreError");

        assert.strictEqual(yield* store.head, 0);
        assert.isTrue(Option.isNone(yield* store.threads.get("thr_1")));
        assert.isTrue(Option.isNone(yield* store.threads.get("thr_2")));
        assert.isTrue(Option.isNone(yield* store.runs.get("run_1")));
        assert.deepStrictEqual(yield* store.outbox.list(), []);
        assert.isTrue(Option.isNone(yield* store.worker.holder));
        assert.isTrue(Option.isNone(yield* store.runs.lease("run_1")));
        // A transaction's handle is over with it.
        const kept = yield* store.transaction((tx) => Effect.succeed(tx));
        assert.strictEqual((yield* Effect.flip(kept.threads.list())).reason, "closed");
        // Interrupted, it rolls back too.
        const appended = yield* Deferred.make<void>();
        const hanging = yield* Effect.forkChild(
          store.transaction((tx) =>
            tx
              .append(T("thr_9"), [created("thr_9")])
              .pipe(
                Effect.andThen(Deferred.succeed(appended, undefined)),
                Effect.andThen(Effect.never),
              ),
          ),
        );
        yield* Deferred.await(appended);
        yield* Fiber.interrupt(hanging);
        assert.isTrue(Option.isNone(yield* store.threads.get("thr_9")));
        // One inside another of the same store would wait for itself: it fails instead.
        const nested = yield* Effect.flip(
          store.transaction(() => store.transaction(() => Effect.void)),
        );
        assert.strictEqual(nested.reason, "invalid");
        // The store still writes.
        yield* seed(store, "thr_1", "run_1");
        assert.strictEqual(yield* store.head, 2);
      }).pipe(Effect.scoped),
    );

    live("keeps seq and gseq without gaps under concurrent transactions", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.append(T("thr_1"), [created("thr_1")]);
            for (const run of ["run_a", "run_b", "run_c"]) {
              yield* tx.append(R(run), [started(run, "thr_1")]);
            }
          }),
        );
        const runs = ["run_a", "run_b", "run_c"];
        yield* Effect.forEach(
          Array.from({ length: 30 }, (_, index) => index),
          (index) =>
            store.transaction((tx) =>
              tx.append(R(runs[index % 3] ?? ""), [
                { type: "note", index, part: 1 },
                { type: "note", index, part: 2 },
              ]),
            ),
          { concurrency: "unbounded", discard: true },
        );
        const events = yield* take(store, {}, 64);
        assert.deepStrictEqual(
          events.map(({ gseq }) => gseq),
          Array.from({ length: 64 }, (_, index) => index + 1),
        );
        for (const run of runs) {
          const seqs = (yield* store.stream(R(run))).map(({ seq }) => seq);
          assert.deepStrictEqual(
            seqs,
            Array.from({ length: 21 }, (_, index) => index),
          );
        }
        // A transaction's events are next to each other.
        const notes = events.filter(({ event }) => event.type === "note");
        for (let index = 0; index < notes.length; index += 2) {
          assert.strictEqual(notes[index]?.event["index"], notes[index + 1]?.event["index"]);
          assert.strictEqual(notes[index + 1]?.gseq, (notes[index]?.gseq ?? 0) + 1);
        }
      }).pipe(Effect.scoped),
    );

    live("lets a key name one thread at a time, and frees it on delete", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const create = (thread: string, extra: Parameters<typeof created>[1]) =>
          store.transaction((tx) => tx.append(T(thread), [created(thread, extra)]));
        yield* create("thr_1", { key: "issue-42" });
        const taken = yield* Effect.flip(create("thr_2", { key: "issue-42" }));
        assert.strictEqual(taken._tag, "ThreadKeyTaken");
        assert.deepInclude(taken, { project: "p", key: "issue-42", thread: "thr_1" });
        assert.isTrue(Option.isNone(yield* store.threads.get("thr_2")));
        // The key is per project.
        yield* create("thr_3", { key: "issue-42", project: "q" });
        const byKey = (project: string) =>
          Effect.map(store.threads.byKey({ project, key: "issue-42" }), (thread) =>
            Option.map(thread, ({ id }) => id),
          );
        assert.deepStrictEqual(yield* byKey("p"), Option.some("thr_1"));
        assert.deepStrictEqual(yield* byKey("q"), Option.some("thr_3"));

        yield* store.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.deleted" }]));
        assert.isTrue(Option.isNone(yield* byKey("p")));
        yield* create("thr_5", { key: "issue-42" });
        assert.deepStrictEqual(yield* byKey("p"), Option.some("thr_5"));

        assert.deepStrictEqual(
          (yield* store.threads.list({ project: "p" })).map(({ id }) => id),
          ["thr_5"],
        );
        assert.sameMembers(
          (yield* store.threads.list({ project: "p", deleted: true })).map(({ id }) => id),
          ["thr_1", "thr_5"],
        );
        // Nothing more is appended to a deleted thread.
        const late = yield* Effect.flip(
          store.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.archived" }])),
        );
        assert.strictEqual((late as Store.StoreError).reason, "invalid");
      }).pipe(Effect.scoped),
    );

    live("dedupes the outbox, claims under a lease, and claims an expired lease again", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const tx = store.transaction;
        const first = yield* tx((t) =>
          t.outbox.add({ kind: "run.resume", payload: { run: "run_1" }, dedupeKey: "resume:1" }),
        );
        const again = yield* tx((t) =>
          t.outbox.add({ kind: "run.resume", payload: { run: "other" }, dedupeKey: "resume:1" }),
        );
        assert.isTrue(first.added);
        assert.isFalse(again.added);
        assert.strictEqual(again.item.id, first.item.id);
        assert.deepStrictEqual(again.item.payload, { run: "run_1" });
        const later = yield* tx((t) =>
          t.outbox.add({ kind: "schedule.fire", payload: {}, runAt: t.now + 60_000 }),
        );

        const claimed = yield* tx((t) => t.outbox.claim({ owner: "w1", lease: "500 millis" }));
        assert.deepStrictEqual(
          claimed.map(({ id, attempts, lease }) => [id, attempts, lease?.owner]),
          [[first.item.id, 1, "w1"]],
        );
        // Leased, and not yet due: nothing for another claimer.
        assert.deepStrictEqual(
          yield* tx((t) => t.outbox.claim({ owner: "w2", lease: "1 minute" })),
          [],
        );

        yield* Effect.sleep("700 millis");
        const reclaimed = yield* tx((t) => t.outbox.claim({ owner: "w2", lease: "1 minute" }));
        assert.deepStrictEqual(
          reclaimed.map(({ id, attempts, lease }) => [id, attempts, lease?.owner]),
          [[first.item.id, 2, "w2"]],
        );
        // The first claimer lost it.
        assert.isFalse(yield* tx((t) => t.outbox.complete({ id: first.item.id, owner: "w1" })));
        assert.isTrue(yield* tx((t) => t.outbox.complete({ id: first.item.id, owner: "w2" })));
        assert.isTrue(Option.isNone(yield* store.outbox.byKey("resume:1")));
        // Completed, its key is free.
        const fresh = yield* tx((t) =>
          t.outbox.add({ kind: "run.resume", payload: {}, dedupeKey: "resume:1" }),
        );
        assert.isTrue(fresh.added);

        // Failed: given back with its error, from when it is to be tried again.
        yield* tx((t) => t.outbox.claim({ owner: "w1", lease: "1 minute", kinds: ["run.resume"] }));
        const retryAt = (yield* tx((t) => Effect.succeed(t.now))) + 60_000;
        assert.isTrue(
          yield* tx((t) =>
            t.outbox.fail({ id: fresh.item.id, owner: "w1", error: "no session", retryAt }),
          ),
        );
        const failedItem = Option.getOrThrow(yield* store.outbox.get(fresh.item.id));
        assert.deepInclude(failedItem, { lastError: "no session", attempts: 1, runAt: retryAt });
        assert.isUndefined(failedItem.lease);
        assert.deepStrictEqual(
          yield* tx((t) => t.outbox.claim({ owner: "w1", lease: "1 minute" })),
          [],
        );
        assert.deepStrictEqual(
          (yield* store.outbox.list({ kind: "schedule.fire" })).map(({ id }) => id),
          [later.item.id],
        );
        assert.isTrue(yield* tx((t) => t.outbox.remove(later.item.id)));
        assert.isFalse(yield* tx((t) => t.outbox.remove(later.item.id)));
      }).pipe(Effect.scoped),
    );

    live(
      "finds a child's waiters, and settles it, clears the wait and adds the resume at once",
      () =>
        Effect.gen(function* () {
          const store = yield* open();
          const parent = { run: "run_p", thread: "thr_p", root: "run_p" };
          yield* store.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.append(T("thr_p"), [created("thr_p")]);
              yield* tx.append(R("run_p"), [started("run_p", "thr_p"), attempt]);
              for (const child of ["c1", "c2"]) {
                yield* tx.append(T(`thr_${child}`), [created(`thr_${child}`)]);
                yield* tx.append(R(`run_${child}`), [
                  started(`run_${child}`, `thr_${child}`, { preset: "kid", parent }),
                ]);
              }
            }),
          );
          assert.deepStrictEqual(
            (yield* store.runs.list({ parentRun: "run_p" })).map(({ id }) => id),
            ["run_c1", "run_c2"],
          );
          assert.strictEqual(yield* store.runs.count({ rootRun: "run_p" }), 3);
          assert.strictEqual(
            yield* store.runs.count({ parentRun: "run_p", states: ["queued"] }),
            2,
          );
          assert.deepInclude(Option.getOrThrow(yield* store.runs.get("run_c1")), {
            parentRun: "run_p",
            rootRun: "run_p",
            depth: 1,
          });

          const wait: Store.RunWait = {
            run: "run_p",
            wait: "w1",
            mode: "all",
            failFast: false,
            targets: ["run_c1", "run_c2"],
          };
          yield* store.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.append(R("run_p"), [
                Events.encode({
                  type: "run.waiting",
                  wait: "w1",
                  mode: "all",
                  targets: wait.targets,
                }),
              ]);
              yield* tx.waits.arm(wait);
            }),
          );
          assert.deepStrictEqual(yield* store.waits.waiters("run_c1"), [wait]);
          assert.deepStrictEqual(yield* store.waits.get("run_p"), Option.some(wait));
          assert.strictEqual(
            Option.getOrThrow(yield* store.threads.get("thr_p")).status,
            "waiting_children",
          );

          /** What the runtime does when a child ends: one transaction. */
          const settle = (child: string, fail: boolean) =>
            store.transaction((tx) =>
              Effect.gen(function* () {
                yield* tx.append(R(child), [succeeded]);
                for (const waiting of yield* tx.waits.waiters(child)) {
                  const states = yield* Effect.forEach(waiting.targets, (target) =>
                    Effect.map(tx.runs.get(target), (run) => Option.getOrThrow(run).state),
                  );
                  if (states.every(Events.isSettled)) {
                    yield* tx.waits.clear(waiting.run);
                    yield* tx.outbox.add({
                      kind: "run.resume",
                      payload: { run: waiting.run, wait: waiting.wait },
                      dedupeKey: `resume:${waiting.run}:${waiting.wait}`,
                    });
                  }
                }
                if (fail) {
                  return yield* Effect.fail("after the writes" as const);
                }
              }),
            );
          yield* settle("run_c1", false);
          assert.deepStrictEqual(yield* store.waits.waiters("run_c2"), [wait]);
          assert.deepStrictEqual(yield* store.outbox.list(), []);
          // Failing after its writes leaves everything as it was.
          assert.strictEqual(yield* Effect.flip(settle("run_c2", true)), "after the writes");
          assert.strictEqual(Option.getOrThrow(yield* store.runs.get("run_c2")).state, "queued");
          assert.deepStrictEqual(yield* store.waits.get("run_p"), Option.some(wait));
          yield* settle("run_c2", false);
          assert.isTrue(Option.isNone(yield* store.waits.get("run_p")));
          assert.deepStrictEqual(yield* store.waits.waiters("run_c1"), []);
          assert.deepStrictEqual(
            (yield* store.outbox.list()).map(({ kind, dedupeKey }) => [kind, dedupeKey]),
            [["run.resume", "resume:run_p:w1"]],
          );
          // A wait is armed on a run that exists.
          const missing = yield* Effect.flip(
            store.transaction((tx) => tx.waits.arm({ ...wait, run: "run_missing" })),
          );
          assert.strictEqual(missing.reason, "invalid");
        }).pipe(Effect.scoped),
    );

    live("gives the worker lease to one owner, and to another once it expires", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const tx = store.transaction;
        const first = yield* tx((t) => t.worker.acquire({ owner: "w1", ttl: "500 millis" }));
        assert.isTrue(first.acquired);
        const second = yield* tx((t) => t.worker.acquire({ owner: "w2", ttl: "500 millis" }));
        assert.isFalse(second.acquired);
        assert.strictEqual(second.lease.owner, "w1");
        assert.strictEqual(Option.getOrThrow(yield* store.worker.holder).owner, "w1");
        assert.isTrue(yield* tx((t) => t.worker.renew({ owner: "w1", ttl: "500 millis" })));
        assert.isFalse(yield* tx((t) => t.worker.renew({ owner: "w2", ttl: "500 millis" })));

        yield* Effect.sleep("700 millis");
        assert.isTrue(Option.isNone(yield* store.worker.holder));
        const takeover = yield* tx((t) => t.worker.acquire({ owner: "w2", ttl: "1 minute" }));
        assert.isTrue(takeover.acquired);
        assert.isFalse(yield* tx((t) => t.worker.renew({ owner: "w1", ttl: "1 minute" })));
        assert.isFalse(yield* tx((t) => t.worker.release("w1")));
        assert.isTrue(yield* tx((t) => t.worker.release("w2")));
        assert.isTrue(Option.isNone(yield* store.worker.holder));
      }).pipe(Effect.scoped),
    );

    live("leases runs, and gives a lease that ran out to another", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const tx = store.transaction;
        yield* seed(store, "thr_1", "run_1");
        const lease = (owner: string, ttl: Duration.Input) =>
          tx((t) => t.runs.acquireLease({ run: "run_1", owner, ttl }));
        assert.isTrue(yield* lease("w1", "500 millis"));
        assert.isFalse(yield* lease("w2", "500 millis"));
        yield* Effect.sleep("700 millis");
        // Run out, and still its owner's until another takes it.
        assert.deepStrictEqual(
          (yield* store.runs.leases()).map(({ run, owner }) => [run, owner]),
          [["run_1", "w1"]],
        );
        assert.isTrue(yield* lease("w2", "1 minute"));
        assert.strictEqual(
          yield* tx((t) => t.runs.renewLeases({ owner: "w1", ttl: "1 minute" })),
          0,
        );
        assert.strictEqual(
          yield* tx((t) => t.runs.renewLeases({ owner: "w2", ttl: "1 minute" })),
          1,
        );
        assert.deepStrictEqual(
          (yield* store.runs.leases({ owner: "w2" })).map(({ run }) => run),
          ["run_1"],
        );
        assert.isFalse(yield* tx((t) => t.runs.releaseLease({ run: "run_1", owner: "w1" })));
        assert.isTrue(yield* tx((t) => t.runs.releaseLease({ run: "run_1", owner: "w2" })));
        const missing = yield* Effect.flip(
          tx((t) => t.runs.acquireLease({ run: "run_missing", owner: "w1", ttl: "1 minute" })),
        );
        assert.strictEqual(missing.reason, "invalid");
      }).pipe(Effect.scoped),
    );

    live("replays stored events, then follows new ones with no gap, with filters", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        yield* store.transaction((tx) => tx.append(R("run_1"), [attempt]));
        // Each has had what was stored before the new events come: these it gets as they come.
        const allReady = yield* caughtUp(3);
        const ofRunReady = yield* caughtUp(2);
        const startedReady = yield* caughtUp(1);
        const all = yield* Effect.forkChild(take(store, {}, 12, allReady));
        const ofRun = yield* Effect.forkChild(take(store, { run: "run_1" }, 3, ofRunReady));
        const ofThread = yield* Effect.forkChild(take(store, { thread: "thr_2" }, 4));
        const startedOnes = yield* Effect.forkChild(
          take(store, { types: ["run.started"] }, 3, startedReady),
        );
        const ofProject = yield* Effect.forkChild(take(store, { project: "q" }, 4));
        const fromThree = yield* Effect.forkChild(take(store, { after: 3 }, 9));
        yield* Effect.forEach([allReady, ofRunReady, startedReady], ({ latch }) =>
          Deferred.await(latch),
        );
        // New events, while the feeds wait, in transactions of one and several.
        yield* seed(store, "thr_2", "run_2");
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.append(R("run_1"), [succeeded]);
            yield* tx.append(R("run_2"), [attempt]);
          }),
        );
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.append(T("thr_3"), [created("thr_3", { project: "q" })]);
            yield* tx.append(R("run_3"), [started("run_3", "thr_3", { project: "q" })]);
          }),
        );
        yield* store.transaction((tx) => tx.append(T("thr_2"), [{ type: "thread.archived" }]));
        yield* store.transaction((tx) => tx.append(R("run_3"), [attempt, succeeded]));
        const gseqs = (events: ReadonlyArray<Events.Stored>) => events.map(({ gseq }) => gseq);
        assert.deepStrictEqual(
          gseqs(yield* Fiber.join(all)),
          Array.from({ length: 12 }, (_, index) => index + 1),
        );
        assert.deepStrictEqual(
          (yield* Fiber.join(ofRun)).map(({ seq, event }) => [seq, event.type]),
          [
            [0, "run.started"],
            [1, "attempt.started"],
            [2, "run.succeeded"],
          ],
        );
        assert.deepStrictEqual(gseqs(yield* Fiber.join(ofThread)), [4, 5, 7, 10]);
        assert.deepStrictEqual(gseqs(yield* Fiber.join(startedOnes)), [2, 5, 9]);
        assert.deepStrictEqual(gseqs(yield* Fiber.join(ofProject)), [8, 9, 11, 12]);
        assert.deepStrictEqual(
          gseqs(yield* Fiber.join(fromThree)),
          Array.from({ length: 9 }, (_, index) => index + 4),
        );
        const head = yield* store.head;
        // Opened late, it would still start there: `after` says where.
        const fresh = yield* Effect.forkChild(take(store, { after: head }, 1));
        yield* store.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.archived" }]));
        assert.deepStrictEqual(gseqs(yield* Fiber.join(fresh)), [head + 1]);
      }).pipe(Effect.scoped),
    );

    live("gives a feed that fell far behind every event of its own, in order", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        yield* seed(store, "thr_2", "run_2");
        const archived = { type: "thread.archived" };
        const unarchived = { type: "thread.unarchived" };
        // It has the first event, and takes no more until thousands are written after it.
        const opened = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        let first = true;
        const slow = yield* Effect.forkChild(
          store.events({ thread: "thr_1", types: ["thread.archived"], after: 0 }).pipe(
            Stream.tap(() => {
              if (!first) {
                return Effect.void;
              }
              first = false;
              return Effect.andThen(Deferred.succeed(opened, undefined), Deferred.await(go));
            }),
            Stream.take(1301),
            Stream.runCollect,
          ),
        );
        yield* store.transaction((tx) => tx.append(T("thr_1"), [archived]));
        yield* Deferred.await(opened);
        for (let index = 0; index < 13; index++) {
          yield* store.transaction((tx) =>
            Effect.gen(function* () {
              for (let each = 0; each < 100; each++) {
                yield* tx.append(T("thr_1"), [unarchived, archived]);
                yield* tx.append(T("thr_2"), [archived, unarchived]);
              }
            }),
          );
        }
        yield* Deferred.succeed(go, undefined);
        const got = yield* Fiber.join(slow).pipe(Effect.timeout("20 seconds"));
        const expected = (yield* store.stream(T("thr_1"))).filter(
          ({ event }) => event.type === "thread.archived",
        );
        assert.deepStrictEqual(
          got.map(({ gseq }) => gseq),
          expected.map(({ gseq }) => gseq),
        );
      }).pipe(Effect.scoped),
    );

    live("ends a feed with a StoreError when the store closes under it", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const store = yield* open().pipe(Scope.provide(scope));
        yield* seed(store, "thr_1", "run_1");
        const ready = yield* caughtUp(2);
        const following = yield* Effect.forkChild(take(store, {}, 10, ready));
        yield* Deferred.await(ready.latch);
        // It has read all there is, and waits for a change: no signal says so, so it is given
        // a moment to get there.
        yield* Effect.sleep("50 millis");
        yield* Scope.close(scope, Exit.void);
        const exit = yield* Fiber.await(following);
        assert.isTrue(Exit.isFailure(exit));
        // A failure the feed's reader can handle, not a defect.
        assert.isFalse(Exit.isFailure(exit) && Cause.hasDies(exit.cause), String(exit));
        const error = Option.getOrUndefined(Exit.findErrorOption(exit));
        assert.isTrue(Schema.is(Store.StoreError)(error));
        assert.strictEqual(Schema.is(Store.StoreError)(error) && error.reason, "closed");
      }),
    );

    live("folds requests and run states into the run and its thread's status", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        const append = (run: string, events: ReadonlyArray<Events.Fields>) =>
          store.transaction((tx) => tx.append(R(run), events));
        const status = Effect.map(
          store.threads.get("thr_1"),
          (thread) => Option.getOrThrow(thread).status,
        );
        assert.strictEqual(yield* status, "queued");
        yield* append("run_1", [attempt]);
        assert.strictEqual(yield* status, "running");
        const open_ = (request: string, kind: Events.RequestKind) =>
          Events.encode({ type: "request.opened", request, kind, payload: { asked: request } });
        yield* append("run_1", [open_("req_1", "approval")]);
        assert.strictEqual(yield* status, "waiting_approval");
        yield* append("run_1", [open_("req_2", "question")]);
        assert.strictEqual(yield* status, "waiting_question");
        assert.strictEqual(Option.getOrThrow(yield* store.runs.get("run_1")).openRequests, 2);
        yield* append("run_1", [
          Events.encode({
            type: "request.resolved",
            request: "req_2",
            response: { answer: "yes" },
            by: { kind: "user", id: "u1" },
          }),
        ]);
        assert.strictEqual(yield* status, "waiting_approval");
        assert.deepInclude(Option.getOrThrow(yield* store.requests.get("req_2")), {
          status: "resolved",
          response: { answer: "yes" },
        });
        // An answer to a request that is not open is refused.
        const twice = yield* Effect.flip(
          append("run_1", [Events.encode({ type: "request.cancelled", request: "req_2" })]),
        );
        assert.strictEqual((twice as Store.StoreError).reason, "invalid");
        yield* append("run_1", [
          Events.encode({ type: "session.updated", model: "sonnet", effort: "high" }),
          Events.encode({ type: "problem.reported", problem: "no network" }),
          Events.encode({
            type: "run.paused",
            reason: "usage_limit",
            until: "2030-01-01T00:00:00.000Z",
          }),
        ]);
        assert.strictEqual(yield* status, "paused");
        yield* append("run_1", [Events.encode({ type: "run.resumed", reason: "limit_reset" })]);
        yield* append("run_1", [succeeded]);
        assert.strictEqual(yield* status, "idle");
        const run = Option.getOrThrow(yield* store.runs.get("run_1"));
        assert.deepInclude(run, { state: "succeeded", text: "done", openRequests: 0, attempts: 1 });
        assert.deepStrictEqual(run.settings, { model: "sonnet", effort: "high" });
        assert.strictEqual(run.problems[0]?.problem, "no network");
        assert.isDefined(run.endedAt);
        assert.isUndefined(run.pausedUntil);
        // The run's end cancels what was still open.
        assert.deepInclude(Option.getOrThrow(yield* store.requests.get("req_1")), {
          status: "cancelled",
          reason: "run_ended",
        });
        assert.deepStrictEqual(yield* store.requests.list({ status: "open" }), []);

        // The next run queues behind none, fails, and the thread says so.
        yield* append("run_2", [started("run_2", "thr_1")]);
        yield* append("run_3", [started("run_3", "thr_1")]);
        assert.deepStrictEqual(
          (yield* store.runs.list({ thread: "thr_1", order: "desc", limit: 2 })).map(
            ({ id }) => id,
          ),
          ["run_3", "run_2"],
        );
        yield* append("run_2", [Events.encode({ type: "run.failed", error: { _tag: "Nope" } })]);
        assert.strictEqual(yield* status, "queued");
        yield* append("run_3", [
          Events.encode({
            type: "run.cancelled",
            by: { kind: "system", id: "nest" },
            reason: "supersede",
            supersededBy: "run_4",
          }),
        ]);
        assert.strictEqual(yield* status, "idle");
        assert.deepInclude(Option.getOrThrow(yield* store.runs.get("run_3")), {
          cancelReason: "supersede",
          supersededBy: "run_4",
        });
        assert.deepStrictEqual(
          (yield* store.runs.list({ states: ["failed", "cancelled"] })).map(({ id }) => id),
          ["run_2", "run_3"],
        );
        const thread = Option.getOrThrow(yield* store.threads.get("thr_1"));
        assert.deepInclude(thread, { runs: 3, lastRun: "run_3" });
      }).pipe(Effect.scoped),
    );

    live("rebuilds the same projections from the events", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.append(R("run_1"), [
              attempt,
              Events.encode({
                type: "request.opened",
                request: "req_1",
                kind: "approval",
                payload: 1,
              }),
            ]);
            yield* tx.append(T("thr_2"), [created("thr_2", { key: "k" })]);
            yield* tx.append(T("thr_1"), [{ type: "thread.titled", title: "Renamed" }]);
            yield* tx.append(T("thr_2"), [{ type: "thread.deleted" }]);
            yield* tx.append(T("thr_3"), [created("thr_3", { key: "k" })]);
            yield* tx.append(T("thr_1"), [
              asked("str_1", "run_1", "k"),
              { type: "steer.delivering", steer: "str_1", worker: "w1", turn: "t1" },
              asked("str_2", "run_1"),
              { type: "steer.settled", steer: "str_2", outcome: "cancelled", reason: "x" },
            ]);
            yield* tx.runs.acquireLease({ run: "run_1", owner: "w1", ttl: "1 minute" });
          }),
        );
        const snapshot = Effect.all([
          store.steers.list(),
          store.threads.list({ deleted: true }),
          store.runs.list(),
          store.requests.list(),
        ]);
        const before = yield* snapshot;
        yield* store.rebuild;
        assert.deepStrictEqual(yield* snapshot, before);
        // Operational state is not a projection: it stays.
        assert.isTrue(Option.isSome(yield* store.runs.lease("run_1")));
      }).pipe(Effect.scoped),
    );

    live("folds steers, each settled once, and finds them by run, status and key", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        yield* seed(store, "thr_2", "run_2");
        const append = (thread: string, ...events: ReadonlyArray<Events.Fields>) =>
          store.transaction((tx) => tx.append(T(thread), events));
        yield* append(
          "thr_1",
          asked("str_1", "run_1", "k"),
          asked("str_2", "run_1"),
          asked("str_3", "run_1"),
        );
        // A key is a run's own: another run has the same one.
        yield* append("thr_2", asked("str_4", "run_2", "k"));
        const handed = (steer: string): Events.Fields => ({
          type: "steer.delivering",
          steer,
          worker: "w1",
          turn: "t1",
        });
        const end = (steer: string, outcome: string, more = {}): Events.Fields => ({
          type: "steer.settled",
          steer,
          outcome,
          ...more,
        });
        yield* append("thr_1", handed("str_1"));
        yield* append("thr_1", end("str_2", "queued", { queuedRun: "run_9", reason: "declined" }));
        const ids = (filter: Store.SteerFilter) =>
          Effect.map(store.steers.list(filter), (steers) => steers.map(({ id }) => id));
        assert.deepStrictEqual(yield* ids({}), ["str_1", "str_2", "str_3", "str_4"]);
        assert.deepStrictEqual(yield* ids({ run: "run_1", statuses: ["pending"] }), ["str_3"]);
        assert.deepStrictEqual(yield* ids({ statuses: ["pending", "delivering"] }), [
          "str_1",
          "str_3",
          "str_4",
        ]);
        assert.deepStrictEqual(yield* ids({ thread: "thr_2", project: "p" }), ["str_4"]);
        assert.deepStrictEqual(yield* ids({ project: "other" }), []);
        const byKey = (run: string, idempotencyKey: string) =>
          Effect.map(store.steers.byKey({ run, idempotencyKey }), (found) =>
            Option.getOrUndefined(Option.map(found, ({ id }) => id)),
          );
        assert.strictEqual(yield* byKey("run_1", "k"), "str_1");
        assert.strictEqual(yield* byKey("run_2", "k"), "str_4");
        assert.isUndefined(yield* byKey("run_2", "other"));
        const queued = Option.getOrThrow(yield* store.steers.get("str_2"));
        assert.deepInclude(queued, { status: "queued", queuedRun: "run_9", reason: "declined" });
        assert.isString(queued.settledAt);

        const refused = [
          ["thr_1", asked("str_1", "run_1")],
          ["thr_1", asked("str_9", "run_1", "k")],
          ["thr_1", asked("str_9", "run_2")],
          ["thr_1", handed("str_1")],
          ["thr_1", handed("str_2")],
          ["thr_1", end("str_2", "accepted")],
          ["thr_1", end("str_3", "queued")],
          ["thr_1", end("str_3", "accepted", { queuedRun: "run_9" })],
          ["thr_2", end("str_3", "accepted")],
          ["thr_1", end("str_9", "accepted")],
        ] as const;
        for (const [thread, event] of refused) {
          const error = yield* Effect.flip(append(thread, event));
          assert.strictEqual(error._tag, "StoreError", JSON.stringify(event));
        }
        // A run's stream ends with it, so a steer is never on it.
        assert.strictEqual(
          (yield* Effect.flip(
            store.transaction((tx) => tx.append(R("run_1"), [asked("str_9", "run_1")])),
          ))._tag,
          "StoreError",
        );
        assert.deepStrictEqual(yield* ids({}), ["str_1", "str_2", "str_3", "str_4"]);
      }).pipe(Effect.scoped),
    );

    live("keeps settings by key, until each is cleared", () =>
      Effect.gen(function* () {
        const store = yield* open();
        assert.isTrue(Option.isNone(yield* store.settings.get("models/default")));
        const saved = { model: { provider: "codex", model: "gpt", options: { effort: "high" } } };
        yield* store.transaction((tx) =>
          Effect.all([
            tx.settings.set("models/router", { model: { provider: "claude", model: "haiku" } }),
            tx.settings.set("models/default", { model: { provider: "claude", model: "opus" } }),
            tx.settings.set("models/default", saved),
            tx.settings.set("modelsish", null),
          ]),
        );
        assert.deepStrictEqual(Option.getOrThrow(yield* store.settings.get("models/default")), {
          key: "models/default",
          value: saved,
        });
        assert.deepStrictEqual(yield* store.settings.list("models/"), [
          { key: "models/default", value: saved },
          { key: "models/router", value: { model: { provider: "claude", model: "haiku" } } },
        ]);
        yield* store.transaction((tx) => tx.settings.clear("models/default"));
        assert.isTrue(Option.isNone(yield* store.settings.get("models/default")));
      }).pipe(Effect.scoped),
    );

    live("keeps what each model used, a failed attempt's too, and the same after a rebuild", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        const one = { provider: "a", model: "1", options: { effort: "high" } };
        const two = { provider: "b", model: "2" };
        const used = (model: Models.ModelSelection, inputTokens: number) => [
          { type: "attempt.started", model, session: "s", resumed: false, preamble: "none" },
          { type: "usage", inputTokens, cost: { amount: 0.5, currency: "USD" } },
        ];
        yield* store.transaction((tx) =>
          tx.append(R("run_1"), [
            ...used(one, 10),
            { type: "usage", inputTokens: 5 },
            ...used(two, 7),
          ]),
        );
        const byModel = Effect.map(
          store.runs.get("run_1"),
          (run) => Option.getOrThrow(run).usageByModel,
        );
        const cost = { amount: 0.5, currency: "USD" };
        const expected = [
          { provider: "a", model: "1", usage: { inputTokens: 15, cost } },
          { provider: "b", model: "2", usage: { inputTokens: 7, cost } },
        ];
        assert.deepStrictEqual(yield* byModel, expected);
        yield* store.rebuild;
        assert.deepStrictEqual(yield* byModel, expected);
      }).pipe(Effect.scoped),
    );

    live("keeps schedules, workspace records and cooldowns", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* seed(store, "thr_1", "run_1");
        const now = yield* store.transaction((tx) => Effect.succeed(tx.now));
        const schedule = (id: string, extra: Partial<Store.Schedule>): Store.Schedule => ({
          id,
          project: "p",
          preset: "a",
          message: "check",
          enabled: true,
          createdAt: new Date(now).toISOString(),
          ...extra,
        });
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.schedules.put(
              schedule("sch_1", { every: 60_000, nextRunAt: now - 10, thread: "thr_1" }),
            );
            yield* tx.schedules.put(
              schedule("sch_2", { runAt: now - 5, nextRunAt: now - 5, enabled: false }),
            );
            yield* tx.schedules.put(
              schedule("sch_3", { nextRunAt: now + 60_000, ownerRun: "run_1" }),
            );
            yield* tx.workspaces.put({
              id: "wt_1",
              thread: "thr_1",
              project: "p",
              kind: "worktree",
              path: "/tmp/w",
              retain: "thread",
              details: { branch: "nest/wt_1" },
              createdAt: new Date(now).toISOString(),
            });
            yield* tx.cooldowns.set({
              model: "claude/opus",
              until: now + 60_000,
              reason: "usage_limit",
            });
            yield* tx.cooldowns.set({ model: "codex", until: now - 1 });
          }),
        );
        const ids = (schedules: ReadonlyArray<Store.Schedule>) => schedules.map(({ id }) => id);
        assert.deepStrictEqual(ids(yield* store.schedules.due()), ["sch_1"]);
        assert.deepStrictEqual(ids(yield* store.schedules.list({ enabled: false })), ["sch_2"]);
        assert.deepStrictEqual(ids(yield* store.schedules.list({ thread: "thr_1" })), ["sch_1"]);
        assert.deepStrictEqual(ids(yield* store.schedules.list({ ownerRun: "run_1" })), ["sch_3"]);
        // A schedule's executions, in the order they were made, which a change leaves; they go
        // with it.
        const execution = (
          id: string,
          extra: Partial<Store.ScheduleExecution> = {},
        ): Store.ScheduleExecution => ({
          id,
          schedule: "sch_1",
          project: "p",
          trigger: "due",
          scheduledFor: now,
          state: "running",
          runs: [],
          createdAt: new Date(now).toISOString(),
          ...extra,
        });
        yield* store.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.schedules.putExecution(execution("exe_b"));
            yield* tx.schedules.putExecution(execution("exe_a", { state: "queued" }));
            yield* tx.schedules.putExecution(execution("exe_c", { schedule: "sch_3" }));
            yield* tx.schedules.putExecution(execution("exe_b", { state: "succeeded" }));
            // The clock was set back: it comes after those before it all the same.
            const createdAt = new Date(now - 60_000).toISOString();
            yield* tx.schedules.putExecution(
              execution("exe_0", { schedule: "sch_4", state: "running" }),
            );
            yield* tx.schedules.putExecution(
              execution("exe_1", { schedule: "sch_4", state: "queued", createdAt }),
            );
          }),
        );
        const found = (filter: Store.ExecutionFilter) =>
          Effect.map(store.schedules.executions(filter), (all) => all.map(({ id }) => id));
        assert.deepStrictEqual(yield* found({ schedule: "sch_1" }), ["exe_b", "exe_a"]);
        assert.deepStrictEqual(yield* found({ schedule: "sch_1", order: "desc", limit: 1 }), [
          "exe_a",
        ]);
        assert.deepStrictEqual(yield* found({ schedule: "sch_4" }), ["exe_0", "exe_1"]);
        assert.deepStrictEqual(yield* found({ states: ["queued", "running"] }), [
          "exe_a",
          "exe_c",
          "exe_0",
          "exe_1",
        ]);
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.schedules.execution("exe_b")),
          execution("exe_b", { state: "succeeded" }),
        );
        assert.isTrue(yield* store.transaction((tx) => tx.schedules.remove("sch_1")));
        assert.isTrue(Option.isNone(yield* store.schedules.execution("exe_a")));
        assert.deepStrictEqual(yield* found({}), ["exe_c", "exe_0", "exe_1"]);
        assert.deepStrictEqual(ids(yield* store.schedules.due()), []);

        assert.deepStrictEqual(
          (yield* store.workspaces.list({ thread: "thr_1" })).map(({ id, details }) => [
            id,
            details,
          ]),
          [["wt_1", { branch: "nest/wt_1" }]],
        );
        assert.deepStrictEqual(
          (yield* store.workspaces.list({ project: "p" })).map(({ id }) => id),
          ["wt_1"],
        );
        assert.isTrue(yield* store.transaction((tx) => tx.workspaces.remove("wt_1")));
        assert.isTrue(Option.isNone(yield* store.workspaces.get("wt_1")));

        assert.deepStrictEqual(yield* store.cooldowns.list, [
          {
            model: "claude/opus",
            until: now + 60_000,
            reason: "usage_limit",
          },
        ]);
        yield* store.transaction((tx) => tx.cooldowns.clear("claude/opus"));
        assert.deepStrictEqual(yield* store.cooldowns.list, []);
      }).pipe(Effect.scoped),
    );
  });

/** What a store outlives: the process that wrote it. */
const durableCases = (make: Make) =>
  live("keeps what it holds when it is closed and opened again", () =>
    Effect.gen(function* () {
      const storage = yield* Effect.promise(async () => make());
      if (storage.ephemeral === true) {
        return;
      }
      yield* Effect.scoped(
        Effect.flatMap(opened(storage), (store) => seed(store, "thr_1", "run_1")),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* opened(storage);
          assert.strictEqual(Option.getOrThrow(yield* store.runs.get("run_1")).thread, "thr_1");
          // Its numbers go on from where they were.
          const next = yield* store.transaction((tx) => tx.append(R("run_1"), [attempt]));
          assert.deepStrictEqual(
            next.map(({ gseq, seq }) => [gseq, seq]),
            [[3, 1]],
          );
        }),
      );
    }),
  );

const sharedCases = (fresh: Effect.Effect<StorageAdapter>) =>
  describe("is shared by processes, and", () => {
    live("makes a second writer wait for the first, without blocking the event loop", () =>
      Effect.gen(function* () {
        const storage = yield* fresh;
        const first = yield* opened(storage);
        const second = yield* opened(storage);
        yield* seed(first, "thr_1", "run_1");
        // The first holds the write lock for a second.
        const held = yield* Deferred.make<void>();
        const holding = yield* Effect.forkChild(
          first.transaction((tx) =>
            tx
              .append(R("run_1"), [attempt])
              .pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Effect.sleep("1 second")),
              ),
          ),
        );
        yield* Deferred.await(held);
        let ticks = 0;
        const ticker = yield* Effect.forkChild(
          Effect.forever(
            Effect.andThen(
              Effect.sleep("10 millis"),
              Effect.sync(() => ticks++),
            ),
          ),
        );
        const start = Date.now();
        yield* second.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.archived" }]));
        const waited = Date.now() - start;
        yield* Fiber.interrupt(ticker);
        yield* Fiber.join(holding);
        assert.isAtLeast(waited, 500);
        // The event loop went on while it waited: blocked, it would tick once at most. A busy
        // machine ticks far less than every 10 ms.
        assert.isAtLeast(ticks, 5);
        assert.deepStrictEqual(
          (yield* second.stream(R("run_1"))).map(({ event }) => event.type),
          ["run.started", "attempt.started"],
        );
        assert.isTrue(Option.getOrThrow(yield* first.threads.get("thr_1")).archived);
      }).pipe(Effect.scoped),
    );
    live("fails a writer as busy once the busy timeout has passed", () =>
      Effect.gen(function* () {
        const storage = yield* fresh;
        const first = yield* opened(storage);
        const second = yield* opened({ ...storage, busyTimeout: 100 });
        const held = yield* Deferred.make<void>();
        const holding = yield* Effect.forkChild(
          first.transaction(() =>
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.sleep("400 millis"))),
          ),
        );
        yield* Deferred.await(held);
        const error = yield* Effect.flip(
          second.transaction((tx) => tx.append(T("thr_1"), [created("thr_1")])),
        );
        assert.strictEqual(error._tag === "StoreError" && error.reason, "busy");
        yield* Fiber.join(holding);
      }).pipe(Effect.scoped),
    );
    live("feeds a follower the events another process commits", () =>
      Effect.gen(function* () {
        const storage = yield* fresh;
        const worker = yield* opened(storage);
        const client = yield* opened(storage);
        yield* seed(worker, "thr_1", "run_1");
        const ready = yield* caughtUp(1);
        const following = yield* Effect.forkChild(take(client, { run: "run_1" }, 3, ready));
        yield* Deferred.await(ready.latch);
        yield* worker.transaction((tx) => tx.append(R("run_1"), [attempt, succeeded]));
        assert.deepStrictEqual(
          (yield* Fiber.join(following)).map(({ event }) => event.type),
          ["run.started", "attempt.started", "run.succeeded"],
        );
        // And the worker sees what a client writes: a queued run.
        // From gseq 3: what comes after, however soon it is opened.
        const queued = yield* Effect.forkChild(
          take(worker, { types: ["run.started"], after: 3 }, 1),
        );
        yield* client.transaction((tx) => tx.append(R("run_2"), [started("run_2", "thr_1")]));
        assert.strictEqual((yield* Fiber.join(queued))[0]?.run, "run_2");
        assert.strictEqual(Option.getOrThrow(yield* worker.runs.get("run_2")).state, "queued");
      }).pipe(Effect.scoped),
    );
    live("feeds both processes every event in one order, while both commit", () =>
      Effect.gen(function* () {
        const storage = yield* fresh;
        const one = yield* opened(storage);
        const two = yield* opened(storage);
        const count = 40;
        const total = count * 4;
        const oneReady = yield* caughtUp(2);
        const twoReady = yield* caughtUp(2);
        yield* seed(one, "thr_0", "run_0");
        const feeds = yield* Effect.forEach(
          [take(one, {}, total + 2, oneReady), take(two, {}, total + 2, twoReady)],
          (feed) => Effect.forkChild(feed),
        );
        const ofTwo = yield* Effect.forkChild(take(one, { thread: "thr_two_7" }, 2));
        yield* Deferred.await(oneReady.latch);
        yield* Deferred.await(twoReady.latch);
        const write = (store: Service, name: string) =>
          Effect.forEach(Array.from({ length: count }), (_, index) =>
            seed(store, `thr_${name}_${index}`, `run_${name}_${index}`),
          );
        yield* Effect.all([write(one, "one"), write(two, "two")], { concurrency: 2 });
        for (const feed of feeds) {
          assert.deepStrictEqual(
            (yield* Fiber.join(feed)).map(({ gseq }) => gseq),
            Array.from({ length: total + 2 }, (_, index) => index + 1),
          );
        }
        assert.deepStrictEqual(
          (yield* Fiber.join(ofTwo)).map(({ event }) => event.type),
          ["thread.created", "run.started"],
        );
      }).pipe(Effect.scoped),
    );
    live("reads a row again once another process has changed it", () =>
      Effect.gen(function* () {
        const storage = yield* fresh;
        const one = yield* opened(storage);
        const two = yield* opened(storage);
        yield* seed(one, "thr_1", "run_1");
        const archived = (store: Service) =>
          Effect.map(store.threads.get("thr_1"), (row) => Option.getOrThrow(row).archived);
        const both = Effect.all([archived(one), archived(two)]);
        assert.deepStrictEqual(yield* both, [false, false]);
        yield* two.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.archived" }]));
        assert.deepStrictEqual(yield* both, [true, true]);
        yield* one.transaction((tx) => tx.append(T("thr_1"), [{ type: "thread.unarchived" }]));
        assert.deepStrictEqual(yield* both, [false, false]);
      }).pipe(Effect.scoped),
    );
  });

type Make = () => StorageAdapter | Promise<StorageAdapter>;

/**
 * Declares the tests a storage has to pass to hold a Nest's store, under `name`. `make` gives an adapter
 * of an empty storage each time it is asked: a new file, a schema or a prefix of its own. What it
 * made is yours to remove. Nothing of a test runs beside another's.
 */
export const runStorageConformance = (
  name: string,
  make: Make,
  { shared = false }: ConformanceOptions = {},
): void => {
  const fresh = Effect.promise(async () => make());
  describe(name, () => {
    rowCases(make, shared);
    attachmentCases(make);
    storeCases(() => Effect.flatMap(fresh, opened));
    durableCases(make);
    if (shared) {
      sharedCases(fresh);
    }
  });
};
