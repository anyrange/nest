// `/telemetry` over a real connection, asked with the browser's client: every route, and the live
// tail through a connection that breaks. And what the charts compute.
import { execFileSync } from "node:child_process";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as Observability from "@nest/observability";
import * as Remote from "@nest/observability/Remote";
import type { TelemetryRecord } from "@nest/observability/Records";

import { serve } from "../serving.ts";
import { entry, failure, log, MILLI, point, SECOND, span, spanId, T0, traceId } from "./records.ts";

const DAY = { from: String(T0), to: String(T0 + 86_400n * SECOND) };

const serving = Effect.gen(function* () {
  const opened = yield* Observability.open({ retentionDays: 36_500 });
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(opened.routes, { disableLogger: true })),
    ({ dispose }) => Effect.promise(dispose),
  );
  const server = yield* Effect.acquireRelease(
    Effect.promise(() => serve((request) => web.handler(request))),
    ({ stop }) => Effect.promise(stop),
  );
  const client = yield* Remote.make({ url: server.url, token: "t0ken" }).pipe(
    Effect.provide(FetchHttpClient.layer),
  );
  const insert = (...records: ReadonlyArray<TelemetryRecord>) =>
    opened.store.insert(records.map(entry));
  return { ...opened, server, client, insert };
});

const model = (n: number, extra: Parameters<typeof span>[1] = {}) =>
  span(n, {
    kind: "client",
    name: "chat",
    ...extra,
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "anthropic",
      "gen_ai.request.model": "opus",
      "gen_ai.usage.input_tokens": 100,
      "gen_ai.usage.output_tokens": 10,
      "gen_ai.usage.cache_read_input_tokens": 50,
      "gen_ai.usage.cost": 0.25,
      "nest.run.id": "run_1",
    },
  });

