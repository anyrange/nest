# Effect API

`@anyrange/nest/effect` is Nest's Effect 4 API (services, layers, streams, tagged errors). The plain `@anyrange/nest` entry is a thin `ManagedRuntime` adapter over this exact implementation, so presets, tools, harnesses and storages are interchangeable between both entries.

Effect comes with Nest, at the version Nest is tested on (`effect` `~4.2.2`), so an app of the plain API
may have another Effect of its own, Effect 3 too. A program on `@anyrange/nest/effect` shares Nest's: keep
your `effect` in the same range, or the package manager installs two, whose types and services
are not each other's (`pnpm why effect` lists them).

## Example

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Tool, layer, run } from "@anyrange/nest/effect";

const searchIssues = Tool.make("search_issues", {
  description: "Search the issue tracker.",
  input: Schema.Struct({ query: Schema.String }),
  run: ({ query }) => Effect.succeed(search(query)),
});

const program = Effect.gen(function* () {
  const { output } = yield* run({
    message: "Issue 42: it crashes on start. Label it, and find duplicates.",
    model: { provider: "claude", model: "claude-opus-5-6" },
    tools: [searchIssues],
    result: Schema.Struct({ labels: Schema.Array(Schema.String) }),
  });

  return output.labels;
}).pipe(Effect.provide(layer()), Effect.provide([NodeServices.layer, FetchHttpClient.layer]));
```

`layer()` with no options works: Claude Code, Codex, Antigravity and Pi are built in, and a dispatch needs no
model (the saved default, else the first available provider's own). Options you use twice are a
[preset](../guide/presets.md): `Preset.make({ name, ... })`, given as the first argument
(`run(triage, { message })`). `@anyrange/nest/core/effect` is the same API with no provider built in;
`builtins()` in `@anyrange/nest/effect` gives the built-in definitions, to compose by hand.

```ts
const program = Effect.gen(function* () {
  const nest = yield* Nest;
  const entries = yield* nest.catalog(); // the providers, their models and settings

  const run = yield* nest.dispatch({
    message: "Name three rivers",
    model: { provider: "claude", model: "claude-haiku-5-5" },
  });

  return (yield* run.await).text;
});
```

## Exports (`@anyrange/nest/effect`)

The ones most used; [`effect.ts`](../../packages/core/src/effect.ts) has them all.

| Export                                                                                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `layer(opts?)`                                                                        | Builds the `Nest` service, with the built-in providers (needs `FileSystem`, `Path`, `ChildProcessSpawner`, `HttpClient`). Fails with `InvalidOptions`, or `WorkerUnavailable` for `role: "worker"` while another process is the worker. `turnTimeout`, `maxPause`, `lease` and `sessionIdleTimeout` take a `Duration.Input`, and `attachments` a store or a directory                                                                      |
| `Nest`                                                                                | The service, with what the plain API's `nest` has: `dispatch`, `run`, `runs` (`handle(id)` is an `Option`), `presets`, `threads`, `steers`, `requests`, `attachments`, `workspaces`, `schedules`, `follows`, `signal`, `catalog`, `defaultModel`, `models`, `cooldowns`, `usage`, `planUsage`, `harnesses`, `providers`, `auth`, `tokens`, `machines`, `export`. `runs.follow`, `events(filter)`, `changes` and `auth.watch` are `Stream`s |
| `dispatch`                                                                            | Dispatches with the `Nest` in context; a `Run`: `await`, `poll`, `status`, `events`, `steer`, `cancel`, `interrupt`, `requests`                                                                                                                                                                                                                                                                                                            |
| `run`                                                                                 | `dispatch`, then `await`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Preset`                                                                              | `Preset.make`, `Preset.accept`, `Preset.reject`, `Preset.Check<A, D>`                                                                                                                                                                                                                                                                                                                                                                      |
| `Job`                                                                                 | `Job.make`: work that is your code, in steps kept with the run ([jobs](../guide/jobs.md)); `JobContext`, `StepContext`, `JobError`                                                                                                                                                                                                                                                                                                         |
| `Tool`                                                                                | `Tool.make` (an Effect `run`), `Tool.define` (an async `run`), `Tool.ToolContext` (with `workspace`); rich answers: `Tool.result`, `Tool.content`, `Tool.text`, `Tool.image`, `Tool.audio`, `Tool.resource`, `Tool.resourceLink`, `Tool.RichResult`, `Tool.ContentBlock`                                                                                                                                                                   |
| `Toolkit`                                                                             | `Toolkit.make`, `Toolkit.tool`: tools with options, by who calls ([toolkits](../guide/toolkits.md))                                                                                                                                                                                                                                                                                                                                        |
| `Workspace`                                                                           | `Workspace.worktree`, `Workspace.Choice`, `Workspace.WorkspaceError`, `Workspace.Workspace` (`path`, `exec`), `Workspace.diff(dir, options)` with `DiffOptions`, `DiffResult` and `DiffFile`                                                                                                                                                                                                                                               |
| `Attachments`                                                                         | The attachment store: `Attachments.memory()`, `Attachments.directory(dir)`, `Attachments.over(storage)` (each with `maxBytes`), `AttachmentStore` (the service, with `layerMemory` and `layerDirectory`), `AttachmentMeta`, `AttachmentError`, `sniffMediaType`. `layer({ attachments })` takes a store or a directory                                                                                                                     |
| `Checkpoints`                                                                         | `Checkpoints.capture`, `Checkpoints.restore`, `Checkpoints.refOf` (`refs/nest/checkpoints/<id>`), `CheckpointError`                                                                                                                                                                                                                                                                                                                        |
| `Timeline`                                                                            | The timeline's schemas (`ThreadTimeline`, `TimelineRun`, `TimelineItem`, ...), `Timeline.buildTimeline` and `Timeline.applyEvent`, which folds a feed event into a timeline; pure                                                                                                                                                                                                                                                          |
| `Http`                                                                                | `Http.routes`, `Http.respond`, `Http.awaitRun`, `Http.accepted`, `Http.runState`, `Http.serve`                                                                                                                                                                                                                                                                                                                                             |
| `Harness`                                                                             | `Harness.define`, `Harness.turn`, `Harness.runTurn`, `Harness.classifyFailure`, `Harness.HarnessError`; the schemas of `McpServerConfig`, `ContentBlock`, `QuestionRequest`, `QuestionAnswer`, `RequestAnswer`, `CompactionResult`, `ModelSetting`                                                                                                                                                                                         |
| `Catalog`                                                                             | The catalog's `Entry` schema: whether each provider is installed and signed in, its models and the access it holds (`nest.catalog()` lists them)                                                                                                                                                                                                                                                                                           |
| `Access`                                                                              | The access vocabulary: `Level`, `Settings` (`level`, `permissions`, `network`, `shell`), `settings`, `describe`                                                                                                                                                                                                                                                                                                                            |
| `builtins`                                                                            | The built-in providers' definitions (`claude`, `codex`, `antigravity`, `pi`), loaded when built                                                                                                                                                                                                                                                                                                                                            |
| `Store`                                                                               | The store's contract, its schemas (`Run`, `Thread`, `Request`, `Steer`, `WorkspaceRecord`) and `StoreError`                                                                                                                                                                                                                                                                                                                                |
| `Events`                                                                              | The events, `FeedEvent`, `Stored`, `Live`, `Actor`, `Origin`, `TurnInput`                                                                                                                                                                                                                                                                                                                                                                  |
| `Storage`                                                                             | `Storage.defineStorage` for [an adapter of your own](storage.md). `layer({ storage })` also takes a layer of `Store`                                                                                                                                                                                                                                                                                                                       |
| `Models`                                                                              | `Models.ModelSelection`, `Models.Choice`, `Models.Options` (each a schema and its type), `Models.ModelsExhausted`                                                                                                                                                                                                                                                                                                                          |
| `Providers`, `Lineups`, `Cooldowns`, `Limits`, `Usage`, `Auth`, `Machines`, `Changes` | The types, schemas and errors of the services of those names on `Nest` (`Lineups` is `models` and `defaultModel`)                                                                                                                                                                                                                                                                                                                          |
| `Schemas`                                                                             | Standard Schema and Effect Schema codecs                                                                                                                                                                                                                                                                                                                                                                                                   |

