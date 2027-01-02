---
"@anyrange/nest": patch
---

A worktree branch named by a function no longer collides with one that differs only in case, or that has branches under it: it takes a suffix. A name under an existing branch (`fix/x` where `fix` is a branch), which git cannot make, falls back to `nest/<id>` rather than failing the run.
