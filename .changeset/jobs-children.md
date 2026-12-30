---
"@anyrange/nest": patch
---

Jobs and the runs they start:

- A job is no longer suspended between two quick steps while another branch waits: the code's time to go on is counted from the last step that ended.
- A run a job stopped waiting for (in a `Promise.race`, or beside a branch that failed) is cancelled once the job has ended, with the reason `parent_ended`, instead of going on.
- The error of a failed `job.delegate` has the run (`error.run`) and that run's own error (`error.error`, as `nest.runs` has it), or why the dispatch was refused, after a restart too.
