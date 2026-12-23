---
"@anyrange/nest": minor
---

Jobs: `defineJob` (`Job.make` in Effect) defines work in code instead of a prompt. A job starts agents (`job.agent`), does work of its own (`job.step`), asks a person (`job.ask`) and waits (`job.sleep`). What each step came to is kept in the store: a job whose process stopped goes on where it was, without doing its finished steps again, and one that waits holds no process and no place under `maxConcurrentRuns`. It is dispatched, scheduled, cancelled, read and started by other agents as an agent is.

A run and a thread have a new state, `waiting` (a job that waits for a person or a time), and a timeline a new item kind, `step`: a switch over either that has to be complete needs a case for it.