describe("/telemetry", () => {
  it("its client and its schemas load nothing of Node's", () => {
    for (const module of ["Remote", "Schemas"]) {
      const program = `
        import { registerHooks } from "node:module";
        const seen = [];
        registerHooks({ resolve(specifier, context, next) {
          const resolved = next(specifier, context);
          seen.push(resolved.url);
          return resolved;
        } });
        await import(process.argv[1]);
        process.stdout.write(JSON.stringify(seen));
      `;
      const urls = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          program,
          import.meta.resolve(`@nest/observability/${module}`),
        ],
        { encoding: "utf8" },
      );
      assert.include(urls, "Schemas.ts");
      assert.notInclude(urls, "node:");
      assert.notInclude(urls, "packages/core");
    }
  });

  it.live("answers every route to the client that reads them", () =>
    Effect.gen(function* () {
      const { client, insert, server } = yield* serving;
      const trace = { traceId: traceId(1) };
      yield* insert(
        span(1, { ...trace, ms: 100 }),
        model(2, { ...trace, parentSpanId: spanId(1), ms: 50 }),
        span(3, { ...failure("Error", "no"), attributes: { "a=b": "c&d é", "http.route": "/x" } }),
        log(1, "hello there", { ...trace, severity: 13 }),
        point(1),
      );
      assert.deepInclude(yield* client.status, { spans: 3, logs: 1, metrics: 1, issues: 1 });
      assert.strictEqual(
        (yield* client.spans({ attr: ["http.route=/x"], limit: 1 })).items.length,
        1,
      );
      assert.strictEqual((yield* client.spans({ run: "run_1", minMs: 40 })).items[0]?.cost, 0.25);
      const page = yield* client.spans({ limit: 2 });
      assert.strictEqual(
        (yield* client.spans({ limit: 2, cursor: page.next ?? "" })).items.length,
        1,
      );
      assert.strictEqual((yield* client.logs({ q: "hello", severity: "warn" })).items.length, 1);
      assert.strictEqual((yield* client.metrics({ name: "requests" })).items[0]?.points.length, 1);
      assert.strictEqual(Option.getOrThrow(yield* client.trace(traceId(1))).spans.length, 2);
      assert.isTrue(Option.isNone(yield* client.trace("no/such")));
      const facets = yield* client.facets(DAY, ["model", "status"]);
      assert.deepStrictEqual(facets[0], { key: "model", values: [{ value: "opus", count: 1 }] });

      const [issue] = (yield* client.issues({ state: "open" })).items;
      const id = issue?.id ?? "";
      assert.strictEqual((yield* client.resolve(id)).status, "resolved");
      assert.strictEqual((yield* client.ignore(id)).status, "ignored");
      assert.strictEqual((yield* client.reopen(id)).status, "open");
      assert.strictEqual(Option.getOrThrow(yield* client.issue(id)).samples.length, 1);

      const score = yield* client.score({ run: "run_1", name: "good", value: 1 });
      assert.strictEqual(score.traceId, traceId(1));
      assert.deepStrictEqual((yield* client.scores({ traceId: traceId(1) })).items, [score]);

      const ai = yield* client.ai(DAY);
      assert.deepStrictEqual(ai.models, [
        {
          provider: "anthropic",
          model: "opus",
          calls: 1,
          errors: 0,
          p50: 50_000_000,
          p95: 50_000_000,
          inputTokens: 100,
          outputTokens: 10,
          cachedTokens: 50,
          cost: 0.25,
        },
      ]);
      assert.strictEqual(server.seen[0]?.headers.authorization, "Bearer t0ken");
    }),
  );

  it.live("says what is wrong with what it was asked", () =>
    Effect.gen(function* () {
      const { client, server } = yield* serving;
      for (const asked of [
        client.spans({ from: "yesterday-ish" }),
        client.spans({ from: "1h", to: "2h" }),
        client.spans({ attr: ["novalue"] }),
        client.logs({ cursor: "x" }),
        client.score({ name: "x", value: 1 }),
      ]) {
        const error = yield* Effect.flip(
          Effect.asVoid<unknown, Remote.TelemetryRemoteError, never>(asked),
        );
        assert.deepInclude(error, { reason: "refused", status: 400, problem: "invalid" });
      }
      const none = yield* Effect.flip(client.score({ run: "run_no", name: "x", value: 1 }));
      assert.deepInclude(none, { status: 404, problem: "not_found" });
      const gone = yield* Effect.flip(client.resolve("nothing"));
      assert.strictEqual(gone.status, 404);
      const status = yield* Effect.promise(() => fetch(`${server.url}/telemetry/spans?status=bad`));
      assert.strictEqual(status.status, 400);
      yield* Effect.promise(server.stop);
      assert.strictEqual((yield* Effect.flip(client.status)).reason, "unreachable");
    }),
  );

  it.live("follows what is written, by its filter, through a connection that breaks", () =>
    Effect.gen(function* () {
      const { client, ingestRoutes: _, flush, server, ...opened } = yield* serving;
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(_, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );
      let n = 0;
      /** One of the service that is followed, one of another. */
      const tell = Effect.gen(function* () {
        n += 1;
        const body = {
          resourceSpans: ["api", "other"].map((service, index) => ({
            resource: { attributes: [{ key: "service.name", value: { stringValue: service } }] },
            scopeSpans: [
              { spans: [{ traceId: traceId(n), spanId: spanId(n * 2 + index), name: `s${n}` }] },
            ],
          })),
        };
        yield* Effect.promise(() =>
          web.handler(
            new Request("http://nest/otlp/v1/traces", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          ),
        );
        yield* flush;
      });
      const got: Array<string> = [];
      const following = yield* client.live({ service: "api" }, ["span"]).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            got.push(event.type === "span" ? event.span.service : event.type);
          }),
        ),
        Effect.forkChild,
      );
      const more = (than: number) =>
        Effect.gen(function* () {
          while (got.length <= than) {
            yield* tell;
            yield* Effect.sleep("20 millis");
          }
        }).pipe(Effect.timeout("5 seconds"));
      yield* more(1);
      const before = got.length;
      server.cut();
      yield* more(before + 1);
      assert.deepStrictEqual([...new Set(got)], ["api"]);
      yield* Fiber.interrupt(following);
      assert.isAtLeast(
        server.seen.filter(({ path }) => path.startsWith("/telemetry/stream")).length,
        2,
      );
      assert.isAbove((yield* opened.store.count).spans, 0);
    }),
  );
});

