---
"@anyrange/nest": patch
---

A run whose directory no longer exists fails with a `WorkspaceError` (`no_directory`) that names the directory, before any model is tried. It was tried on each model and said only that the harness failed.
