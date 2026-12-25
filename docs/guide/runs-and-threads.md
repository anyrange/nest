# Runs and threads

Every trigger (code, HTTP, a webhook, MCP, the CLI) goes through `nest.dispatch`. A dispatch is a
message to an agent on a thread; it becomes a run, which the store's worker runs.

## Threads

A thread is a conversation with one agent. It has:

- an `id`, `thr_<random>`, made by Nest: everything else names a thread by it;
- its `agent`, fixed when it is created;
- a `project` (default `"default"`): the scope above threads, which lists and the event feed filter
  by;
- an optional `key` of yours (`github:acme/app#42`), unique per agent in a project among threads
  that are not deleted;
- its creation `data`, title, origin, workspace, status and runs.

A dispatch names its thread in one of three ways:

```ts
await nest.dispatch(triage, { message }); // a new thread
await nest.dispatch(triage, { key: "github:acme/app#42", message }); // the key's thread, or a new one with it
await nest.dispatch(triage, { thread: "thr_kZ0qg3MI8D4H", message }); // that thread
```

- `thread` and `key` together are refused (`InvalidDispatch`, `thread_and_key`).
- A thread of another agent is refused (`wrong_agent`), and one of another project
  (`wrong_project`). A thread that does not exist is a `ThreadError` (`not_found`).
- A key belongs to the agent: two agents' threads with the same key are two threads.

Messages on one thread run one at a time, in dispatch order, whichever process dispatched them.
Different threads run concurrently.

## Dispatching a run

```ts
const run = await nest.dispatch(triage, {
  key: "github:acme/app#42",
  message: "CLI crashes on missing --root",
});

run.id; // "run_KZ0qg3MI8D4H"
run.thread; // "thr_..."

const settled = await run.wait();

switch (settled.status) {
  case "succeeded":
    console.log(settled.output, settled.text, settled.model, settled.usage);
    break;
  case "failed":
    console.error(settled.reason, settled.message, settled.attempts);
    break;
  case "cancelled":
    console.error("cancelled", settled.by, settled.reason, settled.supersededBy);
    break;
  case "interrupted":
    console.error("its worker stopped while it ran");
    break;
}
```

`dispatch` returns once the run is stored (`queued`). Pass the agent itself to keep `output`
typed, or its name.

### `dispatch` options

