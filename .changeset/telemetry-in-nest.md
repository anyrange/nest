---
"@anyrange/nest": minor
---

A Nest can keep its telemetry itself: `createNest({ observability: observability() })` from `@anyrange/nest/observability`, or `nest serve --observability`. It keeps the traces, logs and metrics of its runs and of the host's Effects in a SQLite file beside the store's, takes in what any OpenTelemetry exporter sends to `/otlp` (JSON or protobuf), takes credentials out of all of it, and puts errors together as issues. Agents and MCP clients read it with the toolkit `observability`; code reads it over `/telemetry` with `connectTelemetry()` from `@anyrange/nest/observability/remote`, in Node or a browser: spans, logs, metrics, issues, latency, outliers, a service map, usage by model, scores and a live tail. Nothing of it loads in a Nest without the option.

A client's token may have the access `ingest`, which sends telemetry and opens nothing else. `nest.tokens.caller` gives `undefined` for one.

In tests, a tool a `scripted()` harness calls is in its run's trace.
