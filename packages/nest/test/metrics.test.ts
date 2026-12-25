// What Nest counts for a dashboard: OpenTelemetry's metrics for `gen_ai`, and its own of runs.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Schema from "effect/Schema";

import { HarnessError } from "@nest/core/Harness";
import * as Job from "@nest/core/Job";
import * as Preset from "@nest/core/Preset";
import * as Tool from "@nest/core/Tool";
import { layer, scriptedEffect } from "../src/testing.ts";
import { open, until } from "./helpers.ts";

const lookup = Tool.make("lookup", {
  description: "Looks up",
  input: Schema.Struct({ key: Schema.String }),
  run: ({ key }) => (key === "bad" ? Effect.fail(new Error("none")) : Effect.succeed("found")),
});

const agents = scriptedEffect((turn) =>
  Effect.gen(function* () {
    if (turn.model === "spent") {
      return yield* new HarnessError({ kind: "usage_limit", harness: "s", reason: "failed" });
    }
    if (turn.model === "down") {
      return yield* new HarnessError({ kind: "provider", harness: "s", reason: "failed" });
    }
    yield* turn.callTool("lookup", { key: "a" });
    yield* turn.callTool("lookup", { key: "bad" });
    const read = { item: "t1", title: "Read secret.txt", kind: "read", tool: "Read" } as const;
    turn.emit({ type: "tool.started", ...read, input: {} });
    turn.emit({ type: "tool.completed", ...read, status: "completed" });
    // So far, and in the end: a turn's later usage is all of it.
    turn.emit({ type: "usage", inputTokens: 5, outputTokens: 1 });
    turn.emit({
      type: "usage",
      // As Claude Code counts: what was cached is beside the input.
      inputTokens: 2,
      cachedReadTokens: 8,
      outputTokens: 3,
      totalTokens: 13,
      cost: { amount: 0.25, currency: "USD" },
    });
    return "ok";
  }),
);

/** The series of one metric: what each is of, and its value or how many it has seen. */
const seriesOf = (all: ReadonlyArray<Metric.Metric.Snapshot>, id: string) =>
  all
    .values()
    .filter((each) => each.id === id)
    .map(({ type, state, attributes }) => {
      const { unit: _, ...labels } = attributes ?? {};
      switch (type) {
        case "Counter":
          return { labels, value: Number(state.count) };
        case "Gauge":
          return { labels, value: Number(state.value) };
        case "Histogram":
          return { labels, value: state.count, sum: state.sum };
        default:
          return { labels, value: Number.NaN };
      }
    })
    .toArray();

describe("Nest's metrics", () => {
  it.live("count turns, tools, tokens, cost, failovers and runs, with no tracer given", () =>
    Effect.gen(function* () {
      const publish = Job.make({
        name: "publish",
        data: Schema.Struct({}),
        run: (job) =>
          job
            .ask("approve", { questions: [{ id: "ok", prompt: "Publish?" }] })
            .pipe(Effect.map(({ status }) => status)),
      });
      const nest = yield* open(
        layer({
          providers: { s: agents.harness },
          presets: [Preset.make({ name: "worker", tools: [lookup] })],
          jobs: [publish],
        }),
      );
      const model = (name: string) => ({ provider: "s", model: name });
      yield* (yield* nest.dispatch("worker", {
        message: "a",
        project: "shop",
        model: [model("spent"), model("big")],
      })).await;
      // Passed over now, as it cools.
      yield* (yield* nest.dispatch("worker", {
        message: "a",
        project: "shop",
        model: [model("spent"), model("big")],
      })).await;
      yield* Effect.exit(
        (yield* nest.dispatch({ message: "b", project: "shop", model: model("down") })).await,
      );
      const job = yield* nest.dispatch("publish", { data: {}, message: "x", project: "shop" });
      const [request] = yield* until(
        nest.requests.list({ run: job.id }),
        (asked) => asked.length === 1,
      );
      yield* nest.requests.answer(request!.id, { answers: { ok: "yes" } });
      yield* job.await;

      // Counted once its end is written, which is a moment after who waits for it hears.
      const all = yield* until(
        Metric.snapshot,
        (now) =>
          seriesOf(now, "nest.runs").reduce((sum, { value }) => sum + value, 0) === 4 &&
          seriesOf(now, "nest.runs.running")[0]?.value === 0,
      );
      const big = { "gen_ai.provider.name": "s", "gen_ai.request.model": "big" };
      const chat = { "gen_ai.operation.name": "chat" };
      const operations = seriesOf(all, "gen_ai.client.operation.duration");
      const seen = (labels: Readonly<Record<string, string>>) =>
        operations.find(
          (each) =>
            Object.keys(each.labels).length === Object.keys(labels).length &&
            Object.entries(labels).every(([key, value]) => each.labels[key] === value),
        )?.value;
      const tool = (name: string) => ({
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": name,
      });
      assert.strictEqual(seen({ ...chat, ...big }), 2);
      assert.strictEqual(
        seen({ ...chat, ...big, "gen_ai.request.model": "spent", "error.type": "usage_limit" }),
        1,
      );
      assert.strictEqual(
        seen({ ...chat, ...big, "gen_ai.request.model": "down", "error.type": "provider" }),
        1,
      );
      assert.strictEqual(seen(tool("lookup")), 2);
      assert.strictEqual(seen({ ...tool("lookup"), "error.type": "tool_error" }), 2);
      assert.strictEqual(seen(tool("Read")), 2);

      assert.sameDeepMembers(seriesOf(all, "gen_ai.client.token.usage"), [
        { labels: { ...chat, ...big, "gen_ai.token.type": "input" }, value: 2, sum: 20 },
        { labels: { ...chat, ...big, "gen_ai.token.type": "output" }, value: 2, sum: 6 },
      ]);
      assert.deepStrictEqual(seriesOf(all, "nest.cost"), [{ labels: big, value: 0.5 }]);
      const spent = { ...big, "gen_ai.request.model": "spent" };
      assert.sameDeepMembers(seriesOf(all, "nest.failovers"), [
        { labels: { ...spent, "nest.failover.reason": "usage_limit" }, value: 1 },
        { labels: { ...spent, "nest.failover.reason": "cooling" }, value: 1 },
        {
          labels: { ...big, "gen_ai.request.model": "down", "nest.failover.reason": "provider" },
          value: 1,
        },
      ]);
      const shop = { "nest.project": "shop" };
      assert.sameDeepMembers(seriesOf(all, "nest.runs"), [
        { labels: { ...shop, "nest.preset": "worker", "nest.run.state": "succeeded" }, value: 2 },
        {
          labels: { ...shop, "nest.run.state": "failed", "error.type": "ModelsExhausted" },
          value: 1,
        },
        { labels: { ...shop, "nest.job": "publish", "nest.run.state": "succeeded" }, value: 1 },
      ]);
      const [asked] = seriesOf(all, "nest.request.duration");
      assert.deepInclude(asked, { labels: { "nest.request.kind": "question" }, value: 1 });
      assert.strictEqual(
        seriesOf(all, "nest.run.queue.duration").reduce((sum, { value }) => sum + value, 0),
        4,
      );
    }).pipe(
      Effect.scoped,
      // Its own, and none of what other tests count.
      Effect.provide(Layer.succeed(Metric.MetricRegistry, new Map())),
    ),
  );
});
