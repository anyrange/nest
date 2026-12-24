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

| Export         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layer(opts?)` | Builds the `Nest` service, with the built-in harnesses (needs `FileSystem`, `Path`, `ChildProcessSpawner`, `HttpClient`). Fails with `InvalidOptions`, or `WorkerUnavailable` for `role: "worker"` while another process is the worker. `turnTimeout`, `maxPause`, `lease` and `sessionIdleTimeout` take a `Duration.Input`, and `attachments` a store or a directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Nest`         | The service: `dispatch`, `run(id)` (an `Option`), `runs` (`read`, `events`, `follow` as a `Stream`, `list`, `children`, `diff`), `threads` (`list`, `read`, `timeline`, `fork`, `compact`, `rollback`, `diff`, `rename`, `archive`, `unarchive`, `remove`), `steers` (`read`, `list`), `requests`, `attachments` (`put`, `get`, `meta`, `list`, `remove`), `events(filter)` (a `Stream` that does not end), `readEvents`, `export`, `workspaces` (`list`, `remove`, `diff`), `planUsage(harness)`, `catalog`, `defaultModel`, `models` (`list`, `get`, `set`, `remove`, `favorites`, `setFavorites`), `cooldowns` (`list`, `clear`), `usage` (`limits`, `totals`, `prices`, `setPrice`, `clearPrice`), `changes` (a `Stream`), `harnesses` (`names`, `set`, `remove`), `auth` (`state`, `watch` as a `Stream`, `signIn`, `respond`, `cancel`, `signOut`), `role`, `agents`, `project`, `cwd` |
| `dispatch`     | Dispatches with the `Nest` in context; a `Run`: `await`, `poll`, `status`, `events`, `steer`, `cancel`, `interrupt`, `requests`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `run`          | `dispatch`, then `await`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Agent`        | `Agent.make`, `Agent.accept`, `Agent.reject`, `Agent.Check<A, D>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `Job`          | `Job.make`: an agent whose work is your code, in steps kept with the run ([jobs](../guide/jobs.md)); `JobContext`, `StepContext`, `JobError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Tool`         | `Tool.make` (an Effect `run`), `Tool.define` (an async `run`), `Tool.ToolContext` (with `workspace`); rich answers: `Tool.result`, `Tool.content`, `Tool.text`, `Tool.image`, `Tool.audio`, `Tool.resource`, `Tool.resourceLink`, `Tool.RichResult`, `Tool.ContentBlock`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Workspace`    | `Workspace.worktree`, `Workspace.Choice`, `Workspace.WorkspaceError`, `Workspace.Workspace` (`path`, `exec`), `Workspace.diff(dir, options)` with `DiffOptions`, `DiffResult` and `DiffFile`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Attachments`  | The attachment store: `Attachments.memory()`, `Attachments.directory(dir)` (each with `maxBytes`), `AttachmentStore` (the service, with `layerMemory` and `layerDirectory`), `AttachmentMeta`, `AttachmentError`, `sniffMediaType`. `layer({ attachments })` takes a store or a directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Checkpoints`  | `Checkpoints.capture`, `Checkpoints.restore`, `Checkpoints.refOf` (`refs/nest/checkpoints/<id>`), `CheckpointError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Timeline`     | The timeline's schemas (`ThreadTimeline`, `TimelineRun`, `TimelineItem`, ...), `Timeline.buildTimeline` and `Timeline.applyEvent`, which folds a feed event into a timeline; pure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `Http`         | `Http.routes`, `Http.respond`, `Http.awaitRun`, `Http.accepted`, `Http.runState`, `Http.serve`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Harness`      | `Harness.define`, `Harness.turn`, `Harness.runTurn`, `Harness.classifyFailure`, `Harness.HarnessError`; the schemas of `McpServerConfig`, `ContentBlock`, `QuestionRequest`, `QuestionAnswer`, `RequestAnswer`, `CompactionResult`, `ModelSetting`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Catalog`      | The catalog's `Entry` schema: whether each harness is installed and signed in, its models and the access it holds (`nest.catalog()` lists them)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Access`       | The access vocabulary: `Level`, `Settings` (`level`, `permissions`, `network`, `shell`), `settings`, `describe`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `builtins`     | The built-in harnesses' definitions (`claude`, `codex`, `pi`), loaded when built                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Store`        | The store's contract, its schemas (`Run`, `Thread`, `Request`, `Steer`, `WorkspaceRecord`) and `StoreError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Events`       | The events, `FeedEvent`, `Stored`, `Live`, `Actor`, `Origin`, `TurnInput`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Storage`      | `Storage.make` for a store of your own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Models`       | `Models.ModelsExhausted`, model lists, `Models.Options` and its schema `Models.OptionsSchema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Schemas`      | Standard Schema and Effect Schema codecs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Tagged errors

- **Dispatch and API errors**: `UnknownAgent`, `InvalidDispatch` (with its `reason`: `thread_and_key`, `wrong_agent`, `wrong_project`, `invalid_workspace`, `invalid_ref`, `unknown_harness`, `unknown_model`, `invalid_model_options`, `invalid_mode`, `invalid_attachments`, `model_and_models`, `no_harness`, `tools_need_worker`, ...), `InvalidOptions` (`bad_mcp_servers`, ...), `ThreadError` (`not_found`, `busy`, `deleted`), `UnknownRun`, `UnknownRequest`, `InvalidAnswer` (`{ request, kind, issues? }`: an answer its request does not take), `UnknownHarness`, `WorkerUnavailable`, `Store.StoreError`
- **Thread operations**: `UnsupportedCapability` (`{ harness, capability }`: `threads.compact` where the harness has no `compaction`), `CompactError` (its union), `Checkpoints.CheckpointError` (`not_a_repo`, `missing_checkpoint`, `git_failed`, `unsafe_restore`), `DiffError`, `Attachments.AttachmentError` (`not_found`, `too_large`, `invalid_id`, `invalid_data`, `io_failed`)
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

## Schemas for clients (`@anyrange/nest/schemas`)

The Effect Schemas of what Nest reads back, for a client that decodes it, in a browser too (no
Node): the events, `Run`, `Thread`, `Request`, `Steer`, schedules and plan usage, and:

- the timeline's fold: `applyEvent(timeline, event)`, to keep a timeline read from Nest current
  from the feed, and `buildTimeline`;

- a thread as a chat shows it: `ThreadTimeline`, `TimelineRun`, `TimelineItem` and each item
  (`TimelineMessage`, `TimelineToolCall`, `TimelinePlan`, `TimelineRequest`, ...);
- what a session reports: `ContentBlock`, `ToolLocation`, `ToolDiff`, `ToolOutputDelta`,
  `PlanStep`, `PlanUpdated`, `SlashCommand`, `CommandsUpdated`, `CompactionResult`,
  `CompactionCompleted`, `ModelSetting`;
- questions: `QuestionRequest`, `QuestionItem`, `QuestionOption`, `QuestionAnswer`,
  `RequestAnswer`, `QuestionRequested`, `QuestionResolved`, `QuestionCancelled`;
- the thread's own events: `ThreadForked`, `ThreadRolledBack`, `CheckpointCaptured`,
  `TurnInterrupted`, and `Checkpoint`, `CheckpointEntry`, `CheckpointSnapshot`;
- `Attachment`, `AttachmentMeta`, `DiffFile`, `DiffResult`, `McpServerConfig`, `ModelOptions`.