| Option             | Type                                              | Description                                                                                                                                           |
| ------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message`          | `string`                                          | Required. The message                                                                                                                                 |
| `thread`           | `string`                                          | The thread, by its id                                                                                                                                 |
| `key`              | `string`                                          | The thread by a key of yours: the one that has it, or a new one that takes it                                                                         |
| `project`          | `string`                                          | The project a new thread is in, and where a key is looked up. Default: Nest's `project`                                                               |
| `attachments`      | `Array<Attachment>`                               | Files, URLs, stored ids or bytes the message carries ([below](#attachments))                                                                          |
| `title`            | `string`                                          | The thread's title: a new thread's, or another one for a thread there is. Default for a new one: the message's first line                             |
| `data`             | the agent's `data` input                          | Creation data, recorded when this dispatch creates the thread and ignored after                                                                       |
| `runData`          | the agent's `runData` input                       | This run's own data, for its tools and its check ([agents.md](agents.md#a-runs-own-data-rundata))                                                     |
| `workspace`        | `WorkspaceChoice`                                 | Where this run works, instead of the thread's or the agent's ([workspaces.md](workspaces.md))                                                         |
| `ref`              | `string`                                          | The commit, branch or tag the run's worktree is put at                                                                                                |
| `cwd`              | `string`                                          | Where the agent works, from the workspace                                                                                                             |
| `model`            | `string`                                          | The one model to run on (`harness/model`, or a harness for its default), instead of the agent's ([models.md](models.md#the-model-a-dispatch-runs-on)) |
| `options`          | `{ effort?, ... }`                                | The model's settings ([models.md](models.md#model-settings))                                                                                          |
| `models`           | `Array<string \| { model, effort }>`, `string`    | A failover list instead of the agent's models, or the name of a [saved one](models.md#saved-lists)                                                    |
| `instructions`     | `string`                                          | Added after the agent's own                                                                                                                           |
| `instructionsMode` | `"append" \| "replace"`                           | What the instructions do to the harness's own system prompt, instead of the agent's ([below](#what-a-session-is-given))                               |
| `context`          | `string`                                          | What you know of the moment, for this message alone ([below](#what-a-session-is-given))                                                               |
| `mode`             | `string`                                          | The mode the harness works in (`plan`), instead of the agent's ([below](#what-a-session-is-given))                                                    |
| `mcpServers`       | `McpServerConfig[]`                               | MCP servers for the harness's agent, over the agent's ([tools.md](tools.md#mcp-servers-of-your-own))                                                  |
| `checkpoints`      | `boolean`                                         | Keep the workspace's files before and after this run, instead of the agent's ([workspaces.md](workspaces.md#checkpoints))                             |
| `ceiling`          | `Ceiling`                                         | The most the run and what it causes may do, whatever its agent may: `{ level, network, shell, enforce, permissions, toolkits }`. It only ever lowers  |
| `access`           | `Level`, `{ level?, network?, shell?, enforce? }` | What the harness's own tools may do, instead of the agent's ([agents.md](agents.md#access-and-permissions))                                           |
| `permissions`      | `"auto" \| "ask"`                                 | Instead of the agent's                                                                                                                                |
| `turnTimeout`      | `number` (ms)                                     | Instead of Nest's (30 minutes)                                                                                                                        |
| `idleTimeout`      | `number` (ms)                                     | How long a turn may go without a harness event, instead of the agent's or Nest's (10 minutes); `0` never                                              |
| `maxPause`         | `number` (ms)                                     | How long the run may wait in all for a usage limit to reset, instead of Nest's (6 hours); `0` fails it at once ([auto-resume](models.md#auto-resume)) |
| `budget`           | `{ cost?, tokens? }`                              | What the run and all it leads to may use ([below](#a-budget))                                                                                         |
| `idempotencyKey`   | `string`                                          | A second dispatch with the same key gets the first one's run ([below](#idempotency))                                                                  |
| `idempotency`      | `"retry" \| "once"`                               | How long the key's run holds it. Default `retry`                                                                                                      |
| `supersede`        | `string`                                          | Cancels the thread's unfinished runs dispatched with the same key ([below](#supersede))                                                               |
| `actor`            | `Actor`                                           | Who dispatches it. Default: Nest's `actor`                                                                                                            |
| `toolkits`         | `{ [name]: options \| boolean }`                  | Toolkits switched on (JSON options, or `true`) or off (`false`) for this run ([toolkits.md](toolkits.md))                                             |
| `tools`            | `Tool[]`                                          | Tools for this run, beside the agent's. Refused in a process that is not the store's worker                                                           |
| `notify`           | `{ thread, message? }`                            | A thread to tell once the run has ended ([follows.md](follows.md#a-dispatch-that-tells-a-thread))                                                     |
| `signal`           | `AbortSignal`                                     | Aborting it cancels the run                                                                                                                           |

An `Actor` is `{ kind: "user" | "agent" | "service" | "system", id, label? }`. It is recorded on
a dispatch, a cancel, an answer and a change to a thread. A run records its `origin`
(`{ kind: "caller", actor }` for a dispatch; `agent` for a child another run started, `schedule`
for a schedule's, `child` for what came of a child started with `notify`, `follow` for what a
[follow](follows.md) or a dispatch's `notify` tells, `background` for a turn the agent began itself when
[work it left running](harnesses.md#work-an-agent-leaves-running) ended), its `previousRun` on the thread, its
`input`, and its place in a tree of runs: `parentRun`, `rootRun`, `depth`.

### Errors and `Settled`

- `dispatch()` throws a `NestError` at once for misuse (`error.tag`: `UnknownAgent`,
  `InvalidDispatch`, `ThreadError`; `error.reason` says which).
- `run.wait()` never throws for what the run came to. It returns `Settled`:
  - `succeeded`: `{ status, output, text, model, usage?, worktree? }`
  - `failed`: `{ status, reason, message, attempts, error }`, with `reason` one of
    `models_exhausted`, `no_result`, `harness`, `invalid_dispatch`, `thread`, `workspace`, `storage`,
    `job`, `budget`
  - `cancelled`: `{ status, by, reason, supersededBy }`
  - `interrupted`: `{ status }`: its worker stopped while it ran, and its agent reports that
    rather than resume

## Run states

`queued`, `running`, `paused`, `waiting_children`, `waiting`, `succeeded`, `failed`, `cancelled`,
`interrupted`.

- `queued`: stored, not yet taken by the worker, behind the thread's run before it, or waiting for
  a worker or for a place under `maxConcurrentRuns` ([below](#how-many-run-at-once)).
- `paused`: every model of its list is waiting for a usage limit to reset
  ([models.md](models.md)). A paused run holds no process and no fiber: the store has a row that
  resumes it at the reset, in whichever process is the worker then.
- `waiting_children`: the run waits for runs it started, with no session and no lease, holding
  its thread's slot ([orchestration.md](orchestration.md)). It resumes when they end.
- `waiting`: a [job](jobs.md) waits for a person's answer or a time, holding as little. It resumes with
  the first of what it waits for.

A thread's status follows its earliest run that has not ended (the one holding its slot):
`queued`, `running`, `waiting_approval`, `waiting_question`, `waiting_children`, `waiting`, `paused`; else how its last run ended: `idle`, `failed`,
`interrupted`.

## What a session is given

Beside its model, a run's session is given these, each from the dispatch, else the agent, else
Nest (`createNest` and `layer` take every one):

- `instructionsMode`: `"append"` (the default) adds the instructions to the harness's own system
  prompt; `"replace"` takes its place, where the harness can (an ACP agent that allows an override,
  Pi's `--system-prompt`), and appends where it cannot. Nest's own lines (the skills, a toolkit's,
  `submit_result`) are still in the instructions.
- `context`: facts for the agent to read beside its instructions, not rules. Nest's, the agent's and
  the dispatch's are joined, in that order. An agent's may be a function of its thread's creation
  data (`context: (data) => "Project: " + data.project`). A dispatch's is what changes from one message to the
  next (the file open, what is selected): it is given with this message alone, recorded with the run,
  and never makes the thread begin a new session.
- `mode`: the mode its harness works in, by the harness's name for it (`plan`), for a harness with
  `modes`. It never gives more than `access`: one that would is refused. `options.mode` is the same
  setting ([models.md](models.md#model-settings)); a dispatch that gives both, differently, is
  refused (`invalid_mode`). An open session changes mode between turns.
- `mcpServers` and `checkpoints`: [tools.md](tools.md#mcp-servers-of-your-own),
  [workspaces.md](workspaces.md#checkpoints).

## Sessions between runs

A thread's session stays open after its run, in the worker, so the next message goes on in it at
once. A run reuses it when it is on the same harness and model, with the same effort, access,
workspace, instructions, toolkits, model settings and MCP servers, and tools of the same names and
schemas ([tools.md](tools.md#tools-that-change-between-runs)); otherwise the session is closed and
opened again, resuming the harness's own where it can.

| Option (`createNest`, `layer`) | Default    | What it does                                                                                                                                                                                                                              |
| ------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionIdleTimeout`           | 5 minutes  | How long a session no run uses stays open, its process with it (ms; a `Duration.Input` in Effect); `0` keeps each until Nest stops                                                                                                        |
| `openTimeout`                  | 90 seconds | How long a harness may take to open a session (start its process, sign in, load the session) before the attempt fails (`HarnessError`, `timeout`) and the next model is tried (ms; a `Duration.Input` in Effect); `0` as long as it takes |
| `maxLiveSessions`              | `32`       | The most open at once: one more closes the idle one least lately used. One a run works in is never closed for it                                                                                                                          |

A closed session is not lost: the thread's next run resumes it by its ID.

## How many run at once

