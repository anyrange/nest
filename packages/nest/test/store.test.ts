// What only the store in a SQLite file does: files of earlier versions, plans, its lock. What every
// storage does is in the suite `src/testing/storage.ts`, which `storage.test.ts` runs.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import type { SQLInputValue, StatementResultingChanges } from "node:sqlite";

import { assert, describe, it, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import * as Lineups from "@nest/core/Lineups";
import * as Store from "@nest/core/Store";
import * as Sqlite from "@nest/core/storage/sqlite";

import { FIXTURES } from "./helpers.ts";
import { asked, created, seed, T } from "../src/testing/storeEvents.ts";

type Service = Store.Store["Service"];
type Open = () => Effect.Effect<Service, Store.StoreError, Scope.Scope>;

const build = (layer: Layer.Layer<Store.Store, Store.StoreError>) =>
  Effect.map(Layer.build(layer), (context) => Context.get(context, Store.Store));

const tempFile = () => join(mkdtempSync(join(tmpdir(), "nest-store-")), "nest.db");

/** A store on a new file each time, or on `filename`. */
const sqlite =
  (filename?: string, options: Sqlite.Options = {}): Open =>
  () =>
    build(Sqlite.layer({ filename: filename ?? tempFile(), ...options }));

/** A file the Nest before presets wrote, at schema version 7, brought back to an earlier one. */
const oldFile = (back: string) => {
  const filename = tempFile();
  const db = new DatabaseSync(filename);
  db.exec(readFileSync(join(FIXTURES, "store-v7.sql"), "utf8"));
  db.exec(back);
  db.close();
  return filename;
};

describe("the store in a SQLite file", () => {
  it.live("ends a transaction interrupted as it opens: the next one begins", () =>
    Effect.gen(function* () {
      const store = yield* sqlite()();
      const opening: { fiber?: Fiber.Fiber<unknown, unknown> } = {};
      const statement: { run: (...values: Array<SQLInputValue>) => StatementResultingChanges } =
        StatementSync.prototype;
      const { run } = statement;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          statement.run = run;
        }),
      );
      // The interrupt comes while SQLite has the lock and the store does not know it yet.
      statement.run = function (this: StatementSync, ...values) {
        const result = run.call(this, ...values);
        if (this.sourceSQL === "BEGIN IMMEDIATE") {
          opening.fiber?.interruptUnsafe();
          delete opening.fiber;
        }
        return result;
      };
      opening.fiber = yield* Effect.forkChild(
        store.transaction((tx) => tx.append(T("thr_1"), [created("thr_1")])),
      );
      assert.isTrue(Exit.isFailure(yield* Fiber.await(opening.fiber)));
      yield* store.transaction((tx) => tx.append(T("thr_2"), [created("thr_2")]));
      assert.isTrue(Option.isNone(yield* store.threads.get("thr_1")));
      assert.isTrue(Option.isSome(yield* store.threads.get("thr_2")));
    }).pipe(Effect.scoped),
  );

  it.live("brings a file of schema version 1 to this one, with what it held", () =>
    Effect.gen(function* () {
      // As version 1 left it: no steers, executions of schedules, nor default model.
      const store = yield* sqlite(
        oldFile(
          "DROP TABLE steers; DROP TABLE schedule_executions; DROP TABLE settings; DROP TABLE follows; DROP TABLE signals; ALTER TABLE model_cooldowns DROP COLUMN window; DROP INDEX runs_gseq; DROP INDEX runs_created; DROP INDEX runs_key; PRAGMA user_version = 1",
        ),
      )();
      const kept = Option.getOrThrow(yield* store.runs.get("run_nightly"));
      assert.strictEqual(kept.state, "waiting_children");
      yield* store.transaction((tx) => tx.append(T(kept.thread), [asked("str_1", kept.id)]));
      assert.strictEqual(Option.getOrThrow(yield* store.steers.get("str_1")).status, "pending");
    }).pipe(Effect.scoped),
  );

  it.live("keeps the order of rows, leases and signals' numbers of a file of version 8", () =>
    Effect.gen(function* () {
      const row = (id: string) =>
        `('${id}', 'k', 5, 0, '{"id":"${id}","kind":"k","runAt":5,"payload":null,"attempts":0,"createdAt":"2020"}')`;
      const store = yield* sqlite(
        oldFile(
          `INSERT INTO outbox (id, kind, run_at, attempts, doc) VALUES ${["z", "a", "m"].map(row).join(", ")};
           INSERT INTO signals (id, project, name, at) VALUES ('one', 'p', 'n', '2020'), ('two', 'p', 'n', '2020');
           DELETE FROM signals`,
        ),
      )();
      const claimed = yield* store.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.outbox.add({ kind: "k", runAt: 5, payload: "new" });
          return yield* tx.outbox.claim({ owner: "w", lease: "1 minute", kinds: ["k"] });
        }),
      );
      assert.deepStrictEqual(
        claimed.map(({ id, payload }) => payload ?? id),
        ["z", "a", "m", "new"],
      );
      const signal = yield* store.transaction((tx) =>
        tx.signals.add({ id: "three", project: "p", name: "n", at: "2026" }),
      );
      assert.strictEqual(signal.seq, 3);
    }).pipe(Effect.scoped),
  );

  it.live("makes the default model saved by schema version 5 the first of the list `default`", () =>
    Effect.gen(function* () {
      const store = yield* sqlite(
        oldFile(
          `DROP TABLE follows; DROP TABLE signals; DROP TABLE settings; ALTER TABLE model_cooldowns DROP COLUMN window;
           CREATE TABLE default_model (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL);
           INSERT INTO default_model VALUES (1, '{"model":"codex/gpt","options":{"effort":"high"}}');
           DELETE FROM model_cooldowns;
           INSERT INTO model_cooldowns VALUES ('codex/gpt', 9999999999999, 'limit');
           PRAGMA user_version = 5`,
        ),
      )();
      const saved = { provider: "codex", model: "gpt", options: { effort: "high" } };
      assert.deepStrictEqual(Option.getOrThrow(yield* Lineups.defaultModel(store)), saved);
      assert.deepStrictEqual(yield* Lineups.all(store), { default: [saved] });
      assert.deepStrictEqual(yield* store.cooldowns.list, [
        { model: "codex/gpt", until: 9_999_999_999_999, reason: "limit" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("finds runs by order, time, key and state without reading them all", () =>
    Effect.gen(function* () {
      const filename = tempFile();
      const store = yield* sqlite(filename)();
      const db = new DatabaseSync(filename);
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      yield* Effect.addFinalizer(() => Effect.sync(() => prepare.mockRestore()));
      /** The plan of the statement the store runs for `filter`. */
      const planOf = (filter: Store.RunFilter) =>
        Effect.gen(function* () {
          prepare.mockClear();
          yield* store.runs.list(filter);
          const listing = prepare.mock.calls.flatMap(([sql]) =>
            sql.includes(`SELECT "id", "doc" FROM "runs"`) ? [sql] : [],
          );
          assert.lengthOf(listing, 1);
          return db
            .prepare(`EXPLAIN QUERY PLAN ${listing[0]}`)
            .all()
            .map(({ detail }) => String(detail))
            .join("; ");
        });
      assert.match(yield* planOf({ order: "desc" }), /USING INDEX runs_gseq/);
      const since = yield* planOf({ since: "2026", order: "desc" });
      assert.match(since, /SEARCH runs USING INDEX runs_created/);
      assert.match(
        yield* planOf({ project: "p", preset: "a", idempotencyKey: "k", order: "desc" }),
        /runs_key/,
      );
      assert.match(
        yield* planOf({ states: ["queued", "running"] }),
        /SEARCH runs USING INDEX runs_state/,
      );
      assert.match(yield* planOf({ thread: "t", order: "desc" }), /runs_thread/);
    }).pipe(Effect.scoped),
  );

  it.live("keeps what it holds across a reopen, and refuses a newer schema", () =>
    Effect.gen(function* () {
      const filename = tempFile();
      yield* Effect.scoped(
        Effect.flatMap(sqlite(filename)(), (store) => seed(store, "thr_1", "run_1")),
      );
      const reopened = yield* Effect.scoped(
        Effect.flatMap(sqlite(filename)(), (store) => store.runs.get("run_1")),
      );
      assert.strictEqual(Option.getOrThrow(reopened).thread, "thr_1");
      const db = new DatabaseSync(filename);
      assert.strictEqual(
        db.prepare("SELECT user_version AS v FROM pragma_user_version").get()?.["v"],
        Sqlite.SCHEMA_VERSION,
      );
      assert.strictEqual(
        db.prepare("SELECT journal_mode AS m FROM pragma_journal_mode").get()?.["m"],
        "wal",
      );
      db.exec("PRAGMA user_version = 99");
      db.close();
      const error = yield* Effect.flip(Effect.scoped(sqlite(filename)()));
      assert.strictEqual(error.reason, "version");
    }),
  );
});
