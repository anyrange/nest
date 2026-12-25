// The telemetry store's contract, on both stores; then what only a file has: two processes on it,
// and a version.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Memory from "@nest/observability/storage/memory";
import * as Sqlite from "@nest/observability/storage/sqlite";
import type { Filter, TelemetryError } from "@nest/observability/TelemetryStore";

import {
  entry,
  failure,
  insert,
  log,
  MILLI,
  point,
  SECOND,
  span,
  spanId,
  T0,
  traceId,
} from "./records.ts";
import type { Store } from "./records.ts";

type Open = () => Effect.Effect<Store, TelemetryError, Scope.Scope>;

const tempFile = () => join(mkdtempSync(join(tmpdir(), "nest-telemetry-")), "dir", "telemetry.db");

/** All pages of a list, one after another. */
const pages = <A>(
  list: (
    filter: Filter,
  ) => Effect.Effect<{ readonly items: ReadonlyArray<A>; readonly next?: string }, TelemetryError>,
  filter: Filter,
) =>
  Stream.runCollect(
    Stream.paginate(undefined as string | undefined, (cursor) =>
      Effect.map(
        list({ ...filter, cursor }),
        ({ items, next }) =>
          [[items], Option.fromUndefinedOr(next).pipe(Option.map((c) => c))] as const,
      ),
    ),
  );

const boom = (n: number, extra: Parameters<typeof span>[1] = {}) =>
  span(n, { ...failure("TypeError", `no user ${n}`), ...extra });

const onlyIssue = (store: Store) =>
  Effect.map(store.issues({}), ({ items }) => {
    assert.strictEqual(items.length, 1);
    const [issue] = items;
    assert.isDefined(issue);
    return issue;
  });