## Tagged errors

- **Dispatch and API errors**: `UnknownPreset`, `InvalidDispatch` (with its `reason`: `thread_and_key`, `wrong_project`, `invalid_model`, `unknown_provider`, `unknown_model`, `invalid_model_options`, `no_provider`, `invalid_result`, `invalid_workspace`, `invalid_ref`, `invalid_mode`, `invalid_attachments`, `tools_need_worker`, `code_gone`, `is_a_job`, ...), `InvalidOptions` (`bad_mcp_servers`, `unknown_option`, ...), `ThreadError` (`not_found`, `busy`, `deleted`), `UnknownRun`, `UnknownRequest`, `InvalidAnswer` (`{ request, kind, issues? }`: an answer its request does not take), `UnknownProvider`, `Providers.ProviderError`, `WorkerUnavailable`, `Store.StoreError`
- **Thread operations**: `UnsupportedCapability` (`{ harness, capability }`: `threads.compact` where the provider has no `compaction`), `CompactError` (its union), `Checkpoints.CheckpointError` (`not_a_repo`, `missing_checkpoint`, `git_failed`, `unsafe_restore`), `DiffError`, `Attachments.AttachmentError` (`not_found`, `too_large`, `invalid_id`, `invalid_data`, `io_failed`)
- **Run errors** (from `run.await`): `RunCancelled` (`{ run, by, reason, supersededBy }`), `BudgetSpent` (`{ rootRun, budget, spent }`), `RunInterrupted` (`{ run }`: its worker stopped while it ran, and its `onInterrupted` is to report that), `Harness.HarnessError`, `Models.ModelsExhausted`, `NoResult`, `JobError`, `UnknownPreset`, `InvalidDispatch`, `ThreadError`, `Workspace.WorkspaceError`, `Store.StoreError`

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

