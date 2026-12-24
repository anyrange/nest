---
"@anyrange/nest": minor
---

An agent can choose what the agents it starts run on and where, when its host allows it. The orchestration toolkit takes `models` (the models `start_thread` and `send_message` may be given, with `effort`), `worktrees` (`start_thread({ worktree: true })` gives a child a git worktree at its parent's commit) and `message: "project"` (messages and steers to any thread of the project). A child's outcome names the branch and commits of its worktree, and a thread an agent messages again stays on the model it ran on last.
