---
"@anyrange/nest": minor
---

Worktrees an agent can start work in, and that give their disk space back:

- `worktree({ setup, copy, teardown })`: a command run in a new worktree before the agent starts in it (`pnpm install`), files git ignores copied to it (`.env`), and a command run before it goes. `createNest({ worktrees: { defaults } })` says them for every worktree. A setup is skipped where an agent with less than `full` access may have committed what is there.
- `branch` names the branch to work on, or is a function that names a new one; `fetch` starts from what the remote has; `sparse` checks out a part.
- Submodules are checked out (`submodules: "none"` leaves them out).
- `nest.workspaces.clean({ idle, archived, merged })`, `POST /workspaces/clean` and `nest workspace clean` remove the worktrees no one needs, and `worktrees: { cleanup }` does it every hour. None in use or with work that would be lost goes, and the thread's next run has its own made again.
- An agent with the `delegation` toolkit may move its own thread to a worktree (`move_to_worktree`).
- `nest run` takes `--branch`, `--base` and `--fetch`.
