---
"@anyrange/nest": minor
---

An agent with the `orchestration` toolkit can now correct what it started while it works: `steer_run` adds a message to the turn of a run it reaches, the agents of a job it started among them. The message says it is from an agent and not the user, and it is never queued: `not_taken`, with why, when no turn takes it. An agent may not steer a run that may do more than it.

`run.steer(text, { queue: false })` does the same for a host (`queue: false` over HTTP and MCP, `nest steer --now-only`): a message no turn takes is dropped instead of becoming the thread's next. `SteerOutcome` has the new `not_taken` for it: a switch over it that has to be complete needs a case.

Fixed: a steer queued as a run of its own, for a child started with `notify`, now tells the parent of its end as well. Over MCP, `steer_run` is refused for a run dispatched with more than its agent's own, unless the server has `raiseAccess`, as it was over HTTP.
