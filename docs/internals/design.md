# Architecture

Nest's internals: the entries, the packages and modules, the store, and the process model.

## The words

A **model** is what a run runs on, as a selection: `{ provider, model, options? }`. A **thread** is a
conversation and a **run** is one message on it, with everything about how it is worked on recorded on
it. Nothing has to be defined first, and nothing else owns a thread. Around these:

- a **provider** is a configured way to run models, under a name (`claude`, `claude-work`); a
  **harness** is what implements one (`Harness.ts`), and what this page is mostly about;
- a **preset** is run options kept under a name, as values of the host's code; a **job** is a run whose
  work is the host's code;
- an **agent** is the model at work inside a run.

## Layering and entries

Nest is implemented once in Effect 4 and exposed in two shapes:

- **the plain API** (`core/src/index.ts`): Promises, `AsyncIterable`, `AbortSignal`, Standard
  Schema, `NestError`, made in `core/src/adapter.ts` as a `ManagedRuntime` over `Nest.layer`;
- **the Effect API** (`core/src/effect.ts`): the services, layers, streams and tagged errors.

Each shape has two entries. `@anyrange/nest` and `@anyrange/nest/effect` (`nest/src/index.ts`, `nest/src/effect.ts`)
are the whole thing: they add the built-in harnesses (`nest/src/Builtins.ts`) to `createNest` and
`layer`. `@anyrange/nest/core` and `@anyrange/nest/core/effect` are the core alone, for a host that names every
harness itself.

`core/src/adapter.ts`, `core/src/connect.ts` (the plain API of a Nest on another machine) and
`nest/src/bin.ts` are the only modules that run Effects, with one exception: `Tool.plainWorkspace` runs a workspace's own `exec` (a closed Effect that needs no
service) for an async tool or check. Presets, tools, harnesses and storages made from either shape
are the same values.

### Everything there, nothing loaded

`createNest()` works with no options: Nest has its providers and a way to pick a model, and every option
overrides one of them.

- **Built-in providers.** `Builtins.ts` gives `claude`, `codex`, `antigravity` and `pi` as harness definitions
  whose build first does a dynamic `import()` of their package. The core takes them as any other
  definitions (`Harnesses.ts`): each is built once, the first time a run, a dispatch's access
  check or the catalog needs it, in Nest's scope, and shared. So importing `@anyrange/nest` loads no
  harness package, and a Nest that runs on Claude Code never loads Pi's. A not-installed harness
  costs a `PATH` lookup when the catalog asks. The option `providers` adds definitions, replaces one by
  its name, or turns one off (`false`); `nest.harnesses` does the same while Nest runs.
- **A run with no preset.** `Presets.modelsFor` and the rest work on a preset's spec, so a dispatch
  that names none has the bare one (`access: "read"`, no instructions), with its own options over it. A
  preset without a name is written into the dispatch's options and leaves no other trace.
- **Models from the catalog.** A run's models are its dispatch's, else those of the thread's last run
  where it goes on as that one did, else its preset's, else Nest's, else the saved default, else the
  first available provider's default model, in Nest's order (`Presets.modelsFor`). Named models are
  checked against the catalog where it lists the provider's models, and passed through where it does not.

`test/entry.test.ts` checks what each entry loads, in a fresh process: `@anyrange/nest` and `@anyrange/nest/effect`
load modules of `packages/core` and `Builtins.ts`, and no harness package, `node:sqlite`,
`JsonLines` or project loader; `createNest()` then `close()` loads none either; `@anyrange/nest/core` and
`@anyrange/nest/core/effect` load the core alone. Optional pieces are on
subpaths of their own, in the table below.

### Packages

The code is in private workspace packages, after t3code's `provider-*` layout. One package,
`@anyrange/nest`, is published, with the others bundled into it.

| Package                   | Public subpath                                                                                                                                                                    | Depends on  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `packages/core`           | `@anyrange/nest/core`, `@anyrange/nest/core/effect`, `@anyrange/nest/storage/*`, `@anyrange/nest/schemas`, `@anyrange/nest/remote`                                                | (none)      |
| `packages/provider-acp`   | `@anyrange/nest/acp`                                                                                                                                                              | `core`      |
| `packages/provider-pi`    | `@anyrange/nest/pi`                                                                                                                                                               | `core`      |
| `packages/channel-github` | `@anyrange/nest/github`                                                                                                                                                           | `core`      |
| `packages/observability`  | `@anyrange/nest/observability`, `@anyrange/nest/observability/remote`                                                                                                             | `core`      |
| `packages/remote`         | `@anyrange/nest/remote/ssh`                                                                                                                                                       | `core`      |
| `packages/nest`           | `@anyrange/nest`, `@anyrange/nest/effect` (with the built-ins), `@anyrange/nest/mcp`, `@anyrange/nest/project`, `@anyrange/nest/testing`, the CLI, and the re-exports of the rest | all of them |

A package imports only what its `package.json` lists, so the direction of the table is held by
the package manager.

### The core's modules

