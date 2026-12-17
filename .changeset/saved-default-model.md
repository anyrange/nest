---
"@anyrange/nest": minor
---

Save a default model. `nest.defaultModel.set("claude/claude-opus-5-5", { effort: "medium" })`, `get()` and `clear()`, or `nest model set`, `get` and `clear` from the shell. A dispatch runs on it when neither it, its agent nor Nest's `models` option names one. It is checked against the catalog and kept in the store. With none saved, the first available harness's default model is used, as before.

The catalog lists Claude's models by the ids they run as (`claude/claude-opus-5-5`, not `claude/opus`), and its default model by its id instead of `claude/default`. The short names still work, as each model's `aliases`, and a run records the id.

Fix a model named by a full version running as another one: `claude/claude-opus-5-5` was taken for `claude/claude-opus-5`, and `claude/claude-haiku-5-5` for Haiku 4.5.

Fix a scheduled run past its `timeout` sometimes going on to its next model: the turn's own limit was the same, and could end it first.

The README is shorter and starts from the catalog, and the docs import from `@anyrange/nest`.

**Upgrade all processes sharing a SQLite store together.** Opening the store migrates it to schema version 4. Older versions cannot reopen it.
