// This process's own spans, logs and metrics: recorded as they end, with what failed, and never of
// telemetry itself.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Observability from "@nest/observability";

import { spanId, traceId } from "./records.ts";

class OutOfStock extends Schema.TaggedError<OutOfStock>()("OutOfStock", {
  item: Schema.String,
}) {
  override get message() {
    return `No ${this.item} left.`;
  }
}

/** Runs it with the process's own telemetry, and none of its lines on the terminal. */
const traced = <A, E, R>(opened: Observability.Opened, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.exit,
    Effect.provide(opened.local),
    Effect.provide(Logger.layer([])),
    Effect.tap(opened.flush),
  );

const spansOf = (opened: Observability.Opened) =>
  Effect.gen(function* () {
    const { items } = yield* opened.store.spans({});
    return yield* Effect.forEach(items, ({ traceId: id, spanId: own }) =>
      Effect.map(opened.store.trace(id), (trace) => {
        const found = Option.getOrThrow(trace).spans.find((each) => each.spanId === own);
        assert.isDefined(found);
        return found;
      }),
    );
  });

describe("local", () => {
  it.live(
    "records what failed: its type, its message and its stack, once however far it goes",
    () =>
      Effect.gen(function* () {
        const opened = yield* Observability.open({ service: "shop" });
        yield* traced(
          opened,
          Effect.fail(new OutOfStock({ item: "shoes" })).pipe(
            Effect.withSpan("take"),
            Effect.tapCause((cause) => Effect.logError("could not sell", cause)),
            Effect.withSpan("sell", { attributes: { "nest.run.id": "run_1" } }),
          ),
        );
        const spans = yield* spansOf(opened);
        assert.deepStrictEqual(
          spans.map(({ name, status, service, run }) => [name, status, service, run]),
          [
            ["take", "error", "shop", "run_1"],
            ["sell", "error", "shop", "run_1"],
          ],
        );
        assert.strictEqual(spans[0]?.attributes["error.type"], "OutOfStock");
        const exception = spans[0]?.events.find(({ name }) => name === "exception");
        assert.strictEqual(exception?.attributes["exception.message"], "No shoes left.");
        assert.include(String(exception?.attributes["exception.stacktrace"]), "local.test.ts");
        const issues = (yield* opened.store.issues({})).items;
        assert.strictEqual(issues.length, 1);
        assert.deepInclude(issues[0], { type: "OutOfStock", count: 1, runs: 1 });
        const [log] = (yield* opened.store.logs({})).items;
        assert.strictEqual(log?.body.split("\n")[0]?.startsWith("could not sell"), true);
        assert.strictEqual(log?.spanId, spans[1]?.spanId);
        assert.strictEqual(log?.issue, issues[0]?.id);
      }),
  );

  it.live("takes an interruption for no error, and a defect for one", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({});
      yield* traced(
        opened,
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.withSpan(Effect.never, "stopped"), {
            startImmediately: true,
          });
          yield* Fiber.interrupt(fiber);
          yield* Effect.exit(Effect.withSpan(Effect.die(new TypeError("bug")), "broken"));
        }),
      );
      const spans = yield* spansOf(opened);
      const stopped = spans.find(({ name }) => name === "stopped");
      assert.strictEqual(stopped?.status, "unset");
      assert.strictEqual(stopped?.attributes["nest.interrupted"], true);
      const broken = spans.find(({ name }) => name === "broken");
      assert.strictEqual(broken?.attributes["error.type"], "TypeError");
    }),
  );

  it.live("goes on a trace from outside, and keeps none that is not sampled", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({});
      const within = (sampled: boolean, n: number) =>
        Effect.void.pipe(
          Effect.withSpan("inner"),
          Effect.withParentSpan(
            Tracer.externalSpan({ traceId: traceId(n), spanId: spanId(n), sampled }),
          ),
        );
      yield* traced(opened, Effect.andThen(within(true, 1), within(false, 2)));
      const spans = yield* spansOf(opened);
      assert.strictEqual(spans.length, 1);
      assert.deepInclude(spans[0], { traceId: traceId(1), parentSpanId: spanId(1) });
    }),
  );

  it.live("keeps values JSON has not, and survives one that throws", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({});
      const circle: Record<string, unknown> = {};
      circle["self"] = circle;
      const throws = {
        toJSON() {
          throw new Error("no");
        },
      };
      yield* traced(
        opened,
        Effect.gen(function* () {
          yield* Effect.withSpan(Effect.void, "odd", {
            attributes: { big: 2n ** 70n, date: new Date(0), nan: Number.NaN, circle, f: () => 1 },
          });
          yield* Effect.withSpan(Effect.void, "throws", { attributes: { throws } });
          yield* Effect.withSpan(Effect.void, "after");
        }),
      );
      const spans = yield* spansOf(opened);
      assert.deepStrictEqual(spans.map(({ name }) => name).toSorted(), ["after", "odd"]);
      const odd = spans.find(({ name }) => name === "odd");
      assert.deepInclude(odd?.attributes, {
        big: String(2n ** 70n),
        date: "1970-01-01T00:00:00.000Z",
        nan: "NaN",
      });
    }),
  );

  it.live("tells nothing of the requests to telemetry's own routes, nor to its page", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({});
      const scope = yield* Effect.scope;
      const routes = Layer.mergeAll(
        opened.ingestRoutes,
        opened.routes,
        opened.page,
        HttpRouter.add(
          "GET",
          "/hello",
          Effect.as(Effect.logInfo("said hello"), HttpServerResponse.text("hello")),
        ),
      );
      const web = HttpRouter.toWebHandler(
        routes.pipe(Layer.provideMerge(opened.local), Layer.provide(Logger.layer([]))),
      );
      yield* Scope.addFinalizer(scope, Effect.promise(web.dispose));
      const ask = (path: string, init?: RequestInit) =>
        Effect.promise(() => web.handler(new Request(`http://nest${path}`, init)));
      assert.strictEqual((yield* ask("/telemetry/spans?limit=1")).status, 200);
      assert.strictEqual((yield* ask("/telemetry/traces/none")).status, 404);
      yield* ask("/console/?view=issues");
      yield* ask("/console/assets/nope.js");
      yield* ask("/otlp/v1/traces", {
        method: "POST",
        body: "{",
        headers: { "content-type": "application/json" },
      });
      assert.strictEqual((yield* ask("/hello")).status, 200);
      yield* opened.flush;
      const spans = yield* spansOf(opened);
      assert.deepStrictEqual(
        spans.map(({ name, attributes }) => [name, attributes["url.path"]]),
        // And it is named by its route, which is not known yet when it begins.
        [["GET /hello", "/hello"]],
      );
      const logs = (yield* opened.store.logs({})).items;
      assert.include(
        logs.map(({ body }) => body),
        "said hello",
      );
      assert.notInclude(JSON.stringify(logs), "/telemetry");
      assert.notInclude(JSON.stringify(logs), "/otlp");
    }),
  );

  it.live("reads the metrics once more as it closes", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({ service: "shop" });
      const sold = Metric.counter("sold", { attributes: { unit: "bytes", kind: "shoe" } });
      const took = Metric.histogram("took", { boundaries: [1, 10] });
      const exit = yield* traced(
        opened,
        Effect.gen(function* () {
          yield* Metric.update(sold, 3);
          yield* Metric.update(took, 0.5);
          yield* Metric.update(took, 5);
          yield* Metric.update(took, 50);
        }),
      );
      assert.isTrue(Exit.isSuccess(exit));
      yield* opened.flush;
      const [series] = (yield* opened.store.metrics({ name: "sold" })).items;
      assert.deepInclude(series, { kind: "sum", unit: "By", attributes: { kind: "shoe" } });
      assert.strictEqual(series?.points[0]?.value, 3);
      const [histogram] = (yield* opened.store.metrics({ name: "took" })).items;
      assert.deepInclude(histogram?.points[0], { count: 3, buckets: [1, 1, 1], bounds: [1, 10] });
    }),
  );

  it.live("tells the tracer the host has of each span too, by the same ids", () =>
    Effect.gen(function* () {
      const opened = yield* Observability.open({});
      const host: Array<Tracer.NativeSpan> = [];
      const exporter = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          host.push(span);
          return span;
        },
      });
      yield* traced(
        opened,
        Effect.annotateCurrentSpan("size", 42).pipe(
          Effect.withSpan("inner"),
          Effect.withSpan("outer"),
        ),
      ).pipe(Effect.provideService(Tracer.Tracer, exporter));
      const kept = yield* spansOf(opened);
      const known = (name: string) => {
        const own = kept.find((span) => span.name === name);
        const theirs = host.find((span) => span.name === name);
        assert.isDefined(theirs);
        assert.strictEqual(theirs.status._tag, "Ended");
        assert.deepStrictEqual([own?.traceId, own?.spanId], [theirs.traceId, theirs.spanId]);
        return theirs;
      };
      const inner = known("inner");
      assert.strictEqual(inner.attributes.get("size"), 42);
      // The host's own span is the parent there, not this one's stand-in.
      assert.strictEqual(Option.getOrUndefined(inner.parent), known("outer"));
    }),
  );
});
