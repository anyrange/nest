---
"@anyrange/nest": minor
---

What a chat app needs from Nest, on every harness that can do it:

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
