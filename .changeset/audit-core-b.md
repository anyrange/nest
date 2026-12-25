---
"@anyrange/nest": minor
---

About forty bugs fixed in how Nest runs agents, tools, worktrees, sign-ins and machines. Those you may have met:

- An agent is shown the fields of a result or a tool input that is a union, a class or a named struct. One that is no object at all is refused where it is defined. A tool whose output is no object no longer hides every tool from an MCP client.
- Removing a worktree without `force` keeps new files that git was set to hide, and a branch whose commits git cannot count. Nest started from a git hook works on its own repository.
- A page of providers that reads again on each change no longer loops when a built-in agent is not installed.
- A stray file beside the skill folders is passed over, and a skill's description may run over several lines.
- A run is cancelled when the cancel meets it as it begins to wait or pause, or while it waits for another process's repository lock. A tool call that was cut short keeps its command and output.
- The workspace limit follows links whose target is not there yet, and refuses search patterns that climb out of it. With `access: "none"` and the network on, Claude Code's web tools work.
- The effort a dispatch asks for goes before the one in the agent's or Nest's list of models.
- An agent reads and cancels a run it started by messaging another thread, and no longer reaches that thread's schedules.
- A refused change to a provider leaves its secret alone, two processes' changes to one provider are both kept, and a machine added twice at once keeps its token. A machine behind a proxy that answers for it is not `ready`.
- A `lease`, a `cooldownMillis` or a limit that is no usable number is refused, or held to the most there is.

Gone from `@anyrange/nest/effect`, each with nothing that used it: `Workspace.check` and the `maxOutput` and `stdin` of its commands, `Tool.isTool`, `Toolkit.BuiltinTool`, `Events.ThreadId` and `Events.RunId`, the schema types that `Schemas` passed on, the catalog's `maxAge` (an answer is kept for 5 minutes), and the `base` of `Machines.addressOf`. A toolkit's `release` that fails is run again. New: `Models.refOf` and `Models.harnessOf`.
