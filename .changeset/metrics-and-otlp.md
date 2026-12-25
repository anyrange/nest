---
"@anyrange/nest": minor
---

Nest counts what it does, as OpenTelemetry metrics: how long turns and tools take, tokens and cost by model, runs by how they ended, failovers, and what runs wait for. They are there for any exporter of Effect's metrics, with no tracer needed.

`otlp()` from `@anyrange/nest/otlp` sends a Nest's traces, metrics and logs to an OpenTelemetry collector, or anything that takes OTLP over HTTP: `createNest({ observability: otlp({ url }) })`. With nothing said it goes by the `OTEL_*` environment variables, and `nest serve`, `nest run` and `nest mcp` do too where those name an endpoint. `observability` takes a list: a store and an exporter are told the same spans.

A span of a turn is `chat <model>` and one of a tool `execute_tool <tool>`, `gen_ai.usage.input_tokens` has the cached tokens in it whichever way a harness counts, and those are `gen_ai.usage.cache_read.input_tokens`. A harness that asks for leave from a runtime of its own has that wait in its run's trace.