| Module                                                          | What it is                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `Nest.ts`                                                       | The `Nest` service and its layer: options, the role, and each method as a call into the modules below                                        |
| `Runtime.ts`                                                    | What the modules share: the store, the harnesses, the presets, the live feed, this process's sessions                                        |
| `Commands.ts`                                                   | What any process may write, each one transaction: dispatch, cancel, interrupt, answer, steer, thread and workspace changes                   |
| `Queries.ts`                                                    | What any process may read: runs, threads, transcripts, timelines, the event feed, export                                                     |
| `Threads.ts`                                                    | A thread's operations over its session and files: fork, compact, rollback, diffs, and removal with its checkpoints                           |
| `Timeline.ts`                                                   | A thread as a chat shows it, folded from its events (`buildTimeline`, `applyEvent`). Pure, and no Node                                       |
| `Attachments.ts`                                                | The bytes messages carry, by id: in memory, or in a directory. No Node until a directory is used                                             |
| `Checkpoints.ts`                                                | A working tree's files as a commit under `refs/nest/checkpoints/<id>`: capture, restore, diff                                                |
| `Snapshots.ts`                                                  | The schemas of a diff and a checkpoint, with nothing of Node, for a client                                                                   |
| `Steers.ts`                                                     | A steer as a stored operation: asking for one, the worker's delivery, and each way it settles                                                |
| `TimeLimits.ts`                                                 | How long a run may work: the rows of its `timeout` and `wrapUp`, and what one that comes due is to do                                        |
| `Worker.ts`                                                     | The worker: its lease, taking queued runs, the outbox, recovery                                                                              |
| `Attempt.ts`                                                    | Running one run: its workspace, models in order, sessions, turns, results, failover and pauses                                               |
| `Presets.ts`                                                    | A run's options resolved over its preset's and Nest's: models, access, tools, workspace                                                      |
| `Handoff.ts`                                                    | The session a run goes on in, and what it is told of the thread it missed                                                                    |
| `History.ts`                                                    | A turn's input as text, and a thread's title                                                                                                 |
| `Policy.ts`                                                     | The access policy that answers permission requests in `auto` mode                                                                            |
| `Errors.ts`, `errorText.ts`                                     | The tagged errors; an error's message with its causes, never for an HTTP body                                                                |
| `Cleanup.ts`                                                    | Which worktrees no one needs, and the removal of their directories                                                                           |
| `Workspace.ts`                                                  | Workspaces: choices, worktrees and their mirrors, `exec` on the host, `diff`                                                                 |
| `Store.ts`, `Events.ts`, `Projection.ts`                        | The store's contract, the events, and the fold from events to threads, runs, requests and steers                                             |
| `StorageAdapter.ts`, `Tables.ts`                                | What a database must do to hold a store, and the tables it is given, as data                                                                 |
| `Rows.ts`, `Records.ts`, `Migrations.ts`                        | The rows of those tables, typed; their schemas; what they need when a Nest changes what they hold                                            |
| `storage/memory.ts`, `storage/sqlite.ts`, `storage/postgres.ts` | The three adapters                                                                                                                           |
| `storage/modelFirst.ts`                                         | The migration of a store from before models, presets and jobs were said as they are now                                                      |
| `storage/sql.ts`                                                | The statements an adapter over SQL runs                                                                                                      |
| `Storage.ts`                                                    | `defineStorage`, and what is refused as a storage                                                                                            |
| `Auth.ts`, `SignIns.ts`                                         | The sign-in contract (`Harness.auth`) and its schemas; the sign-ins under way, one for each harness                                          |
| `Harness.ts`, `Harnesses.ts`                                    | The harness contract; Nest's harnesses by name, each built on first use, changed live                                                        |
| `plainHarness.ts`                                               | `defineHarness`: the harness contract with Promises, for a host                                                                              |
| `JsonLines.ts`, `childEnv.ts`                                   | A child process that speaks JSON lines, for the harnesses; the environment a child gets, less Nest's own credentials                         |
| `Catalog.ts`, `Models.ts`, `Failover.ts`, `Access.ts`           | Discovery and the catalog; model lists; failover with its cooldowns in the store; what each harness holds                                    |
| `Providers.ts`, `ProviderRecord.ts`                             | The providers a person set up: kept in the store, made real in each process over those the host gave; their schemas                          |
| `ProvidersPage.ts`                                              | What a settings page of providers shows, whole, and the changes it makes, as data: pure, for a client too                                    |
| `Installs.ts`                                                   | Installing and updating the programs of providers, one at a time, and adding agents of a registry; the host gives how                        |
| `Lineups.ts`, `Settings.ts`                                     | The lists of models saved by a name, and favourites; what people set, read from the store through a schema                                   |
| `Tracing.ts`, `Redact.ts`                                       | A run as spans, and the trace a tree of runs is; what looks like a credential, taken out                                                     |
| `Metrics.ts`                                                    | What Nest counts, and its names: turns, tools, tokens, cost, runs, waits, failovers                                                          |
| `Observability.ts`                                              | Where telemetry goes: a store's sink, routes and toolkit, or an exporter's sink. The value of the option, and nothing that keeps or sends it |
| `Cooldowns.ts`, `Limits.ts`                                     | What is passed over after a usage limit, and ending it; every plan's usage, kept a minute                                                    |
| `UsageReport.ts`, `Usage.ts`                                    | What the runs used, summed (pure, and no Node); reading it from the store, and the prices of models                                          |
| `Changes.ts`                                                    | Which of the things a settings page shows changed                                                                                            |
| `Preset.ts`, `Tool.ts`, `ToolHost.ts`, `Skills.ts`              | Presets and run options, tools, serving tools to a session, skills                                                                           |
| `Schemas.ts`                                                    | What Nest needs of a schema, Effect's or a Standard Schema: its JSON Schema, decoding, encoding                                              |
| `Toolkit.ts`, `Toolkits.ts`                                     | The toolkit contract and the caller's scope; the built-in `delegation` and `schedules` toolkits, and their client tools                      |
| `Delegation.ts`                                                 | What an agent inside a run may reach and start, its tree's limits, suspending a run that waits, telling a thread                             |
| `Elsewhere.ts`                                                  | Child runs on other machines: the job that stands for one here                                                                               |
| `Job.ts`                                                        | What a job is: a run whose work is the host's code, its context and its steps                                                                |
| `Jobs.ts`                                                       | Runs jobs in the worker: replays the finished steps, writes each new one, suspends a run whose steps all wait                                |
| `Schedules.ts`                                                  | Schedules: making, changing, pausing, resuming, triggering and reading them                                                                  |
| `Recurrence.ts`                                                 | When one fires: intervals, cron on a zone's clock, and what missed times come to. Pure                                                       |
| `Firing.ts`                                                     | The worker's part: firing a due one, starting what waited, telling its `notify` thread                                                       |
| `Executions.ts`                                                 | What follows a scheduled run's end: its execution, a retry, the failures counted, a schedule's stop                                          |
| `Follows.ts`                                                    | When runs, threads and signals a follow waits for have come: the rules, run in the transactions that make it so                              |
| `Following.ts`                                                  | Follows and signals as any process asks for them, and the worker's part: telling a follow's thread                                           |
| `Budget.ts`                                                     | Whether a tree of runs has used what it may, or has `maxRuns` of them: asked before a run joins it, and before each turn                     |
| `Http.ts`                                                       | The HTTP routes and their helpers                                                                                                            |
| `Remote.ts`, `connect.ts`                                       | The client of those routes: a Nest on another machine, in Effect and in Promises                                                             |
| `Environment.ts`, `Tokens.ts`                                   | Which Nest a store is, and the routes' version; the tokens of clients, kept as hashes                                                        |
| `Machine.ts`, `Machines.ts`                                     | What is told of another machine, and what a token may do (schemas, no Node); keeping machines and passing requests on                        |
| `plain.ts`                                                      | What the two plain APIs share: `NestError`, and an Effect as a Promise. No Node                                                              |

