// `nest/otlp`: a Nest's telemetry sent to a collector, by the options or by OpenTelemetry's own
// environment variables, alone or beside the store of `nest/observability`.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, assert, describe, it, vi } from "vite-plus/test";

import { connectTelemetry } from "../../src/observability/remote.ts";
import { observability } from "../../src/observability/index.ts";
import { createNest } from "../../src/index.ts";
import type { NestOptions } from "../../src/index.ts";
import { otlp } from "../../src/otlp.ts";
import { scripted } from "../../src/testing.ts";

interface Sent {
  readonly path: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly text: string;
}

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closing.splice(0).toReversed()) {
    await close();
  }
});

/** What takes OTLP in, and keeps what it was sent. */
const collector = async () => {
  const sent: Array<Sent> = [];
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      sent.push({ path: request.url ?? "", headers: request.headers, text });
      response.setHeader("content-type", "application/json").end("{}");
    });
  });
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  closing.push(
    () =>
      new Promise((done) => {
        server.close(() => {
          done();
        });
      }),
  );
  const { port } = server.address() as AddressInfo;
  const to = (path: string) => sent.filter((each) => each.path === path);
  return { url: `http://127.0.0.1:${port}`, sent, to };
};

const { harness: agent } = scripted(async () => "done");
const model = { provider: "agent", model: "m1" };

/** Runs one run on a Nest that sends its telemetry, and closes it, which sends what is left. */
const ran = async (options: NestOptions) => {
  const nest = await createNest({
    providers: { agent, claude: false, codex: false, antigravity: false, pi: false },
    ...options,
  });
  try {
    const run = await nest.dispatch({ message: "x", model });
    assert.strictEqual((await run.wait()).status, "succeeded");
    return run.id;
  } finally {
    await nest.close();
  }
};

describe("otlp()", () => {
  it("sends the spans, metrics and logs of a plain Nest", async () => {
    const { url, to, sent } = await collector();
    const id = await ran({
      observability: otlp({
        url,
        protocol: "json",
        service: "shop",
        headers: { authorization: "Bearer a b" },
        attributes: { "deployment.environment.name": "test" },
      }),
    });
    const spans = to("/v1/traces")
      .map(({ text }) => text)
      .join("\n");
    assert.include(spans, '"nest.run"');
    assert.include(spans, '"chat m1"');
    assert.include(spans, id);
    assert.include(spans, '"shop"');
    assert.include(spans, "deployment.environment.name");
    const metrics = to("/v1/metrics")
      .map(({ text }) => text)
      .join("\n");
    assert.include(metrics, "gen_ai.client.operation.duration");
    assert.include(metrics, "nest.runs");
    assert.isTrue(sent.every(({ headers }) => headers["authorization"] === "Bearer a b"));
  });

  it("goes by OpenTelemetry's variables, and sends protobuf", async () => {
    const { url, sent, to } = await collector();
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", `${url}/base`);
    vi.stubEnv("OTEL_METRICS_EXPORTER", "none");
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "service.name=from-env");
    await ran({ observability: otlp() });
    const [traces] = to("/base/v1/traces");
    assert.strictEqual(traces?.headers["content-type"], "application/x-protobuf");
    assert.include(traces?.text, "from-env");
    assert.isEmpty(sent.filter(({ path }) => path.endsWith("/metrics")));
  });

  it("is beside a store, with the same spans in both", async () => {
    const { url, to } = await collector();
    const nest = await createNest({
      providers: { agent, claude: false, codex: false, antigravity: false, pi: false },
      http: { token: "host-token" },
      observability: [observability(), otlp({ url, protocol: "json" })],
    });
    await nest.run({ message: "x", model });
    const telemetry = connectTelemetry({
      url: "http://localhost",
      token: "host-token",
      fetch: (input, init) => nest.fetch(new Request(input, init)),
    });
    // Written a moment after it is told.
    const items = await vi.waitFor(async () => {
      const found = (await telemetry.spans({ operation: "chat" })).items;
      assert.strictEqual(found.length, 1);
      return found;
    });
    await nest.close();
    const spans = to("/v1/traces")
      .map(({ text }) => text)
      .join("\n");
    assert.include(spans, items[0]!.traceId);
    assert.include(spans, items[0]!.spanId);
  });

  it("refuses what is not its own, or cannot be sent to", async () => {
    // @ts-expect-error -- a misspelt option
    assert.throws(() => otlp({ endpoint: "http://x" }), /no option endpoint/);
    const refused = async (options: NestOptions) => {
      try {
        const nest = await createNest(options);
        await nest.close();
        return "opened";
      } catch (error) {
        return String(error);
      }
    };
    assert.include(
      await refused({ observability: otlp({ url: "localhost:4318" }) }),
      "http or https",
    );
    assert.include(await refused({ observability: [otlp(), otlp()] }), "one exporter");
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc");
    assert.include(await refused({ observability: otlp() }), "http/protobuf");
  });
});
