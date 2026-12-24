# Nest docs

New to Nest? Start with [Getting started](./guide/getting-started.md).

## Guide

- [Agents](./guide/agents.md) · [Tools](./guide/tools.md) · [Toolkits](./guide/toolkits.md)
- [Runs and threads](./guide/runs-and-threads.md) · [Orchestration](./guide/orchestration.md) · [Jobs](./guide/jobs.md) · [Follows and signals](./guide/follows.md)
- [Harnesses](./guide/harnesses.md) · [Models and failover](./guide/models.md) · [Workspaces](./guide/workspaces.md)

## Integrations

- [Projects and CLI](./integrations/cli.md) · [HTTP routes](./integrations/http.md) · [Nest on another machine](./integrations/remote.md) · [MCP server](./integrations/mcp.md) · [Channels](./integrations/channels.md)
- [Effect API](./integrations/effect.md) · [Testing](./integrations/testing.md)

## Examples

- [`minimal`](../examples/minimal) · [`kitchen-sink`](../examples/kitchen-sink) · [`project`](../examples/project)

## Internals

- [Architecture](./internals/design.md) · [Releasing](./internals/releasing.md)

## Entry points

Importing `@anyrange/nest` loads the core and lazy built-in harness definitions; each harness loads on first use.

| Import                          | Exports                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `@anyrange/nest`                | `createNest`, `defineAgent`, `defineJob`, `defineTool`, `defineToolkit`, `worktree`, `accept`, `reject`, `secret`, `NestError` |
| `@anyrange/nest/effect`         | `layer`, `dispatch`, `run`, `builtins`, `Nest`, `Agent`, `Job`, `Tool`, `Toolkit`, `Workspace`, `Http`, `Harness`, `Store`     |
| `@anyrange/nest/core`           | Same as `@anyrange/nest`, with no built-in harnesses                                                                           |
| `@anyrange/nest/core/effect`    | Same as `@anyrange/nest/effect`, with no built-in harnesses                                                                    |
| `@anyrange/nest/acp`            | `claude()`, `codex()`, `acp()`                                                                                                 |
| `@anyrange/nest/pi`             | `pi()`                                                                                                                         |
| `@anyrange/nest/storage/memory` | `memory()` (default), `layer`                                                                                                  |
| `@anyrange/nest/storage/sqlite` | `sqlite(file)`, `layer`                                                                                                        |
| `@anyrange/nest/github`         | `handler()`, `webhook()`, `issueOf`, `key`, `parseKey`                                                                         |
| `@anyrange/nest/mcp`            | `handler()`, `serveStdio()`, `route()`, `routes()`, `stdio`, `toolSet()`                                                       |
| `@anyrange/nest/project`        | `defineConfig()`, `loadProject()`, `load()`, `loadApp()`, `loadAgents()`, `loadConfig()`                                       |
| `@anyrange/nest/testing`        | `scripted()`, `HarnessFailure`, `scriptedEffect()`, `layer()`, `projectLayer()`                                                |
| `@anyrange/nest/schemas`        | `Run`, `Thread`, `Request`, `Steer`, `FeedEvent`, `ThreadTimeline`, ..., and `applyEvent` (browser-safe, no Node)              |
| `@anyrange/nest/remote`         | `connectNest()`, `Remote`, `PROTOCOL`: a Nest on another machine (browser-safe, no Node)                                       |
| `@anyrange/nest/ssh`            | `ssh()`: machines reached over SSH, with your app's own server put there                                                       |