## The store

The `Store` service is the record of everything: there is no other state on disk.

- **Events** are the truth. Each is on a stream (a thread's or a run's) with its `seq` there, and
  a `gseq`, the order of the whole store. Readers page by `gseq` and follow new ones with no gap;
  a feed whose store closes under it fails with a `StoreError` (`closed`).
  The harness's own events are stored as given; Nest's are decoded with `Events.Event`.
- **Projections** (threads, runs, requests, steers) are folded from the events (`Projection.ts`, one fold
  for both stores) in the transaction that appends them, and can be rebuilt from them.
- A harness's subagents and workflows end with their turn. The store writes the end of each one still running
  before the event that ends its turn or its run, so it holds whichever code ended it: the
  worker, a cancel from another process, or the next worker after one that died.
- **Operational state** is written in the same transaction as the events that cause it and is not
  rebuilt: the worker's lease and each run's, the outbox (a cancel for the worker, a paused run's
  resume at its reset), cooldowns, workspace records, idempotency and key lookups. What people set (`settings`: the
  providers, the saved lists of models, favourites, prices) is kept beside it by key, with no event. So are
  the environment's id, which says whose store it is, and the hashes of the clients' tokens.
- Deltas (`message.delta`, `reasoning.delta`, `tool.output.delta`, `tool.updated`) are never stored. The worker's
  process publishes them on its live feed; `nest.events()` merges them into the stored feed, after
  the stored event they followed. It also keeps, in memory, those of each item the store has not
  completed (joined, with the turn's last usage), until the item's own event is stored or the
  turn ends: a timeline read in that process during a turn folds them in. Each delta has its
  `offset` in its item's text, so the fold takes one it has already once.

There is one store (`Store.ts`), over any adapter (`StorageAdapter.ts`): an adapter makes the tables of
`Tables.ts`, finds rows by simple conditions and writes them in a transaction, and has no rule of
Nest's. Numbers a database could give (`gseq`, a signal's, the order rows were made in) are Nest's, from
the head and the `counters` table, as each database counts its own way. Rows change with a Nest in one
list (`Migrations.ts`), for every database. An adapter that answers at once costs no turn of the event
loop, and one that answers with promises is waited for, one call at a time.

