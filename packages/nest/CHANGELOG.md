# @anyrange/nest

## 0.22.0

### Minor Changes

- 4ab7f59: Worktrees an agent can start work in, and that give their disk space back:

  - `worktree({ setup, copy, teardown })`: a command run in a new worktree before the agent starts in it (`pnpm install`), files git ignores copied to it (`.env`), and a command run before it goes. `createNest({ worktrees: { defaults } })` says them for every worktree. A setup is skipped where an agent with less than `full` access may have committed what is there.
  - `branch` names the branch to work on, or is a function that names a new one; `fetch` starts from what the remote has; `sparse` checks out a part.
  - Submodules are checked out (`submodules: "none"` leaves them out).
  - `nest.workspaces.clean({ idle, archived, merged })`, `POST /workspaces/clean` and `nest workspace clean` remove the worktrees no one needs, and `worktrees: { cleanup }` does it every hour. None in use or with work that would be lost goes, and the thread's next run has its own made again.
  - An agent with the `delegation` toolkit may move its own thread to a worktree (`move_to_worktree`).
  - `nest run` takes `--branch`, `--base` and `--fetch`.

- 7502a10: Tools reach each provider's agent as they were meant to:

  - A tool takes a `timeout` (`defineTool`, `Tool.make`, a toolkit's tools): a call over it is stopped and the agent is told so. Claude Code no longer gives up on a tool after a minute.
  - Below `full` access, a Codex session no longer gets the machine user's own MCP servers, apps and plugins, which run outside its sandbox. A `CODEX_CONFIG` in the provider's `env` can leave one on.
  - Antigravity's quoted keys in a tool's input (`"\"effort\""`) are read as the keys they are, so a `delegate` with model options works.

- 91cf0fa: A run may be given a time to end by, and a kind of run a limit of its own:

  - `timeout` on a dispatch and on `job.delegate` cancels a run that worked for longer, with the reason `timeout`. `wrapUp: { after, message }` tells its agent to hand in what it has before that. Time paused for a usage limit does not count.
  - `concurrency: { render: 4 }` on `createNest` limits how many runs of a kind work at once, beside `maxConcurrentRuns`; a preset or a dispatch says `concurrency: "render"`. One over it stays queued and takes none of the other places.

### Patch Changes

- a790277: An ACP agent that takes no MCP servers from its client now fails with a message that says so (`<agent> failed: it takes no MCP servers from its client, and Nest's tools reach it by one.`) instead of a bare `<agent> failed.`. The agent's own words stay in the cause.
- 463d55a: A blank `idempotencyKey` (or `supersede`), such as an `Idempotency-Key` header with no value, is now no key: each dispatch or steer with one runs, instead of all of them getting the first one's run.
- b2b7fbc: One stored row that does not decode no longer stops the worker for good. A damaged row is left out of lists and logged once by its id, a run that it belongs to is left as it is, and every other run goes on.
- 4601048: Jobs and the runs they start:

  - A job is no longer suspended between two quick steps while another branch waits: the code's time to go on is counted from the last step that ended.
  - A run a job stopped waiting for (in a `Promise.race`, or beside a branch that failed) is cancelled once the job has ended, with the reason `parent_ended`, instead of going on.
  - The error of a failed `job.delegate` has the run (`error.run`) and that run's own error (`error.error`, as `nest.runs` has it), or why the dispatch was refused, after a restart too.

- ae010f3: A run whose directory no longer exists fails with a `WorkspaceError` (`no_directory`) that names the directory, before any model is tried. It was tried on each model and said only that the harness failed.

## 0.21.0

### Minor Changes

- cf85381: `toUIMessageStream(run)`, from the new entry `@anyrange/nest/ai-sdk`, gives a run as the AI SDK's UI message stream, for `useChat` (AI SDK 5, 6 and 7). It holds nothing of the run: a client that goes away leaves it running, and the same message can be streamed again.
- cf85381: `defineHarness({ label, open })` makes a provider of your own in plain TypeScript: an agent loop over a model API, or a program Nest has no adapter for. `HarnessFailure`, which it throws to have the next model tried, is exported from `@anyrange/nest` as well as `@anyrange/nest/testing`.
- 2ca4cc4: Nest brings its own Effect. `effect` and `@effect/platform-node` are dependencies now and no longer peers, so `@anyrange/nest` installs in an app that has another Effect, Effect 3 included. A program on `@anyrange/nest/effect` keeps its `effect` in the range Nest has (`~4.2.2`), so that both share one.

  A provider or an `observability` made by one copy of the package works in a Nest of another, as when a bundler puts Nest in two layers of a server.

- 6d36554: `@anyrange/nest/testing/storage` has `runStorageConformance(name, make, { shared? })`: the tests a storage must pass to hold a Nest's store, as a Vitest suite for an adapter of your own. `vitest` (3 or later) is an optional peer dependency, needed for that entry alone.
- 2426421: Any database can hold a Nest's store. `defineStorage` types an adapter: it makes the tables it is given, finds rows by simple conditions and writes them in a transaction, with promises or without, and Nest does the rest the same on every database. `attachments` takes an `AttachmentStorage` (`put`, `get`, `meta`, `list`, `remove`), such as a bucket, as well as a directory. `docs/integrations/storage.md` has the contract, which is experimental.

  `memory()` and `sqlite(file)` are used as before. A SQLite file is brought to a new schema version when it is first opened, and an older Nest then refuses it: stop every process on the file before you upgrade, and keep a copy if you may go back.

  To migrate, where you used what is below them: the type `Storage` is `StorageAdapter`; `Storage.make(kind, shared, layer)` is `defineStorage({ ... })`, and `storage` in `nest/effect` takes a layer of `Store` as it is; `Store.layerMemory()` is `layer()` of `nest/storage/memory`; `ownedPaths` is `paths`. `observability()` over a storage that outlives the process and has no `directory` has to be given its `file`.

- 53dd5c6: A Nest's store can be in Postgres: `createNest({ storage: postgres(process.env.DATABASE_URL) })`, from `@anyrange/nest/storage/postgres`. A worker and its clients may then be on different machines. It takes a URL or a `pg` pool of your own, keeps its tables under a `prefix` (and a `schema`), and makes them by itself, or leaves that to you with `migrate: false` and `schemaSql()`. `pg` is an optional peer dependency.
- e0f200a: A timeline's run says until when it is paused (`pausedUntil`), and one that tells its thread of the runs it started has each one's thread, title, state and answer (`children`), beside the same as text.
- ea13da9: A toolkit has a schema of its options, and its tools are typed by their schemas. `defineToolkit` takes `options` (any Standard Schema) and `tools: (tool) => [tool({ ... })]`, whose `run` has its input, options and caller typed; `audience` and `effect` default to `"agent"` and `"write"`, and a tool of `defineTool` may be in the list. A preset or a dispatch switches it on with `toolkits: { ...notes.on({ prefix: "- " }), delegation: true }`, and off with `notes.off()`. A misspelt toolkit or option no longer compiles.

  To migrate: give the options' type as a schema (`defineToolkit<{ prefix: string }>({ ... })` becomes `options: z.object({ prefix: z.string() })`), wrap each tool in `tool(...)`, and write `...notes.on({ ... })` for `notes: { ... }`. `check` now gets the decoded options, and is only for what a schema cannot say, such as which presets there are. With `Toolkit.make` it is the same, with an Effect Schema.

### Patch Changes

- 27da3fa: An ACP session asked for the model it already runs on keeps it, even when the agent's model picker leaves that model out, instead of failing with `unknown_model`.

## 0.20.0

### Minor Changes

- 1de6f00: The catalog says which effort each Claude model runs at when you name none (`default` of its `effort` setting), as it does for Codex: `nest catalog` prints it, and a model picker can show it. It is asked of the installed Claude Code, without a model turn.

### Patch Changes

- 8e80094: An ACP session whose first prompt the agent refuses (a usage limit, a sign-in) sends its instructions and context with the next prompt, instead of losing them.

## 0.19.0

### Minor Changes

- 8c30013: Nest counts what it does, as OpenTelemetry metrics: how long turns and tools take, tokens and cost by model, runs by how they ended, failovers, and what runs wait for. They are there for any exporter of Effect's metrics, with no tracer needed.

  `otlp()` from `@anyrange/nest/otlp` sends a Nest's traces, metrics and logs to an OpenTelemetry collector, or anything that takes OTLP over HTTP: `createNest({ observability: otlp({ url }) })`. With nothing said it goes by the `OTEL_*` environment variables, and `nest serve`, `nest run` and `nest mcp` do too where those name an endpoint. `observability` takes a list: a store and an exporter are told the same spans.

  A span of a turn is `chat <model>` and one of a tool `execute_tool <tool>`, `gen_ai.usage.input_tokens` has the cached tokens in it whichever way a harness counts, and those are `gen_ai.usage.cache_read.input_tokens`. A harness that asks for leave from a runtime of its own has that wait in its run's trace.

- 2aa57a3: `opentelemetry()` from `@anyrange/nest/opentelemetry` puts a Nest in the OpenTelemetry its host has already: `createNest({ observability: opentelemetry() })` uses the tracer and the meter that are registered, or a `tracer` and a `meter` you give it. A run is beneath the span that is active where it is dispatched, and what a tool or a job's step does, instrumented libraries included, is beneath its span. `@opentelemetry/api` is an optional peer that nothing else loads.
- d0fab78: A Nest can keep its telemetry itself: `createNest({ observability: observability() })` from `@anyrange/nest/observability`, or `nest serve --observability`. It keeps the traces, logs and metrics of its runs and of the host's Effects in a SQLite file beside the store's, takes in what any OpenTelemetry exporter sends to `/otlp` (JSON or protobuf), takes credentials out of all of it, and puts errors together as issues. Agents and MCP clients read it with the toolkit `observability`; code reads it over `/telemetry` with `connectTelemetry()` from `@anyrange/nest/observability/remote`, in Node or a browser: spans, logs, metrics, issues, latency, outliers, a service map, usage by model, scores and a live tail. Nothing of it loads in a Nest without the option.

  A client's token may have the access `ingest`, which sends telemetry and opens nothing else. `nest.tokens.caller` gives `undefined` for one.

  In tests, a tool a `scripted()` harness calls is in its run's trace.

- a666555: `issues` of the telemetry a Nest keeps takes a `project`, a `thread` and a `run`. A request is kept by its method and its route (`GET /runs/:id`), a tool that failed is an issue by the tool's name, and a call of an ACP agent is a span by its method.
- 7e83a77: Runs are OpenTelemetry traces. A run, the runs it hands work to, its attempts, turns, tool calls, waits, job steps and Claude workflows are spans on the `Tracer` in context, named and described by the `gen_ai` conventions, and one trace through waits, restarts and other machines. A run records the span it came of as `run.trace`, HTTP routes go on with a request's `traceparent`, and clients send theirs. `captureContent` (`none`, `redacted`, `full`; default `none`) says whether spans hold messages and what tools were given and answered.

  The spans `Nest.run` and `Nest.attempt` are `nest.run` and `nest.attempt` now, and `Tool.<name>` and `Toolkit.<name>` are `execute_tool` with `gen_ai.tool.name`.

## 0.18.0

### Minor Changes

- 6e2ce3f: An audit of the core: the stores, the HTTP routes, the remote client, threads, schedules, follows, jobs and the timeline.

  Fixed, among others:

  - A message is in its place in the timeline when a steer or a tool came while it was written, and a run's usage and context are told alike live, on a read and after a rollback. A page with a `limit` has every run that has not ended.
  - Aborting the signal of a `dispatch` before it has come back cancels the run. `wait()` says `failed`, with the error, when a result schema's own code throws, and no longer `interrupted`.
  - A remote client sends its own `headers` (a proxy's) when it checks which Nest answers, takes an `app` address without a last slash, and asks for the usage since ever.
  - `GET /catalog` names an account only to who may set providers up. `POST /runs/:id/cancel` needs no body, and an unknown state of a follow is refused.
  - Records read from a store are frozen: changing one no longer changes the store. A transaction interrupted as it opens no longer blocks the next one.
  - A dispatch or a schedule with a time that is no date is refused (`invalid_time`).

  Gone:

  - `schedules.enable` and `schedules.disable`, with their routes: use `resume` and `pause`.
  - For those who write a store or read one directly: `signals.last`, `outbox.nextDue`, `leases({ expired })`, `claim({ limit })` and a driver's `close`.
  - `ref` and `head` of a checkpoint in the timeline, and the request schemas `Http` exported.

- 6e2ce3f: About forty bugs fixed in how Nest runs agents, tools, worktrees, sign-ins and machines. Those you may have met:

  - An agent is shown the fields of a result or a tool input that is a union, a class or a named struct. One that is no object at all is refused where it is defined. A tool whose output is no object no longer hides every tool from an MCP client.
  - Removing a worktree without `force` keeps new files that git was set to hide, and a branch whose commits git cannot count. Nest started from a git hook works on its own repository.
  - A page of providers that reads again on each change no longer loops when a built-in agent is not installed.
  - A stray file beside the skill folders is passed over, and a skill's description may run over several lines.
  - A run is cancelled when the cancel meets it as it begins to wait or pause, or while it waits for another process's repository lock. A tool call that was cut short keeps its command and output.
  - The workspace limit follows links whose target is not there yet, and refuses search patterns that climb out of it. With `access: "none"` and the network on, Claude Code's web tools work.
  - The effort a dispatch asks for goes before the one in the preset's or Nest's list of models.
  - An agent reads and cancels a run it started by messaging another thread, and no longer reaches that thread's schedules.
  - A refused change to a provider leaves its secret alone, two processes' changes to one provider are both kept, and a machine added twice at once keeps its token. A machine behind a proxy that answers for it is not `ready`.
  - A `lease`, a `cooldownMillis` or a limit that is no usable number is refused, or held to the most there is.

  Gone from `@anyrange/nest/effect`, each with nothing that used it: `Workspace.check` and the `maxOutput` and `stdin` of its commands, `Tool.isTool`, `Toolkit.BuiltinTool`, `Events.ThreadId` and `Events.RunId`, the schema types that `Schemas` passed on, the catalog's `maxAge` (an answer is kept for 5 minutes), and the `base` of `Machines.addressOf`. A toolkit's `release` that fails is run again.

- 6e2ce3f: Removed what nothing used or produced: the `CheckpointEntry` schema, `Checkpoints.list`, `onFailover` of `Failover.run`, and the `Schedules.nextAfter` re-export.
- 6e2ce3f: Gone:

  - `nest serve` and `nest/mcp` no longer read `NEST_MCP_TOKEN`: set `NEST_TOKEN`. `LEGACY_TOKEN_VARIABLE` is gone with it.

  Changed:

  - `nest run` refuses `--worktree` with `--workspace`, and `nest machine add` `--directory` without `--ssh`, where one was ignored.
  - `nest provider set --unset` takes the names of the flags (`arg`, `account-home`, `sign-in-method`, `model-order`).
  - `nest.config.ts`, `app.ts` or a `preset.ts` without a default export is an error, where it was taken as not there.
  - `resolve` of a `providerRegistry` is also given the commands in use, so that it keeps the versions they are of.

  Fixed:

  - The providers page no longer stops Nest for seconds while it looks at how Claude Code or Antigravity was installed.
  - Providers can be installed and updated with npm on Windows, and registry agents that come as a zip unpacked.
  - Updating a registry agent no longer removes the version another provider of it runs.
  - A key that a program prints in colour is kept out of the failure, and launch arguments out of the catalog.
  - The tools of an agent that speaks MCP over stdio run side by side, and one may take longer than five minutes.
  - An ACP agent that answers with `error: null`, or an error without a code, no longer leaves a run waiting.
  - Codex with launch arguments starts again after the system cleared its temporary files, and says so where only the adapter's own `codex` is there.
  - A server set up over SSH: its secrets are in no program's arguments, a corrected build of the same version is taken, and an update that fails says whether the version before runs again.
  - What went wrong is told: signing out of a Codex that cannot start, an account's home that cannot be made, a Pi that does not say its version, and an error in a GitHub handler.
  - The links of the package's README work on npm.

- b518e5f: An agent can hand work to agents on your other machines. Name them in its `delegation` toolkit (`machines: ["box"]`, or `true`) and `delegate` takes a `machine`; `capabilities` says which there are and what each can run. Such a child is waited for, messaged, steered, read and cancelled as any other, asks its questions here, counts in the tree's usage and budget, has no more access than its parent, and is found again after a restart or a dropped connection. The machine's Nest has to be of this version too.

  Also new:

  - `ceiling` on a dispatch: the most a run and what it causes may do, whatever its preset may.
  - `idempotencyKey` as a filter of `nest.runs.list` and `GET /runs`.
  - `attempts` on a job's step: how often it is begun again when its process stops in the middle of it (default 5).

- 6e2ce3f: Claude Code's workflows: a run whose agent launched one goes on until it ends and the agent has answered it, where its session was closed after five quiet minutes and the workflow with it. `workflow.updated` events and a `workflow` item in the timeline tell its phases and agents, and cancelling or interrupting the run stops it.
- 0055513: Nest is now a model, a thread and a run. `nest.run({ message, model, result })` needs nothing defined first; an agent definition is now a **preset**, run options kept under a name. This breaks most code that uses Nest:

  | Before                                                                         | Now                                                                                   |
  | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
  | `defineAgent({ name, models })`                                                | `definePreset({ name, model })`; every option of it is one of a dispatch too          |
  | `createNest({ agents, harnesses, models })`                                    | `createNest({ presets, jobs, providers, model })`; jobs have an option of their own   |
  | `model: "claude/claude-opus-5-5", options: { effort }`                         | `model: { provider: "claude", model: "claude-opus-5-5", options: { effort } }`        |
  | `model: "claude"`                                                              | `model: { provider: "claude", model: "default" }`                                     |
  | `models: ["a/b", "c/d"]`, `models: "router"`                                   | `model: [{ … }, { … }]`, `model: { list: "router" }`                                  |
  | `(await nest.dispatch(agent, options)).wait()`                                 | `nest.run(options)` or `nest.run(preset, options)`; `dispatch` still gives the handle |
  | `nest.run(id)`                                                                 | `nest.runs.handle(id)`                                                                |
  | `nest.agents`                                                                  | `nest.presets`                                                                        |
  | `nest.defaultModel.set("a/b", options)`                                        | `nest.defaultModel.set({ provider, model, options })`                                 |
  | `nest.cooldowns.clear("a/b")`                                                  | `nest.cooldowns.clear({ provider, model })`                                           |
  | `usage.totals({ by: "agent" })`, `"harness"`                                   | `by: "preset"`, `"provider"`                                                          |
  | `job.agent(name, agent, options)`                                              | `job.delegate(name, preset, options)`, or with options alone                          |
  | `agent` on runs, events, schedules, lists and a tool's context                 | `preset`, or `job` for a job's; absent where a run named none                         |
  | `harness` and `harness/model` in runs, events, the catalog and usage           | `provider`, and a selection                                                           |
  | `UnknownAgent`, `UnknownHarness`; the reasons `unknown_harness`, `wrong_agent` | `UnknownPreset`, `UnknownProvider`; `unknown_provider`, and none                      |
  | `nest/effect`: `Agent.make`                                                    | `Preset.make`                                                                         |
  | `@anyrange/nest/ssh`                                                           | `@anyrange/nest/remote/ssh`                                                           |

  Threads have no agent. Any preset and any model may take a thread's next message, and one that names neither goes on as the last run did (`nest.threads.send(id, { message })`). A `key` names one thread of a project, where it was one of each agent's.

  Delegation takes the place of orchestration, and needs no list of agents. `toolkits: { delegation: true }` lets an agent give a task to another on any model that can run, with its own setup and never more access:

  | Before                                                 | Now                                                                                                                                                                              |
  | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `toolkits: { orchestration: { agents: [...] } }`       | `toolkits: { delegation: true }`; `preset` for what children run with                                                                                                            |
  | `models` (default none), `worktrees` (default `false`) | `models` (default `"any"`, or `"inherit"`), `worktrees` (default `true`)                                                                                                         |
  | `read: "project"`, `message: "project"`                | `reach: "project"`                                                                                                                                                               |
  | `list_agents`                                          | `capabilities`                                                                                                                                                                   |
  | `start_thread`                                         | `delegate`                                                                                                                                                                       |
  | `send_message`, `steer_run`                            | `thread_send`, with `mode: "steer"` to steer                                                                                                                                     |
  | `read_run`, `read_thread`, `list_threads`              | `thread_read`                                                                                                                                                                    |
  | `cancel_run`                                           | `thread_cancel`                                                                                                                                                                  |
  | `wait_children`, `notify`                              | nothing to call: the thread is told when a child ends or asks (`mode: "async"`), or the same run goes on with what they came to (`mode: "wait"`, for a run that owes a `result`) |
  |                                                        | `pending_request`: answers what a child asks                                                                                                                                     |

  Over the wire and on disk:

  | Before                                                                | Now                                                               |
  | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
  | `POST /agents/:agent/dispatch`, `POST /agents/:agent/runs`            | `POST /dispatch`, `POST /runs`, with `preset` in the body         |
  | `nest run --agent`, `nest thread ls --agent`, `nest usage --by agent` | `--preset`; gone; `--by preset`                                   |
  | MCP: `list_agents`, `list_harnesses`; `agent` of `start_thread`       | `list_presets`, `list_providers`; `preset`, which may be left out |
  | `agents/<name>/agent.ts`, jobs among them                             | `presets/<name>/preset.ts`, `jobs/<name>.ts`                      |
  | `loadAgents` of `nest/project`                                        | `loadPresets`, `loadJobs`                                         |
  - A store is migrated when it is first opened: threads, runs, events, schedules and settings are rewritten. An older Nest cannot open it after that, so keep a copy if you may go back. Where two agents had a thread of one key, the one used last keeps it and the other's is now `<agent>:<key>`.
  - A Nest and those that connect to it have to be updated together: one refuses another from before this (`incompatible`).
  - What a run came to (`wait()`, `nest.run`) has its `run` and `thread`. `POST /dispatch` and `POST /runs` refuse a field they do not know.
  - `createNest` and `layer` refuse an option there is not, `agents`, `harnesses` and `models` among them (`InvalidOptions`, `unknown_option`).

- bc93773: `ssh({ server })` of `@anyrange/nest/remote/ssh` also takes a function that gives the server, called once, when a machine is first reached or updated: an app can bundle its server then and not at its own start.

### Patch Changes

- 6e2ce3f: Signing in to Antigravity works on macOS with `agy` 1.5.16 and newer. It kept the sign-in in the keychain, in place of the machine's own, and Nest said that it could not finish.
- 6e2ce3f: The page of providers (`nest.providers.page()`, `/providers-page`) has the models a person left out and those they added as they are saved, in `hiddenModels` and `customModels` of each provider. A settings page can add to them while a provider is still being checked, and lose none.
- afea2c5: Two races are fixed. A child run on another machine no longer fails when the connection drops right after the machine took it: it is waited for, as at any other time. And a run in a worktree of a repository by its URL no longer fails with `bad object worktrees/…/HEAD` when another process is making a worktree of the same repository.

## 0.17.0

### Minor Changes

- ebf72f3: `nest.providers.page()` says what a person can run in a terminal to install or update a provider's program: `installCommand`, beside `update`. A `program` of your own gives it with `manual`.
- 50e2b33: One Nest can reach other machines for its clients, so that a phone or a laptop holds one address and one token:

  - `nest.machines` keeps the machines (`add`, `list`, `read`, `status`, `remove`, `kinds`), by the environment that must answer there. `machines.connect(name)` gives a machine's Nest, on the main Nest and through `connectNest` alike, with its feeds, files and the app's own routes (`fetch`). `nest machine` does the same from the CLI, `/machines` over HTTP, and `machineKinds` adds ways to reach one.
  - A machine you can `ssh` into needs nothing else: `machines.add("box", { kind: "ssh", settings: { host } })`, or `nest machine add box --ssh <host>`, puts `nest serve` there (and Node, where there is none), starts it, and reaches it through a tunnel. `machines.update` brings it to the main Nest's version. An app gives its own server with `ssh({ server })` of `@anyrange/nest/ssh`.
  - A token made with `nest.tokens.create` (`nest token add`) takes `access`, `read`, `use` or `full` (the default, as before), and the `machines` it reaches (none by default).
  - `nest.tokens.caller(request)` says who calls an app's own route and what they may do, for a request another Nest passed on too.
  - What a client's token asks for is written down as its (`actor`), where the request names nobody.
  - A `RemoteError` may have the reason `machine_unreachable`: the main Nest answers, and the machine behind it does not.

- f23d7c6: Going on by itself once a usage limit resets can be chosen run by run: `maxPause` on a dispatch says how long that run may wait, instead of Nest's 6 hours, and `0` fails it at once. The `attempts` of a run that failed for a limit say `until` when each model is passed over, so an app can offer to go on then ([auto-resume](https://github.com/anyrange/nest/blob/main/docs/guide/models.md#auto-resume)).
- f23d7c6: `switchAt` is gone from providers, with `nest provider --switch-at`: when to leave a plan before its limit is your app's to say. Read `nest.usage.limits()` and give the dispatch its `models` in the order you want ([an example](https://github.com/anyrange/nest/blob/main/docs/guide/models.md#leaving-a-plan-early)). One that was saved is ignored. Failover, cooldowns, and pausing until a limit resets are as they were. `Limits.leftFor` of `@anyrange/nest/effect` is gone too.

### Patch Changes

- f23d7c6: A Codex account's home can go over to another shared home on Node versions whose `rmSync` refuses a link to a directory, such as 25.2.1. It said that its links could not be made.

## 0.16.0

### Minor Changes

- 4532246: More of a provider can be set up, by `nest.providers`, its page, HTTP, `connectNest` and `nest provider`:

  - `color`, an accent (`#rrggbb`), and `modelOrder`, the order of its models in the catalog and the page, for every provider.
  - `args` for Claude Code and Codex too, given to the program itself (`launchArgs` of `claude()` and `codex()`). Flags that a run or Nest decides are refused.
  - `accountHome` for Codex (`accountHomeDir` of `codex()`): a home for one account's sign-in that shares its sessions, config and all else with `home`.
  - `signInMethod` for Antigravity: `google`, `gemini-api-key` or `agent-platform`.

  `kinds()` has the words of each kind's settings (`form`), and a kind of your own may `check` them. The page says what it `takes` of every provider and when all were last asked (`checkedAt`). An account's `plan` is now its name, `ChatGPT Plus` where it was `plus`.

## 0.15.0

### Minor Changes

- a6952c3: Google's Antigravity is built in, as `antigravity` (`antigravity()` of `@anyrange/nest/acp`): Google's own `agy acp`, in a profile of Nest's with a Google sign-in of its own, apart from the one of your terminal and IDE. `nest.auth.signIn("antigravity")`, or a settings page, signs it in, or give it a `GEMINI_API_KEY`. Turn it off with `harnesses: { antigravity: false }`.
- c22b0df: What Claude Code does once a command it left running in the background ends is no longer lost: the turn it begins by itself is a run of its thread (origin `background`), with its events, cost and answer. Its session is kept open while something runs, past `sessionIdleTimeout`.
- 6cdfcbd: `budget: { cost, tokens }` on a dispatch or an agent: what a run and all it leads to may use together. With either used up, none of them starts another turn, and no run joins them.
- a02e8ce: An agent can choose what the agents it starts run on and where, when its host allows it. The orchestration toolkit takes `models` (the models `start_thread` and `send_message` may be given, with `effort`), `worktrees` (`start_thread({ worktree: true })` gives a child a git worktree at its parent's commit) and `message: "project"` (messages and steers to any thread of the project). A child's outcome names the branch and commits of its worktree, and a thread an agent messages again stays on the model it ran on last.
- 99d990e: "When this is over, tell that thread": `nest.follows` waits for runs to end, threads to go quiet and signals to come, and tells a thread once; `dispatch(..., { notify: { thread, message } })` does so for one run, and an agent has `notify_when`. `nest.signal(name, { payload })` says that something happened outside Nest, which a job waits for with `job.wait`; `GitHub.signalsOf(delivery)` makes them of a webhook. Also over HTTP, MCP and `nest signal`. The SQLite store moves to schema version 7, which an older Nest does not open.
- ecbb35c: An app can use a Nest on another machine. `connectNest({ url, token })` from `@anyrange/nest/remote` gives the calls of a `Nest` over its HTTP routes: feeds go on after a dropped connection with no event lost or repeated, and `run.wait()` outlives it. `nest.tokens` (and `nest token add|ls|rm`) makes a token for each client, revoked one at a time, and `nest.environment()` says which Nest a store is. The HTTP routes gain what the client needs, among them `GET /environment`, `/runs/:id/record`, `/threads/:id/events` and `/events/stored`, and an error's `reason`.
- d066c31: Failover lists saved by a name, for a settings screen: `nest.models.set("router", [...])`, then `models: "router"` on a dispatch, an agent, a schedule or Nest's options. The saved default model is the first of the list `default`.

  A usage limit of the whole account now rests every model of its harness, not only the one that met it. `nest.cooldowns` lists what is passed over and ends it, and the runs paused for it go on.

  `nest.usage.limits()` tells every plan's usage from a short-lived cache, and `nest.usage.totals()` what the runs used, by model, harness, agent, project, thread or day, with prices you can set. `nest.changes()` says when to read any of them again. All of it is on HTTP and in the CLI (`nest models`, `nest limits`, `nest usage`) too.

- e18517b: Providers a person sets up, kept in the store: `nest.providers.add("claude-work", { kind: "claude", home: "~/.claude-work" })` is a harness by that name, the next time and in every process on the store. Change how one runs (`command`, `home`, `env`), switch it off, order them, hide models and add ones it does not list. A secret variable is kept as a reference: `createNest({ secrets })` reads and writes the values in your keychain or secret manager, and `env:NAME` is a variable of Nest's own process.

  With `switchAt: 10`, a run leaves a provider that has 10% of its plan left for the other models of its list.

  The catalog has the account a harness is signed in with (for the host alone), what kind it is, and the context window of the models that said theirs. `nest provider` sets providers up in a terminal; over HTTP, `/providers` and `/auth` are there with `manage: true`.

  `nest.providers.page()` is all a settings page of providers shows, in one read, and `nest.providers.save(change)` takes any change it makes, as data: they fit nestcn's `providers-settings`. Over HTTP both are `/providers-page`.

  `nest.providers.install("codex")` installs a provider's program, or updates it by what installed it. `nest.providers.registry()` lists the agents of the official ACP registry, and `addFromRegistry("opencode")` adds one. In a terminal these are `nest provider install`, `agents` and `add-agent`.

### Patch Changes

- 6e7be5d: Pi: a session no longer fails to open when Pi takes longer than a command's timeout to load its extensions. Its first answer gets a minute, or `NEST_PI_REQUEST_TIMEOUT` if longer.

## 0.14.0

### Minor Changes

- 7bc731d: An agent with the `orchestration` toolkit can now correct what it started while it works: `steer_run` adds a message to the turn of a run it reaches, the agents of a job it started among them. The message says it is from an agent and not the user, and it is never queued: `not_taken`, with why, when no turn takes it. An agent may not steer a run that may do more than it.

  `run.steer(text, { queue: false })` does the same for a host (`queue: false` over HTTP and MCP, `nest steer --now-only`): a message no turn takes is dropped instead of becoming the thread's next. `SteerOutcome` has the new `not_taken` for it: a switch over it that has to be complete needs a case.

  Fixed: a steer queued as a run of its own, for a child started with `notify`, now tells the parent of its end as well. Over MCP, `steer_run` is refused for a run dispatched with more than its agent's own, unless the server has `raiseAccess`, as it was over HTTP.

### Patch Changes

- b087710: Claude Code below `full` access no longer has a shell command refused because it could not analyse it: a long one (a file written by heredoc, over about 10,000 characters) or one with a quoted `$(...)`. It asks leave for those even with `permissions: "auto"`, and runs them in its sandbox all the same, so Nest now allows them; the request says so (`sandboxed`). Where an administrator's settings for Claude Code may change the sandbox, they are still refused.

  Its sessions are also told that "User refused permission to run tool", which its adapter answers whatever the reason, is a rule and not a person's decision, and to reach the goal another way.

## 0.13.0

### Minor Changes

- ac121d9: Jobs: `defineJob` (`Job.make` in Effect) defines work in code instead of a prompt. A job starts agents (`job.agent`), does work of its own (`job.step`), asks a person (`job.ask`) and waits (`job.sleep`). What each step came to is kept in the store: a job whose process stopped goes on where it was, without doing its finished steps again, and one that waits holds no process and no place under `maxConcurrentRuns`. It is dispatched, scheduled, cancelled, read and started by other agents as an agent is.

  A run and a thread have a new state, `waiting` (a job that waits for a person or a time), and a timeline a new item kind, `step`: a switch over either that has to be complete needs a case for it.

## 0.12.0

### Minor Changes

- 7ad8f51: Nest itself costs far less: a commit no longer makes every open feed query the store, so many runs at
  once no longer slow each other down, and a thread's timeline reads the events of its ended runs once.

### Patch Changes

- a5fefc3: A run on a session that was already open has its model's name and effort again. An agent says what it runs on once, so every run after a thread's first had no `settings` and no `effort` in its timeline, and a chat showed a switch of model nobody made.

## 0.11.0

### Minor Changes

- 9dad932: An agent may take a `runData` schema, and a dispatch give this run's own `runData` (`--run-data`, and over HTTP): recorded with the run and passed to its tools and its `check` as `context.runData`, never to the model. Where `data` is the thread's and never changes, each run on a thread has its own. A host that builds a tool's or a check's context itself, as in a test, now gives `runData` too.

### Patch Changes

- 9dad932: An ACP agent that announces the same slash commands again no longer adds a `commands.updated` event each time: a session tells them once, and again when they change.
- 9dad932: `runs.list` with `since` or `limit`, and a dispatch with an `idempotencyKey`, no longer read every run in the store. The SQLite schema is version 5: a store is brought to it when it is opened, and an older Nest then refuses that file.
- 5c4060c: A worktree's `base`, or a run's `ref`, that names both a branch and a tag now starts from the branch; git alone took the tag. A full name (`refs/tags/v1`) still says which.

## 0.10.2

### Patch Changes

- 490e963: An ACP form's integer field takes only a whole number a JSON number keeps exactly: an answer like `2.5`, or one past 2^53, is left out rather than sent to the agent as a fraction or a rounded number.
- 745f282: An ACP agent that declines a model change and keeps its own model is now reported as running on that model. The session's `model` and its `session.updated` events name the model the agent kept, and a notice says which model it didn't change to. Before, the session reported the model that was asked for.

## 0.10.1

### Patch Changes

- 6251cd6: Codex can call Nest's tools again below `full` access. Codex asks leave for an MCP tool call by the call's ID alone, without its name, so Nest did not know it for one of its own tools, asked the run's caller, and a run with nobody to ask was refused: every tool call, `submit_result` included, failed with "user cancelled MCP tool call". A permission request now takes what it leaves out from the tool call the agent already reported.

## 0.10.0

### Minor Changes

- cfe44b9: What building a desktop app on Nest turned up:

  - **Claude Code starts where the catalog says it can.** `@anyrange/nest` now depends on `@agentclientprotocol/claude-agent-acp` and runs that copy with Node, instead of fetching it with `npx` at run time, which failed (`command not found`) from inside a pnpm workspace whose dependencies held the adapter. An adapter still fetched with `npx` (Codex's) is run from an empty directory of Nest's own.
  - **The timeline's fold in a browser.** `applyEvent` and `buildTimeline` are in `@anyrange/nest/schemas`, which loads no Node.
  - **Deltas by their offset.** `applyEvent` places a `message.delta`, `reasoning.delta` or `tool.output.delta` by its `offset`: one folded twice (a feed that overlaps a timeline read, a reconnect) adds nothing, and one that overlaps the end adds the rest.
  - **A timeline read mid-turn has the turn so far.** Read in the worker's process, `threads.timeline` (and `GET /threads/:id/timeline`) folds in the message, reasoning and tool output the store does not have yet, and the turn's usage.
  - **A stored error has its words.** A failed run's `error` (on the run, in `run.failed` and in the timeline) keeps its `message` beside its tag and fields.
  - **A run no model answered names one.** A timeline's run takes the model of each `attempt.failed`, so one that failed before any turn shows the last model it tried.
  - An agent's `context` may be a function of its thread's creation data, as `tools` and `workspace` are.
  - `scripted()` from `@anyrange/nest/testing` takes a `label`.
  - **Claude Code shows its thinking.** `claude()` sets `CLAUDE_CODE_THINKING_DISPLAY=summarized` unless the environment or `env` sets it, so recent models' thinking comes as `reasoning` items instead of empty.
  - **A model or effort change goes on in the open session.** A message on another model or effort of the thread's harness sets them on the session already open (ACP's config options), in milliseconds, instead of reopening it. A harness's session may implement `setModel` to do the same.
  - **An agent may read its project's threads.** The orchestration toolkit's `read: "project"` lets `read_thread` and `list_threads` reach every thread of the run's project; by default they still reach only what it started. Its `agents` may be left out.

## 0.9.0

### Minor Changes

- 9bea4d3: What a chat app needs from Nest, on every harness that can do it:

  - **Threads**: `nest.threads.timeline` (a thread as a chat shows it, kept current with `Timeline.applyEvent`), `fork` (in the harness's own copy of the session where it has one), `compact`, `rollback`, `diff` and `rename`; `nest.runs.diff` and `nest.workspaces.diff`.
  - **Checkpoints**: with `checkpoints: true`, a run's workspace files are kept before and after it under `refs/nest/checkpoints/<id>`, to diff and roll back to. No branch, `HEAD` or index changes, and deleting the thread deletes them.
  - **Attachments**: `nest.attachments` (`put`, `get`, `meta`, `list`, `remove`) keeps bytes under an id, and a message's `attachments` take `{ id }` and inline `{ data, mediaType }` beside `{ path }` and `{ url }`. Pi now takes images.
  - **Questions**: with `permissions: "ask"`, an agent's questions are requests of kind `question`, answered with a `QuestionAnswer` (`InvalidAnswer` for one that does not fit).
  - **`run.interrupt()`**: ends the turn in progress with what the agent had said, and keeps the session.
  - **Sessions**: `mode`, `context` and `instructionsMode` on Nest, agents and dispatches; `mcpServers` of your own (`stdio` or `http`); model settings beyond `effort` (`mode`, `fastMode`, `serviceTier`, `thinking`, `extra`), with each `ModelSetting`'s `kind` and `role` in the catalog. Idle sessions close after `sessionIdleTimeout` (5 minutes), at most `maxLiveSessions` (32) stay open, and a run whose tools are new closures of the same names goes on in the thread's session.
  - **Tools** answer with images, audio and resources: `result`, `content`, `text`, `image`, `audio`, `resource` and `resourceLink`.
  - **Several accounts**: `homeDir` on `claude()` and `codex()`, `agentDir` on `pi()`; `builtinSubagents` on `claude()`.
  - **Events**: `plan.updated`, `commands.updated`, `compaction.completed`, `tool.output.delta`, `question.*`, and a tool call's `locations`, `diffs` and `content`.
  - **HTTP**: routes for threads, runs, requests, workspaces, attachments, the default model, plan usage and harnesses; CORS for `allowedOrigins`; a keepalive and `?coalesceMs` on `GET /events`. `GET /events/head` gives the store's head (`{ gseq }`), `GET /events?after=now` starts there, and the feed sends `: sync <gseq>` once it has caught up with what was stored. A schedule's `options` take every model setting, not only `effort`.
  - **Rollback** discards, without `force`, every edit and every new file (tracked or not, but not ignored) since the checkpoint; it refuses (`unsafe_restore`, `409` over HTTP) only where an ignored file or a nested repository is in the way, unless `force`, and never deletes an excluded path.
  - **Runs started by runs**: a child of an agent with no models of its own runs on its parent's models and settings, not Nest's default; one whose agent's access is above its parent's runs at the parent's instead of being refused.
  - **`openTimeout`** (default 90 seconds): a harness that takes longer to open a session fails the attempt (`timeout`), and the next model is tried.

  `UnsupportedCapability`, `InvalidAnswer`, `Attachments`, `Checkpoints` and `Timeline` are new in `@anyrange/nest/effect`, and `@anyrange/nest/schemas` has the timeline's, questions', diffs' and the new events' schemas.

  Fixed:

  - Pi below `full` access had no MCP tools, as `--no-extensions` turns off its own MCP support; Nest now loads it back with `--extension builtin:mcp`.
  - Over HTTP without `raiseAccess`, a steer to a run dispatched with more than its agent's own access is refused (`400`), as its dispatch would be; and a dispatch's `cwd` is held inside its workspace by the worker too, with symbolic links resolved.
  - HTTP error messages of checkpoints, attachments and workspaces no longer name a path on the server.
  - `turnTimeout` and `idleTimeout` over HTTP that are negative, endless or not a number and its unit (`".5 seconds"`, `"1e3 seconds"`) are `400`, not `500`; an attachment whose name has a lone surrogate, or is very long, downloads instead of failing with `500`.

## 0.8.1

### Patch Changes

- 35defa0: Fix worktree mirrors failing on repositories with more than 32 KB of branch refs. Mirror setup and migration now read `git for-each-ref` without output truncation and delete stale heads in one `git update-ref --stdin -z` transaction.

## 0.8.0

### Minor Changes

- 2cdd49c: Sign harnesses in and out from your product with `nest.auth`: `signIn`, `watch`, `state`, `respond`, `cancel` and `signOut`, for Claude Code (a pasted code), Codex (a device code or an API key) and ACP agents, from a browser on any machine. The harness's own program keeps the credentials. A custom harness takes part with `auth`, and `scripted(script, { auth })` tests it.

  Claude Code signed out is now listed as `signed_out` in the catalog, not `unknown`.

## 0.7.0

### Minor Changes

- c6635d5: Save a default model. `nest.defaultModel.set("claude/claude-opus-5-5", { effort: "medium" })`, `get()` and `clear()`, or `nest model set`, `get` and `clear` from the shell. A dispatch runs on it when neither it, its agent nor Nest's `models` option names one. It is checked against the catalog and kept in the store. With none saved, the first available harness's default model is used, as before.

  The catalog lists Claude's models by the ids they run as (`claude/claude-opus-5-5`, not `claude/opus`), and its default model by its id instead of `claude/default`. The short names still work, as each model's `aliases`, and a run records the id.

  Fix a model named by a full version running as another one: `claude/claude-opus-5-5` was taken for `claude/claude-opus-5`, and `claude/claude-haiku-5-5` for Haiku 4.5.

  Fix a scheduled run past its `timeout` sometimes going on to its next model: the turn's own limit was the same, and could end it first.

  The README is shorter and starts from the catalog, and the docs import from `@anyrange/nest`.

  **Upgrade all processes sharing a SQLite store together.** Opening the store migrates it to schema version 4. Older versions cannot reopen it.

## 0.6.1

### Patch Changes

- 272f0f3: A rewritten README on the npm page, with an example for each feature.

## 0.6.0

### Minor Changes

- 614ff29: Schedules fire by cron expression on a time zone's clock, keep a history, retry and report. Existing schedules go on as they were.

  - `cron` with an IANA `timezone` joins `at` and `every`. A daily time stays at its hour across daylight-saving changes.
  - `context` picks the thread: `current`, `persistent` (one of the schedule's own) or `fresh`.
  - A schedule takes a dispatch's `model`, `options`, `models`, `instructions`, `workspace` and `ref`, and a `timeout` for each run.
  - `overlap` (`skip`, `queue`, `allow`) and `misfire` (`skip`, `once`, `catch-up`) say what happens to times that overlap or were missed. The defaults, `allow` and `once`, are what Nest did before.
  - `retry`, `suspendAfter`, `until`, `maxExecutions` and `notify` handle failures, ends and who is told.
  - New: `nest.schedules.read`, `update`, `pause`, `resume`, `trigger` and `history`, with the same over HTTP, in `nest schedule` and as MCP and agent tools. `enable` and `disable` stay.
  - An agent may make schedules that outlive its run when its host opts in: `toolkits: { schedules: { scope: "project", agents: ["upstream-sync"], maxSchedules: 10 } }`. Without it, agents schedule only on their own threads, as before.

  **Upgrade all processes sharing a SQLite store together.** Opening the store migrates it to schema version 3. Older versions cannot reopen it.

## 0.5.0

### Minor Changes

- 5bc9967: Steer a live run from any process sharing its store. The worker delivers the message to the current turn. If the turn declines or no turn is available, Nest queues one follow-up with the original run's models, access, permissions, toolkits, instructions, workspace and time limits. Previously, a client in a different process always queued a follow-up using the agent's current models.

  - Pass `idempotencyKey` to `run.steer(text, options)` or MCP's `steer_run`. HTTP accepts it in the body or as `Idempotency-Key`. The CLI accepts `--idempotency-key`. Retrying with the same key on the same run returns the original outcome.
  - Handle two new outcomes alongside `accepted` and `queued`. With `uncertain`, the turn may have received the message, so Nest does not resend it. With `cancelled`, cancellation or thread deletion prevented delivery. Check for `queued` before reading the follow-up run. Every outcome includes a `steer` ID.
  - Inspect delivery with `nest.steers.read(id)`, `nest.steers.list({ run, thread, project })`, `GET /steers/:id` or `GET /runs/:id/steers`. Thread events include `steer.requested`, `steer.delivering` and `steer.settled`.
  - Custom harnesses can return `uncertain`. ACP and Pi use it when the process exits before answering.

  **Upgrade all processes sharing a SQLite store together.** Opening the store migrates it to schema version 2. Older versions cannot reopen it.

### Patch Changes

- 5bc9967: Keep an acknowledged `wait_children` across worker loss. A resumable parent picks up the wait with its original deadline even if its turn was cut off before it could suspend.

## 0.4.0

### Minor Changes

- e34e5ad: A thread's context goes with it from one model or harness to another, whether a dispatch chose the model or failover did.

  - A harness that has a session on the thread goes on in it, and is told only what it missed: on Claude, then Codex, then Claude again, Claude's own session is resumed and hears what Codex did.
  - A model that takes over in the middle of a turn hears what the failed one had already said and done.
  - What is told now covers failed, cancelled and interrupted runs, names the model that did each turn, and says briefly which files changed and which commands ran. It fits a budget from the model's context window, instead of the last 20 turns cut to 4,000 characters, and says what was left out.
  - Quoted history cannot trigger a slash command, an `@file` or a `$skill` mention.
  - Each handoff is recorded as a `context.handoff` event of the run. After a worker stops, nothing is handed over twice or skipped.

  The wording of the history a session is told has changed: a test that matches it (`User: ...`, `You answered: ...`) needs updating.

- 1285c6e: Harnesses can change while Nest runs, and the worker can have a limit on how many runs go at once.

  - `nest.harnesses.set(name, definition)` adds or replaces a harness on a running Nest, `nest.harnesses.remove(name)` removes one, and `nest.harnesses.names()` lists them in order (in `nest/effect`, `names` is an Effect). A run in progress finishes on the harnesses it started with; one that was replaced or removed stops when the last run on it has ended. A thread that goes on under a replaced name gets a new session that is told the whole thread: the old harness's sessions are not resumed. The catalog asks a replaced harness again, and `planUsage` reads the new one.
  - A run that was queued, paused or left by another worker and names a harness that is gone skips that model, as an attempt of kind `unknown_harness`, and fails with `models_exhausted` when no other is left. Before, such a run failed as an `InvalidDispatch` even where its list had another model. A schedule whose harness is gone is tried again rather than disabled.
  - `maxConcurrentRuns` (on `createNest`, `layer` and `defineConfig`) is the most runs that work at the same time; the others stay `queued` and start in dispatch order. A run that is paused or waits for its children holds no place. Default: no limit.

- 575dfc4: An agent can let Claude Code launch its own subagents below `full` access, and a run shows what each one did.

  - `subagents: true` on an agent allows them. They are off unless asked for, as each is a model at work; at `full`, with nothing said, Claude Code launches them as before, and `subagents: false` takes them away.
  - A subagent has no more than its agent: the level's tools (no shell with `shell: false`), the same sandbox, and the agent's own tools. Agent definitions in the checkout or the user's home are not loaded, and a subagent launches none of its own.
  - Runs have a new `subagent.updated` event (its title, prompt, state and how it stopped), and a subagent's messages, reasoning and tool calls carry its ID as `agent`. One still running when its turn or run ends is stored as cancelled. The run's `usage` counts its tokens and cost.
  - A harness says in its capabilities, and so in the catalog, whether it has subagents Nest can allow (`subagents`): of the built-in ones, Claude Code. Codex's own are neither turned on or off nor reported.
  - Another model that takes over the thread is told of each subagent in one line, not its messages and tools.

## 0.3.0

### Minor Changes

- d328ec0: Nest becomes an engine: it works with nothing configured, keeps everything in one store, runs agents that start and wait for other agents, and says what each harness can do. Breaking throughout; what someone on 0.2.0 needs to know:

  **HTTP now needs a token**

  - Every HTTP route (Nest's own and `/mcp`) needs `Authorization: Bearer <token>`. `nest serve` takes `--token`, else `NEST_TOKEN`, else generates one and prints it on stderr with a `curl` that uses it: `[nest] token (generated; set NEST_TOKEN or --token to keep one): <token>`. `NEST_MCP_TOKEN` is still read, as the old name of `NEST_TOKEN`, with a warning; `/mcp` is always mounted now. `--no-auth` serves without a token on a loopback host only.
  - `nest.fetch` refuses every request (`401`, saying what to set) until `createNest({ http: { token } })` gives a token, or `token: false` for a host whose own server authenticates each request. `Http.routes` is now `Http.routes(options)`, with the same options, and `Mcp.handler` and `Mcp.routes` take them too.
  - A request with a browser `Origin` is refused (`403`) unless `allowedOrigins` names it; one whose `Host` is not a loopback name, the bound host or one of `allowedHosts` is refused (`403`): a host that mounts `nest.fetch` under its own name must list it. A body that is not `application/json` is refused (`415`).
  - A dispatch over HTTP or `/mcp` may lower an agent's access but not raise it (`400`, `InvalidDispatch` `access_raised`) unless `raiseAccess` (`--raise-access`).

  **Nothing to configure**

  - `createNest()` (and `layer()` in `nest/effect`) needs no options, and a project needs no `nest.config.ts`. Claude Code, Codex and Pi are built in as `claude`, `codex` and `pi`, and their code loads the first time one is used. `harnesses` now only adds a harness, replaces a built-in by its name, or turns one off (`codex: false`); delete a config that only listed the built-ins.
  - A dispatch needs no agent: `nest.dispatch({ message })` runs Nest's own agent, `default` (no instructions). Any dispatch may give `instructions` (after the agent's), `access` (a level, or `{ level, network, shell, enforce }`), `workspace`, `toolkits` and `tools`. `instructions` on an agent is optional.
  - A dispatch needs no model: it takes `model` (with `options: { effort }`) or `models`, else the agent's, else Nest's, else the default model of the first harness that is installed and signed in (yours, then `claude`, `codex`, `pi`). A harness Nest lacks, a model the catalog knows its harness lacks, or an effort the model does not take is refused at dispatch with what there is (`InvalidDispatch`: `unknown_harness`, `unknown_model`, `invalid_model_options`, `no_harness`).
  - `nest/core` and `nest/core/effect` are the core with no built-in harness.

  **The catalog**

  - Harnesses say what they are without a model turn (`discover`): installed and version, signed in, why they cannot run, their models with each one's efforts, their default model. `Harness.models` is replaced by `discover`, and `scripted({ models })` by `scripted({ discovery })`.
  - `nest.catalog({ refresh })`, `GET /catalog`, the MCP `list_harnesses` tool and `nest catalog [--json]` list every harness with that, its capabilities (`structuredOutput`, `nativeSkills`, `inProcessTools`, and what its sessions do: `resume`, `steer`, `attachments`, left out where only an open session can say), and the access it holds. docs/harnesses.md has the grid, checked against the built harnesses by a test.

  **Access**

  - `access` (`none`, `read`, `workspace`, `full`), `permissions` (`auto`, `ask`), `network`, `enforce` (`strict`, `best`) and the new `shell` say what a harness's own tools may do; each harness holds them with its own sandbox and tool list and says, per combination, whether it can. Claude Code's `read` now has its `Bash` in its sandbox; `shell: false` takes the shell away (Claude Code and Pi hold it, Codex cannot). Codex below `full` is refused under `strict` in a checkout with its own `.codex/config.toml`, which it would read after Nest's settings. An ACP agent that lacks the session mode the access needs, or will not take it, is refused under `strict` (`HarnessError` `access_not_held`). Claude Code below `full`, and at `full` with `shell: false`, gets no settings file (no hooks) and no MCP server but Nest's (`strictMcpConfig`). Nest runs no command for an agent: the `sandbox_*` tools, `docker()`, `local()`, `nest/sandbox`, `sandboxes` and `sandboxAccess` are removed.

  **Threads, the store and workers**

  - A thread is `thr_<random>` with its `agent`, a `project` (default `"default"`) and an optional `key`, unique per agent in a project. `dispatch` takes `thread` (an id), `key` or neither; the thread name is gone, and everything else names a thread by its id. `nest/github` has `key(issue)` and `parseKey`.
  - The store is the record: `memory()` (the default) or `sqlite(file)` from `nest/storage/sqlite`; a project's is `.nest/nest.db`. `nest/storage/files`, the JSONL logs and the lockfiles are removed. Read with `nest.events()`, `nest.readEvents()`, `nest.export()`, `nest.runs.events(id)` and `nest.runs.follow(id)`; `nest export` prints JSON lines. `nest/schemas` has `Run`, `Thread`, `Request`, `FeedEvent` and `Event` in place of `RunInfo`, `RunSummary`, `RunLogLine` and `RunEvent`.
  - One process at a time is the store's worker and runs runs; the others are clients and take over when its lease runs out (`role`, `lease`; `recover` is gone). Model cooldowns are in the store, so every worker skips a model that hit its limit.
  - A worker writes only under the leases it holds: one that lost a run's lease stops the run without writing, and one that lost (or cannot renew) the worker lease stops its runs and becomes a client. The store refuses events on a run that has ended. A worker outlives a failing store (its loop and feed try again); an outbox row whose work keeps failing is parked after ten tries, failing its run with why; a feed whose store closes fails with `StoreError` `closed`.
  - An `actor` on dispatches, cancels, answers and thread changes; a run's `origin`, `previousRun` and `input`. Run states add `queued`, `paused` and `waiting_children`.
  - `run.approvals` and `nest.approvals` are `run.requests` and `nest.requests`, with `req_` ids, answered from any process.
  - A worktree's mirror of a repository by URL keeps the remote's branches under `refs/remotes/origin/` and Nest's own `nest/<id>` branches apart, so fetching it for one thread no longer deletes another's branch and its commits; a mirror made by `clone --mirror` is moved over at its next fetch.
  - A run in a worktree reports, on its end event and so in its record and result on every surface, the commits it made (`sha`, `subject`), its branch, and whether it left changes uncommitted (`worktree`).
  - Workspaces replace sandboxes: `"current"` (the default), `{ path }`, `"worktree"` or `worktree({...})`, or `{ worktree: id }`, with a dispatch's `ref`. `nest.workspaces` and `nest workspace` replace `nest.sandboxes` and `nest sandbox`. A tool or check runs commands with `context.workspace.exec`.
  - A new session hears the thread's earlier turns and its own run's turns so far, after a failover, a takeover, or on a harness that cannot resume.

  **Agents that run agents, schedules, toolkits**

  - Toolkits: named tool sets on an agent or a dispatch (`toolkits: { orchestration, schedules, [name] }`), each tool with an audience, an effect and an `enabled` rule. A host defines its own with `defineToolkit`; its `release` runs after every end of a run, in the worker.
  - `orchestration`: an agent starts threads of the agents it names, messages and reads its subtree, cancels it, and waits for children with `wait_children` (its run suspends, holding nothing, and resumes with their outcomes), or has `notify` children start a run on its thread.
  - Schedules: `nest.schedules`, the `schedules` toolkit, `nest schedule` and the HTTP routes.
  - A run another run caused (a child, a run an agent's schedule fires, a notify's delivery) never has more access, fewer approvals or more toolkits than its cause, is in its cause's tree and counts against its `maxRuns`. An agent's schedule fires at most every `minEverySeconds` (default 60). Cancelling a run cancels everything it caused and disables the schedules it or they made.

  **Idle timeout**

  - A turn whose harness says nothing for `idleTimeout` (default 10 minutes; on `createNest`/`layer`, an agent or a dispatch; `0` never) fails its attempt with the new `HarnessError` kind `idle`, and the next model is tried. Waiting for an approval or inside one of Nest's tools does not count.

  **Harness contract**

  - A harness declares `capabilities` (`structuredOutput`, `nativeSkills`, `inProcessTools`, and optionally what its sessions do before one opens) and each session its own (`resume`, `steer`, `attachments`); `skills` is `nativeSkills`, `SessionOptions.tools` is a tool set with `mountMcp`, and `session.prompt` takes `{ text, attachments }`. `scripted()` calls tools in-process.

  **Surfaces**

  - HTTP: `POST /agents/:agent/dispatch` and `/runs` (the thread in the body), `POST /dispatch` and `POST /runs` for Nest's own agent, `GET /catalog`, schedules (`GET`, `POST`, `DELETE /schedules/:id`, `/enable`, `/disable`), `POST /runs/:id/steer`, `/cancel`, `POST /requests/:id`, and `GET /events` as server-sent events.
  - One access shape everywhere: `access` is a level or `{ level, network, shell, enforce }`, with `permissions`, on a dispatch, HTTP, MCP (`start_thread`'s `shell` moves into `access`) and schedules; the CLI has `--access`, `--no-network`, `--no-shell`, `--enforce` and `--permissions`.
  - MCP: `start_thread` takes no `agent` for Nest's own, a `model` and `effort`, `instructions` and `access`; `list_harnesses`, `steer_run`, `list_events` and the schedule tools are new; `Mcp.tools` is removed (`nest.tools({ actor, project })` is the client tool set; a client limited to a project reaches only that project's threads, runs, requests and schedules).
  - CLI: `nest run [agent] <message>` (Nest's own agent without one) with `--agent`, `--model`, `--effort`, `--instructions`, `--access`, `--no-shell`, `--key`, `--project`, `--workspace`, `--attach`; `nest catalog`, `nest steer`, `nest export`, `nest workspace`, `nest schedule`.

## 0.2.0

### Minor Changes

- 16e3866: `codex()` tells its plan's usage: `nest.planUsage` asks the machine's `codex app-server` for its rate limits, without a model turn.
- 16e3866: `effect` and `@effect/platform-node` are peer dependencies (`^4.2.1`), so an app and Nest always share one copy of Effect: install them beside Nest (`pnpm add nest@npm:@anyrange/nest effect @effect/platform-node`).
- 16e3866: A harness lists the models it can run with `models`, without a model turn: ACP harnesses from the model option a new session offers, Pi from `get_available_models`.
- 16e3866: `dispatch(agent, { idempotencyKey, idempotency: "once" })` returns the key's run whatever it ended in, failed, cancelled or interrupted included, so a message is answered at most once even when a process retries it after a failure. The default, `"retry"`, keeps giving the key back when its run fails, is cancelled or is interrupted.
- 16e3866: `nest/schemas` exports the Effect Schemas a client decodes Nest's answers with (`RunInfo`, `RunState`, `RunSummary`, `RunLogLine`, `RunEvent`, `LiveEvent`, `ThreadSummary`, `ThreadDetail`, `PlanUsage`, `UsageWindow`, `Money`, `UsageTotals`, ...) and imports nothing but `effect`, so a browser bundle can use them; a test and the build check it. The process-liveness helpers `HOST`, `isAlive`, `register` and `isOwnerAlive` left `RunLog` for an internal module, so that it loads without Node.
- 16e3866: `nest.planUsage(harness)` reads the usage of the plan a harness is signed in with, without a model turn: each window (`five_hour`, `seven_day`, a model's own `seven_day_<model>` with its `label`) with `usedPercent` and `resetsAt`, and extra usage or spend. `claude()` asks the machine's `claude` with Claude Code's `get_usage` control request, with no tools or settings file and no prompt; other harnesses answer `available: false` with a reason (`unsupported`, `no_plan`, `failed`). `scripted(script, { planUsage })` in `nest/testing` answers a fixed one.
- 16e3866: `access: "read"` now refuses a read or search prompt that names a path outside the session's working directory, its sandbox's workspace and the agent's skill folders (`..`, `~` and symbolic links resolved). Prompts that name no path are allowed as before.
- 16e3866: A cancelled run fails `run.await` with `RunCancelled { run, by, supersededBy }`, and a run whose process stopped with `RunInterrupted { run }`, in `nest/effect`: no longer a `HarnessError` with `kind: "cancelled"` and `harness: "Nest"`, which a harness's own cancellation also is. `RunError` has both; `Http.respond` answers them `409` and `503`. The plain API's `Settled` is unchanged, except that a harness that cancels a turn on its own now settles `failed` (`reason: "harness"`), as its log says.
- 16e3866: ACP harnesses tell what a session runs on in its first turn's `session.updated`, whether asked for or the agent's default: the model and effort values with the names the agent shows for them (`modelName`, `effortName`, such as `Opus 5.5` and `Medium`), and again when the agent changes them. `run.status().settings` has the last of them.
- 16e3866: `run.settled` in a thread's log keeps a summary of the run (`attempts`, `model`, `settings`, `usage`), and `nest.runs.list({ agent, thread, since })` lists runs newest first from those summaries (`RunSummary`), reading only the logs of runs that have not ended, or that an older Nest settled.
- 16e3866: `nest.runs` reads runs without taking any up: `runs.read(id)` is a run's status from one read of its log (a run whose process died reads `interrupted` and is left alone, where `nest.run(id)` resumes it), `runs.lines(id, { after, limit })` reads its whole log or a page of it, and `runs.follow(id, { after })` streams its log as it is written, from a `seq` a reconnecting client gives, until the run ends: pushed as written for a run of this process, read every 250 ms for one of another. `GET /runs/:id` and the MCP `read_run` tool no longer resume a run, and a run read back by `nest.run(id)` streams its `events()` the same way.
- 16e3866: A tool's context has the thread's sandbox while the run has one: `context.sandbox` (`workspace`, `exec`) for `defineTool`, `ToolContext.sandbox` in `nest/effect`. Trusted tools can run narrow commands (`git diff`, `git show`) in the worktree for a read-only agent.
- 16e3866: `worktree({ repository, auth })`: a credential for a private repository by an `http(s)` URL, asked for before each clone or fetch of its mirror (an async function, or an Effect in `nest/effect`) and given to git only in that command's environment. A failed `auth` fails the run with a `SandboxError` whose reason is `auth`.
- 16e3866: A worktree's mirror may take longer to clone: `worktree({ mirrorTimeout })` sets how long one clone or fetch of a repository's mirror may take, 30 minutes by default (it was 2). A clone that fails or times out leaves no mirror behind.

### Patch Changes

- 16e3866: `claude()`: a session with `access: "read"` is opened without Claude Code's command tools (`Bash`, `PowerShell`, `Monitor`, `TaskStop`, the worktree tools) and reads no Claude settings file, so Claude Code can no longer run a command it judges read-only, or one a settings `allow` rule names, without Nest being asked. Write access is unchanged.

## 0.1.1

### Patch Changes

- 6bb14ed: Split the implementation into private workspace packages and bundle them into the published `dist/` with `vp pack`. The public entries are unchanged.

## 0.1.0

### Minor Changes

- bc8a62c: The first release: agents on Claude, Codex, any ACP agent and Pi behind one `dispatch`, with typed
  results, model failover, threads kept in an append-only run log, sandboxes, a GitHub channel, an
  MCP server and the `nest` command line.
