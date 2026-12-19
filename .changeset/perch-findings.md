---
"@anyrange/nest": minor
---

What building a desktop app on Nest turned up:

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
