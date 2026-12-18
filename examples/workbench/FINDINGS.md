# Findings: Nest as the orchestrator of a T3 Code–style app

What building `examples/workbench` showed about Nest (0.x, this branch): where it carried the
product, and where it was awkward, missing or broken. Each entry says what was tried as a
product, what happened, what is missing, where, and how much it matters:

- **high**: a product would ship a wrong or surprising behaviour, or cannot build the feature.
- **medium**: the feature works, with a workaround a product should not need.
- **low**: friction or polish.

Everything here was seen running, unless it says otherwise. The app uses only the public entries
(`nest`, `nest/acp`, `nest/pi`, `nest/storage/sqlite`, `nest/testing`, `nest/schemas`); it never
reached past them.

## Status against 0.9.0

These findings were written against 0.8.1. The 0.9.0 changes landed on `main` before this
example did, and by their changeset they answer several entries below. The workbench has not been
re-run to confirm any of it and still carries its workarounds (its own `/api` read routes, the
agent declared at `workspace`, its buffered partial text), so each line is what 0.9.0 says, not
what was seen:

- **1** (child model): a child of an agent with no models of its own runs on its parent's models
  and settings.
- **2** (child access): a child whose agent's access is above its parent's runs at the parent's
  instead of being refused.
- **3** (silent failures): `openTimeout` (90 seconds) fails a session that never opens. Whether
  an exit now carries the harness's stderr was not checked.
- **4** (HTTP surface): routes for threads, runs, requests and workspaces exist.
- **5** (feed): `GET /events/head`, `?after=now`, a `: sync <gseq>` comment and a keepalive.
- **6** (streamed text): `run.interrupt()` ends a turn with what the agent had said, and
  `threads.timeline` gives a thread as a chat shows it. An offset on each delta was not checked.
- **8** (timings): runs have `startedAt`.
- **10** (schemas): the timeline's and the new events' schemas are in `nest/schemas`.
- **7, 9, 11**: nothing in 0.9.0 names them.

The next step for this example is to move onto those routes and delete the workarounds, which is
also the test of whether they are enough.

## What was easy

Most of the product sat on Nest with little code, and that is the headline:

- Threads, runs, follow-ups, steers, cancels, approvals and child runs are one call each, and
  the event feed has everything a transcript needs, in order, with a cursor.
- Durability came free: a server killed mid-turn resumed the run on its next start
  (`onInterrupted: "resume"`, the worker lease), and the transcript rebuilt from the store. The
  restart scenario recovers a turn in about 2 ms after the new Nest opens.
- `worktree()` gave a thread its own checkout with one option, and `workspaces.list` the path
  and base commit the inspector needs for its diff.
- `scripted` from `nest/testing` was enough to script every scenario (stream, steer, ask, call
  a tool, delegate, fail) without a login. The bench, the server tests and the UI all run on it.
- The catalog's access table (`what each harness can hold`) let the UI disable modes a harness
  cannot enforce, instead of failing at dispatch.

## Findings, by severity

### 1. A child of a run on one model runs on another, often the most expensive (high)

- **Tried**: a thread on `fake/swift` (or any cheap model) with Delegate on, asking for child
  threads, as a user picking Haiku to save money would.
- **Happened**: the children ran on `claude/claude-opus-5-5`. Reproduced on a plain
  `createNest({ harnesses: { claude: claude(), fake } })`: parent `["fake/swift"]`, child
  `["claude/claude-opus-5-5"]`. A child's model is resolved like a fresh dispatch: the agent's
  models, Nest's models, the saved default, then the first available harness's default, never
  the parent run's model (`packages/core/src/Agents.ts:214-247`, `modelsFor`; the child's
  dispatch in `packages/core/src/Delegation.ts` passes no model). In the running server the same
  children once landed on `fake/swift` instead, so which one a child gets also depends on what
  the catalog had discovered by then.
- **Missing**: a child should inherit the parent run's model and effort unless the
  orchestration config names one (`agents: [{ agent, models }]`), and the model a child may use
  should be bounded like its access is. A product cannot fix this from outside: the model is
  not the caller's to pass through `start_thread`.