`memory()` keeps it in the process. `sqlite(file)` keeps it in a SQLite file on `node:sqlite`: WAL,
`BEGIN IMMEDIATE` for every write (retried on the event loop while another process holds the
lock). Its files had a schema version with migrations of their own up to version 9, which gave them
the tables every adapter has. Version 8 (`storage/modelFirst.ts`) rewrote the
events with the projections, since both are read: an agent's name became the run's `preset` or `job`, a
`harness/model` text a selection, and a thread's key its project's (where two agents had
one key, the thread used last keeps it and the other's becomes `<agent>:<key>`). A reader in another process sees a commit through
`PRAGMA data_version`, polled every 200 ms, once for all the feeds that wait. `nest export` writes a thread's or a
run's events as JSON lines, to read and grep.

`postgres(url)` keeps it in a Postgres database. A write transaction takes an advisory lock (of the schema
and prefix) before it reads, so `gseq` has no gaps and a reader never sees a later event before an
earlier one. The lock is the transaction's, so it goes with its connection. Leases are compared by the
database's clock. A commit is told with `NOTIFY`, and polled for in case it was not heard. A `COMMIT` that
answers `ROLLBACK`, as Postgres does after a failed statement, is a failure.

## A Nest on another machine

`Remote.ts` is a client of the HTTP routes with the calls of the `Nest` service. The unit that is
elsewhere is a whole Nest (its store, worker, providers, sign-ins and worktrees), not a process a
local Nest drives: a run goes on with no client, and no two stores hold one thread.
`Remote.ts` and `plain.ts` load nothing of Node, which `scripts/check-dist.ts` checks.

- **The routes are the protocol.** They hold the access policy already, so a client's calls are held
  to it like any other's, and there is one surface to keep. `PROTOCOL` (`Environment.ts`) goes up
  when an older client can no longer read them.
- **An environment is a store.** Its id is made the first time it is asked for and kept in the
  store, so it outlives the process and its address. A client that names one asks who answers
  before it sends its token, and at each reconnection.
- **Only reads are repeated.** A feed goes on from its last `gseq`; a store whose head is before that
  was replaced (`history_lost`). A call that changes something is sent once. The callers of one
  remote share what they learn: an answer to any ends the others' pauses.
- **Tokens are looked up at each request**, and every two seconds under an open feed, so a
  revocation needs no word between the processes on one store.
- **One Nest passes requests on for others** (`Machines.ts`, `machineRoutes` in `Http.ts`). It is a
  relay of the same routes and not a second protocol: `connectNest` through it is `connectNest` with
  another base, and no event of a machine is copied into the main store. Each request has the main
  Nest's token for the machine, and `nest-caller`, which says whose it is and what they may do. That
  header can only narrow what the token beside it allows, so there is nothing to gain by forging it. A
  request that has it is not passed on again: no loops, and one Nest to ask who may do what.
- **A machine's failures are its own.** Its `401` and `421` are of the main Nest's credential, so a
  client is told `424`, and `502` with `MachineError` where the machine is silent: neither is to be
  taken for the main Nest's answer.
- **The way to a machine is opened when needed**, once for all who ask, and held by each process.
  It is let go when its kind says it closed or a request on it failed and the machine does not say who
  it is; a machine that fails is tried again after half a second, doubling to thirty.

### A server put there over SSH

`packages/remote` is the kind `ssh`. It runs the system's `ssh` and holds no protocol of its own.

- **One script does it all there**, sent on stdin to `sh`: `machine-find-node.sh` finds a Node or gets
  one, and runs `machine-up.js` on it, which has nothing but Node to work with. Under one lock it
  puts the version in place, starts the server and waits until it answers; it says so in lines
  marked `@nest `, as a login shell may print others.
- **The server's state is on that machine** (`state.json`, `token`), so any main Nest that has the
  account finds the one that runs, and none keeps its token. A server is known by answering with
  that token, not by its port or process number alone.
- **A version is a directory that appears whole**: unpacked or installed under another name, then
  renamed. The version of files is a hash of them, so an app cannot forget to raise it.
- **The tunnel is `ssh -N -L`**, on a connection of its own. When it ends the way is closed, and the
  next request runs the script again: there is one path for the first time, a lost network and a
  machine that was restarted.

## Process model

One process at a time is a store's worker. It holds the store's worker lease and renews it; it is
the only one that opens harness sessions, runs runs and works the outbox. It takes a thread's
queued runs one at a time, in order, and holds a lease on each run it runs.

Every other process is a client. A dispatch, a cancel, an answer or a change to a thread is a
transaction any process may write (`Commands.ts`), and the worker reacts to it as it sees it
in the store's feed:

- a dispatch is a `queued` run, which the worker takes;
- a cancel of a run no worker holds (queued, paused, or its worker's lease ran out) settles in the
  cancel's own transaction, which removes a dead worker's lease row too; otherwise it is an outbox row the worker acts on;
- an answer resolves the request in the store, and the worker gives it to the waiting turn;
- a steer is recorded as `pending`, and the worker hands it to the turn in progress: only its
  process has the session. Where no turn takes it, its message is the thread's next run.

`role: "auto"` (the default) makes a process the worker when no other is, and a client otherwise,
which takes over when the worker's lease runs out. Taking over is recovering: the new worker takes
the runs whose lease ran out. A run whose turn had started since it last started or resumed gets
its `onInterrupted` (`resume`, or `report` as `interrupted`); one whose worker stopped
before its turn began did nothing yet, and is resumed whatever that says. A paused run holds
no fiber: its resume is an outbox row with a `runAt`, worked by whichever process is the worker
when it comes due.

A worker writes only under the leases it holds, checked in the transaction that writes:

- every write for a run (its events, how it ended, a wait, a child it starts) checks that the
  run's lease is this worker's; one that finds it another's stops the run's fiber and its
  session, and writes nothing more for it;
- the worker's own work (taking runs, the outbox, schedules, recovery, a notify's delivery)
  checks the worker lease; a worker that finds it another's stops all its runs and becomes a
  client;
- the lease is renewed on a fiber of its own, every third of the lease and at least every 5 s,
  whatever the loop is doing; a worker that cannot renew before its lease runs out (the store keeps failing) stops
  its runs and becomes a client rather than go on unsure;
- a write that must not be dropped (how a run ended, an attempt's start, its turns' events) is
  tried again while the store fails (`busy`), 10 ms doubling to a second, until it is written
  or the lease is gone.

The store refuses any event on a run's stream once the run has ended, so a late write cannot
change a settled run either. The worker's loop and its feed outlive a failing store: a pass that
failed is tried again, 50 ms doubling to the renewal interval; the feed starts again after the
last event it saw. Only a store that is closed, or not one this Nest reads, stops the worker, and
then it says so and gives up the role. An outbox row whose work fails is tried again, 1 s doubling
to a minute; after ten tries it is parked (kept, never due again, with its error) and the run it
was for, if one has not ended, fails with why. A row of a kind the worker does not do is left
alone. A schedule whose firing fails for a reason that may pass (the store, a harness not signed
in, a model not listed now) is tried again the same way, without end; one that can never fire
(its preset or thread is gone) is disabled. A worker that closes stops its runs first, then their
sessions, then its harnesses' processes, and gives back its run leases, the outbox rows it was
doing and its own lease, so the next worker takes over at once.

A run that waits for its children (`waiting_children`) holds no fiber, no session and no lease
either. The transaction that settles a child adds the outbox row that resumes the run waiting on
it, when its wait is met; a wait's timeout is a row with a `runAt`. A child its parent
does not wait for (`async`) adds a row the worker delivers to the parent's thread once that is free. A
question a child asks wakes the parent by the same rows as its end. Cancelling a run
cancels its unfinished descendants in the same transaction. Due schedules are fired by the worker
on each pass, each in the transaction that moves the schedule on and writes its execution; then the
executions that wait, for another to end or for a retry's time, get their run the same way. The
transaction that ends a scheduled run ends its execution, or leaves it `retrying`; a scheduled run
with a `timeout` has a row due at its end, added as the run starts. Every run's end adds a
`run.release` row, so its toolkits' `release` runs in whichever process is the worker, however
the run ended. The outbox kinds are `run.cancel`, `run.interrupt`, `run.resume`, `run.wake`,
`run.release`, `child.notify`, `thread.compact`, `thread.rollback`, `schedule.timeout`,
`schedule.notify`, `follow.tell`, `follow.expire` and `machine.cancel`.

A follow is operational state, as a schedule is: what it waits for is looked at in the transaction
that ends a run or records a signal, so it is met once, with no window in between. A thread it follows
is over when no open run, and no word still to be told, leads up to it. A signal is no event, since it
is of no thread: it has a number of its own, by which a job that waits takes each once.

A job (`Jobs.ts`) is a preset whose spec has code (`Spec.job`), so a dispatch, a schedule, a cancel and
a parent's wait know nothing of it; the worker gives its run to `Jobs` where it gives another's to
`Attempt`. Its steps are events on the run's own stream, and there is no other record of where it is:
each time the run is taken, the code runs from its top over the steps the stream has. A step is written
as it begins and as it ends, under the run's lease, and what a step starts (a child's dispatch, a
request) is written in the transaction that begins it, so it is started once wherever the process stops.
When no step is at work and some wait, one transaction looks at each wait again and either ends those
that are met or writes `run.waiting` (`mode: "any"`, the children, the requests and the first time),
with the wait's rows, and gives the lease up. A child's end and the time take the run up by the rows a
parent's wait has (`run.resume`, `run.wake`); an answer adds a `run.resume` row in its own transaction.
Replaying was chosen over a graph of steps declared beforehand, which has to grow its own words for
branches, loops and failures, and over keeping the code's state, which JavaScript cannot give.

