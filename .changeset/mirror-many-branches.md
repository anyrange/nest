---
"@anyrange/nest": patch
---

Fix worktree mirrors failing on repositories with more than 32 KB of branch refs. Mirror setup and migration now read `git for-each-ref` without output truncation and delete stale heads in one `git update-ref --stdin -z` transaction.