### 2. A child whose agent declares more access than the parent run has is refused, not clamped (high)

- **Tried**: one agent, `coder`, declared with `access: "full"` (so the user can raise a thread
  to Full access) and delegation to itself; a thread dispatched at `workspace`.
- **Happened**: every `start_thread` failed: "Refused: coder's access (full) is above yours
  (workspace): a child never has more access than its parent."
  (`packages/core/src/Delegation.ts:452-457`). The check compares the agent's declared access
  with the parent run's effective access, so the agent's ceiling decides, not what the child
  would get.
- **Workaround**: the agent declares `workspace`; Full access is given per dispatch, and Read
  only turns delegation off. A product with one agent and an access picker hits this at once.
- **Missing**: clamp the child to `min(agent, parent)` and refuse only when that is below what
  the agent needs, or say in the docs that a delegating agent's declared access is a ceiling the
  whole tree must sit under.

### 3. Real harnesses failed with no reason a user could act on (high, partly environment)

- **Tried**: one short real run in a throwaway repository, `claude/claude-haiku-4-5-20251001`,
  then Sonnet, the default model, and `read`, `workspace`, `full` access; then one Codex run.
- **Happened**: every Claude run failed within a second with `ModelsExhausted`, "Claude Code
  exited." The catalog said Claude Code was installed and signed in; `claude -p` from the same
  shell answered, and `npx @agentclientprotocol/claude-agent-acp@0.115.0` answered
  `initialize` and `session/new` by hand. Whatever made Nest's session exit (the sandbox, a
  session option, the environment this ran in) is not in the run's error, its events or the
  server's log: the harness keeps the adapter's stderr in an error's cause
  (`packages/provider-acp/src/Acp.ts:290-306`) but the "exited" path (`Acp.ts:1230-1238`) has
  none, and `run.failed` carries only `reason`. The Codex run did not fail: it hung, with no
  event, for over four minutes, until it was killed; the only bound is the 30-minute turn limit.
- **Missing**: the last lines of the harness process's stderr in `attempt.failed` (or a
  `problem.reported`), and a first-event timeout for a session that never starts. With these, a
  product could say "Claude Code exited: <why>" instead of nothing. It may be this machine's
  sandbox; the point is that neither Nest nor the app could tell.

### 4. Nest's HTTP surface is not enough for a client, so the app hand-rolls half its API (medium)

- **Tried**: the browser talking to Nest's own routes (`nest.fetch`), as the brief asked.
- **Used**: `GET /events` (the feed), `GET /catalog`, `POST /runs/:id/steer`,
  `POST /runs/:id/cancel`, `POST /requests/:id`, proxied under `/nest/*` with a token only the
  server holds (`server/app.ts`).
- **Missing**, so under `/api/*`: listing threads (by project) and a thread's runs, a thread's
  export, open requests and workspaces, archive and delete. And `DispatchBody` has no
  `workspace` or `toolkits` (`packages/core/src/Http.ts:38-64`), so a thread in a worktree, or
  with orchestration turned off, cannot be started over HTTP at all.
- **Effect**: every product writes the same read routes. The plain API has them all
  (`nest.threads`, `nest.runs`, `nest.export`, `nest.requests`, `nest.workspaces`); `Http.ts`
  could expose them read-only.

### 5. The feed has no "now", no caught-up marker and no heartbeat (medium)

- **Tried**: a page load: a snapshot of the rail and the open thread, then the feed after it.
- **Hard**: there is no way to ask for the current `gseq` without reading the feed. The server
  reads every stored event since 0 at boot to learn its cursor (`server/app.ts`, the
  `following` loop); with a large store this is a full scan on each start. Nothing marks where
  replay ends and live begins, and the SSE stream sends no keepalive, so the server writes its
  own `: connected` comment and a client cannot tell a quiet feed from a dead one.
- **Missing**: `nest.events.cursor()` (or the cursor in `threads.list`), `after: "now"`, a
  caught-up event, and SSE comments every few seconds.

### 6. Streamed text is not in the store: a reload mid-message, or a stop, loses it (medium)