The worker runs at most `maxConcurrentRuns` at once (no limit by default), counted as the fibers it
runs: a paused or waiting run has none. Each pass first works the outbox, whose `run.resume` and
`run.wake` rows take runs up again, then the queued runs in dispatch order. While there is no place
those rows are not claimed and stay due, so a run that goes on gets the next place before a queued
one; the end of any run wakes the next pass. Once a pass turned a run away for want of a place it
starts no other, or a later run could get a place that freed up meanwhile. A group of `concurrency` has
the same rule for its own runs. Its rows cannot be left unclaimed, as a row does not say which group its
run is of: they are given back, still due, at the end of the pass, and do not wake the next.

A run's `timeout` and `wrapUp` are outbox rows too (`TimeLimits.ts`), written as it first starts. One
that comes due reads the run's pauses from its events, and is put off by them.

## Live harnesses

A process's harnesses are a registry (`Harnesses.ts`) that `nest.harnesses` changes. A name leads to
a slot: one definition, built once on first use in a scope of the slot's own, with a count of who
holds it. Everything that uses a harness holds its slot for a scope: a run from its start to its end
(every harness of its model list, so the access it checked is of the harness it opens), a session
until it closes, a dispatch's access check, a catalog question, a plan-usage reading. `set` and
`remove` swap the name's slot at once and retire the old one, whose scope closes with its last
holder. A thread's idle session is no use of its harness: a change closes it, and the end of a run
closes the session it leaves on a retired slot. A run reuses a thread's session only on the same
slot, and resumes an earlier one only where the slot may own it (`Slot.owns`): one that took over a
name in this process resumes the sessions it opened itself, and is handed the thread for any other. The catalog keeps its answers by slot, so they go with it.

