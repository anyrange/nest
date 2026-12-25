# Observability

Nest tells what its runs do as OpenTelemetry spans, by the conventions for `gen_ai`. A run, the
runs it hands work to, the jobs they are part of and what they wait for are one trace, whichever
process or machine did the work.

Nest can keep them itself, with nothing else to run ([below](#keep-them-in-nest)), or send them to
any OpenTelemetry backend, or both.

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

### Its limits

- It is for one team's services, not for a fleet: one SQLite file, read in the process that serves.
  A chart over 200,000 spans takes most of a second, in which that process does nothing else.
- What is computed looks at the newest 200,000 spans of the time asked for.
- `live` tells what its own process wrote. What another process on the same file writes is in the
  lists alone.

## Send the spans somewhere

Spans go to the `Tracer` in context. With Effect's own exporter, that is any OTLP endpoint:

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

A Nest with both `observability` and a tracer of the host's tells each of every span, by the same ids.
With neither, a run has its trace recorded and nothing more is done.

## What there is

| Span                                                          | What it is of                                                                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `nest.run`                                                    | A run, from when a worker takes it to when it ends or begins to wait. One that waits has one for each time it goes on |
| `nest.wait`                                                   | What the run waited for before it went on: `runs`, `request`, `signal`, `time` or `limit`                             |
| `nest.attempt`                                                | The run on one model: a failover has one for each                                                                     |
| `chat`                                                        | A turn of the agent, with its tokens and cost                                                                         |
| `execute_tool`                                                | A call of a tool, the harness's own or Nest's                                                                         |
| `nest.delegate`                                               | A child run being started, beneath the call that asked for it                                                         |
| `nest.request.wait`                                           | An approval or a question that holds a turn up                                                                        |
| `nest.job.step`                                               | A step of a job, with all the time it waited                                                                          |
| `nest.subagent`                                               | A subagent of the harness's own                                                                                       |
| `nest.workflow`, `nest.workflow.phase`, `nest.workflow.agent` | A workflow of Claude Code's, told once it has ended; `nest.workflow.cached` on an agent an earlier run of it kept     |

Each has `nest.run.id`, `nest.project`, `gen_ai.conversation.id` (the thread) and, when a user
dispatched the run, `user.id`. A model is `gen_ai.provider.name`, `gen_ai.request.model` and its
settings as `nest.model.options.*`; usage is `gen_ai.usage.*`, on `chat` alone, so a sum counts it once.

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