- **Tried**: reload in the middle of a turn; stop a turn mid-message.
- **Happened**: deltas are live only (by design), so a page loaded mid-message has no text
  until `message.completed`. The server keeps the text so far itself (`server/recorder.ts`,
  `partials`) and sends it with the snapshot. A cancelled turn stores no message at all
  (`run.cancelled` after `tool.completed`, no `message.completed`), so what the user watched
  stream is gone after a reload.
- **Also**: a live delta has no sequence of its own, only `after` (the last stored `gseq`). A
  client that gets a snapshot's partial text and buffered deltas cannot tell which deltas the
  text already has: the first version of the UI printed "You You You asked". It now drops
  buffered deltas of an item the snapshot has (`web/src/transcript.ts`, `inSnapshot`), which
  can lose a few words until the stored message arrives.
- **Missing**: an offset or index on each delta, and either a stored partial message on cancel
  or a `thread.partials()` read.

### 7. No place in the store for the product's own state (medium)

- **Tried**: projects (a name and a path), and the bench's live-only facts (first token from
  deltas), which must survive a restart.
- **Happened**: the store has no table, key-value or event type for an app, and AGENTS.md says
  state must be events in the store, "never a file of its own". The app keeps
  `projects.json`, `scenarios.json` and `bench-live.json` beside `nest.db`. A Nest "project" is
  only an id on a thread, not a record with a path, so the app's project is its own.
- **Missing**: a small metadata API (`nest.store.put(namespace, key, value)`), or project
  records with data.

### 8. A run's timings must be derived from events (low)

- **Tried**: the bench: time to first event and first token, run duration.
- **Happened**: a run has `createdAt`, `updatedAt` and `endedAt` (`packages/core/src/Store.ts:225-227`)
  but no `startedAt` (when a worker took it) and nothing about its first event, so every
  metric comes from watching the feed. First token is only measurable live; a run read later
  has only its stored `message.completed`, which the bench marks as approximate.
- **Also**: `run.wait()` can return before the feed has delivered the run's end: a client that
  stops following right after `wait()` misses `run.succeeded` (`test/transcript.test.ts` waits
  for it on the feed for that reason).

### 9. The catalog's first read blocks for about 30 s (low)

- **Tried**: open the app on a machine with Claude Code, Codex and Pi installed.
- **Happened**: the first `GET /catalog` took 30 s (probing every harness); later ones take
  under 10 ms. The new-thread view has no model list until then.
- **Missing**: a catalog that answers at once with what it knows (installed, unknown auth) and
  says when it is done, or a `catalog.warm()` to call at boot.

### 10. Event types the client needs are not in `nest/schemas` (low)

- **Tried**: decoding the feed in the browser with Nest's own schemas, not casts.
- **Happened**: `nest/schemas` has `Event`, `SessionEvent` and `FeedEvent`, but not a catalog
  entry, nor `turn.steered`, `attempt.failed`, `attempt.skipped`, `context.handoff` or
  `run.wait_armed`; `shared/api.ts` copies them. Importing `nest/schemas` in the browser also
  pulls Effect and core modules: the web bundle is 412 kB (130 kB gzipped).
- **And** the SSE events are named by type (`event: message.delta`), so `EventSource` only
  delivers types it was told to listen for; the app parses the stream with `fetch` instead
  (`web/src/api.ts`, `follow`). One event name with the type in the data would let
  `EventSource` work.

### 11. Smaller things (low)

- `scripted()` always labels its harness "Scripted" (`packages/nest/src/testing.ts:278`); the
  catalog showed "Scripted" until the app renamed it in the UI.
- Continuing a thread, the app passes its `project` again to be safe; whether Nest needs it
  (it has a `wrong_project` error) was not checked.
- Codex cannot hold `workspace` with `ask` (the access table says so); the UI disables Ask
  first for it. Correct, but a product has to read the table to know.

## Not verified

- No real model completed a turn in this environment (finding 3). Everything else above was run
  on the scripted harness, in the UI, over HTTP and in `test/`.
- Pi was not tried with a real model.