A sign-in (`SignIns.ts`) holds its slot as a run does, and is stopped when the slot is retired. Once
it may have changed anything (`Flow.changing`), its end renews the slot (`Harnesses.renew`): the same
definition, built anew. An adapter may keep in memory the sign-in it started with (Codex's does), so
the next run needs a new process, and the catalog a new answer. A renewed slot shares the sessions
of the one before, as it is the same harness.

## Toolkits

Nest's own tools for agents and clients are toolkits (`Toolkit.ts`): named tool sets, each tool
with an audience, an effect and an `enabled` rule, served against a `CallerScope`, and a schema of
the options a run switches it on with, decoded where they are used (`kitOf`). A run's
toolkits are mounted with its own tools when its session opens, and each call reads the scope
again from the store (the session outlives the run). `@anyrange/nest/mcp` serves the client tools of every
toolkit, which is all it does. See [toolkits.md](../guide/toolkits.md) and
[delegation.md](../guide/delegation.md).

### A child on another machine

`Elsewhere.ts` makes it a child run of this Nest, of a job named `<preset>@<machine>` (`default@<machine>` for none), so that waiting,
notifying, cancelling and restarts are what they are for any child, and nothing of the store or the
worker knows of machines but one outbox row.

- **The job dispatches there under its own ids**: its thread's as the `key`, its run's as the
  `idempotencyKey`, `once`. A dispatch whose answer was lost, or a process that died, finds the same
  run. No id of the machine's is needed to find it again.
- **It is made when it is asked for by name**, from the runs the store holds, and is listed nowhere.
  `Presets.resolve` refuses such a name from outside: only `Delegation` starts one, after it read the
  parent's options.
- **Its access is checked where it runs.** The parent's ceiling goes along as `ceiling`; the run there has
  to say it recorded one, as an older Nest passes over a field it does not know.
- **A cancel is an outbox row** (`machine.cancel`), written with the run's end, so one asked for while
  the machine is away is not lost.

## Tool hosting and isolation

- **Tool sets**: a session's tools are given to its harness as a tool set. A harness whose agent
  runs out of process mounts them (`mountMcp`) on a localhost HTTP server with a per-session bearer
  token (in the `Authorization` header, never in a URL or an argument); an in-process one
  (`inProcessTools`) calls them directly. The same `ToolHost` serves `@anyrange/nest/mcp`.
- **Sessions outlive runs**: a thread's session stays open in the worker between its runs. Its tool
  set is a `ToolHost.dynamicToolSet`, which the next run swaps for its own (a dispatch's tools are
  new closures each time) when the names and schemas are the ones the agent was told. What a
  session was told once as it opened (its tool names, toolkits, instructions and their mode, model
  settings, MCP servers) is its toolkits' `key`: a run with another closes it and opens one,
  resuming the harness's own. A run's `context` and mode are not in it: the context is each
  message's own, and an open session changes mode. An idle session closes after
  `sessionIdleTimeout`, and the least lately used idle one when `maxLiveSessions` would be passed;
  the next run resumes it by its ID.
- **Capabilities**: the core reads what a harness and its sessions can do (`structuredOutput`,
  `nativeSkills`, `inProcessTools`, `subagents`; `resume`, `steer`, `attachments`, `compaction`,
  `fork`, `modes`, `questions`, `externalMcp`), never which harness it is, and makes up for what one
  lacks: `submit_result`, a skills listing, a steer queued as the next message, attachments as lines
  of text, a fork told the thread. What it cannot make up for (a compaction) is
  `UnsupportedCapability`, and what a session runs without (a mode, an MCP server) a `notice`.
- **Access**: what an agent may do is its harness's own sandbox and tool list, set from the
  run's `access`, `permissions`, `network` and `shell`
  ([presets.md](../guide/presets.md#access-and-permissions)). Nest runs no command for an agent.
- **Subagents**: off below `full` unless the run's `access.subagents` allows them, and then held to
  that access ([presets.md](../guide/presets.md#subagents)). The Claude adapter reports them as sessions of their
  own only to a client that says it takes them, which also changes when a prompt is answered; so
  a session with subagents is on a second adapter process, and every other is as it was.
- **Child environment**: harness processes and `workspace.exec` commands inherit Nest's
  environment less `NEST_TOKEN`, `NEST_MCP_TOKEN`, `NEST_MCP_URL`, `NEST_MCP_HEADERS` and
  `NEST_EXTRA_MCP_SERVERS`. A harness that needs an MCP address gets its own, set for its process
  alone after this.
- **The host's MCP servers** (`mcpServers`) are connected to by the harness's agent, not by Nest:
  their tools run outside Nest's process and are not recorded. Nest's and a named preset's are values of
  the process; a dispatch's are recorded with its run, so the HTTP routes take none without
  `raiseAccess`.
- **Attachments' bytes** are kept apart from the store (`Attachments.ts`), in a directory outside
  any workspace, and an event names them by id. Inline `data` is the exception, recorded as given.
- **Workspaces**: harness processes run on the host, with their own logins, with `cwd` the run's
  workspace ([workspaces.md](../guide/workspaces.md)). A worktree keeps the agent's edits out of your
  checkout; it is not isolation.

## Decisions, and why

- **One store is the record.** Projection tables keep the columns that are filtered,
  ordered or unique, plus the row as JSON: a field nobody filters on needs no migration. The store
  checks the fold's rules (a run's stream starts with `run.started` on a live thread,
  nothing follows a run's end, a request is answered once) and rolls back a transaction that
  breaks one.
- **Times the store compares are epoch milliseconds** (`runAt`, `expiresAt`, `until`); times that
  only describe are ISO strings.
- **Run leases are their own table**, not columns of `runs`, so a rebuild cannot drop them.
- **SQLite without blocking.** `node:sqlite` is synchronous, so `BEGIN IMMEDIATE` is asked with
  `busy_timeout = 0` and retried on the event loop (1 ms doubling to 50 ms, up to 5 s) rather
  than letting SQLite's own wait block the loop.
- **A commit costs what it changes, not what is watched.** The store keeps the events of its last
  commits in memory and gives them to the feeds from there. A feed is woken only for an event its
  filter takes; one that fell behind what is kept reads the database. A hundred runs at once each
  have a feed or two open, so a query per feed per commit was most of what Nest cost.
- **What does not change is read once.** A row's JSON is decoded once for the same text, so
  another process's write is never missed, and `threads.timeline` keeps the runs that ended
  folded (the last 400): it reads their events again only when the thread's own stream says
  something more of them, such as a checkpoint or a compaction. `pnpm bench` measures all of it.
- **Fencing checks the lease's owner, not its clock.** A run's writes check that its lease is
  this worker's, expired or not: until another worker takes the run, no one else writes for it.
  The worker lease is checked the same way. Clocks matter only for when a lease may be taken.
- **A check and the write it guards are one transaction.** A thread removed while one of its
  runs is open, a message to a thread archived since, an agent's schedule past `maxSchedules`: each
  is checked where it is written, not read before.
- **A workspace is chosen per run and recorded only for a worktree**, which the thread keeps; a
  dispatch's choice is recorded as JSON, so a worktree's `auth`, commands and directories are the
  preset's.
- **A worktree's setup is outside the sandbox**, so it runs only on what the host gave: at the commit
  a run no agent started asked for, or where the agent has `full` access. The record says `pending`
  from before it runs until it has, so one a dead worker left is run again (`Attempt.ts`).
- **Cleaning keeps the record** and removes the directory (`Cleanup.ts`), under the lock a run takes
  its worktree under, so the two never meet.
  A run without a `ref` records the ref it inherited.
- **Errors read back lose their cause.** A failed run is stored with its error's tag, message
  and fields, not its `cause`, which may hold a harness's stderr. The message is the one its class
  builds from its fields, kept beside them for a client that knows none of them; decoding ignores
  it.
- **Antigravity is signed in apart from the machine's.** `antigravity()` runs Google's own `agy acp`
  in a profile of Nest's (`Antigravity.ts`), with the machine's Google variables taken away. `agy`
  keeps the machine's own sign-in in the keychain and falls back to it from any profile, and its
  `logout` deletes it there. So Nest opens no session until the profile has a sign-in file of its
  own, and signs out by removing that file. It signs in with `agy acp --login`, whose page and code
  a person may use on another machine.
- **Nest ships Claude Code's adapter.** `@anyrange/nest` depends on
  `@agentclientprotocol/claude-agent-acp` and runs it with Node: `claude` in the catalog is then
  what a run starts. Fetching it with `npx` at run time failed inside a workspace whose
  dependencies held a copy with no bin linked, and would have reported a harness available that
  cannot start offline. Codex's adapter is a native binary per platform, and is left to `npx`,
  which runs in an empty directory of Nest's own (a `package.json` and nothing else).
- **What a session has heard is read from the events**, not kept as state of its own: the turns
  that ran in it, and everything before its last one, which it was there for or was handed
  (`Handoff.heldBy`). So every attempt works out what its session missed from the store alone, in
  any process.
- **A handoff is delivered once its agent answers it.** `attempt.started` (with its `preamble`) and
  `context.handoff` are stored before the prompt goes out; the proof of delivery is the first event
  only an agent that took the prompt brings about (a message, a tool call, its answer; not
  `turn.started`, which Nest records as it sends). A session without that proof is left for a new
  one: telling it again could tell it twice, going on could skip it. The cost is that session's
  own context, where a limit hits just after a switch back.
- **The handed text is not stored**, only what it covers: it is made of events the store has.
- **A session belongs to its harness, not its model.** Another model of the harness goes on in it.
  The exception is the harness's default (`claude`), which cannot be asked of a session that ran a
  named model.
- **A session open in this process changes model and effort in place.** A run on another model or
  effort of the same harness asks the open session's `setModel` between turns, as t3code switches
  a live Claude session, instead of closing it and resuming: measured on Claude Code, a few
  milliseconds against two or three seconds. It reopens where it must: a harness without
  `setModel` (Pi today), the harness's default model asked after a named one, an effort cleared
  after one was set (the model's own is not known), a `setModel` that fails, and anything else the
  session was opened with (access, tools, workspace).
- **A wait is recorded before the tool answers.** `run.wait_armed` carries the targets, mode,
  failure policy and absolute deadline. At the turn's end one transaction either resumes at once
  or writes `run.waiting`, the wait and its timeout row, and gives the lease up. A worker recovering
  a resumable turn uses the same transaction if the turn armed a wait. A failed attempt or a
  `run.resumed` ends that intent. The resumed turn's input is on `run.resumed`, so a later resume
  takes the same input.
- **A steer is an operation, written before and after the harness is asked.** `steer.delivering`
  goes into the store before the message goes out, under the worker's and the run's leases; what
  came of it after. So a steer found `pending` was given to no one, and may be queued; one found
  `delivering` whose worker no longer holds the store may have been read, and is `uncertain`,
  never sent again: no harness tells later whether it took one, and an agent told twice does the
  work twice. Only the harness's own refusal queues a delivered one.
- **A steer falls back in the transaction that settles it.** The run that carries its message is
  written with `steer.settled`, and the fold refuses a second end, so it is queued once whoever
  settles it: the worker, the transaction that ends the run, or the waiting caller. That run is
  made from the steered run's row, not from its preset, so a client without the
  preset can write it, and it runs on the same models. The worker checks it against the preset when
  it runs it.
- **Whether a steer may be queued is part of the steer** (`queue` on `steer.requested`), not of its
  caller: the caller may be gone when it settles, and queueing then cancelling the run by hand leaves
  a moment in which it runs. An agent's is never queued: it could not be told from a run it asked
  for, and would pass by `maxChildren`.
- **An agent steers under two rules**: reach (the subtree, or the project's threads with `reach: "project"`) and access (a run
  that may do more than it, or was given more by a client, is refused), since words are how one agent
  uses another's access. A run the host dispatched for an agent is not made its child for this:
  a child also takes its parent's ceiling, limits and cancel. The host's own tool does it.
- **A steer from an agent says so in the text the turn gets**, not in what is stored: a harness's
  steer has no sender, and an agent reads what comes in mid-turn as its user's word.
- **A steer's caller never waits on a dead worker.** While it waits it looks each second whether
  the worker that has the steer still holds the store, or the run's lease is out, and settles the
  steer itself when not. One a busy worker has not taken up in 30 seconds it takes back and queues.
- **Steers are on the thread's stream**, since nothing follows a run's end and a steer may settle
  after it. The store's `steers` table is their queue: there is no outbox row, which would be a
  second record of the same state. They are delivered in fibers of their own, one a run, so a
  harness that does not answer holds up neither the worker's loop nor another run.
- **An execution is state beside the schedule, not events.** Schedules are operational state, as the
  outbox and the leases are: each change is in the transaction of what causes it, and the runs an
  execution names have their events. `rebuild` leaves both.
- **A schedule's failures are counted by execution.** A run that fails and is tried again is the
  same execution; only its last run's end is an outcome. A cancel is someone's choice: it is not tried
  again, nor counted.
- **What an agent schedules belongs to its run unless the host opts in.** `scope: "project"` gives up
  the tree, so it names the presets, and a ceiling still holds every run. The ceiling is recorded when
  the schedule is made or changed, and a run narrower than its preset cannot use the host's grant to
  pass on more than it has.
- **Cancels cascade on `cancelled` only.** A parent that succeeds or fails leaves its children
  running: an `async` child outlives its parent by design.
- **An `async` child's end is told at least once, and one run per batch**: the delivering transaction takes every
  `child.notify` row for the thread and writes one run.
- **Listing tools is fixed when a session opens; calling is checked live** against the run and
  turn, every call.
- **What an agent reaches** is the subtree its thread started (with `reach: "project"`, to read
  and to message, the project's other threads too), found down the run tree by the
  store's `runs_thread` and `runs_parent` indexes; a single thread is checked up its parent chain.
- **A dispatch's code is process-local.** Its `tools` and `check` are values only the dispatching
  process holds, so a dispatch with them is refused outside the store's worker
  (`tools_need_worker`), and a run whose code its worker lost (a restart) fails (`code_gone`) rather than
  running without it. A preset with a name does not have that limit: a process finds its code by the name.
- **Cooldowns are in the store** (`model_cooldowns`), so every worker, and the next one, skips a
  model that hit its limit. A limit of the whole account is one row, `<provider>/*`, which covers every
  model of the provider. Which window ran out is asked of the harness's plan where its error does not
  say.
- **A saved list no one has saved is not an error**: the next level is asked. A preset may name a
  role (`router`) before a person has chosen its models, and forgetting a list breaks nothing.
- **A turn the agent begins by itself is a run.** The Claude adapter ends a prompt while its
  background commands run, and tells of their end by a turn with no prompt. The session keeps what that
  turn says (`Session.background`) until a run takes it: one the worker writes at once, a copy of the run before it,
  so that it finds the same session. The run's message says what ended, and is sent only
  when that session is gone.
- **Usage is kept by model on the run** (`usageByModel`), folded from the same `usage` events: a run's
  own `usage` is only what a run that succeeded says of itself, so failed attempts would go
  uncounted. Totals are summed when asked for; there is no table of them to keep right.
- **The change feed names a kind, not a value**: a listener reads again what it shows. It compares
  what the store has twice a second while someone listens, so there is no event to write for a
  setting, and another process's change is seen.
- **A model is data, never a text to parse.** `{ provider, model, options }` is what a dispatch takes, a
  run records, an event says and the catalog lists, so nobody splits a string and a setting has one place.
  A selection is matched by the id or an alias, as written, and recorded by the catalog's id. Only the
  CLI's `--model` reads what a person types, by its words where it must (`Catalog.guessModel`).
- **Threads have no owner.** A message with no preset goes on as the last run did, so what a thread runs
  on is what its runs say, and any preset or model may take the next message. What was for one message
  (a result, tools, context, a budget) does not go on.
- **An agent delegates by saying the task, not by picking from a list.** A child is what its parent is,
  held under its access, on any model the host lets it choose; a host that wants a fixed cast names a
  `preset`. There is one way to be told of a child in each case (a new turn, or the same run resumed), so
  nothing is there to poll.
- **A harness given in code is a process's; one a person set up is the store's.** A definition is code
  and may hold credentials, so it cannot be stored. A client's catalog and checks are of its own
  harnesses, the runs run on the worker's, and one the worker lacks is a skipped model
  (`unknown_provider`), not a defect. What a person sets is data (a kind, a command, a home,
  variables), so the store keeps it, and each process makes the harness of it: before it
  dispatches, runs, lists or signs in, it compares what the store says with what it made last, and
  leaves alone what did not change.
- **What a person sets goes over what the host gave, and never into it.** Taking it away brings the
  host's back. How one given in code runs is not a person's to change: the host cannot be told what
  its own code is.
- **The store holds a reference to a secret, never the secret.** Encrypting it there would only move
  the question to where the key is. The host has a keychain or a secret manager, and Nest asks it. A
  provider whose secret cannot be read does not run: without it, it could run on another account.
- **What installed a program updates it.** Two package managers with a copy each leave a person on the
  old one, so Nest reads from the program's path what put it there, and does nothing where it cannot
  tell. How that is done is the host's (`KindDefinition.program`): the core runs no package manager.
- **Leaving a plan before its limit is the host's.** Nest fails over, rests a spent model and waits for
  its reset, which only the engine can do well; which plan to spare, and how much of it, is a policy
  the host writes over `usage.limits()` and the order of the model list.
- **A sign-in's state is not in the store.** The program it is the state of ends with its process, so
  a stored one would outlive what it describes; and it has a page and a code that sign someone in,
  which have no place in a transcript's database.
- **Nest never shows what a program said of a sign-in.** Its output may repeat the code or the key,
  so an `AuthError` has Nest's own words, no `cause`, and no word of the program.
- **Signing in and setting providers up are on Nest's routes only when the host says so** (`manage`),
  and never on its MCP server. A provider's `command` is a program Nest runs, so whoever may set one
  up may run anything, which holding the token does not otherwise mean.
- **A pasted code beats a callback by default.** Nest's server and the person's browser are often on
  two machines, where a page that answers to `localhost` cannot finish; `browser: "local"` asks for
  it.
- **A run without a preset records none.** Messages and errors call it `default`, which no preset may
  be named.
- **A checkpoint is a commit no branch has.** `refs/nest/checkpoints/<id>`, made through a copy of
  the index, so the user's branch, `HEAD` and staging never change; the thread's stream records it
  (`checkpoint.captured`), and deleting the thread deletes its refs. A restore that would overwrite
  files no checkpoint holds is refused unless forced.
- **A rollback keeps the runs it takes back.** `thread.rolled_back` marks them; the timeline and the
  handoff leave them out, and the next run begins a new session told what came before them, as a
  harness cannot forget part of a session.
- **A fork goes on in the harness's copy only when the copy is exact**: the source's last run
  succeeded and is the one forked from. Otherwise the new thread is told what was said.
- **An interrupt ends a turn, not a run.** `run.interrupt_requested` is stored for the worker, which
  asks the harness to end the turn by itself and stops it after 20 seconds; the run succeeds with
  what was said, and the session stays.
- **A question is a request** of kind `question`, answered from any process as an approval is. It is
  offered only with `permissions: "ask"`, as under `auto` nobody would answer.

## Honest limits

- **A harness that sandboxes its shell may still ask.** Claude Code asks for a command it cannot
  analyse, and sandboxes it once allowed. The auto policy cannot tell that from a shell with no
  sandbox, so the harness says so on the request (`sandboxed`), and only where it was seen to hold;
  every other command is refused below `full`.
- **A sandbox holds writes, not reads.** Claude Code's and Codex's sandboxes let a shell read the
  home directory (checked live on macOS). `shell: false` takes the shell away where the harness
  can (Claude Code, Pi); Codex cannot, and runs with its shell under `best`. Real separation needs
  a container or another machine; harnesses run on the host as its user.
- **Codex trusts every checkout**: its adapter marks each session's directory as trusted, so a
  checkout's `.codex/config.toml` applies. Below `full`, a session in a checkout with one is refused
  under `strict`, and runs and says so under `best`.
- **`wait_run` polls**, every 200 ms, for requests.
- **The catalog asks real programs.** Discovery starts `claude`, `codex` or `pi` (no model turn)
  and keeps the answer five minutes; a harness slower than `timeout` is listed `failed`.
- **Loose model names can surprise in the CLI.** A `--model` that is not an id or label is matched by its
  words; two candidates refuse, but one partial match runs.
- **A provider that lists no models checks none.** A misspelt model of one is found out as its turn starts.
- **Deltas are best effort.** Live events can be overtaken by the stored event after them, and
  a reader that starts late misses deltas (the stored message is whole). Only the worker's process
  has them: a timeline read in another process has a message once it is completed.
- **A catalog question is not cut short by a change.** One that waits on a harness replaced
  meanwhile waits for its answer (or `timeout`), then asks the new one.
- **A sign-in that needs a terminal is not offered**: Nest has no PTY. That is Pi's, and an ACP
  agent's `terminal` methods.
- **An ACP agent must keep its sign-in on disk**: it is signed in in a process of its own, and its
  sessions run in another.
- **One worker per store.** There is no work sharing between processes.
- **A client's schedule is seen on the worker's next pass.** A schedule made in the worker's own
  process wakes it at once; one made by a client is fired within the worker's interval (a third of
  the lease, at most 5 s), as the worker sees no event for it.
- **A schedule's history is kept until it is removed.** A schedule that fires each second for months
  keeps each execution, as the store keeps each run.
- **A schedule's `timeout` is checked by the worker's loop.** With no worker there is nobody to stop
  the run, which is not running either: the next worker stops it as soon as it starts.
- **`rebuild` is one synchronous transaction.** It holds the write lock, and blocks the event
  loop, for as long as folding every event takes.
- **A new SQLite file switches to WAL once, synchronously**, as the first process opens it; that
  write waits for the busy timeout with the event loop blocked. Every later open finds WAL set
  and does not write.
- **A steer can come to `uncertain`.** A message to a process has no exactly-once delivery without the
  harness's help, and no harness has a key for one. `accepted` means the harness took it into the
  turn, not that the agent acted on it.

## Left out on purpose

A request passed on through more than one Nest, one list of threads over many machines, and thread handoff between them; a Postgres store and several workers;
workflows declared as a graph (a job is code); a sandbox of Nest's own (when there is one, it will
be a toolkit paired with `access: "none"`, so nothing above changes).
