// The pipeline between what is told and the store: what is let go of when it is full, what is kept
// of a sample, and that nothing taken is lost when it closes.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Ingest from "@nest/observability/Ingest";
import * as Memory from "@nest/observability/storage/memory";
import { TelemetryError } from "@nest/observability/TelemetryStore";

import { failure, log, pipeline, span, spanId, traceId } from "./records.ts";
import type { Store } from "./records.ts";

const idsOf = (store: Store) =>
  Effect.map(store.spans({ limit: 500 }), ({ items }) => items.map((each) => each.spanId));

describe("ingest", () => {
  it.live("lets go of the oldest of this process's own when full, and counts them", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* pipeline({ maxQueue: 10 });
      for (let n = 0; n < 35; n++) {
        ingest.tell(() => span(n));
      }
      assert.strictEqual(ingest.queued(), 10);
      assert.strictEqual(ingest.dropped(), 25);
      // What others sent has a place of its own.
      assert.isTrue(ingest.offer([span(100)]));
      yield* ingest.flush;
      const ids = yield* idsOf(store);
      assert.strictEqual(ids.length, 11);
      assert.include(ids, spanId(34));
      assert.notInclude(ids, spanId(24));
    }),
  );

  it.live("writes by itself soon after, and all that waits when it closes", () =>
    Effect.gen(function* () {
      const store = yield* Memory.open;
      const scope = yield* Scope.make();
      const { ingest } = yield* Scope.provide(pipeline({ store }), scope);
      ingest.offer([span(1)]);
      yield* Effect.sleep("500 millis");
      assert.strictEqual((yield* store.count).spans, 1);
      ingest.offer(Array.from({ length: 900 }, (_, n) => span(n + 10)));
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual((yield* store.count).spans, 901);
    }),
  );

  it.live("keeps a share of the traces, whole, and those that failed", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* pipeline({ sample: 0.25, maxQueue: 10_000 });
      // Ids with random ends, as they are: the share is told from them.
      const ids = Array.from({ length: 400 }, () => crypto.randomUUID().replaceAll("-", ""));
      ingest.offer(
        ids.flatMap((id, n) => [
          span(n, { traceId: id }),
          span(n + 1000, { traceId: id, parentSpanId: spanId(n) }),
        ]),
      );
      yield* ingest.flush;
      const kept = (yield* store.spans({ limit: 500 })).items;
      const traces = new Set(kept.map((each) => each.traceId));
      assert.strictEqual(kept.length, traces.size * 2);
      assert.isAbove(traces.size, 50);
      assert.isBelow(traces.size, 160);

      const none = yield* pipeline({ sample: 0 });
      none.ingest.offer([
        span(1, { traceId: traceId(1) }),
        span(2, { traceId: traceId(1), ...failure("Error", "x") }),
        span(3),
      ]);
      yield* none.ingest.flush;
      assert.deepStrictEqual((yield* idsOf(none.store)).toSorted(), [spanId(1), spanId(2)]);
    }),
  );

  it.live("leaves out what the host drops, and keeps it where its `drop` throws", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* pipeline({
        drop: (record) => {
          if (record.signal === "span" && record.name === "odd") {
            throw new Error("mine");
          }
          return record.signal === "span" && record.attributes["http.route"] === "/health";
        },
      });
      ingest.offer([
        span(1, { attributes: { "http.route": "/health" } }),
        span(2, { name: "odd" }),
        span(3),
      ]);
      yield* ingest.flush;
      assert.deepStrictEqual(yield* idsOf(store), [spanId(3), spanId(2)]);
    }),
  );

  it.live("keeps what was said to a model only where it is told to", () =>
    Effect.gen(function* () {
      const said = {
        "gen_ai.input.messages": "my prompt",
        "ai.prompt": "my prompt",
        "gen_ai.usage.input_tokens": 3,
      };
      const record = span(1, {
        attributes: said,
        events: [{ name: "e", timeNs: 1n, attributes: { "gen_ai.completion": "my prompt" } }],
      });
      for (const [captureContent, expected] of [
        ["none", false],
        ["redacted", true],
        ["full", true],
      ] as const) {
        const { store, ingest } = yield* pipeline({ captureContent });
        ingest.offer([record, log(1, "x", { attributes: said })]);
        yield* ingest.flush;
        const kept = JSON.stringify([yield* store.trace(traceId(1)), yield* store.logs({})]);
        assert.strictEqual(kept.includes("my prompt"), expected, captureContent);
        assert.include(kept, "gen_ai.usage.input_tokens");
      }
    }),
  );

  it.live("keeps no body of a log that is a message to a model or from it", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* pipeline();
      const event = (n: number, name: string) =>
        log(n, "my prompt", { attributes: { "event.name": name } });
      ingest.offer([event(1, "gen_ai.user.message"), event(2, "gen_ai.choice"), event(3, "sale")]);
      yield* ingest.flush;
      const { items } = yield* store.logs({});
      assert.deepStrictEqual(
        items.map(({ body }) => body),
        ["my prompt", "gen_ai.choice", "gen_ai.user.message"],
      );
    }),
  );

  it.live("loses only the record the store cannot take, and waits for one that is busy", () =>
    Effect.gen(function* () {
      const inner = yield* Memory.open;
      let busy = 2;
      const store: Store = {
        ...inner,
        insert: (batch) => {
          if (busy > 0) {
            busy -= 1;
            return Effect.fail(new TelemetryError({ operation: "insert", reason: "busy" }));
          }
          return batch.some(({ record }) => record.signal === "span" && record.name === "bad")
            ? Effect.fail(new TelemetryError({ operation: "insert", reason: "failed" }))
            : inner.insert(batch);
        },
      };
      const { ingest } = yield* pipeline({ store });
      ingest.offer([span(1), span(2, { name: "bad" }), span(3)]);
      yield* ingest.flush;
      assert.deepStrictEqual(yield* idsOf(inner), [spanId(3), spanId(1)]);
      assert.strictEqual(ingest.dropped(), 1);
    }),
  );

  it.live("tells who follows what was written, scrubbed", () =>
    Effect.gen(function* () {
      const { ingest } = yield* pipeline();
      const following = yield* Effect.forkChild(Stream.runCollect(Stream.take(ingest.live, 3)), {
        startImmediately: true,
      });
      yield* Effect.sleep("20 millis");
      ingest.offer([log(1, "password=hunter2"), span(2, failure("Error", "x"))]);
      yield* ingest.flush;
      const written = [...(yield* Fiber.join(following))];
      assert.deepStrictEqual(
        written.map(({ type }) => type),
        ["log", "span", "issue"],
      );
      assert.notInclude(JSON.stringify(written), "hunter2");
    }),
  );

  it.live("names a request by its method and its route, where it was told only the first", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* pipeline();
      const route = { attributes: { "http.route": "/runs/:id" } };
      ingest.offer([
        span(1, { name: "GET", ...route }),
        span(2, { name: "GET" }),
        span(3, { name: "read a run", ...route }),
        span(4, { name: "GET", kind: "client", ...route }),
      ]);
      yield* ingest.flush;
      assert.deepStrictEqual((yield* store.spans({})).items.map(({ name }) => name).toReversed(), [
        "GET /runs/:id",
        "GET",
        "read a run",
        "GET",
      ]);
    }),
  );

  it("has the time in nanoseconds", () => {
    const now = Effect.runSync(Ingest.now);
    assert.closeTo(Number(now / 1_000_000n), Date.now(), 1000);
  });
});
