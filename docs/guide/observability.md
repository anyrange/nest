# Observability

Nest tells what its runs do as OpenTelemetry spans, by the conventions for `gen_ai`. A run, the
runs it hands work to, the jobs they are part of and what they wait for are one trace, whichever
process or machine did the work.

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

With no tracer, a run has its trace recorded and nothing more is done.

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
