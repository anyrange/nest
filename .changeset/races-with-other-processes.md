---
"@anyrange/nest": patch
---

Two races are fixed. A child run on another machine no longer fails when the connection drops right after the machine took it: it is waited for, as at any other time. And a run in a worktree of a repository by its URL no longer fails with `bad object worktrees/…/HEAD` when another process is making a worktree of the same repository.