describe("charts", () => {
  it.live("latency has every bucket of its range, each with its percentiles and cells", () =>
    Effect.gen(function* () {
      const { client, insert } = yield* serving;
      const hour = T0 - (T0 % (3600n * SECOND));
      yield* insert(
        ...Array.from({ length: 100 }, (_, n) =>
          span(n, { startNs: hour + 90n * SECOND + BigInt(n), ms: n + 1 }),
        ),
        span(200, { startNs: hour + 1800n * SECOND, ...failure("Error", "x") }),
        span(201, { startNs: hour + 3600n * SECOND }),
      );
      const { bucketNs, bounds, buckets } = yield* client.latency({
        from: String(hour),
        to: String(hour + 3600n * SECOND),
      });
      assert.isAtMost(buckets.length, 120);
      assert.strictEqual(buckets.length * bucketNs, 3600e9);
      const [busy] = buckets.filter(({ count }) => count === 100);
      assert.deepInclude(busy, { p50: 50e6, p95: 95e6, p99: 99e6, errors: 0 });
      assert.strictEqual(busy?.cells.length, bounds.length + 1);
      assert.strictEqual(busy?.cells[bounds.indexOf(10e6)], 5);
      assert.strictEqual(
        busy?.cells.reduce((sum, count) => sum + count, 0),
        100,
      );
      // The span at the end of the range is of the next.
      assert.strictEqual(
        buckets.reduce((sum, { count }) => sum + count, 0),
        101,
      );
      assert.strictEqual(
        buckets.reduce((sum, { errors }) => sum + errors, 0),
        1,
      );
    }),
  );

  it.live("outliers rank what the slow spans have and the others do not", () =>
    Effect.gen(function* () {
      const { client, insert } = yield* serving;
      yield* insert(
        ...Array.from({ length: 200 }, (_, n) => {
          const slow = n % 10 === 0;
          return span(n, {
            ms: slow ? 900 : 10,
            attributes: { region: slow ? "eu" : `us-${n % 3}`, build: "7", id: `r${n}` },
          });
        }),
        // Of another service: not what they are compared with.
        ...Array.from({ length: 50 }, (_, n) =>
          span(n + 500, { service: "web", attributes: { region: "eu" } }),
        ),
      );
      const found = yield* client.outliers({ ...DAY, service: "api", minMs: 500 });
      assert.deepInclude(found, { selected: 20, baseline: 180 });
      assert.deepStrictEqual(found.factors, [
        {
          key: "region",
          value: "eu",
          selected: 20,
          baseline: 0,
          selectedShare: 1,
          baselineShare: 0,
          score: 1,
        },
      ]);
      const nothing = yield* client.outliers({ ...DAY, service: "none" });
      assert.deepStrictEqual(nothing, { selected: 0, baseline: 0, factors: [] });
    }),
  );

  it.live("the map has who calls whom, and not a service's spans within itself", () =>
    Effect.gen(function* () {
      const { client, insert } = yield* serving;
      const trace = { traceId: traceId(1) };
      yield* insert(
        span(1, { ...trace, service: "web" }),
        span(2, { ...trace, service: "web", parentSpanId: spanId(1), name: "inside" }),
        span(3, { ...trace, parentSpanId: spanId(2), ms: 30, ...failure("Error", "x") }),
        model(4, { ...trace, parentSpanId: spanId(3) }),
        model(5, { ...trace, parentSpanId: spanId(3), startNs: T0 + 9n * MILLI }),
        span(6, {
          ...trace,
          parentSpanId: spanId(3),
          attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "grep" },
        }),
        // What the service did within a call of its own: the model called nobody.
        span(7, { ...trace, parentSpanId: spanId(4), name: "rpc" }),
      );
      const { nodes, edges } = yield* client.map(DAY);
      assert.sameDeepMembers(
        edges.map(({ from, to, calls, errors }) => ({ from, to, calls, errors })),
        [
          { from: "service:web", to: "service:api", calls: 1, errors: 1 },
          { from: "service:api", to: "model:anthropic/opus", calls: 2, errors: 0 },
          { from: "service:api", to: "tool:grep", calls: 1, errors: 0 },
        ],
      );
      assert.sameDeepMembers(
        nodes.map(({ id, label, calls }) => ({ id, label, calls })),
        [
          { id: "service:web", label: "web", calls: 1 },
          { id: "service:api", label: "api", calls: 1 },
          { id: "model:anthropic/opus", label: "anthropic/opus", calls: 2 },
          { id: "tool:grep", label: "grep", calls: 1 },
        ],
      );
    }),
  );
});
