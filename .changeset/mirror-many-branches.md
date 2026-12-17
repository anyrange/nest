---
"@anyrange/nest": patch
---

Fix worktree mirrors failing on repositories with more than 32 KB of branch refs. Fresh mirrors now initialize bare and fetch directly into the mirror refspecs without materializing remote branches under `refs/heads/`, and migrating an existing mirror reads `for-each-ref` without output truncation and deletes stale heads in one `git update-ref --stdin -z` transaction.
