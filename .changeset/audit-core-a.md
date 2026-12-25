---
"@anyrange/nest": minor
---

An audit of the core: the stores, the HTTP routes, the remote client, threads, schedules, follows, jobs and the timeline.

Fixed, among others:

- A message is in its place in the timeline when a steer or a tool came while it was written, and a run's usage and context are told alike live, on a read and after a rollback. A page with a `limit` has every run that has not ended.
- Aborting the signal of a `dispatch` before it has come back cancels the run. `wait()` says `failed`, with the error, when a result schema's own code throws, and no longer `interrupted`.
- A remote client sends its own `headers` (a proxy's) when it checks which Nest answers, takes an `app` address without a last slash, and asks for the usage since ever.
- `GET /catalog` names an account only to who may set providers up. `POST /runs/:id/cancel` needs no body, and an unknown state of a follow is refused.
- Records read from a store are frozen: changing one no longer changes the store. A transaction interrupted as it opens no longer blocks the next one.
- A dispatch or a schedule with a time that is no date is refused (`invalid_time`).

Gone:

- `schedules.enable` and `schedules.disable`, with their routes: use `resume` and `pause`.
- For those who write a store or read one directly: `signals.last`, `outbox.nextDue`, `leases({ expired })`, `claim({ limit })` and a driver's `close`.
- `ref` and `head` of a checkpoint in the timeline, and the request schemas `Http` exported.