By default the worker runs the first run of every thread at once. `maxConcurrentRuns` (an option of
`createNest` and `layer`, a whole number of at least 1) is the most that work at the same time:

```ts
const nest = await createNest({ maxConcurrentRuns: 4 });
```

- A run over the limit stays `queued`, and starts as a place frees up, in dispatch order.
- A run holds a place while it works: through its failovers and its result's retries, and while it
  waits for an approval or inside a tool. A `paused` run and one that waits (`waiting_children`,
  `waiting`) hold none,
  so a parent and its children end at a limit of 1.
- A run that goes on (a limit's reset, its children's end or their timeout, an answer to a job) needs
  a place again. It stays `paused`, `waiting_children` or `waiting` until it has one, and gets the next that frees up, before any
  queued run.
- A worker that takes over recovers the runs the last one left as places free up: until then they
  stay `running`, with nothing running them. The ones it only reports (`interrupted`) need no place.
- The limit is the worker's: a client's counts once it takes over.
- A tool of yours that dispatches a run and waits for it holds its own run's place meanwhile, and at
  a full limit waits for ever: have the agent start it with
  [`start_thread` and `wait_children`](orchestration.md) instead.

## Events

A run's events are stored as it goes: `run.started`, `attempt.started`, `turn.started`,
`context.handoff`, `message.completed`, `tool.started`, `tool.completed`, `plan.updated`, `request.opened`, `request.resolved`,
`subagent.updated`, `usage`, `turn.completed`, `run.succeeded`, and the rest ([harnesses.md](harnesses.md#session-events)).
Each stored event has its stream's `seq` and a global `gseq`, the order of the whole store.

Deltas (`message.delta`, `reasoning.delta`, `tool.output.delta`, `tool.updated`) are never stored. They are live, from
the process that runs the run, and reach readers in that process (and through `nest serve`'s SSE
route).

```ts
for await (const item of run.events()) {
  const { event } = item;

  if (event.type === "message.delta") {
    process.stdout.write(String(event["text"]));
  }

  if (event.type === "tool.started") {
    console.error(`[tool] ${String(event["title"])}`);
  }
}
```

An item is a `FeedEvent`: a stored one `{ gseq, stream, seq, at, project, thread, run?, event }`,
or a live one `{ live: true, at, project, thread, run, after, event }`. `event` is the event's
fields with its `type`; `@anyrange/nest/schemas` has the Effect Schemas to decode them (`Event`,
`SessionEvent`, `FeedEvent`, `Run`, `Thread`, `Request`, `Steer`), and loads nothing of Node, for a browser.

| Method                                                               | Behavior                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `run.events({ after?, signal? })`                                    | The run's events: those stored (after `after`, a `gseq`), the live ones while this process runs it, until it settles     |
| `run.wait({ signal? })`                                              | What it came to, whichever process ran it. Aborting `signal` stops the wait, not the run                                 |
| `run.status()`                                                       | The run as the store has it: state, input, model, ref, attempts, usage, result or error                                  |
| `run.steer(text, { attachments?, actor?, idempotencyKey?, queue? })` | Adds a message to the turn in progress, from any process, or queues it as the thread's next message ([below](#steering)) |
| `run.cancel({ actor?, reason? })`                                    | Cancels it, from any process                                                                                             |
| `run.interrupt({ actor?, reason? })`                                 | Ends the turn in progress where it is, from any process ([below](#interrupting-a-turn))                                  |
| `run.requests.pending()` / `answer(id, a)`                           | Its requests waiting for an answer ([below](#requests))                                                                  |
| `nest.run(id)`                                                       | A run by its id, whichever process dispatched it; `undefined` for none                                                   |

Across the whole store:

| Method                                                                     | Behavior                                                                                                                                |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `nest.events({ after?, project?, thread?, run?, types?, live?, signal? })` | Every stored event that matches, in order, then each new one as any process stores it, with this process's live deltas. It does not end |
| `nest.readEvents({ after?, ..., limit? })`                                 | The stored events that match, as the store has them now: at most `limit` (default 100, at most 1000). Page on with the last `gseq`      |
| `nest.export({ thread } \| { run })`                                       | A thread's events (its own and its runs') or a run's, oldest first. `nest export` writes them as JSON lines                             |
| `nest.runs.read(id)`                                                       | A run as the store has it, or `undefined`                                                                                               |
| `nest.runs.events(id, { after?, limit? })`                                 | A run's stored events, after `after` (a `seq`)                                                                                          |
| `nest.runs.follow(id, { after?, signal? })`                                | `run.events()` by id                                                                                                                    |
| `nest.runs.list({ project?, agent?, thread?, states?, since?, limit? })`   | Runs, newest first                                                                                                                      |
| `nest.runs.diff(id, options?)`                                             | What the run changed in its files ([workspaces.md](workspaces.md#what-changed))                                                         |

A client that reconnects with the last `gseq` it has goes on without repeats or gaps. Order is
the store's: a stored event comes after every stored event before it. A live delta is not in that
order; it can arrive after a stored event that followed it.

The `GET /events` route serves the feed as server-sent events ([http.md](../integrations/http.md)), and MCP's
`list_events` pages through it.

## Steering

`run.steer(text)` adds a message to the run's turn in progress, for the agent to read before it
goes on. It works from any process: the store's worker hands the message to the turn, and the
call waits for what came of it.

```ts
const steered = await run.steer("Look at the parser first.", { idempotencyKey: messageId });

if (steered.outcome === "queued") {
  await steered.run.wait(); // the text, as the thread's next message
}
```

| `outcome`     | What it means                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"accepted"`  | The turn took it. The run's events have a `turn.steered` with the text                                                                                                                               |
| `"queued"`    | No turn took it, so it is the thread's next message, as `run`, after this run: the run is not in a turn (queued, between attempts, paused, ended), its session cannot steer, or the harness declined |
| `"not_taken"` | No turn took it, and it was sent with `queue: false`: nothing came of it. `reason` says why: `run_ended`, `no_turn`, `declined` (by the harness) or `not_taken` (by no worker, in 30 seconds)        |
| `"uncertain"` | The harness was given it, and whether the turn took it is not known: the worker stopped first, or the harness did not answer in 30 seconds. Nest does not send it again                              |
| `"cancelled"` | The run was cancelled, or its thread deleted, before the harness was given it                                                                                                                        |

- Each has the steer's id, as `steer`. `nest.steers.read(id)` reads it back, from any process,
  with its `status`, the `turn` it was for, `queuedRun` and `reason`, and
  `nest.steers.list({ run?, thread?, project? })` lists them, oldest first. A status of `pending`
  or `delivering` means it has not settled yet.
- **`queue: false`** is for a message that is worth nothing once the turn is over ("stop, do this
  instead"): it is dropped (`not_taken`) where it would have been queued. It is stored with the
  steer, so it holds whichever process settles it.
- **From an agent** (an `actor` of kind `agent`) the turn is told so, in a line before the text: a
  message that comes in while an agent works is otherwise read as its user's.
- **Retries**: an `idempotencyKey` is your name for the steer, one per run. Asking again with it,
  from any process, sends nothing: it gives the first one's outcome, whatever that was and
  whatever the second text says. Without a key, every call is a message of its own.
- **A queued steer is queued once**, in the transaction that settles it. Its run is held to all
  the steered run was: its models, `access`, `permissions`, `toolkits`, `instructions`, workspace,
  time limits and, for a [run another run caused](orchestration.md), its ceiling, tree, limits and
  [`notify`](orchestration.md#notify-for-a-conversation).
  A dispatch's own `tools` do not go with it. Past the tree's `maxRuns` it cannot be queued:
  `steer` throws, and the steer is `failed`.
- **`uncertain` is yours to decide**: the agent may have read the message or not. Look at what the
  run did, then steer again (with another key) or not.
- **A cancel wins** over a steer asked for before it that no harness has yet: nothing new starts.
  A steer asked for after the cancel is the thread's next message.
- A steer goes on when its caller goes away: a process that stopped before it had the answer asks
  again with the key, or reads it. A run's steers are handed over one at a time, in order.
- Its events are on the thread, not the run, since it may settle after the run ended:
  `steer.requested`, `steer.delivering` and `steer.settled`.

Claude Code and Codex (through their adapters' `_session/steering`) and Pi steer natively. Over
HTTP it is `POST /runs/:id/steer`, over MCP `steer_run`, from the CLI `nest steer <run> <message>`; an
agent steers what it started with [`steer_run`](orchestration.md#steering-what-it-started).
Over HTTP and MCP a steer is held to what the caller could dispatch: without `raiseAccess`, one to a run
dispatched with more than its agent's own access, approvals or reach is refused (`400`), running
or ended ([http.md](../integrations/http.md#who-may-call-them)).

## Interrupting a turn

`run.interrupt()` ends the turn in progress where it is, as a person's Stop does in a chat: the
run ends with what its agent had said so far, and the thread goes on.

```ts
const stopped = await run.interrupt({ reason: "user pressed stop" }); // false: no turn to end
```

- The run settles `succeeded`, its `text` what the agent had said; a message cut off is stored
  whole as far as it went. An agent that owes a typed result fails with `no_result`.
- The session stays open: the thread's next message goes on in it. `run.cancel()` stops the run
  instead, settling it `cancelled`.
- The harness is asked to end the turn by itself (ACP's `session/cancel`, Pi's `abort`). One that
  has not in 20 seconds is stopped as a cancel stops it.
- Runs it started go on. A run that is queued, paused, waiting for its children or ended has no
  turn: it is left as it is, and `interrupt` returns `false`.
- It works from any process: the event `run.interrupt_requested` is stored, and the worker ends
  the turn, with `turn.interrupted`. Over HTTP it is `POST /runs/:id/interrupt`.

## Attachments

A message's `attachments` are what it refers to or carries, each with an optional `mediaType` and
`name`:

| Form                  | What it is                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| `{ path }`            | A file, from the agent's working directory when relative. The agent reads it                             |
| `{ url }`             | A resource, which the agent reads where it runs                                                          |
| `{ id }`              | Bytes Nest keeps (`nest.attachments.put`), by their id: recorded with their type and `size`              |
| `{ data, mediaType }` | The bytes themselves, in base64. The run's events then hold them: prefer `{ id }` for more than a little |

Nest checks them (`InvalidDispatch`, `invalid_attachments`: a bad shape, a `data` that is not
base64, an `id` it does not have), records them in the run's input, and sends them with the
message:

- A harness whose session takes attachments gets them in its own form, with the bytes of an `id`
  read for it: an ACP agent a path or URL as a `resource_link`, and bytes as an `image`, `audio`
  or embedded `resource` where it takes one; Pi an image's bytes
  ([harnesses.md](harnesses.md#built-in-harnesses)).
- What a harness does not take is listed after the message, never with its bytes:

```
Attached:
- plan.md (text/markdown): docs/plan.md
- Screenshot: https://example.com/shot.png
- log.txt (text/plain): stored as att_kZ0qg3MI8D4H, 18211 bytes
```

A steer takes the same `attachments`. The CLI takes `--attach <path|url>` (repeated), HTTP and MCP
an `attachments` array.

### Keeping bytes (`nest.attachments`)

```ts
const shot = await nest.attachments.put({ bytes: png, name: "shot.png" }); // { id, name, mediaType, size, sha256, createdAt }
await nest.dispatch({ message: "What is wrong here?", attachments: [{ id: shot.id }] });

await nest.attachments.get(shot.id); // { meta, bytes }, or undefined
await nest.attachments.meta(shot.id); // the meta alone, or undefined
await nest.attachments.list(); // oldest first
await nest.attachments.remove(shot.id); // whether there was one
```

- `put({ bytes, encoding?, mediaType?, name? })` takes a `Uint8Array` or a string (`utf8`, or
  `base64` with `encoding`). Without a `mediaType` it is told from the bytes (PNG, JPEG, GIF, WebP,
  PDF, SVG, JSON), else from the name's extension, else `application/octet-stream`. Of a path in
  `name`, the last part is kept.
- One is at most 25 MiB.
- Where they are kept is Nest's `attachments` option, a directory (from `cwd` when relative),
  outside any workspace an agent may write to. By default they are beside a SQLite store's file
  (`nest.db-attachments`), and in memory (250 MiB in all) for a store in memory. In
  `@anyrange/nest/effect` it may also be a store of your own (`Attachments.Attachments`).
- A run reads one as it sends it: one removed by then is refused (`invalid_attachments`).
- Over HTTP: `POST /attachments` and the rest ([http.md](../integrations/http.md#attachments)).

## Changing models on a thread

A thread's runs may go from one model or harness to another, because a dispatch chose another
`model` or because failover did. Each session is told what it has not heard:

- A harness that has a session on the thread goes on in it, whichever of its models it ran, and is
  told only what happened since its last turn there. With nothing missed, it is told nothing.
- A new session (the harness's first on the thread, or one that could not resume) is told the
  thread so far. So is the first session of a harness that
  [took over a name](harnesses.md#changing-harnesses-while-nest-runs) while Nest runs: the sessions
  before it were another's.

So on Claude, then Codex, then Claude again, Codex hears the thread, and Claude's own session is
resumed and hears what Codex was asked, answered and did.

What is told, before the new message:

- Each turn, by its run and model: who asked what, the answer (or the typed result), and steers.
- What its tools did, briefly: the files changed, the last commands and whether they failed, how
  often it used the rest, and the commits a run made in its worktree. Never a tool's output.
- Turns that did not finish, with what the model had said and done by then and why it stopped. When
  that turn was for the message about to be sent, the model is told to go on from there.
- Runs that failed, were cancelled (also before they started) or were interrupted, and why.

It takes at most a quarter of what is free in the model's context window, and at most 16,000
tokens (estimated at four bytes each; a window the harness has not told is taken as 128,000), but
always about 1,000, enough for the last turn cut short. The
newest turns come first, whole or with their long texts cut in the middle; a new session also
keeps the thread's first message. It says how many runs and turns were left out.

Quoted text is marked line by line (`> `) and said to be a record, not a request. Slash commands,
`@file` and `$skill` mentions in it get an invisible character after their sign, so that no harness
acts on them.

A handoff is an event of the run, stored before the prompt is sent:

```ts
{
  type: "context.handoff",
  model: "claude/claude-opus-5-5", session: "...", // who was told
  scope: "missed", // or "thread", for a new session
  from: ["codex/gpt-6.3-astra"], // whose work it tells
  runs: ["run_..."], // the runs it tells of, oldest first
  omittedRuns: 0, omittedTurns: 0, shortened: 0, // what the budget left out or cut
  bytes: 1834,
}
```

A session that was told something, and then shows no sign of having taken it (its worker stopped or
its turn failed before the agent said or did anything), is not gone on with: whether it heard
cannot be known, so a new session is told the whole thread. Once the agent has begun, its session
goes on and is not told again. A session is also given up when its turn failed with a `provider`
error, for the rest of that run, or after two such failures in a row.

## Thread operations

```ts
const threads = await nest.threads.list({ project, agent: "triage" }); // most recently changed first
const archived = await nest.threads.list({ archived: true });
const detail = await nest.threads.read(id); // { thread, runs, transcript }, or undefined
const page = await nest.threads.timeline(id, { limit: 20 }); // as a chat shows it

await nest.threads.rename(id, "Parser crash");
await nest.threads.fork(id, { fromRun, title }); // a new thread that goes on from there
await nest.threads.compact(id, { instructions }); // a smaller context for its session
await nest.threads.rollback(id, { toRun }); // back to after a run
await nest.threads.diff(id); // what it changed in its files
await nest.threads.archive(id);
await nest.threads.unarchive(id);
await nest.threads.remove(id, { force: false });
```

- `threads.remove` deletes the thread: its key is free again, its worktree goes when no other
  thread works in it, the checkpoints kept for it go, and its events stay. It throws `ThreadError` (`busy`) while it has runs that
  have not ended, and `WorkspaceError` (`uncommitted`) for a worktree with uncommitted changes;
  `{ force: true }` cancels the runs and loses the changes.
- Dispatching to an archived thread runs; the thread stays archived. Dispatching to a deleted one
  is a `ThreadError` (`deleted`).
- Archiving or deleting a thread disables its schedules.

### The timeline

`nest.threads.timeline(id, { limit?, beforeRun?, includeSubagentItems? })` is a thread as a chat
shows it, from the stored events (and, read in the worker's process during a turn, what the turn
has said so far of a message, reasoning or a tool's output the store does not have yet): its runs,
oldest first, each with its prompt and attachments,
its state, model, effort and mode, its usage, and its `items` in order: `message`, `reasoning`,
`tool` (with its output, locations, diffs and content), `subagent`, `workflow`, `plan`, `request`,
`compaction`, `checkpoint`, `steer`, `handoff`, `problem` and, for a [job](jobs.md), `step`. Runs taken back by a rollback are
left out.

- With `limit`, the newest runs; `hasMore` says there are older ones, which `beforeRun: nextCursor`
  reads. `totalRuns` counts them all. The newest page has every run that has not ended, whatever
  the limit, so that its events have a run to go to.
- `after` is the `gseq` of the last event folded in. `applyEvent(timeline, event)` folds one more,
  stored or live, so a client keeps it current from `nest.events({ thread, after })`. It is pure,
  and is in `@anyrange/nest/schemas` (with `buildTimeline`), which loads in a browser, as well as
  in `@anyrange/nest/effect` (`Timeline.applyEvent`). A page read with a `limit` is read again after
  a rollback: the runs before it are not in what the client holds.
- A delta is placed by its `offset`: one the timeline has already (a feed that overlaps the read,
  a reconnect that sends it again) adds nothing, and one that overlaps the end adds the rest.
- A run's `error` is the error encoded (`_tag` and its fields) with its `message`, so a client
  says why without knowing each error. A run no model answered names the last model it tried.
- `@anyrange/nest/schemas` has `ThreadTimeline`, `TimelineRun`, `TimelineItem` and each item's
  schema. Over HTTP: `GET /threads/:id/timeline`.

### Forking a thread

`nest.threads.fork(id, { fromRun?, title?, actor? })` makes a new thread that goes on as this one
was after `fromRun` (by default its last run that ended): the same agent, data, project and
workspace, no key. The thread forked is not changed.

- Where its harness can copy the session (`fork`), and a copy would have just what was said up to
  `fromRun` (it succeeded, and is the thread's last run), the new thread's first run goes on in the
  harness's own copy.
- Otherwise its first run begins a new session, told what was said up to `fromRun`
  ([Changing models on a thread](#changing-models-on-a-thread)).
- A worktree kept for the thread is shared by both; one kept for each run is not. The new thread's
  `thread.forked` event names the thread and run it came from. A `fromRun` that has not ended is
  `ThreadError` (`busy`).

### Compacting a thread

`nest.threads.compact(id, { instructions? })` has the harness make the context of the thread's
session smaller, between its runs, and returns what it says of it: `{ beforeTokens?, afterTokens?,
summary? }`, or `{}` when the thread has no session to go on in.

- It fails with `UnsupportedCapability` where the harness has no `compaction`, and `ThreadError`
  (`busy`) while a run of the thread has not ended.
- `instructions` say what the summary should keep, for a harness that takes them.
- It works from any process: the worker, which holds the session, compacts it. The session's
  `compaction.completed` is on the timeline. A harness that compacts by itself as its context fills
  reports the same event.

### Rolling a thread back

`nest.threads.rollback(id, { toRun?, checkpoint?, force?, actor? })` takes the thread back to where
it was after `toRun`, or at a `checkpoint`; with neither, to before its last run:

- The runs after it stay in the store, and are no longer part of the conversation: the timeline
  leaves them out, and the next run begins a new session, told what came before them.
- Where checkpoints were kept ([workspaces.md](workspaces.md#checkpoints)), the workspace's files
  go back to the one of that moment. **Without `force`, that discards** every edit made since and
  deletes every file made since, tracked or untracked, that git does not ignore (the checkpoints
  after it still hold them; `nest.threads.diff` shows what would go first).
- It refuses, with nothing changed, while a run of the thread has not ended (`ThreadError`,
  `busy`), and where what no checkpoint holds is in the way of a file it must write or delete: an
  ignored file, or a repository nested in the workspace (`CheckpointError`, `unsafe_restore`).
  `force` cancels those runs and deletes those files. A path the checkpoint excluded is never
  deleted: one in the way is `unsafe_restore` even with `force`.
- It returns `{ thread, runs, run?, checkpoint? }`: the runs taken back, the last run the thread
  still has, and the checkpoint its files went back to. A `toRun` or `checkpoint` the thread does
  not have is `UnknownRun` or `CheckpointError` (`missing_checkpoint`).
- Its event is `thread.rolled_back`.

## Schedules

A schedule is a message the store's worker dispatches at a time (`at`), every so long (`every`) or
by a cron expression on a time zone's clock (`cron`). Any process may create one: a client's
schedule is fired by whichever process is the worker. There is no scheduler beside it.

```ts
import { worktree } from "@anyrange/nest";

const nightly = await nest.schedules.create({
  name: "Nightly upstream sync",
  agent: "upstream-sync",
  message: "Follow the sync skill.",
  cron: "0 3 * * *", // or `every: "1 day"`, or `at`: a Date, an ISO time, epoch milliseconds
  timezone: "Asia/Almaty",
  context: "fresh",
  workspace: worktree({ retain: "run" }),
  model: "claude/claude-opus-5-5",
  options: { effort: "high" },
  overlap: "skip",
  misfire: "once",
  timeout: "1 hour",
  notify: { thread: originalThread, on: "failure" },
});

await nest.schedules.list({ project, thread, name, enabled }); // oldest first
await nest.schedules.read(nightly.id); // `undefined` when there is none
await nest.schedules.update(nightly.id, { cron: "0 4 * * *", timeout: null });
await nest.schedules.pause(nightly.id);
await nest.schedules.resume(nightly.id);
await nest.schedules.trigger(nightly.id); // once now, beside its own times
await nest.schedules.history(nightly.id, { limit: 20 }); // its executions, the latest first
await nest.schedules.remove(nightly.id); // with its history
```

The same is in `nest schedule` ([cli.md](../integrations/cli.md#nest-schedule)), over HTTP ([http.md](../integrations/http.md)), over
MCP ([mcp.md](../integrations/mcp.md)), and for an agent in the `schedules` [toolkit](toolkits.md#schedules).

### When it fires

- `every` is milliseconds or a duration, at least a second. The first time is that long from now.
- `cron` has five fields (minute, hour, day, month, weekday), or six with seconds first. `timezone`
  is an IANA name; left out, the one of the process that makes the schedule is recorded on it, so
  that another process's does not matter.
- Where the clock goes forward, a time it skips fires as much later as it skipped (02:30 at 03:30).
  Where it goes back, a time that comes twice fires once, at the first; an expression that runs
  through every hour (`30 * * * *`) goes on every hour.
- `until` is the last moment it may fire, and `maxExecutions` how many times. Times it skipped and
  triggers by hand are not counted.

### The thread its runs are on

| `context`    | Each run is on                                                             |
| ------------ | -------------------------------------------------------------------------- |
| `fresh`      | A new thread, titled by the schedule's `name`. The default                 |
| `persistent` | One thread of the schedule's own, or the agent's thread of the given `key` |
| `current`    | The thread given by `thread`, whose conversation it goes on with           |

`thread` alone means `current` and `key` alone `persistent`. With `fresh`, `workspace: "worktree"`
leaves one worktree per execution. The nightly example uses `retain: "run"` to remove it when
the run ends, so the agent should push any changes it needs to keep before finishing.
An agent with a `data` schema needs a thread that is there, as a schedule has no creation data.

### What its runs are dispatched with

`model` with `options` (or `models`), `instructions`, `workspace`, `ref`, `access` and
`permissions` are a dispatch's, over the agent's own. They are checked against the catalog as each
run is dispatched, not when the schedule is made. `timeout` is how long each run may take in all,
from when it starts to work: waiting in the queue does not count, waiting for children or a usage
limit does. A run past it is cancelled (reason `timeout`) and its execution failed. It is also the
limit of its turns, instead of `turnTimeout`: they get 5 seconds more, so a run that is late is
stopped and never goes on to its next model.

### Executions

Each time it is due, and each trigger, is an execution: `{ id, trigger, scheduledFor, state, reason?,
error?, runs, startedAt?, endedAt? }`. Its `state` is `queued`, `running`, `retrying`, `skipped`, or
how its last run ended. The schedule itself has `nextRunAt`, `lastRunAt`, `lastRun`, `lastOutcome`,
`consecutiveFailures` and `executions`, the count.

- `overlap` is what a time that comes while an execution has not ended does: `skip` runs nothing,
  `queue` runs it after (100 wait at most), and `allow`, the default, runs it at once. Runs on one
  thread wait for each other whatever it says.
- `misfire` is what the times that passed while no worker ran come to: `once`, the default, is one
  execution for all; `skip` is none (a time is missed once it is a minute late); `catch-up` is one for
  each, the latest 100 at most. `catch-up` does not go with `overlap: "skip"`.
- `retry: { max, delay }` gives an execution up to `max` (10 at most) more runs while its run fails
  or is interrupted. The first waits `delay` (a minute by default) and each next one twice as long, up
  to a day.
- `suspendAfter: n` stops the schedule once `n` executions in a row failed, each counted once,
  after its retries. One that is cancelled counts neither way.
- `notify: { thread, on }` starts a run on `thread` that says how an execution ended: `on` is
  `always` (the default), `failure` or `never`. The thread is one of the schedule's project, of an agent
  that answers in text. An execution skipped is not told.

### Stopping and starting

- A schedule that is not enabled says why in `stopped.reason`: `paused`, `completed` (its one time, or
  `maxExecutions`), `expired` (`until`), `failures` (`suspendAfter`), `thread` (archived or deleted),
  `cancelled` (the run it belongs to was), `limit` (its tree's `maxRuns`), or `error` (it can never be
  dispatched: its agent is gone, its thread another agent's).
- `pause` also ends what waited: a time in the queue is `skipped`, a retry stays `failed`. A run
  under way goes on. A paused schedule may still be triggered.
- `resume` starts one that stopped, whatever stopped it, with no failures counted; its next time is
  counted from now. One past `until` or `maxExecutions` needs a later limit first.
- `update` changes what is given, and `null` takes a setting away. One of `at`, `every` and `cron`
  replaces when it fires, and one of `context`, `thread` and `key` the thread. The agent stays. A run
  under way is not changed; what waits runs with the new settings.
- A schedule whose harness is not there now (signed out, removed), or whose model is not listed, is
  tried again rather than stopped.

A due schedule fires as a run with origin `{ kind: "schedule", schedule, scheduledFor, execution }`
and input `{ kind: "schedule", schedule, text }`, written in the transaction that moves the
schedule on, so it cannot fire twice for one time. The run that tells a `notify` thread has the
same origin with `notify: true`.

### Schedules an agent makes

With the `schedules` toolkit an agent schedules messages to its own thread and the threads it
started. Such a schedule belongs to the run that made it: each run it fires has at most that run's
access, approvals and toolkits, is in its tree and counts against its `maxRuns`, and the schedule
stops when that run is cancelled ([orchestration.md](orchestration.md#runs-another-run-caused)). It
may not choose the model, workspace or access.

A host may also let it make schedules that stand on their own, which go on after that run:
[toolkits.md](toolkits.md#schedules).

A harness's agent may also go on by itself, once a command it left running ends: that is a run too
([harnesses.md](harnesses.md#work-an-agent-leaves-running)).

## A budget

```ts
await nest.dispatch(lead, { message, budget: { cost: 5, tokens: 20_000_000 } }); // $5, or 20M tokens
```

A budget is for the run and every run it leads to, together: its children and theirs, the runs of its
schedules and follows, a job's agents, whatever model each is on. An agent may have one too (`budget`), for each
run of it no other led to, a schedule's say; a dispatch lowers it, and cannot raise it.

- Once either limit is reached, none of them starts another turn, and nothing is added: an agent is refused
  a child, and a run that needed one more turn (to be reminded of its result, to read what its children did) fails
  with `budget`. What was answered by then is kept.
- A turn is counted once it has ended, as harnesses tell what it used only then, so those under way go
  past the budget. `turnTimeout` bounds how far one may go.
- `cost` is what the harness says, or what [`nest.usage.setPrice`](models.md) makes of the tokens. **A
  model with neither counts as nothing**: set a price for it, or give `tokens`.
- `nest.usage.totals({ rootRun })` tells what was used so far.

## Being told when something is over

`notify: { thread, message }` on a dispatch tells a thread when its run has ended, and
`nest.follows` when any runs, threads or outside events are over: [follows.md](follows.md).

## Runs started by runs

With the `orchestration` toolkit an agent starts threads of other agents, waits for them (its run
suspends as `waiting_children`), reads and cancels them. What a child may do, and what it runs on: [orchestration.md](orchestration.md).
`nest.runs.children(id)` lists a run's children, and `nest.runs.list({ parentRun })` or
`{ rootRun }` a run's children or its whole tree.

Where your code decides the order instead of a model, a [job](jobs.md) starts agents, does work of its
own and waits for people, and goes on where it was after its process stopped.

## Requests

With `permissions: "ask"`, what the harness asks leave to do opens a request, and the turn waits
for an answer:

```ts
const run = await nest.dispatch("fixer", { key: "issue-42", message, permissions: "ask" });

const [request] = await run.requests.pending();
await run.requests.answer(request.id, { outcome: "allow_once" }); // or "allow_always" | "reject"
```

- A request has Nest's own id (`req_...`), its `kind` (`approval` or `question`), and the
  harness's request as its `payload`. Its events are `request.opened`, `request.resolved` and
  `request.cancelled`.
- `nest.requests.list({ project?, thread?, run? })` lists every open one;
  `nest.requests.answer(id, answer)` answers one, from any process.
- A request answered twice, or one that is not open, is an `UnknownRequest`; an answer of the
  wrong kind, or one its questions do not take, is `InvalidAnswer`.
- A turn that ends, is cancelled or times out cancels its open requests.
- `POST /requests/:id` over HTTP, `answer_request` over MCP,
  `nest answer <request> allow|allow-always|reject` from the CLI.

### Questions

With `permissions: "ask"`, an agent whose harness has `questions` may ask the person something: a
request of kind `question`, whose `payload` is a `QuestionRequest`, with one or more questions,
each answered from its `options` or in free text ([harnesses.md](harnesses.md#question-types)).
The answer is a `QuestionAnswer`, by each question's `id`:

```ts
const [request] = await run.requests.pending();

if (request.kind === "question") {
  await run.requests.answer(request.id, { answers: { scope: "parser", tests: ["unit", "e2e"] } });
  // or decline: { answers: {}, cancelled: true }
}
```

- An answer is a `RequestAnswer`: a `Decision` (`{ outcome }`) for an approval, a `QuestionAnswer`
  (`{ answers, cancelled? }`) for a question. One with both is neither.
- An option is named by its `id`; a list answers a `multiSelect` question; text answers one
  without options, or with `allowFreeText`.
- Under `auto` nobody is there to answer, so the session is given no way to ask.
- Over MCP, `answer_request` takes `answers`, or `outcome: "reject"` to decline.

## Supersede

`supersede` replaces work in flight for the same purpose on a thread:

```ts
await nest.dispatch(review, {
  key: "acme/app#42",
  message: "Review the latest push",
  supersede: "head",
});
```

The thread's unfinished runs dispatched with the same `supersede` key, running or queued, are
cancelled (`cancelled`, `reason: "superseded"`, `supersededBy` the new run), from any process. A
dispatch without the key neither cancels nor is cancelled by keyed runs.

## Idempotency

`idempotencyKey` (a webhook's delivery id) keeps a repeated dispatch from running twice:

```ts
await nest.dispatch(triage, { key: GitHub.key(issue), message, idempotencyKey: deliveryId });
```

- A second dispatch with the key, for the same agent in the project (and thread, when it names
  one), gets the first one's run, from any process and after a restart on SQLite.
- With `idempotency: "retry"` (the default), a run that failed, was cancelled or was interrupted
  frees its key, so a retry runs again. With `"once"`, the key's run is returned whatever it ended
  in: a message is answered at most once. Give the agent `onInterrupted: "report"` as well.
- A steer has a key of its own, [per run](#steering).

## Storage, workers and clients

| Storage        | Import                          | Behavior                                                             |
| -------------- | ------------------------------- | -------------------------------------------------------------------- |
| `memory()`     | `@anyrange/nest/storage/memory` | The default. In this process only, gone when it exits                |
| `sqlite(file)` | `@anyrange/nest/storage/sqlite` | A SQLite file (`node:sqlite`), shared by every process that opens it |

One process at a time is a store's worker: it holds a lease in the store, renewed while it
lives, and is the only one that opens harness sessions and runs runs. Every other process on the
same store is a client: it writes commands (a dispatch as a `queued` run, a cancel, a steer, an
answer, a change to a thread) and reads what the store has. So a `nest run` beside a `nest serve` queues
its run for the server's worker and follows it, without the deltas; `nest thread ls` and
`nest cancel` need no server.

`role` says which a Nest may be:

- `"auto"` (the default): the worker when no other process is, a client otherwise, and the
  worker when that one's lease runs out (30 seconds after it last renewed, `lease`).
- `"worker"`: it must be; it fails to start (`WorkerUnavailable`) while another process is.
- `"client"`: never.

`await nest.role()` says which it is now. A memory store is always its own worker.

### A client's harnesses

The store has the [providers a person set up](harnesses.md#providers-a-person-sets-up), which every
process has. The harnesses given in code are each process's own, and it changes only those
(`nest.harnesses`). Where a client's differ from the worker's:

- the client's `catalog`, `planUsage` and `harnesses.names` answer of the client's own, and its
  dispatches are checked against them: a model on a harness only the worker has is refused
  (`unknown_harness`);
- the run runs on the worker's: the harness of that name there, with its settings. Where the worker
  has none, the model is skipped and the run fails over, or fails with an attempt of kind
  `unknown_harness`.

So give every process of a store the same harnesses, by the same names, and make a change in each:
in the worker for the runs, in a client for what it shows and takes, and for when it takes over.

## Crash recovery

`nest.close()` gives the lease up; a worker that dies loses it when it runs out. The next worker
(a client taking over, or a new process) takes the runs the dead one held, by their agent's
`onInterrupted`:

- `"resume"` (the default for `access: "none"` and `"read"`): a new attempt, resuming the harness
  session where it can, and told its previous turn was cut off. A new session hears the run's own
  turns so far ([Changing models on a thread](#changing-models-on-a-thread)).
- `"report"` (the default for `access: "workspace"` and `"full"`): settles it `interrupted`,
  without running again what may have had side effects.

A steer the dead worker had given a harness, with no answer yet, is `uncertain` and not sent again;
one it had not goes to the run's turn if it is in one again by then, and is otherwise queued as the
thread's next message ([Steering](#steering)).

A [job](jobs.md) is always taken up again: its finished steps are kept, and each step says what
happens to it when it was cut off.

A paused run is resumed at its reset whatever its `onInterrupted`, and a queued run simply runs.
So is a run whose worker stopped after taking it up again (a reset, its children's outcomes, a
recovery) and before its next turn started: nothing of that turn was done yet.

A worker that loses its lease without dying (it was paused past it, or the store kept failing)
finds out at its next write: it stops its runs without writing anything more for them, and
becomes a client. The next worker recovers them as above.
