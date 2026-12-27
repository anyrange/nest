# Nest docs

New to Nest? Start with [Getting started](./guide/getting-started.md).

Three words are used everywhere. A **model** is `{ provider, model, options? }`: the provider that
runs it (Claude Code, Codex, ...), the model as that provider names it, and its settings. A
**thread** is a conversation. A **run** is one message on a thread, worked on until it is answered.

## Guide

- [Getting started](./guide/getting-started.md) · [Runs and threads](./guide/runs-and-threads.md) · [Run options and presets](./guide/presets.md)
- [Models and failover](./guide/models.md) · [Providers](./guide/providers.md) · [Workspaces](./guide/workspaces.md)
- [Tools](./guide/tools.md) · [Delegation](./guide/delegation.md) · [Toolkits](./guide/toolkits.md) · [Jobs](./guide/jobs.md) · [Follows and signals](./guide/follows.md)
- [Observability](./guide/observability.md)

## Integrations

- [AI SDK](./integrations/ai-sdk.md) · [A provider of your own](./integrations/harness.md)
- [Projects and CLI](./integrations/cli.md) · [HTTP routes](./integrations/http.md) · [Nest on another machine](./integrations/remote.md) · [MCP server](./integrations/mcp.md) · [Channels](./integrations/channels.md)
- [Storage](./integrations/storage.md) · [Effect API](./integrations/effect.md) · [Testing](./integrations/testing.md)

## Examples

- [`minimal`](../examples/minimal) · [`kitchen-sink`](../examples/kitchen-sink) · [`project`](../examples/project)

## Internals

- [Architecture](./internals/design.md) · [Releasing](./internals/releasing.md)

## Entry points

Importing `@anyrange/nest` loads the core and the definitions of the built-in providers; the code of each loads when it is first used.

| Import                                | Exports                                                                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@anyrange/nest`                      | `createNest`, `definePreset`, `defineJob`, `defineTool`, `defineToolkit`, `defineStorage`, `defineHarness`, `HarnessFailure`, `worktree`, `accept`, `reject`, `secret`, `NestError` |
| `@anyrange/nest/effect`               | `layer`, `dispatch`, `run`, `builtins`, `Nest`, `Preset`, `Job`, `Tool`, `Toolkit`, `Workspace`, `Http`, `Harness`, `Store`                                                         |
| `@anyrange/nest/core`                 | Same as `@anyrange/nest`, with no built-in providers                                                                                                                                |
| `@anyrange/nest/core/effect`          | Same as `@anyrange/nest/effect`, with no built-in providers                                                                                                                         |
| `@anyrange/nest/acp`                  | `claude()`, `codex()`, `antigravity()`, `acp()`, `acpRegistry()`                                                                                                                    |
| `@anyrange/nest/pi`                   | `pi()`                                                                                                                                                                              |
| `@anyrange/nest/storage/memory`       | `memory()` (default), `layer`                                                                                                                                                       |
| `@anyrange/nest/storage/sqlite`       | `sqlite(file)`, `layer`                                                                                                                                                             |
| `@anyrange/nest/storage/postgres`     | `postgres(url)`, `schemaSql()`, `layer`                                                                                                                                             |
| `@anyrange/nest/github`               | `handler()`, `webhook()`, `signalsOf`, `issueOf`, `key`, `parseKey`                                                                                                                 |
| `@anyrange/nest/mcp`                  | `handler()`, `serveStdio()`, `route()`, `routes()`, `stdio`, `toolSet()`                                                                                                            |
| `@anyrange/nest/project`              | `defineConfig()`, `loadProject()`, `load()`, `loadApp()`, `loadPresets()`, `loadJobs()`, `loadConfig()`                                                                             |
| `@anyrange/nest/testing`              | `scripted()`, `HarnessFailure`, `scriptedEffect()`, `layer()`, `projectLayer()`                                                                                                     |
| `@anyrange/nest/testing/storage`      | `runStorageConformance()`: what a storage of your own must pass                                                                                                                     |
| `@anyrange/nest/schemas`              | `Run`, `Thread`, `Request`, `Steer`, `ModelSelection`, `FeedEvent`, `ThreadTimeline`, ..., and `applyEvent` (browser-safe)                                                          |
| `@anyrange/nest/remote`               | `connectNest()`, `Remote`, `PROTOCOL`: a Nest on another machine (browser-safe, no Node)                                                                                            |
| `@anyrange/nest/observability`        | `observability()`: traces, logs, metrics and errors kept by Nest, and taken in by OTLP                                                                                              |
| `@anyrange/nest/observability/remote` | `connectTelemetry()`, `TelemetryRemote`, `TelemetrySchemas`: a client of it (browser-safe, no Node)                                                                                 |
| `@anyrange/nest/ai-sdk`               | `toUIMessageStream()`: a run as the AI SDK's UI message stream                                                                                                                      |
| `@anyrange/nest/otlp`                 | `otlp()`: telemetry sent to an OpenTelemetry collector                                                                                                                              |
| `@anyrange/nest/opentelemetry`        | `opentelemetry()`: a Nest in the traces and metrics of the OpenTelemetry SDK its host has                                                                                           |
| `@anyrange/nest/remote/ssh`           | `ssh()`: machines reached over SSH, with your app's own server put there                                                                                                            |