| Subpath                           | Plain API                    | Effect API                                                 |
| --------------------------------- | ---------------------------- | ---------------------------------------------------------- |
| `@anyrange/nest/github`           | `handler`                    | `webhook`                                                  |
| `@anyrange/nest/mcp`              | `handler`, `serveStdio`      | `route`, `routes`, `stdio`, `toolSet`                      |
| `@anyrange/nest/project`          | `loadProject`                | `load`, `loadApp`, `loadPresets`, `loadJobs`, `loadConfig` |
| `@anyrange/nest/storage/memory`   | `memory()`                   | `layer`                                                    |
| `@anyrange/nest/storage/sqlite`   | `sqlite(file)`               | `layer({ filename })`                                      |
| `@anyrange/nest/storage/postgres` | `postgres(url)`              | `layer(url)`                                               |
| `@anyrange/nest/testing`          | `scripted`, `HarnessFailure` | `scriptedEffect`, `layer`, `projectLayer`                  |

See [testing.md](testing.md#effect-api-scriptedeffect) for testing with `@effect/vitest`.

## Schemas for clients (`@anyrange/nest/schemas`)

The Effect Schemas of what Nest reads back, for a client that decodes it, in a browser too (no
Node): events, runs, threads and their timeline, requests and questions, steers, schedules, jobs'
steps, checkpoints and diffs, attachments, the catalog, models, providers, sign-ins, machines, plan
usage and totals. [`schemas.ts`](../../packages/nest/src/schemas.ts) lists them.

It also has the timeline's fold: `applyEvent(timeline, event)`, to keep a timeline read from Nest
current from the feed, and `buildTimeline`.
