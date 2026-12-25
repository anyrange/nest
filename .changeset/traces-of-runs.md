---
"@anyrange/nest": minor
---

Runs are OpenTelemetry traces. A run, the runs it hands work to, its attempts, turns, tool calls, waits, job steps and Claude workflows are spans on the `Tracer` in context, named and described by the `gen_ai` conventions, and one trace through waits, restarts and other machines. A run records the span it came of as `run.trace`, HTTP routes go on with a request's `traceparent`, and clients send theirs. `captureContent` (`none`, `redacted`, `full`; default `none`) says whether spans hold messages and what tools were given and answered.

The spans `Nest.run` and `Nest.attempt` are `nest.run` and `nest.attempt` now, and `Tool.<name>` and `Toolkit.<name>` are `execute_tool` with `gen_ai.tool.name`.
