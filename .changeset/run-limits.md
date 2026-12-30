---
"@anyrange/nest": minor
---

A run may be given a time to end by, and a kind of run a limit of its own:

- `timeout` on a dispatch and on `job.delegate` cancels a run that worked for longer, with the reason `timeout`. `wrapUp: { after, message }` tells its agent to hand in what it has before that. Time paused for a usage limit does not count.
- `concurrency: { render: 4 }` on `createNest` limits how many runs of a kind work at once, beside `maxConcurrentRuns`; a preset or a dispatch says `concurrency: "render"`. One over it stays queued and takes none of the other places.
