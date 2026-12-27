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

**The token: already in Nest.** Perch gives Nest its token (`http: { token }`) and Nest checks it on
its routes; Perch asks `nest.tokens.caller` who calls for its own. There is one token.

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

Perch: the demo provider is labelled `Demo`, and the window shows each provider's label.

## 10. A context cannot depend on its thread's data

**Fixed in Nest.** A `context` may be a function of its thread's creation data, as `tools` and
`workspace` are. (Perch's preset does not use it yet: the data reaches the model through its
workspace.)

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

**Fixed in Nest,** as an option: with `reach: "project"`, the delegation toolkit's `thread_read` and
`thread_send` reach every thread of the run's project, as t3code's `t3_thread_read` reads any
thread. It is the host's choice, since what a run reaches is a boundary: by default it is still
what it started. It cancels only what it started, and another project's threads stay unseen.

Perch: its preset has `reach: "project"`. The composer's `@thread` mention still attaches the
transcript; it could send the thread's id and title instead, and let the model read what it needs.

## 16. A model could not start a thread as T3 does

The tool that starts a thread took the name of an agent the host had defined, so Perch kept one
agent, `coder`, only to have something to name. It took no model, effort or worktree.

**Fixed in Nest.** `delegate` takes a task, and a title, model, settings and worktree where the
model wants them; there is no agent to name. What it starts runs with what the caller runs with.
The rest is not changed:

- _A child, not a top-level thread._ The run tree is what bounds and reaches what a run started:
  its limits, the access ceiling, and cancelling. Showing a child as an ordinary thread is the
  host's choice, which Perch makes.
- _An idle thread._ A child is a run its parent may wait for, cancel and count. A host makes a
  thread with no run (`threads.create`); one that says it waits for the person is the same to them.

Perch: no dummy agent. Its preset lets the model choose any model, and a worktree.

## 17. A model in the catalog has no context window

Settings lists each provider's models the way Raycast and T3 do, and both show a model's context
window beside it (1M, 272k). Nest's `ModelInfo` has an id, a label, a description and its settings,
but no context size, so Perch shows the number of reasoning levels in its place. The harnesses
know it (Claude Code's model list and Codex's `model/list` report it), and a product needs it
for a context meter as much as for a list.

**Fixed in Nest:** `ModelInfo` has an optional `contextWindow`, and the page of providers shows it.

## 18. Perch kept its own settings of providers

Perch had an `agents.json`, a reader of the ACP registry, a dialog to add an agent and a list of
harnesses and models of its own, which every product on Nest would write again.

**Fixed in Nest:** providers, their installs and the registry are Nest's, read by
`nest.providers.page()` and changed by `save`, and nestcn's `ProvidersSettings` is the screen.
Perch passes one to the other.

Found on the way: one provider that is slow to answer (`npx` downloading an agent) held up the
whole page, so a click seemed to do nothing. The page now waits two seconds for each at most and
calls it `checking` until it answers.

## 19. Another machine was another app

Perch worked on the machine it ran on. To work on a second one took another Perch there, a way to
reach its port and a second token, and a phone or a laptop needed all of that for each machine.

**Fixed in Nest:** a Nest keeps the machines it reaches (`nest.machines`), sets a server up on one
over SSH (`nest/remote/ssh`), and passes a client's requests on to it, the app's own routes too. Perch
gives its own backend as that server. Its screens did not change: on another machine they have
another base address.

What Perch had to do: check its own routes with `nest.tokens.caller`, since a request may now be
passed on for somebody who may only read; keep what the page saves for each machine apart; and
leave out what acts on the machine the person is at (a folder dialog, "Open in editor").

Found on the way: `nest/remote/ssh` wanted the server's files when the kind was made, so every start of
Perch would have bundled a server for a machine nobody had added. `server` may now be a function,
called when a machine is first reached.

Kept as it is: one machine at a time. A list of threads across machines would need one feed over
several stores, and a thread belongs to the machine its files are on.

## 20. An app with no agents had to define one

Every dispatch named an agent, and Perch has none: a person picks a model, its settings, an access
and a mode for each message. `coder` was there for the dispatch to name, and the person's choices
were overrides of it. A model was a string, `claude/opus`, taken apart wherever its provider mattered.

**Resolved by the model-first API.** A dispatch says what it runs with, and a model is
`{ provider, model, options }` everywhere: in the composer, the starred models, the ones a new
thread runs on, the runs and the usage. What every message shares is one preset (`server/preset.ts`).

It still needs a name. The window dispatches over HTTP, where a preset can only be named, and a run
that quitting cut off goes on in the next process, which must find the code again. A thread of an
older Perch, whose runs name `coder`, goes on because each message names the preset.

## 21. A timeline did not say who a run was from

A child's end starts a run on its parent's thread, and so does a schedule, a follow or another
thread's message. The timeline had only the prompt, so the window showed Nest's words as the
person's own.

**Fixed in Nest.** A `TimelineRun` has the run's `origin`.

Perch: only a person's message is a bubble; any other is shown under the thread, or the thing, it
came from.

## 22. What is still awkward about child threads

Open in Nest:

- _No child without its end told._ `delegate` either waits or tells the parent when the child ends.
  A thread started for the person wakes the thread it was started from, for a turn nobody asked for.
- _The words name the preset and the ids._ What a parent is told of a child begins "perch, thread
  thr_…", where the title would do. The window shows it to the person.
- _A thread has no model._ To label a child thread with its model the window reads its runs
  (`GET /runs?parentRun=`).

## 23. Compacting a thread whose preset is gone does nothing, and says nothing

`threads.compact` answers `{}` for a thread whose last run names a preset the Nest no longer has, as
it does when there is no session to compact. Perch says "Compacted". It is so for an older
Perch's threads until their next message.

**Open in Nest:** it could fail with `UnknownPreset`, as a dispatch does.

## 24. A paused run did not say until when, nor a child's end whose it was

The timeline had `paused` with no time, so the window could not count down to the reset. What a
parent is told of its children was text alone, so a row for each, with its answer, meant parsing it.

**Fixed in Nest.** A `TimelineRun` has `pausedUntil`, and `children`: what each came to, and what
others ask.

Perch: `LimitPause`, and a row for each thread that ended.

## 25. Taking over from a paused run is two calls, and stops its children

A paused run holds its thread, so a message on another model waits behind it. Perch sends the
message, then cancels the paused run; the new one is told what that had done. Cancelling a run also
cancels the children it started, so Perch asks first where some still work.

**Open in Nest:** a dispatch that takes the place of a paused run, and its children with it.

## 26. Usage is summed by one thing at a time

A chart of cost by day, split by provider, needs both at once. `nest.usage.totals` groups by one, so
it would be a call for each day, each reading every run since. Its sums also keep `inputTokens` as
each harness counts it, with what was cached inside or beside, so tokens by type do not add up.

Perch reads the runs and sums them itself (`server/usage.ts`), with Nest's rule for cached tokens
written again. Prices set with `nest.usage.setPrice` are not in it: Perch sets none.

**Open in Nest:** `totals` by two keys, and the input no cache had as a field of its own.

## 27. A plan's limits have no past, and no length

`nest.usage.limits` tells how much of a window is used now and when it resets. How it got there is
in no record, and how long the window is only in its id (`five_hour`). Perch knows the lengths by id,
and its forecast is from the average pace since the window began, not the last hours'.

**Open in Nest:** a window's length, and its readings kept.
