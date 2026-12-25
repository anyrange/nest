// `nest/opentelemetry`: a Nest within the OpenTelemetry its host has, on the SDK's own classes: whose
// span is beneath whose, what is active in the host's code, and what its meter is given.
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context, metrics, propagation, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  InMemorySpanExporter,
  ParentBasedSampler,
  SamplingDecision,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { ReadableSpan, Sampler } from "@opentelemetry/sdk-trace";
import { afterEach, assert, describe, it, vi } from "vite-plus/test";
import * as z from "zod";

import { createNest, defineJob, defineTool } from "../../src/index.ts";
import type { NestOptions } from "../../src/index.ts";
import { observability } from "../../src/observability/index.ts";
import { connectTelemetry } from "../../src/observability/remote.ts";
import { opentelemetry } from "../../src/opentelemetry.ts";
import { otlp } from "../../src/otlp.ts";
import { scripted } from "../../src/testing.ts";

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0).toReversed()) {
    await close();
  }
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();
});

const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

const spansKept = (sampler?: Sampler) => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    ...(sampler === undefined ? {} : { sampler }),
  });
  /** The one span of this name. */
  const only = (name: string): ReadableSpan => {
    const found = exporter.getFinishedSpans().filter((span) => span.name === name);
    assert.strictEqual(
      found.length,
      1,
      `${name}: ${exporter.getFinishedSpans().map((s) => s.name)}`,
    );
    return found[0]!;
  };
  /** The names of the spans `span` is in, the innermost first. */
  const above = (span: ReadableSpan): ReadonlyArray<string> => {
    const parent = exporter
      .getFinishedSpans()
      .find((each) => each.spanContext().spanId === parentOf(span));
    return parent === undefined ? [] : [parent.name, ...above(parent)];
  };
  return { exporter, provider, only, above };
};

const metricsKept = () => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const provider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
  });
  closing.push(() => provider.shutdown());
  /** Each metric by its name, as it is now. */
  const read = async () => {
    await provider.forceFlush();
    const all = exporter.getMetrics().at(-1)?.scopeMetrics ?? [];
    return new Map(
      all.flatMap((scope) =>
        scope.metrics.map((metric) => [
          metric.descriptor.name,
          { ...metric, scope: scope.scope.name },
        ]),
      ),
    );
  };
  return { provider, read };
};

/** What a host does as it starts: its SDK, registered. */
const register = (sampler?: Sampler) => {
  const spans = spansKept(sampler);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(spans.provider);
  return spans;
};

const { harness: agent } = scripted(async (turn) => {
  if (turn.prompt.includes("break")) {
    throw new Error("the disk is full");
  }
  if (turn.prompt.includes("look")) {
    return JSON.stringify(await turn.callTool("look_up", { word: "nest" }));
  }
  turn.emit({ type: "usage", inputTokens: 100, outputTokens: 20 });
  return "done";
});
const model = { provider: "agent", model: "m1" };

const open = async (options: NestOptions = {}) => {
  const nest = await createNest({
    providers: { agent, claude: false, codex: false, antigravity: false, pi: false },
    observability: opentelemetry(),
    model,
    ...options,
  });
  closing.push(() => nest.close());
  return nest;
};

/** Its one step does something the host traces. */
const render = defineJob({
  name: "render",
  run: async (job) => {
    await job.step("draw", async () => {
      await Promise.resolve();
      host().startSpan("ffmpeg").end();
    });
  },
});

const host = () => trace.getTracer("shop");

