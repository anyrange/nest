# Effect API

`@anyrange/nest/effect` is Nest's Effect 4 API (services, layers, streams, tagged errors). The plain `@anyrange/nest` entry is a thin `ManagedRuntime` adapter over this exact implementation, so agents, tools, harnesses and storages are interchangeable between both entries.

## Example

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Agent, Tool, layer, run } from "@anyrange/nest/effect";

const searchIssues = Tool.make("search_issues", {
  description: "Search the issue tracker.",
  input: Schema.Struct({ query: Schema.String }),
  run: ({ query }) => Effect.succeed(search(query)),
});

const triage = Agent.make({
  name: "triage",
  instructions: "Label the issue and find duplicates.",
  tools: [searchIssues],
  result: Schema.Struct({ labels: Schema.Array(Schema.String) }),
});

const program = Effect.gen(function* () {
  const { output } = yield* run(triage, {
    key: "issue-42",
    message: "It crashes on start",
  });

  return output.labels;
}).pipe(
  Effect.provide(layer({ agents: [triage] })),
  Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
);
```

`layer()` with no options works: Claude Code, Codex and Pi are built in, and a dispatch needs no
agent (`nest.dispatch({ message })` runs Nest's own) and no model (the saved default, else the first available harness's
default). `@anyrange/nest/core/effect` is the same API with no harness built in; `builtins()` in
`@anyrange/nest/effect` gives the built-in definitions, to compose by hand.

```ts
const program = Effect.gen(function* () {
  const nest = yield* Nest;
  const entries = yield* nest.catalog(); // the harnesses, their models and efforts

  const run = yield* nest.dispatch({
    message: "Name three rivers",
    model: "claude/claude-haiku-5-5",
  });

  return (yield* run.await).text;
});
```

## Exports (`@anyrange/nest/effect`)

| Export         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layer(opts?)` | Builds the `Nest` service, with the built-in harnesses (needs `FileSystem`, `Path`, `ChildProcessSpawner`, `HttpClient`). Fails with `InvalidOptions`, or `WorkerUnavailable` for `role: "worker"` while another process is the worker. `turnTimeout`, `maxPause` and `lease` take a `Duration.Input`                                                                                                                                                |
| `Nest`         | The service: `dispatch`, `run(id)` (an `Option`), `runs` (`read`, `events`, `follow` as a `Stream`, `list`), `threads`, `steers` (`read`, `list`), `requests`, `events(filter)` (a `Stream` that does not end), `readEvents`, `export`, `workspaces`, `planUsage(harness)`, `catalog`, `harnesses` (`names`, `set`, `remove`), `auth` (`state`, `watch` as a `Stream`, `signIn`, `respond`, `cancel`, `signOut`), `role`, `agents`, `project`, `cwd` |
| `dispatch`     | Dispatches with the `Nest` in context; a `Run`: `await`, `poll`, `status`, `events`, `steer`, `cancel`, `requests`                                                                                                                                                                                                                                                                                                                                   |
| `run`          | `dispatch`, then `await`                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Agent`        | `Agent.make`, `Agent.accept`, `Agent.reject`, `Agent.Check<A, D>`                                                                                                                                                                                                                                                                                                                                                                                    |
| `Tool`         | `Tool.make` (an Effect `run`), `Tool.define` (an async `run`), `Tool.ToolContext` (with `workspace`)                                                                                                                                                                                                                                                                                                                                                 |
| `Workspace`    | `Workspace.worktree`, `Workspace.Choice`, `Workspace.WorkspaceError`, `Workspace.Workspace` (`path`, `exec`)                                                                                                                                                                                                                                                                                                                                         |
| `Http`         | `Http.routes`, `Http.respond`, `Http.awaitRun`, `Http.accepted`, `Http.runState`, `Http.serve`                                                                                                                                                                                                                                                                                                                                                       |
| `Harness`      | `Harness.define`, `Harness.turn`, `Harness.runTurn`, `Harness.classifyFailure`, `Harness.HarnessError`                                                                                                                                                                                                                                                                                                                                               |
| `Catalog`      | The catalog's `Entry` schema: whether each harness is installed and signed in, its models and the access it holds (`nest.catalog()` lists them)                                                                                                                                                                                                                                                                                                      |
| `Access`       | The access vocabulary: `Level`, `Settings` (`level`, `permissions`, `network`, `shell`), `settings`, `describe`                                                                                                                                                                                                                                                                                                                                      |
| `builtins`     | The built-in harnesses' definitions (`claude`, `codex`, `pi`), loaded when built                                                                                                                                                                                                                                                                                                                                                                     |
| `Store`        | The store's contract, its schemas (`Run`, `Thread`, `Request`, `Steer`, `WorkspaceRecord`) and `StoreError`                                                                                                                                                                                                                                                                                                                                          |
| `Events`       | The events, `FeedEvent`, `Stored`, `Live`, `Actor`, `Origin`, `TurnInput`                                                                                                                                                                                                                                                                                                                                                                            |
| `Storage`      | `Storage.make` for a store of your own                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Models`       | `Models.ModelsExhausted`, model lists                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Schemas`      | Standard Schema and Effect Schema codecs                                                                                                                                                                                                                                                                                                                                                                                                             |

## Tagged errors

- **Dispatch and API errors**: `UnknownAgent`, `InvalidDispatch` (with its `reason`: `thread_and_key`, `wrong_agent`, `wrong_project`, `invalid_workspace`, `invalid_ref`, `unknown_harness`, `unknown_model`, `invalid_model_options`, `model_and_models`, `no_harness`, `tools_need_worker`, ...), `InvalidOptions`, `ThreadError` (`not_found`, `busy`, `deleted`), `UnknownRun`, `UnknownRequest`, `UnknownHarness`, `WorkerUnavailable`, `Store.StoreError`
- **Run errors** (from `run.await`): `RunCancelled` (`{ run, by, reason, supersededBy }`), `RunInterrupted` (`{ run }`: its worker stopped while it ran, and its agent reports that), `Harness.HarnessError`, `Models.ModelsExhausted`, `NoResult`, `InvalidDispatch`, `ThreadError`, `Workspace.WorkspaceError`, `Store.StoreError`

A run read back from the store, by a client or after a restart, fails with the same tags and
fields as one this process ran, but without the error's `cause`, which the store does not keep.

```ts
const result =
  yield *
  run.await.pipe(
    Effect.catchTag("RunCancelled", ({ by, supersededBy }) =>
      Effect.succeed(skipped(by, supersededBy)),
    ),
  );
```

## Effect exports on other subpaths

Subpaths that offer both APIs export both from one module:

| Subpath                         | Plain API                    | Effect API                                     |
| ------------------------------- | ---------------------------- | ---------------------------------------------- |
| `@anyrange/nest/github`         | `handler`                    | `webhook`                                      |
| `@anyrange/nest/mcp`            | `handler`, `serveStdio`      | `route`, `routes`, `stdio`, `tools`, `toolSet` |
| `@anyrange/nest/project`        | `loadProject`                | `load`, `loadApp`, `loadAgents`, `loadConfig`  |
| `@anyrange/nest/storage/memory` | `memory()`                   | `layer`                                        |
| `@anyrange/nest/storage/sqlite` | `sqlite(file)`               | `layer({ filename })`                          |
| `@anyrange/nest/testing`        | `scripted`, `HarnessFailure` | `scriptedEffect`, `layer`, `projectLayer`      |

See [testing.md](testing.md#effect-api-scriptedeffect) for testing with `@effect/vitest`.
