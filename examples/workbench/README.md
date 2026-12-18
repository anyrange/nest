# Workbench example

A local web app for driving coding agents on your own repositories, in the shape of T3 Code,
with Nest as its only orchestration layer, and a bench that measures Nest while it runs. It is
also an experiment: [`FINDINGS.md`](FINDINGS.md) records where Nest was awkward, missing or
broken for a product built on it.

```sh
pnpm --filter workbench-example dev            # http://127.0.0.1:4400, the UI served by Vite
pnpm --filter workbench-example build && pnpm --filter workbench-example start
```

`server/main.ts` takes `--port` (or `PORT`), `--data` (or `WORKBENCH_DATA`, default
`.workbench/` here) and `--no-fake`. It listens on loopback only and has no sign-in.

## What it does

- **Projects**: add a local directory (a git repository or not); they are listed in the rail.
- **Threads**: a thread per conversation in a project, on a harness, model and effort from
  `nest.catalog()`; replies stream (text, reasoning, tool calls, approvals, steers) as turn
  items; follow-ups; Esc stops the turn, Enter while it runs steers it, ⌘Enter queues a
  follow-up; ⌘K starts a new thread.
- **Durability**: the store is sqlite (`<data>/nest.db`). Reloading the page in the middle of a
  turn shows what it has said so far; restarting the server in the middle of a turn resumes it
  (the agent has `onInterrupted: "resume"`).
- **Workspaces**: a thread works in the project's directory, or in a git worktree of its own
  (Nest's `worktree()`), chosen when it starts.
- **Child runs**: with Delegate on, the agent has Nest's orchestration toolkit; the threads it
  starts are nested under their parent in the rail, and openable.
- **Access**: per thread, Read only, Ask first (each edit or command waits for an approval in
  the transcript), Edit workspace or Full access. Modes a harness cannot hold are disabled.
- **Inspector** (⌘I): the thread's changes as a git diff per file, and its runs.
- **Bench**: per run, the time to its first event and first token, duration, stored and live
  events, tools, attempts, recoveries, steers, approvals, tokens, outcome; and six scripted
  scenarios, each on a Nest of its own in a temporary repository: concurrent threads, a parent
  with children, an interrupt, a steer, an approval round trip and a restart mid-turn. They run
  on the scripted harness (no login, no network), or on a real model chosen in the bench.

## The scripted harness

Unless `--no-fake`, the catalog has a `fake` harness (`server/fake.ts`, `scripted` from
`nest/testing`). Words in a message choose what it does: `/slow` streams for a while (to stop,
steer or restart), `/edit` asks to edit, then appends a line to `WORKBENCH.md`, `/children 3`
starts three child threads and waits for them, `/fail` fails.

## How it is built

- `server/app.ts` owns one `createNest()` with the sqlite store, the built-in harnesses and the
  agent `coder` (`server/agent.ts`). Nest's own HTTP surface (`nest.fetch`, with a token only
  the server knows) serves the event feed, the catalog, steers, cancels and answers under
  `/nest/*`; what it has no route for (projects, threads with a workspace and toolkits, a
  thread's snapshot, diffs, the bench) is under `/api/*`.
- `server/recorder.ts` follows Nest's feed for the bench and keeps the text of messages being
  streamed, which Nest does not store.
- `web/` is React, with no other UI dependency; it decodes what the server sends with the
  schemas from `nest/schemas` and `shared/api.ts`.
- `test/` runs the server over HTTP, the scenarios and the transcript fold on the scripted
  harness.
