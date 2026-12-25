---
"@anyrange/nest": minor
---

`nest serve --ui` has a page at `/console/` that reads the telemetry a Nest keeps: what models and tools did and cost, traces, issues, logs, metrics, a live tail and a map. In code it is `http: { ui: true }`, beside `observability()`. It is static, asks no other host for anything, and needs a token that may read.

`issues` takes a `project`, a `thread` and a `run`. A request is kept by its method and its route (`GET /runs/:id`), a tool that failed is an issue by the tool's name, and a call of an ACP agent is a span by its method.
