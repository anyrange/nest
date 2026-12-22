---
"@anyrange/nest": patch
---

`runs.list` with `since` or `limit`, and a dispatch with an `idempotencyKey`, no longer read every run in the store. The SQLite schema is version 5: a store is brought to it when it is opened, and an older Nest then refuses that file.