const contract = (name: string, open: Open) =>
  describe(name, () => {
    it.live("keeps times to the nanosecond, and orders by them", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* insert(store, span(2), span(0), span(1));
        const { items } = yield* store.spans({});
        assert.deepStrictEqual(
          items.map(({ startNs }) => startNs),
          [T0 + 2n, T0 + 1n, T0].map(String),
        );
        const within = yield* store.spans({ fromNs: T0 + 1n, toNs: T0 + 2n });
        assert.deepStrictEqual(
          within.items.map(({ spanId: id }) => id),
          [spanId(1)],
        );
      }),
    );

    it.live("takes a span sent twice once, and counts its error once", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* insert(store, boom(1));
        const again = yield* insert(store, boom(1), boom(1));
        assert.deepStrictEqual(again, []);
        assert.strictEqual((yield* store.count).spans, 1);
        assert.strictEqual((yield* onlyIssue(store)).count, 1);
      }),
    );

    it.live("counts an error that went up through spans and into a log once, where it began", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const trace = { traceId: traceId(1) };
        const failed = failure("DbError", "deadlock");
        // They come in any order, in one batch or in several.
        yield* insert(
          store,
          span(1, { ...failed, ...trace, ms: 30 }),
          span(3, { ...failed, ...trace, ms: 10, parentSpanId: spanId(2) }),
          span(2, { ...failed, ...trace, ms: 20, parentSpanId: spanId(1) }),
        );
        yield* insert(
          store,
          log(4, "it failed", {
            ...trace,
            spanId: spanId(1),
            severity: 17,
            attributes: { "exception.type": "DbError", "exception.message": "deadlock" },
          }),
        );
        const issue = yield* onlyIssue(store);
        assert.strictEqual(issue.count, 1);
        assert.strictEqual(issue.lastSpanId, spanId(3));
        // Each still says which issue it is of.
        assert.strictEqual((yield* store.spans({ issue: issue.id })).items.length, 3);
        assert.strictEqual((yield* store.logs({ issue: issue.id })).items.length, 1);
      }),
    );

    it.live("tells how many users and runs an issue reached, when, and where", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const of = (user: string, run: string) => ({
          attributes: { "user.id": user, "nest.run.id": run },
        });
        yield* insert(store, boom(1, of("ann", "run_1")), boom(2, of("bob", "run_1")));
        yield* insert(store, boom(3, of("ann", "run_2")));
        const issue = yield* onlyIssue(store);
        assert.deepInclude(issue, { count: 3, users: 2, runs: 2, lastTraceId: traceId(3) });
        assert.strictEqual(issue.firstSeenNs, String(T0 + 1n + 10n * MILLI));

        const now = T0 + 3600n * SECOND;
        const detail = Option.getOrThrow(yield* store.issue(issue.id, now));
        assert.strictEqual(
          detail.trend.reduce((sum, { count }) => sum + count, 0),
          3,
        );
        assert.deepStrictEqual(
          detail.samples.map(({ spanId: id }) => id),
          [spanId(3), spanId(2), spanId(1)],
        );
        assert.isTrue(Option.isNone(yield* store.issue("nothing", now)));
      }),
    );

    it.live(
      "lists the issues of a project, a thread or a run by the spans and logs they are on",
      () =>
        Effect.gen(function* () {
          const store = yield* open();
          const of = (project: string, run: string) => ({
            attributes: { "nest.project": project, "nest.run.id": run },
          });
          yield* insert(
            store,
            boom(1, of("shop", "run_a")),
            boom(2, of("blog", "run_b")),
            log(3, "The disk is full", { severity: 17, ...of("blog", "run_c") }),
          );
          const typesOf = (filter: Filter) =>
            Effect.map(store.issues(filter), ({ items }) => items.map(({ message }) => message));
          assert.strictEqual((yield* typesOf({})).length, 2);
          assert.deepStrictEqual(yield* typesOf({ project: "shop" }), ["no user 2"]);
          assert.sameMembers(
            [...(yield* typesOf({ project: "blog" }))],
            ["The disk is full", "no user 2"],
          );
          assert.deepStrictEqual(yield* typesOf({ run: "run_c" }), ["The disk is full"]);
          assert.deepStrictEqual(yield* typesOf({ project: "shop", run: "run_c" }), []);
        }),
    );

    it.live(
      "reopens an issue seen after it was resolved, not one seen before, nor an ignored one",
      () =>
        Effect.gen(function* () {
          const store = yield* open();
          const at = (seconds: bigint) => ({ startNs: T0 + seconds * SECOND });
          yield* insert(store, boom(1, at(1n)));
          const { id } = yield* onlyIssue(store);
          yield* store.setIssue(id, "resolved", T0 + 100n * SECOND);
          // One that was late on its way.
          yield* insert(store, boom(2, at(50n)));
          assert.strictEqual((yield* onlyIssue(store)).status, "resolved");
          const written = yield* insert(store, boom(3, at(200n)));
          assert.strictEqual((yield* onlyIssue(store)).status, "regressed");
          const told = written.find((each) => each.type === "issue");
          assert.strictEqual(told?.type === "issue" ? told.issue.status : "", "regressed");

          yield* store.setIssue(id, "ignored", T0 + 300n * SECOND);
          yield* insert(store, boom(4, at(400n)));
          assert.deepInclude(yield* onlyIssue(store), { status: "ignored", count: 4 });
          assert.strictEqual((yield* store.issues({ state: "open" })).items.length, 0);
          assert.isTrue(Option.isNone(yield* store.setIssue("nothing", "resolved", T0)));
        }),
    );

    it.live("pages without a gap or a repeat, through rows of one time and new ones coming", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const same = { startNs: T0 };
        yield* insert(store, ...Array.from({ length: 7 }, (_, n) => span(n, same)));
        const first = yield* store.spans({ limit: 3 });
        yield* insert(store, span(50, { startNs: T0 + SECOND }));
        const rest = yield* pages(store.spans, { limit: 3, cursor: undefined });
        const second = yield* store.spans({ limit: 3, cursor: first.next });
        const third = yield* store.spans({ limit: 3, cursor: second.next });
        const ids = [first, second, third].flatMap(({ items }) => items.map((each) => each.spanId));
        assert.strictEqual(new Set(ids).size, 7);
        assert.strictEqual(ids.length, 7);
        assert.isUndefined(third.next);
        assert.strictEqual([...rest].flat().length, 8);

        yield* insert(store, ...Array.from({ length: 5 }, () => log(0, "same")));
        const logs = [...(yield* pages(store.logs, { limit: 2 }))].flat();
        assert.strictEqual(new Set(logs.map(({ id }) => id)).size, 5);
        const error = yield* Effect.flip(store.spans({ cursor: "'; DROP TABLE spans" }));
        assert.strictEqual(error.reason, "invalid");
      }),
    );

    it.live("finds spans by their columns, their length, and any attribute", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const odd = { "a.b": "x", $c: "y", "[0]": "z", "it's": 1, 'q"q': "w", "e\\u0041": "v" };
        yield* insert(
          store,
          span(1, { ms: 5, attributes: { "http.route": "/pay", retry: true, n: 12 } }),
          span(2, { ms: 500, service: "web", name: "Checkout page", attributes: odd }),
          span(3, {
            attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "opus" },
          }),
        );
        const found = (filter: Filter) =>
          Effect.map(store.spans(filter), ({ items }) =>
            items.map((each) => Number.parseInt(each.spanId.replaceAll("b", ""), 16) - 1),
          );
        assert.deepStrictEqual(yield* found({ service: "web" }), [2]);
        assert.deepStrictEqual(yield* found({ minNs: 1e8 }), [2]);
        assert.deepStrictEqual(yield* found({ maxNs: 6e6 }), [1]);
        assert.deepStrictEqual(yield* found({ model: "opus" }), [3]);
        assert.deepStrictEqual(yield* found({ q: "check PAGE" }), [2]);
        assert.deepStrictEqual(yield* found({ traceId: traceId(1).toUpperCase() }), [1]);
        assert.deepStrictEqual(yield* found({ attr: [["http.route", "/pay"]] }), [1]);
        assert.deepStrictEqual(
          yield* found({
            attr: [
              ["retry", "true"],
              ["n", "12"],
            ],
          }),
          [1],
        );
        assert.deepStrictEqual(yield* found({ attr: [["http.route", "/other"]] }), []);
        for (const [key, value] of Object.entries(odd)) {
          // A key with a quote cannot be asked for: it finds nothing, and does not fail.
          const expected = key.includes('"') ? [] : [2];
          assert.deepStrictEqual(yield* found({ attr: [[key, String(value)]] }), expected, key);
        }
      }),
    );

    it.live("searches logs by words, whatever is typed", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* insert(
          store,
          log(1, "payment refused: card expired"),
          log(2, "payment taken", { severity: 5 }),
          log(3, "Größe überschritten => 100%"),
          log(4, "<<< >>>", { severity: 17 }),
        );
        const found = (filter: Filter) =>
          Effect.map(store.logs(filter), ({ items }) => items.map(({ body }) => body));
        assert.deepStrictEqual(yield* found({ q: "pay card" }), ["payment refused: card expired"]);
        assert.strictEqual((yield* found({ q: "payment" })).length, 2);
        assert.deepStrictEqual(yield* found({ q: "grö =>" }), ["Größe überschritten => 100%"]);
        assert.deepStrictEqual(yield* found({ q: "<<<" }), ["<<< >>>"]);
        assert.deepStrictEqual(yield* found({ severity: "warn" }), ["<<< >>>"]);
        for (const q of ['"', "a AND", "body:x", "NEAR(", "*", "^x", "-", "a\0b", "{", "%", "''"]) {
          yield* found({ q });
        }
      }),
    );

    it.live("deletes what is too old, from the search too, and keeps the rest", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const old = { startNs: T0 - 100n * SECOND };
        // More than one transaction deletes.
        yield* store.insert(
          Array.from({ length: 2500 }, (_, n) => entry(span(n, { ...old, service: "old" }))),
        );
        yield* insert(
          store,
          boom(3000, old),
          span(3001),
          log(1, "an old line", { timeNs: old.startNs }),
          log(2, "a new line"),
          point(-100),
          point(1),
          point(-100, { name: "gone" }),
        );
        yield* store.score({
          id: "s1",
          traceId: traceId(1),
          name: "ok",
          value: 1,
          timeNs: T0 - SECOND,
        });
        assert.isAbove(yield* store.prune({ before: T0 }), 2500);
        assert.deepStrictEqual(yield* store.count, { spans: 1, logs: 1, metrics: 1, issues: 0 });
        assert.deepStrictEqual(
          (yield* store.logs({ q: "line" })).items.map(({ body }) => body),
          ["a new line"],
        );
        assert.deepStrictEqual(
          (yield* store.metrics({})).items.map((each) => each.name),
          ["requests"],
        );
        assert.deepStrictEqual((yield* store.scores({})).items, []);
        assert.strictEqual(yield* store.prune({ before: T0 }), 0);

        yield* insert(store, ...Array.from({ length: 10 }, (_, n) => span(4000 + n)));
        yield* store.prune({ before: 0n, keep: 4 });
        assert.deepStrictEqual(
          (yield* store.spans({})).items.map((each) => each.spanId),
          [4009, 4008, 4007, 4006].map(spanId),
        );
      }),
    );

    it.live("gives a trace with its spans, their events and its logs", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const trace = { traceId: traceId(1) };
        yield* insert(
          store,
          boom(2, { ...trace, parentSpanId: spanId(1), service: "db", ms: 50 }),
          span(1, {
            ...trace,
            links: [{ traceId: traceId(9), spanId: spanId(9), attributes: {} }],
          }),
          log(3, "within", { ...trace, spanId: spanId(2) }),
          span(5),
        );
        const found = Option.getOrThrow(yield* store.trace(traceId(1)));
        assert.deepStrictEqual(found.services, ["api", "db"]);
        assert.strictEqual(found.durationNs, 50_000_001);
        assert.strictEqual(found.spans[0]?.links[0]?.spanId, spanId(9));
        assert.strictEqual(found.spans[1]?.events[0]?.timeNs, String(T0));
        assert.strictEqual(found.logs[0]?.body, "within");
        assert.isTrue(Option.isNone(yield* store.trace(traceId(77))));
      }),
    );

    it.live("puts a metric's points in series, thinned where they are many", () =>
      Effect.gen(function* () {
        const store = yield* open();
        const points = Array.from({ length: 1000 }, (_, n) =>
          point(n, { value: 1, delta: true, attributes: { b: 1, a: 2 } }),
        );
        yield* insert(
          store,
          ...points,
          // One sent again, with its attributes in another order.
          point(5, { value: 1, delta: true, attributes: { a: 2, b: 1 } }),
          point(1, {
            name: "latency",
            kind: "histogram",
            value: undefined,
            count: 3,
            sum: 6,
            bounds: [1, 2],
            buckets: [1, 1, 1],
          }),
        );
        const { items } = yield* store.metrics({ name: "requests" });
        assert.strictEqual(items.length, 1);
        const shown = items[0]?.points ?? [];
        assert.isAtMost(shown.length, 241);
        assert.strictEqual(
          shown.reduce((sum, { value = 0 }) => sum + value, 0),
          1000,
        );
        const all = yield* store.metrics({});
        assert.deepStrictEqual(all.items[1]?.points, [
          { timeNs: String(T0 + SECOND), count: 3, sum: 6, bounds: [1, 2], buckets: [1, 1, 1] },
        ]);
      }),
    );

    it.live("scores a trace, or a run by its trace", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* insert(store, span(1, { attributes: { "nest.run.id": "run_a" } }));
        const score = { name: "helpful", value: 0.5, timeNs: T0 };
        const made = yield* store.score({ ...score, id: "s1", run: "run_a" });
        assert.strictEqual(made.traceId, traceId(1));
        assert.deepStrictEqual((yield* store.scores({ run: "run_a" })).items, [made]);
        const none = yield* Effect.flip(store.score({ ...score, id: "s2", run: "run_b" }));
        assert.strictEqual(none.reason, "not_found");
        const nothing = yield* Effect.flip(store.score({ ...score, id: "s3" }));
        assert.strictEqual(nothing.reason, "invalid");
      }),
    );

    it.live("counts the values of columns and attributes", () =>
      Effect.gen(function* () {
        const store = yield* open();
        yield* insert(
          store,
          span(1, { attributes: { "http.route": "/a" } }),
          span(2, { attributes: { "http.route": "/a" } }),
          boom(3, { attributes: { "http.route": '/"b"' } }),
          log(1, "x", { severity: 17 }),
        );
        assert.deepStrictEqual(
          yield* store.facets({}, ["status", "http.route", "severity", "no"]),
          [
            {
              key: "status",
              values: [
                { value: "unset", count: 2 },
                { value: "error", count: 1 },
              ],
            },
            {
              key: "http.route",
              values: [
                { value: "/a", count: 2 },
                { value: '/"b"', count: 1 },
              ],
            },
            { key: "severity", values: [{ value: "error", count: 1 }] },
            { key: "no", values: [] },
          ],
        );
      }),
    );
  });

