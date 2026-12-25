# Observability

Nest tells what its runs do as OpenTelemetry spans, by the conventions for `gen_ai`. A run, the
runs it hands work to, the jobs they are part of and what they wait for are one trace, whichever
process or machine did the work.

Where they go is the `observability` option:

| What you have                       | What to give it                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| Nothing                             | [`observability()`](#keep-them-in-nest): Nest keeps them, to be read there                |
| A collector, or a backend           | [`otlp()`](#send-it-to-a-collector): Nest sends them, with no SDK                         |
| OpenTelemetry's SDK in your program | [`opentelemetry()`](#with-your-own-opentelemetry): they are in your traces, by your rules |
| A program in Effect with a tracer   | [Nothing](#in-effect): they go to it                                                      |

`observability()` goes beside either of the other two, in a list.

## Keep them in Nest

```ts
import { createNest } from "@anyrange/nest";
import { sqlite } from "@anyrange/nest/storage/sqlite";
import { observability } from "@anyrange/nest/observability";

const nest = await createNest({
  storage: sqlite(".nest/nest.db"),
  observability: observability(),
});
```

With the CLI it is `nest serve --observability`, or `observability` in `nest.config.ts`.

It keeps the spans, logs and metrics of Nest and of the Effects of the host around it, and takes in
what other programs send. Errors that are one by their type, message and place are put together as
an issue, which is open until it is resolved or ignored, and `regressed` when it comes back. It is in
a SQLite file of its own beside the store's (`telemetry.db`), in memory for a store in memory. Nothing
of it loads in a Nest without the option.

| Option          | Default            | What it is                                                                                                 |
| --------------- | ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `file`          | Beside the store's | The SQLite file                                                                                            |
| `retentionDays` | `14`               | How long it is kept                                                                                        |
| `service`       | `"nest"`           | What this process goes by (`service.name`)                                                                 |
| `sample`        | `1`                | The share of traces kept. Of a trace that is left out, what comes in one batch with its error is kept      |
| `drop`          |                    | `(record) => boolean`: `true` leaves a record out                                                          |
| `scrub`         |                    | Patterns of more to take out, beside credentials                                                           |
| `maxQueue`      | `20_000`           | The most records that wait to be written. Past it a sender is told to wait, and Nest's own oldest give way |

What looks like a credential is taken out of all of it before it is written, whoever sent it. What was
said to a model and by it is kept as [`captureContent`](#content) says, for what others send too, where
it is under the names OpenTelemetry and the AI SDK have for it. An error's message is kept.

### Send yours to it

Any OpenTelemetry exporter can send to `/otlp`, as JSON or protobuf, with a token that opens nothing
else:

```sh
nest token add checkout --access ingest

OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:3000/otlp
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20<token>"
```

A service that dispatches runs over HTTP and sends its `traceparent` has them in its own trace.

### Read it

An agent reads it with the toolkit `observability`, which only reads: `issues_list`, `trace_get`,
`logs_query`, `spans_query`, `metrics_query`, and `outliers`, which tells what the slow or failed
spans have that the others do not. A client of [`/mcp`](../integrations/mcp.md) has the same tools.

```ts
await nest.dispatch({
  message: "Checkout is slow since this morning. Find out why.",
  toolkits: { observability: true },
});
```

It is all of the Nest's telemetry, whatever the project: switch it on for an agent that may see that.

Code reads it with a client, in Node or a browser, or by [the routes](../integrations/http.md#telemetry):

```ts
import { connectTelemetry } from "@anyrange/nest/observability/remote";

const telemetry = connectTelemetry({ url: "http://127.0.0.1:3000", token });

const { items } = await telemetry.issues({ state: "open" });
const slow = await telemetry.spans({ from: "1h", operation: "chat", minMs: 30_000 });
const why = await telemetry.outliers({ from: "1h", operation: "chat", minMs: 30_000 });
const trace = await telemetry.trace(slow.items[0].traceId);
await telemetry.score({ run: "run_...", name: "helpful", value: 1 });

for await (const event of telemetry.live({ status: "error" }, { signal })) {
  // { type: "span" | "log" | "issue", ... }, as it is written
}
```

### See it

`nest serve --ui` keeps telemetry as `--observability` does, and has a page to read it on at `/console/`:
what models and tools did and cost, traces, issues, logs, metrics, a live tail and a map of what calls
what. It prints the address with the token in it, which the page takes out at once and keeps for that
tab. In code it is an option of the routes:

```ts
const nest = await createNest({
  observability: observability(),
  http: { token, ui: true },
});
// nest.fetch answers GET /console/
```

The page is static, and is served to anyone who reaches the server: what it reads needs a token, for
which `read` is enough, and `use` to resolve an issue (`nest token add console --access read`). It
loads nothing from any other host. Behind a proxy that changes `Host`, name the page's origin in
`allowedOrigins`.

### Its limits

- It is for one team's services, not for a fleet: one SQLite file, read in the process that serves.
  A chart over 200,000 spans takes most of a second, in which that process does nothing else.
- What is computed looks at the newest 200,000 spans of the time asked for.
- `live` tells what its own process wrote. What another process on the same file writes is in the
  lists alone.

## Send it to a collector

`otlp()` sends traces, metrics and logs to an OpenTelemetry collector, or to any backend that takes OTLP
over HTTP (Grafana, Honeycomb, Datadog, the `/otlp` of another Nest):

```ts
import { otlp } from "@anyrange/nest/otlp";

const nest = await createNest({
  observability: otlp({ url: "http://localhost:4318", service: "my-app" }),
});
```

| Option       | Default                 | Over the variable             | What it is                                           |
| ------------ | ----------------------- | ----------------------------- | ---------------------------------------------------- |
| `url`        | `http://localhost:4318` | `OTEL_EXPORTER_OTLP_ENDPOINT` | Where `/v1/traces`, `/v1/metrics` and `/v1/logs` are |
| `headers`    |                         | `OTEL_EXPORTER_OTLP_HEADERS`  | Sent with each request, such as what signs it in     |
| `service`    | `nest`                  | `OTEL_SERVICE_NAME`           | What this process goes by                            |
| `attributes` |                         | `OTEL_RESOURCE_ATTRIBUTES`    | More of what it is                                   |
| `protocol`   | `protobuf`              | `OTEL_EXPORTER_OTLP_PROTOCOL` | Or `json`. gRPC is not spoken                        |

OpenTelemetry's other variables hold as well: an endpoint for one signal, `OTEL_TRACES_SAMPLER`,
`OTEL_METRICS_EXPORTER=none`, `OTEL_SDK_DISABLED`. The CLI needs no config for it: `nest serve`, `nest run`
and `nest mcp` send their telemetry where `OTEL_EXPORTER_OTLP_ENDPOINT` says, once it is set.

To keep it in Nest and send it too, give both. They have each span by the same ids:

```ts
createNest({ observability: [observability(), otlp()] });
```

### In Effect

A host in Effect with an exporter of its own needs no option: spans go to the `Tracer` in context, and
the metrics are Effect's.

```ts
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Otlp from "effect/observability/Otlp";
import { layer } from "@anyrange/nest/effect";

const Telemetry = Otlp.layerJson({
  baseUrl: "http://localhost:4318",
  resource: { serviceName: "my-app" },
}).pipe(Layer.provide(FetchHttpClient.layer));

const App = layer().pipe(Layer.provideMerge(Telemetry));
```

## With your own OpenTelemetry

A program that has OpenTelemetry's SDK already, by `NodeSDK` or another way, has Nest in it with one
value. Install `@opentelemetry/api` (1.9 or later), which the SDK needs anyway:

```ts
import { opentelemetry } from "@anyrange/nest/opentelemetry";

const nest = await createNest({ observability: opentelemetry() });
```

It uses the tracer and the meter that are registered, so what you set up for the rest of the program
(exporters, sampling, the resource, a Prometheus endpoint) holds for Nest. The traces are one:

- A run is beneath the span that is active where it is dispatched: the request it came of, a queue's
  message. `nest.fetch` answers beneath the active span too.
- What a tool, a check or a job's step does is beneath its span. `trace.getActiveSpan()` is that one, and
  the libraries you have instrumented (a database, `fetch`, the AI SDK) are in the trace with no more.

| Option   | Default                                               | What it is              |
| -------- | ----------------------------------------------------- | ----------------------- |
| `tracer` | `trace.getTracer("nest")` of the provider registered  | Where spans are started |
| `meter`  | `metrics.getMeter("nest")` of the provider registered | What counts the metrics |

Without an SDK registered it does nothing. The active span needs a context manager, which `NodeSDK`
registers; with a provider made by hand, call `context.setGlobalContextManager` too.

A trace the SDK's sampler drops is dropped whole, from `observability()` beside it as well. Nest's logs are
not sent this way: they are on the console, or in `observability()`. `otlp()` and `opentelemetry()` are two
ways to send the same spans, so a Nest takes one of them.

## With Grafana

[`apps/telemetry`](../../apps/telemetry) is a stack to start from: a collector, Tempo, Prometheus, Loki and
Grafana, with a dashboard of Nest's runs, cost, latency, tools and failovers, and links between a trace and
its logs. It has scenarios to fill it with, on scripted agents, and a check that what they did is in it.

## Spans

| Span                                                          | What it is of                                                                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `nest.run`                                                    | A run, from when a worker takes it to when it ends or begins to wait. One that waits has one for each time it goes on |
| `nest.wait`                                                   | What the run waited for before it went on: `runs`, `request`, `signal`, `time` or `limit`                             |
| `nest.attempt`                                                | The run on one model: a failover has one for each                                                                     |
| `chat <model>`                                                | A turn of the agent, with its tokens and cost                                                                         |
| `execute_tool <tool>`                                         | A call of a tool, the harness's own or Nest's                                                                         |
| `nest.delegate`                                               | A child run being started, beneath the call that asked for it                                                         |
| `nest.request.wait`                                           | An approval or a question that holds a turn up                                                                        |
| `nest.job.step`                                               | A step of a job, with all the time it waited                                                                          |
| `nest.subagent`                                               | A subagent of the harness's own                                                                                       |
| `nest.workflow`, `nest.workflow.phase`, `nest.workflow.agent` | A workflow of Claude Code's, told once it has ended; `nest.workflow.cached` on an agent an earlier run of it kept     |

Each has `nest.run.id`, `nest.project`, `gen_ai.conversation.id` (the thread) and, when a user
dispatched the run, `user.id`. A model is `gen_ai.provider.name`, `gen_ai.request.model` and its
settings as `nest.model.options.*`; usage is `gen_ai.usage.*`, on `chat` alone, so a sum counts it once.
`gen_ai.usage.input_tokens` is all that went in, the cached with it, whichever way the harness counts.

## Metrics

They are counted in every Nest, with a tracer or without. In Prometheus their names have `_` for `.`, and
the unit or `_total` after: `gen_ai_client_operation_duration_seconds`, `nest_runs_total`. The SDK's own Prometheus
exporter leaves the unit out (`nest_run_duration_count`).

| Metric                             | What it is                                                                                   | By                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `gen_ai.client.operation.duration` | How long a turn (`chat`) or a tool's call (`execute_tool`) took. A histogram, as those below | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` or `gen_ai.tool.name`, `error.type` |
| `gen_ai.client.token.usage`        | Tokens a turn used                                                                           | `gen_ai.token.type` (`input`, `output`), provider, model                                                    |
| `nest.cost`                        | What turns cost, in US dollars, where the harness says. A counter                            | Provider, model                                                                                             |
| `nest.runs`                        | Runs that ended. A counter                                                                   | `nest.run.state`, `nest.project`, `nest.preset`, `nest.job`, `error.type`                                   |
| `nest.run.duration`                | How long a run took, with all it waited                                                      | The same, but for the error                                                                                 |
| `nest.run.queue.duration`          | How long a run waited to be started                                                          | `nest.project`, `nest.preset`, `nest.job`                                                                   |
| `nest.request.duration`            | How long an approval or a question waited for its answer                                     | `nest.request.kind`                                                                                         |
| `nest.runs.running`                | Runs this process works on now. A gauge                                                      |                                                                                                             |
| `nest.failovers`                   | Models that failed, or were passed over while they cooled                                    | Provider, model, `nest.failover.reason`                                                                     |

None has a run, a thread or a user, which would each be a series of its own: those are on spans. A run
cancelled before a worker had it is in none of them.

## One trace

A run records the span it came of (`run.trace`): the one its dispatch was made in, or, for a run
another run led to, that run's. Its spans are beneath that one, so they join after a wait, in the
process that takes a run over from one that stopped, and on another machine: a client of
`@anyrange/nest/remote` and a Nest that reaches others send `traceparent`, and Nest's HTTP routes go
on with the one a request has.

A run a schedule fires begins a trace of its own.

## Content

Spans hold no message, no tool input and no tool output unless asked:

```ts
createNest({ captureContent: "redacted" });
```

| `captureContent` | Spans hold                                           |
| ---------------- | ---------------------------------------------------- |
| `none` (default) | No content                                           |
| `redacted`       | Content, with what looks like a credential taken out |
| `full`           | Content as it was                                    |

It is in `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.call.arguments` and
`gen_ai.tool.call.result`, each cut at 32 KiB. The message of an error is on the
span it ended, whatever this says; of a tool's, only that it failed.
