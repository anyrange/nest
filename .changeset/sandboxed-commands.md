---
"@anyrange/nest": patch
---

Claude Code below `full` access no longer has a shell command refused because it could not analyse it: a long one (a file written by heredoc, over about 10,000 characters) or one with a quoted `$(...)`. It asks leave for those even with `permissions: "auto"`, and runs them in its sandbox all the same, so Nest now allows them; the request says so (`sandboxed`). Where an administrator's settings for Claude Code may change the sandbox, they are still refused.

Its sessions are also told that "User refused permission to run tool", which its adapter answers whatever the reason, is a rule and not a person's decision, and to reach the goal another way.