describe("telemetry store", () => {
  contract("memory", () => Memory.open);
  contract("sqlite", () => Sqlite.open({ filename: tempFile() }));

  it.live("two processes write to one file, and each reads what the other wrote", () =>
    Effect.gen(function* () {
      const filename = tempFile();
      const [one, two] = yield* Effect.all([Sqlite.open({ filename }), Sqlite.open({ filename })], {
        concurrency: 2,
      });
      yield* Effect.forEach(
        Array.from({ length: 40 }, (_, n) => n),
        (n) => insert(n % 2 === 0 ? one : two, boom(n)),
        { concurrency: 8 },
      );
      assert.strictEqual((yield* one.count).spans, 40);
      assert.strictEqual((yield* onlyIssue(two)).count, 40);
    }),
  );

  it.live("a write waits for another process's lock without holding up this one", () =>
    Effect.gen(function* () {
      const filename = tempFile();
      const store = yield* Sqlite.open({ filename });
      const other = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(filename)),
        (db) => Effect.sync(() => db.close()),
      );
      other.exec("BEGIN IMMEDIATE");
      const writing = yield* Effect.forkChild(insert(store, span(1)));
      yield* Effect.sleep("100 millis");
      assert.isUndefined(writing.pollUnsafe());
      assert.strictEqual((yield* store.count).spans, 0);
      other.exec("COMMIT");
      yield* Fiber.join(writing);
      assert.strictEqual((yield* store.count).spans, 1);
    }),
  );

  it.live("opens its file again as it was, and refuses one of a later version", () =>
    Effect.gen(function* () {
      const filename = tempFile();
      yield* Effect.scoped(
        Effect.flatMap(Sqlite.open({ filename }), (store) => insert(store, boom(1))),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* Sqlite.open({ filename });
          assert.strictEqual((yield* onlyIssue(store)).count, 1);
        }),
      );
      const db = new DatabaseSync(filename);
      db.exec("PRAGMA user_version = 99");
      db.close();
      const error = yield* Effect.flip(Sqlite.open({ filename }));
      assert.strictEqual(error.reason, "version");
    }),
  );
});