describe("opentelemetry()", () => {
  it("puts a run beneath the host's span, and the host's spans in a tool beneath its call", async () => {
    const { above, only } = register();
    let active: string | undefined;
    const lookUp = defineTool({
      name: "look_up",
      description: "Looks a word up.",
      input: z.object({ word: z.string() }),
      run: async ({ word }) => {
        await Promise.resolve();
        active = trace.getActiveSpan()?.spanContext().spanId;
        return host().startActiveSpan("SELECT words", (span) => {
          span.end();
          return word;
        });
      },
    });
    const nest = await open();
    await host().startActiveSpan("GET /words", async (span) => {
      const run = await nest.run({ message: "look", tools: [lookUp] });
      assert.strictEqual(run.status, "succeeded");
      span.end();
    });

    const request = only("GET /words");
    const run = only("nest.run");
    const call = only("execute_tool look_up");
    assert.strictEqual(run.spanContext().traceId, request.spanContext().traceId);
    assert.strictEqual(above(run).at(-1), "GET /words");
    assert.strictEqual(only("chat m1").attributes["gen_ai.request.model"], "m1");
    assert.strictEqual(active, call.spanContext().spanId);
    assert.strictEqual(parentOf(only("SELECT words")), call.spanContext().spanId);
    assert.strictEqual(run.instrumentationScope.name, "nest");
  });

  it("puts what a job's step does beneath the step", async () => {
    const { only } = register();
    const nest = await open({ jobs: [render] });
    assert.strictEqual((await nest.run(render, { message: "go" })).status, "succeeded");
    assert.strictEqual(parentOf(only("ffmpeg")), only("nest.job.step").spanContext().spanId);
  });

  it("has a run of no span of the host's in a trace of its own", async () => {
    const { above, only } = register();
    // Made within one span that is over long before the run is asked for.
    const nest = await host().startActiveSpan("startup", async (span) => {
      const made = await open();
      span.end();
      return made;
    });
    await context.with(trace.deleteSpan(context.active()), () => nest.run({ message: "x" }));
    const run = only("nest.run");
    assert.notStrictEqual(run.spanContext().traceId, only("startup").spanContext().traceId);
    assert.deepStrictEqual(above(run), ["Nest.dispatch"]);
    assert.isUndefined(parentOf(only("Nest.dispatch")));
  });

  it("answers a request beneath the host's span of it, not beside it", async () => {
    const { exporter, only } = register();
    const nest = await open({ http: { token: "host-token" } });
    await host().startActiveSpan("server", async (span) => {
      const response = await nest.fetch(
        new Request("http://localhost/runs", {
          headers: {
            authorization: "Bearer host-token",
            traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          },
        }),
      );
      assert.strictEqual(response.status, 200);
      await response.text();
      span.end();
    });
    const server = only("server").spanContext();
    const [answered] = exporter
      .getFinishedSpans()
      .filter((span) => parentOf(span) === server.spanId);
    assert.strictEqual(answered?.spanContext().traceId, server.traceId);
  });

  it("says how a run failed, by the status and the exception", async () => {
    const { only } = register();
    const nest = await open();
    assert.strictEqual((await nest.run({ message: "break" })).status, "failed");
    const run = only("nest.run");
    assert.strictEqual(run.status.code, SpanStatusCode.ERROR);
    assert.include(run.status.message, "the disk is full");
    assert.isString(run.attributes["error.type"]);
    assert.include(
      run.events.map(({ name }) => name),
      "exception",
    );
  });

  it("gives a meter what Nest counts, with OpenTelemetry's units and Nest's bounds", async () => {
    register();
    const { provider, read } = metricsKept();
    const nest = await open();
    // An SDK may start after the Nest is made, and before it does anything.
    metrics.setGlobalMeterProvider(provider);
    await nest.run({ message: "x" });
    const found = await read();
    const duration = found.get("gen_ai.client.operation.duration");
    assert.strictEqual(duration?.descriptor.unit, "s");
    assert.strictEqual(duration?.scope, "nest");
    const value = duration?.dataPoints[0]?.value;
    assert.deepInclude(value, { count: 1 });
    assert.strictEqual(found.get("gen_ai.client.token.usage")?.descriptor.unit, "{token}");
    const runs = found.get("nest.runs")?.dataPoints[0];
    assert.strictEqual(runs?.value, 1);
    assert.isDefined(found.get("nest.runs.running"));
  });

  it("goes by a tracer and a meter it is given, with none registered", async () => {
    const spans = spansKept();
    const kept = metricsKept();
    const nest = await open({
      observability: opentelemetry({
        tracer: spans.provider.getTracer("mine"),
        meter: kept.provider.getMeter("mine"),
      }),
    });
    await nest.run({ message: "x" });
    assert.strictEqual(spans.only("nest.run").instrumentationScope.name, "mine");
    assert.strictEqual((await kept.read()).get("nest.runs")?.scope, "mine");
  });

  it("is beside a store, with the same spans in both, and the host's still within them", async () => {
    const { only } = register();
    const nest = await open({
      jobs: [render],
      http: { token: "host-token" },
      observability: [observability(), opentelemetry()],
    });
    await nest.run(render, { message: "go" });
    const step = only("nest.job.step").spanContext();
    assert.strictEqual(parentOf(only("ffmpeg")), step.spanId);
    const telemetry = connectTelemetry({
      url: "http://localhost",
      token: "host-token",
      fetch: (input, init) => nest.fetch(new Request(input, init)),
    });
    await vi.waitFor(async () => {
      const { items } = await telemetry.spans({});
      const kept = items.find(({ name }) => name === "nest.job.step");
      assert.strictEqual(kept?.spanId, step.spanId);
      assert.strictEqual(kept?.traceId, step.traceId);
    });
  });

  it("leaves a trace the host does not sample out whole, beside a store too", async () => {
    let dropped = 0;
    const root: Sampler = {
      shouldSample: () => {
        dropped += 1;
        return { decision: SamplingDecision.NOT_RECORD };
      },
    };
    const { exporter } = register(new ParentBasedSampler({ root }));
    const nest = await open({ observability: [observability(), opentelemetry()] });
    assert.strictEqual((await nest.run({ message: "x" })).status, "succeeded");
    assert.deepStrictEqual(exporter.getFinishedSpans(), []);
    // The one root was asked about: the run is no root of its own.
    assert.strictEqual(dropped, 1);
  });

  it("does nothing with no SDK, and a store beside it is still whole", async () => {
    const nest = await open({
      http: { token: "host-token" },
      observability: [observability(), opentelemetry()],
    });
    await nest.run({ message: "x" });
    const telemetry = connectTelemetry({
      url: "http://localhost",
      token: "host-token",
      fetch: (input, init) => nest.fetch(new Request(input, init)),
    });
    const items = await vi.waitFor(async () => {
      const found = (await telemetry.spans({})).items;
      assert.includeMembers(
        found.map(({ name }) => name),
        ["nest.run", "chat m1"],
      );
      return found;
    });
    const run = items.find(({ name }) => name === "nest.run");
    assert.match(run?.traceId ?? "", /^(?!0+$)[0-9a-f]{32}$/);
    const chat = items.find(({ name }) => name === "chat m1");
    assert.strictEqual(chat?.traceId, run?.traceId);
  });

  it("refuses an option it does not have, and a second exporter", async () => {
    const misspelt = { tracer: host(), trace: true };
    assert.throws(() => opentelemetry(misspelt), /no option trace: it takes tracer, meter/);
    const both = await open({
      observability: [otlp({ url: "http://127.0.0.1:9" }), opentelemetry()],
    })
      .then(() => undefined)
      .catch((error: unknown) => error);
    assert.include(String(both), "observability");
  });
});
