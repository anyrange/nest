// Runs every scenario on a Nest that sends its telemetry to the stack beside this file, and keeps
// it as well.
//
//   node main.ts              each scenario once
//   node main.ts --for 60     again and again, for so many seconds: something for the charts
//   node main.ts --real       and one turn of Claude Code's cheapest model, on your own sign-in
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import { createNest } from "nest";
import { claude } from "nest/acp";
import { observability } from "nest/observability";
import { otlp } from "nest/otlp";

import { options, scenarios } from "./scenarios.ts";
import { checkout } from "./shop.ts";

const { values } = parseArgs({
  options: { for: { type: "string", default: "0" }, real: { type: "boolean", default: false } },
});
const collector = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ?? "http://127.0.0.1:4318";
const token = "scenario-token";
const PORT = 4320;

const nest = await createNest({
  ...options,
  ...(values.real ? { providers: { ...options.providers, claude: claude() } } : {}),
  observability: [observability(), otlp({ url: collector, service: "nest" })],
  captureContent: "redacted",
  http: { token },
});

const server = createServer((request, response) => {
  void (async () => {
    const answer = await nest.fetch(
      new Request(`http://127.0.0.1${request.url ?? "/"}`, {
        method: request.method ?? "GET",
        headers: Object.entries(request.headers).flatMap(([name, value]) =>
          typeof value === "string" ? [[name, value] as [string, string]] : [],
        ),
        ...(request.method === "POST" ? { body: await buffer(request) } : {}),
      }),
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    await (answer.body === null
      ? response.end()
      : pipeline(Readable.fromWeb(answer.body), response));
  })();
});
await new Promise<void>((done) => {
  server.listen(PORT, "127.0.0.1", done);
});

const until = Date.now() + Number(values.for) * 1000;
do {
  const ended = await Promise.all(
    Object.entries(scenarios).map(async ([name, run]) => `${name}: ${await run(nest)}`),
  );
  console.log(ended.join("\n"));
  console.log(`checkout: trace ${await checkout(`http://127.0.0.1:${PORT}`, token, collector)}`);
} while (Date.now() < until);

if (values.real) {
  const { status } = await nest.run({
    message: "Run `date` in a shell, and say what day it is in five words.",
    project: "real",
    model: { provider: "claude", model: "claude-haiku-5-5" },
  });
  console.log(`real: ${status}`);
}
// What the last request started ends too; closing sends what is left.
for (const run of await nest.runs.list({ states: ["queued", "running"] })) {
  await (await nest.runs.handle(run.id))?.wait();
}
server.close();
await nest.close();
console.log("Grafana: http://localhost:3001/d/nest");
