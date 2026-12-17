# Nest docs

## Core

[Getting started](./getting-started.md) · [Agents](./agents.md) · [Tools](./tools.md) · [Runs and threads](./runs-and-threads.md) · [Orchestration](./orchestration.md) · [Toolkits](./toolkits.md) · [HTTP routes](./http.md)

## Runtime and workspaces

[Harnesses](./harnesses.md) · [Models and failover](./models.md) · [Workspaces](./workspaces.md)

## Integrations and tooling

[Projects and CLI](./cli.md) · [MCP server](./mcp.md) · [Channels](./channels.md) · [Effect API](./effect.md) · [Testing](./testing.md)

## Examples

[`examples/headless`](../examples/headless) · [`examples/product`](../examples/product) · [`examples/review`](../examples/review) · [`examples/triage`](../examples/triage)

## Entry points

Importing `@anyrange/nest` loads the core and lazy built-in harness definitions; each harness loads on first use.

| Import                          | Exports                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `@anyrange/nest`                | `createNest`, `defineAgent`, `defineTool`, `defineToolkit`, `worktree`, `accept`, `reject`, `NestError`             |
| `@anyrange/nest/effect`         | `layer`, `dispatch`, `run`, `builtins`, `Nest`, `Agent`, `Tool`, `Toolkit`, `Workspace`, `Http`, `Harness`, `Store` |
| `@anyrange/nest/core`           | Same as `@anyrange/nest`, with no built-in harnesses                                                                |
| `@anyrange/nest/core/effect`    | Same as `@anyrange/nest/effect`, with no built-in harnesses                                                         |
| `@anyrange/nest/acp`            | `claude()`, `codex()`, `acp()`                                                                                      |
| `@anyrange/nest/pi`             | `pi()`                                                                                                              |
| `@anyrange/nest/storage/memory` | `memory()` (default), `layer`                                                                                       |
| `@anyrange/nest/storage/sqlite` | `sqlite(file)`, `layer`                                                                                             |
| `@anyrange/nest/github`         | `handler()`, `webhook()`, `issueOf`, `key`, `parseKey`                                                              |
| `@anyrange/nest/mcp`            | `handler()`, `serveStdio()`, `route()`, `routes()`, `stdio`, `toolSet()`                                            |
| `@anyrange/nest/project`        | `defineConfig()`, `loadProject()`, `load()`, `loadApp()`, `loadAgents()`, `loadConfig()`                            |
| `@anyrange/nest/testing`        | `scripted()`, `HarnessFailure`, `scriptedEffect()`, `layer()`, `projectLayer()`                                     |
| `@anyrange/nest/schemas`        | `Run`, `Thread`, `Request`, `Schedule`, `Steer`, `FeedEvent`, `Event`, `PlanUsage`, ... (browser-safe, no Node)     |

## Internals

[Architecture](./design.md) · [Releasing](./releasing.md)
