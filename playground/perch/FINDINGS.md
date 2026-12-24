# Where Nest was awkward

What building Perch on Nest 0.9 ran into. Every one was seen in this app, not guessed. Each says
what became of it: fixed in Nest (and Perch's workaround removed), or kept as it is, and why.

## 1. A Claude Code run fails where the catalog says it can run

The catalog reported Claude Code installed, signed in and available, and every run failed in
two seconds: `Claude Code exited (code 127): sh: claude-agent-acp: command not found`.

`claude()` runs the installed `@agentclientprotocol/claude-agent-acp`, which `installedBin`
looks for from `process.cwd()` and from `provider-acp`'s own file. In this repository the
adapter was a devDependency of `packages/nest` only, so neither found it, and Nest fell back to
`npx -y @agentclientprotocol/claude-agent-acp@0.115.0`. Run from inside the pnpm workspace
(`playground/perch`), `npx` takes the copy it finds under the linked `nest` package, whose bin nothing
linked, and `sh` cannot find the command. The published `@anyrange/nest` also listed the adapter
as a devDependency, so every installation went to `npx`.

**Fixed in Nest.** `@anyrange/nest` depends on the adapter (as does `provider-acp`, so the
workspace finds it from the provider's own file) and runs it with Node. "Available" then means
what it says: the catalog asks the machine's `claude`, and the adapter that drives it ships with
Nest, so nothing is fetched at run time. Codex's adapter (a native binary per platform) stays on
`npx`, which now runs in an empty directory of Nest's own (a `package.json` and nothing else), so
no workspace's copy, nor another user's `node_modules` above a shared temporary directory, is
taken. A check that the adapter can be launched, as the catalog's question, was not added: with
the adapter a dependency there is nothing left to find out before the first run.

Perch: no longer `chdir`s to its data directory.

## 2. The timeline fold has no browser entry

`buildTimeline` and `applyEvent` were exported only from `nest/effect`, which loads the runtime.

**Fixed in Nest.** Both are in `nest/schemas`, which loads no Node (the build checks
`dist/schemas.js`).

Perch: imports `applyEvent` from `nest/schemas`; the `perch-timeline` alias is gone. The page's
`tsconfig` keeps Node's types (from the repository's base config): in this workspace TypeScript
checks Nest's sources, and some modules that `nest/schemas` takes schemas from use Node in
functions the page never calls. An installed `@anyrange/nest` gives its declarations instead.

## 3. A delta's `offset` is not used by the fold

`message.delta` and `reasoning.delta` carry `offset`, but `applyEvent` appended the text
whatever it was. A delta folded twice doubled text.

**Fixed in Nest.** `applyEvent` places a message, reasoning or tool-output delta by its
`offset`: one the timeline has adds nothing, one that overlaps the end adds the rest. One after a
gap (pieces missed) is put after what came; the completed text has the whole.

Perch: folds every event with `applyEvent` as it comes.

## 4. A timeline read mid-message has none of the message

Deltas are not stored, so `GET /threads/:id/timeline` during a turn had the message only once
it completed.

**Fixed in Nest.** The worker's process keeps the live events of each item the store has not
completed (and the turn's usage) until the item's own event is stored or the turn ends, and a
timeline read there folds them in. With #3, a feed that goes on from the timeline's `after`
adds nothing twice. A timeline read in another process than the worker's still has a message
once it is completed: only the worker has its deltas.

Perch: no longer keeps the feed's live events per run.

## 5. A stored error has no words

A run's `error` was the encoded error without its `message` (a getter on the class).

**Fixed in Nest.** A stored error keeps its `message` beside its tag and fields (on the run, in
`run.failed`, and so in the timeline), as the class builds it. Runs that failed before this
change have none.

Perch: shows `error.message`.

## 6. A run that failed before its turn has no model in the timeline

**Fixed in Nest.** The timeline takes the model of each `attempt.failed`: a run no model answered
names the last one it tried.

Perch: shows `run.model`.

## 7. Mounting Nest's routes under a prefix

`nest.fetch` answers at the root. Serving it under `/nest` beside the app's own `/api`, with the
app's token rather than Nest's, meant rewriting each request's URL and headers.

**The token: already in Nest.** `http: { token: false }` is for a host that checks every request
before it reaches Nest's routes, which Perch does. Perch now uses it, and keeps one token.

**A `basePath`: not added.** Stripping a prefix is one line in the host, which has to build a Web
`Request` from Node's request anyway; that conversion, not the path, is what Perch's proxy is
made of. A prefix in Nest would have to be applied to every URL it writes too, for a saving of
one line.

## 8. The feed cannot be read with `EventSource`

**Not changed.** `EventSource` cannot send `Authorization`, and a bearer token in the query
string ends up in logs and history: Nest's routes will not take one there. A page that has a
same-origin, cookie-authenticated proxy could use `EventSource`, but naming each event by its
type is what lets a client listen to some types only, and `data` carries the type anyway. A
`fetch` with a stream reader (Perch's `follow`, about forty lines) reads the feed with headers,
`Last-Event-ID` and all.

## 9. A scripted harness is always "Scripted"

**Fixed in Nest.** `scripted(script, { label })` names it.

Perch: the demo harness is labelled `Demo`, and the window shows each harness's catalog label.

## 10. An agent's context cannot depend on its thread's data

**Fixed in Nest.** An agent's `context` may be a function of its thread's creation data, as its
`tools` and `workspace` are. (Perch's `coder` does not use it yet: its threads' data already
reach the agent through its workspace.)

## 11. No place for an app's own records

Perch's projects are a JSON file in its data directory, beside the store.

**Not changed.** The store is Nest's record of what it runs: events, the projections folded from
them, and the operational state its rules need. A table of an application's own would make it a
general database with Nest's migrations and Nest's schema version, for records Nest never reads.
What belongs to a thread goes in its creation `data`; an application's own records belong in
its own file or database, which may be the same SQLite file under tables of its own.

## 12. The run record is gone from `GET /runs/:id` once it ends

`GET /runs/:id` answers `202 { run, thread, state }` while it runs, then the result.

**Not changed.** `GET /runs/:id` is the route a client polls until the result is there; giving
it another shape would break that. The run's record is in `GET /runs?thread=`, which a client
that shows a thread's runs (Perch's inspector) reads in one request anyway; in code,
`nest.run(id).status()` has it.

## 13. Claude Code shows no thinking

Runs on Claude (Sonnet 5.5 and Opus 5.5 at high effort) had no `reasoning` items at any access
level: recent models send their thinking empty unless the adapter is told to summarize it.

**Fixed in Nest.** `claude()` sets `CLAUDE_CODE_THINKING_DISPLAY=summarized` unless the machine
or the host's `env` sets it, as t3code asks its Claude sessions for `display: "summarized"`.
Measured on Claude Code 2.1.353 at high effort, with a prompt worth thinking about: the display
alone gives `reasoning` items on Opus and Sonnet; `MAX_THINKING_TOKENS` alone gives none. Effort
is not mapped to a thinking budget: a fixed `MAX_THINKING_TOKENS` replaces the model's adaptive
thinking, and the effort already says how much it thinks. A trivial message still has none: the
model skips thinking it does not need.

Perch: `claude()` with no `env`.

## 14. Changing a thread's model or effort reopens its session

Within one thread, a run on another Claude model, or at another effort, reopened the session:
2–3.4 s before the turn, against about 160 ms for one that changes nothing.

**Fixed in Nest.** A harness session may have `setModel`, and an ACP session sets the model and
effort config options on itself between turns, as t3code switches a live Claude session with
`setModel` and its settings. Nest calls it instead of reopening when only the model or the effort
changed. Measured on Claude Code: an effort change 30 ms, a model change 3 ms, against 1.7 s for
the open. It still reopens (resumed) where it must, as t3code's `canApplyClaudeSelectionLive`
does: the harness's default model after a named one, an effort left out after one was set (the
model's own is not known), an access, tool or workspace change, and on Pi, whose sessions have no
`setModel` yet.

Perch: nothing to change; follow-ups after a model or effort change no longer wait.

## 15. A run reads only the threads it started

`read_thread` refused any thread outside what the run started, so a message that mentions
another of the person's threads could not let the model read it.

**Fixed in Nest,** as an option rather than a dispatch's list: the orchestration toolkit takes
`read: "project"`, and then `read_thread` and `list_threads` reach every thread of the run's
project, as t3code's `t3_thread_read` reads any thread. It is the host's choice per agent, since
what a run reaches is a boundary: by default it is still what it started. Reading only: messaging,
waiting and cancelling stay with what it started, and another project's threads stay unseen.

Perch: `coder` has `read: "project"`. The composer's `@thread` mention still attaches the
transcript (it is in the web UI, being reworked); it could send the thread's id and title
instead, and let the model read what it needs.

## 16. An agent cannot start a thread as T3 does

The agent's `start_thread` takes `agent` and a non-empty `message`: no idle thread, no model or
effort, and the new thread is a child of the caller's run. T3's `create_threads` starts top-level
threads, idle when there is no prompt.

**Fixed in Nest** for the model, effort and worktree, as options of the orchestration toolkit
(`models`, `worktrees`); the rest is not changed.

- _A child, not a top-level thread._ The run tree is what bounds and reaches what an agent
  started: `maxChildren`, `maxRuns`, `maxDepth`, the access ceiling, cancelling a parent cancels
  its children, and `read_thread` reaches them. A top-level thread an agent made would be outside
  all of that. Showing a child thread as an ordinary thread is the host's choice, which Perch
  makes.
- _An idle thread._ A child is a run its parent may wait for, cancel and count. A thread with no
  run is something to show, not work, and a host makes it (`threads.create`); an agent's message
  saying the thread waits for the person is the same to the person.
- _Model and effort._ A child whose agent names no models runs on its parent's, which is what T3
  does by default. People name another in the chat ("do it on Opus"), so a host may now let the
  model choose, from the models it allows: what an agent may spend on stays the host's to say.
- _A worktree._ `worktree: true` gives a child one at its parent's commit, and the child's outcome
  names its branch and commits.
- _The agent's name._ It is the address `start_thread` takes; `list_agents` gives a
  `description` beside it, which is where a host says what to call it (Perch does, in `context`).

Perch: `coder` has `models: true`, `worktrees: true` and `message: "project"`, so a thread can also
pass a message on to another.

## 17. A model in the catalog has no context window

Settings lists each harness's models the way Raycast and T3 do, and both show a model's context
window beside it (1M, 272k). Nest's `ModelInfo` has an id, a label, a description and its settings,
but no context size, so Perch shows the number of reasoning levels in its place. The harnesses
know it (Claude Code's model list and Codex's `model/list` report it), and a product needs it
for a context meter as much as for a list.

**Fixed in Nest:** `ModelInfo` has an optional `contextWindow`, and the page of providers shows it.

## 18. Perch kept its own agents and settings of providers

Perch had an `agents.json`, a reader of the ACP registry, a dialog to add an agent and a list of
harnesses and models of its own, which every product on Nest would write again.

**Fixed in Nest:** providers, their installs and the registry are Nest's, read by
`nest.providers.page()` and changed by `save`, and nestcn's `ProvidersSettings` is the screen.
Perch passes one to the other. An `agents.json` from before is moved into Nest's store once.

Found on the way: one provider that is slow to answer (`npx` downloading an agent) held up the
whole page, so a click seemed to do nothing. The page now waits two seconds for each at most and
calls it `checking` until it answers.

## 19. Another machine was another app

Perch worked on the machine it ran on. To work on a second one took another Perch there, a way to
reach its port and a second token, and a phone or a laptop needed all of that for each machine.

**Fixed in Nest:** a Nest keeps the machines it reaches (`nest.machines`), sets a server up on one
over SSH (`nest/ssh`), and passes a client's requests on to it, the app's own routes too. Perch
gives its own backend as that server. Its screens did not change: on another machine they have
another base address.

What Perch had to do: check its own routes with `nest.tokens.caller`, since a request may now be
passed on for somebody who may only read; keep what the page saves for each machine apart; and
leave out what acts on the machine the person is at (a folder dialog, "Open in editor").

Found on the way: `nest/ssh` wanted the server's files when the kind was made, so every start of
Perch would have bundled a server for a machine nobody had added. `server` may now be a function,
called when a machine is first reached.

Kept as it is: one machine at a time. A list of threads across machines would need one feed over
several stores, and a thread belongs to the machine its files are on.
