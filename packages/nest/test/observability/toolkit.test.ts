// The toolkit agents read telemetry with: each answer within its bound, and how to go on said.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Observability from "@nest/observability";
import type { ClientCaller } from "@nest/core/Toolkit";

import { entry, failure, log, point, span, spanId, T0, traceId } from "./records.ts";

const scope: ClientCaller = { kind: "client", actor: { kind: "user", id: "u" } };

const Page = Schema.Struct({
  items: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  next: Schema.optionalKey(Schema.String),
  more: Schema.optionalKey(Schema.String),
});

const opening = Effect.gen(function* () {
  const opened = yield* Observability.open({ retention: "36500 days" });
  const call = (name: string, input: Schema.JsonObject) =>
    Effect.suspend(() => {
      const tool = opened.toolkit.tools.find((each) => each.name === name);
      assert.isDefined(tool);
      return tool.run(input, { scope, options: undefined });
    });
  const page = (name: string, input: Schema.JsonObject) =>
    Effect.flatMap(call(name, input), Schema.decodeUnknownEffect(Page));
  return { ...opened, call, page };
});

describe("toolkit", () => {
  it.live("only reads, and is for agents and MCP clients", () =>
    Effect.gen(function* () {
      const { toolkit } = yield* opening;
      assert.strictEqual(toolkit.name, "observability");
      for (const { audience, effect } of toolkit.tools) {
        assert.deepStrictEqual([audience, effect], ["both", "read"]);
      }
    }),
  );

  it.live("goes from an issue to its trace to its logs", () =>
    Effect.gen(function* () {
      const { page, call, store } = yield* opening;
      const trace = { traceId: traceId(1) };
      yield* store.insert(
        [
          span(1, { ...trace, ms: 40 }),
          span(2, { ...trace, parentSpanId: spanId(1), ...failure("DbError", "deadlock", "at x") }),
          log(3, "retrying", trace),
        ].map(entry),
      );
      const issues = yield* page("issues_list", {});
      assert.deepInclude(issues.items[0], { type: "DbError", lastTraceId: traceId(1) });
      const detail = JSON.stringify(
        yield* call("issues_list", { issue: String(issues.items[0]?.["id"]) }),
      );
      assert.include(detail, "at x");
      const told = JSON.stringify(yield* call("trace_get", { traceId: traceId(1) }));
      assert.include(told, `  GET /pay +0ms 10ms ERROR: deadlock [${spanId(2)}]`);
      assert.include(told, "retrying");
      const logs = yield* page("logs_query", { traceId: traceId(1) });
      assert.strictEqual(logs.items[0]?.["body"], "retrying");
      const refusal = yield* Effect.flip(call("trace_get", { traceId: "nope" }));
      assert.include(String(refusal), "spans_query");
      const bad = yield* Effect.flip(call("spans_query", { from: "soon" }));
      assert.include(String(bad), "from is not a time");
    }),
  );

  it.live("cuts what is long, and its cursor goes on where it was cut", () =>
    Effect.gen(function* () {
      const { page, call, store } = yield* opening;
      const attributes = Object.fromEntries(
        Array.from({ length: 10 }, (_, n) => [`k${n}`, "v".repeat(1000)]),
      );
      yield* store.insert(
        Array.from({ length: 30 }, (_, n) =>
          entry(log(n, `line ${n} ${"x".repeat(9000)}`, { attributes })),
        ),
      );
      const seen: Array<string> = [];
      let cursor: string | undefined;
      do {
        const answer: typeof Page.Type = yield* page("logs_query", {
          limit: 50,
          ...(cursor === undefined ? {} : { cursor }),
        });
        assert.isBelow(JSON.stringify(answer).length, 20_000);
        assert.isAbove(answer.items.length, 0);
        assert.strictEqual(answer.next === undefined, answer.more === undefined);
        seen.push(...answer.items.map(({ body }) => String(body).split(" ")[1] ?? ""));
        cursor = answer.next;
      } while (cursor !== undefined);
      assert.deepStrictEqual(
        seen,
        Array.from({ length: 30 }, (_, n) => String(29 - n)),
      );

      const trace = { traceId: traceId(1) };
      yield* store.insert(
        Array.from({ length: 600 }, (_, n) =>
          entry(span(n, { ...trace, ...failure("Error", "m".repeat(2000)), attributes })),
        ),
      );
      const whole = JSON.stringify(yield* call("trace_get", { traceId: traceId(1) }));
      assert.isBelow(whole.length, 20_000);
      assert.include(whole, "left out");
    }),
  );

  it.live("tells what is particular to slow spans, and a metric's points", () =>
    Effect.gen(function* () {
      const { call, store } = yield* opening;
      yield* store.insert(
        [
          ...Array.from({ length: 100 }, (_, n) =>
            span(n, { ms: n < 10 ? 900 : 5, attributes: { region: n < 10 ? "eu" : "us" } }),
          ),
          point(1),
        ].map(entry),
      );
      const from = new Date(Number(T0 / 1_000_000n) - 1000).toISOString();
      const to = new Date(Number(T0 / 1_000_000n) + 60_000).toISOString();
      const outliers = JSON.stringify(yield* call("outliers", { from, to, minMs: 100 }));
      assert.include(outliers, '"selected":10,"comparedWith":90');
      assert.include(outliers, '"value":"eu"');
      const metric = JSON.stringify(yield* call("metrics_query", { name: "requests", from, to }));
      assert.include(metric, '"value":1');
    }),
  );
});
