---
"@anyrange/nest": minor
---

An agent may take a `runData` schema, and a dispatch give this run's own `runData` (`--run-data`, and over HTTP): recorded with the run and passed to its tools and its `check` as `context.runData`, never to the model. Where `data` is the thread's and never changes, each run on a thread has its own. A host that builds a tool's or a check's context itself, as in a test, now gives `runData` too.
