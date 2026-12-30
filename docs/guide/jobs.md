# Jobs

A job is work written in code: have an agent do something, render a file, ask a person, publish. It is
dispatched, scheduled, cancelled and read as any run is, with a run and a thread of its own. In place
of a model, your code runs.

```ts
import { createNest, defineJob } from "@anyrange/nest";
import { sqlite } from "@anyrange/nest/storage/sqlite";
import { z } from "zod";

const produce = defineJob({
  name: "produce",
  runData: z.object({ piece: z.string() }),
  run: async (job) => {
    const script = await job.delegate("write", {
      message: `Write a script for a short video: ${job.runData.piece}`,
      model: { provider: "claude", model: "claude-opus-5-6" },
      result: z.object({ lines: z.array(z.string()) }),
    });
    const video = await job.step("render", ({ signal, progress }) =>
      render(script.output.lines, { signal, onFrame: (frame) => progress(`frame ${frame}`) }),
    );
    const review = await job.ask("review", {
      questions: [
        {
          id: "verdict",
          prompt: `Publish ${video.file}?`,
          options: [
            { id: "yes", label: "Publish" },
            { id: "no", label: "Leave it" },
          ],
        },
      ],
    });
    if (review.status !== "answered" || review.answers["verdict"] !== "yes") {
      return { file: video.file, published: false };
    }
    await job.step("publish", () => publish(video.file), { onInterrupted: "report" });
    return { file: video.file, published: true };
  },
});

const nest = await createNest({
  jobs: [produce],
  storage: sqlite(".nest/nest.db"),
});
const run = await nest.dispatch(produce, {
  message: "The video on cats",
  runData: { piece: "cats" },
});
const result = await run.wait(); // typed: result.output is { file, published }
```

What each step came to is kept in the store. If the process stops in the middle of `render`, the next
one starts the code again, gives it the script the agent wrote, and renders again. While the job waits
for the review, for a minute or a month, no process holds it.

## The code runs again from its top

Nest does not freeze your code. Each time the run is taken up (after a wait, after its process
stopped) `run` is called again, and every step that ended gives back what it came to the first time,
at once. So:

- **Anything with an effect goes in a step.** Code between steps is run again: keep it to choosing
  what to do next.
- **What decides the next step comes from a step**, the dispatch or `runData`. A clock, a random
  number or a database read can differ the next time: read it in a step.
- **Each step has a name of its own.** In a loop, put the index in it: ``job.step(`scene-${i}`, ...)``.
  A name used twice fails (`duplicate_step`), and so does one that was another kind of step before
  (`changed_step`).
- **Changing a job's code is safe for a run in progress as far as its finished steps keep their
  names.** A step you add runs, one you remove is ignored, and one you rename is done again.
- **A step gives JSON**: plain objects, lists, strings, numbers, booleans, `null`, or nothing. A
  `Date` or a class instance fails the step (`not_json`) and says where in the value it is. Put a
  file on disk, and give its path.
- While the run waits, the code is let go of where it is: what it awaits never comes, and neither
  its `catch` nor its `finally` runs. Clean up inside the step that made the mess.

Steps may run side by side (`Promise.all`). Do not call `job.step`, `job.delegate`, `job.ask`,
`job.sleep` or `job.wait` inside a step's work.

## The steps

| Call                                  | What it does                                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `job.step(name, work, options?)`      | Does something once, and gives what it gave. `work` gets `{ signal, attempt, progress }`                        |
| `job.delegate(name, options)`         | Has an agent do something, as a child run, and gives `{ output, text, run, thread, worktree? }`                 |
| `job.delegate(name, preset, options)` | The same with a [preset](presets.md), or another job, by its value or its name                                  |
| `job.ask(name, { questions, … })`     | Asks a person, and gives `{ status: "answered", answers, by? }`, `"declined"` or `"timed_out"`                  |
| `job.sleep(name, until)`              | Waits so many milliseconds, or until a `Date`                                                                   |
| `job.wait(name, { signal, … })`       | Waits for a [signal](follows.md#signals), and gives `{ status: "received", payload?, id, at }` or `"timed_out"` |

Beside them, `job` has `message`, `data` (the thread's), `runData` (this run's), `actor`, `project`,
`thread`, `run` and `name`.

- **`job.step`**: `signal` is aborted when the run is cancelled; `progress("frame 40")` goes to whoever
  watches now, and is not kept.
- **`job.delegate`** takes a dispatch's options (`message`, `model`, `result`, `access`, `key`, `timeout`,
  `wrapUp`, ...). To go on
  in a child's thread, give its `thread` to a later step. A child that does not succeed fails the step.
- **`job.ask`** opens a [request](runs-and-threads.md#requests) of kind `question`: it is listed by
  `nest.requests.list()` and answered with `nest.requests.answer(id, { answers })`, from any process or
  over HTTP. The payload's `id` is the step's name. With `timeout` (milliseconds), it comes to
  `timed_out` when nobody answered by then.
- **`job.wait`** takes the first signal of that name sent since the job was dispatched, and the next wait
  for the same name a later one: a loop hears each once. With `timeout` (milliseconds), it comes to
  `timed_out` when none came by then.

## When a step fails

A failed step rejects with a `NestError` (`tag: "JobError"`), and fails the run (`reason: "job"`) if
nothing catches it. Catch it to go on another way. The failure is kept as a value is: when the code
comes to that step again, it fails the same way, without doing the work. To try again, use another
name:

```ts
for (let attempt = 1; ; attempt++) {
  try {
    return await job.step(`upload-${attempt}`, () => upload(file));
  } catch (error) {
    if (attempt === 3) throw error;
    await job.sleep(`before-${attempt + 1}`, 30_000);
  }
}
```

The error of a failed `job.delegate` says what became of the run: `error.run` is its id, and
`error.error` its own error, as `nest.runs` has it. For a dispatch that was refused there is no run, and
`error.error` says why it was. Both are there after a restart too:

```ts
try {
  return await job.delegate("write", writer, { message });
} catch (error) {
  if (error instanceof NestError && error.error?._tag === "ModelsExhausted") {
    return await job.delegate("write-elsewhere", writer, { message, model: other });
  }
  throw error;
}
```

A step whose process stopped in the middle of it is begun again (`attempt` counts from 1), five times at
most, or as often as its `attempts` says. Work that must not happen twice, such as a payment or a post, takes `onInterrupted: "report"`: it
fails with the reason `interrupted` instead, and the job can ask a person whether it went through.

## Waiting

When every step still open is a wait, the run is suspended: `waiting` for a person, a signal or a time,
`waiting_children` for agents alone. It has no process and no place under `maxConcurrentRuns`, and
its thread's next message waits behind it. An answer, a child's end or the time takes it up again, in
whichever process is the worker then.

`run.cancel()` stops the step at work, closes the job's open question and cancels the agents it started.
However the job ends, no agent it started is left at work: one it stopped waiting for (in a
`Promise.race`, or beside a branch that failed) is cancelled then, with the reason `parent_ended`.

## Where a job may stand

A job is started by its value or its name wherever a preset is named.

- **From an agent**: with the `schedules` toolkit, where its host names the job
  ([toolkits.md](toolkits.md#schedules)), or a tool of yours that dispatches it. `delegate` hands out a task
  for a model, and does not start one.
- **On a schedule**: `nest.schedules.create({ preset: "produce", message: "…", every: "1 day" })`.
- **In a project**: `jobs/<name>.ts` with `export default defineJob({ … })`.
- Options that are for a model (`model`, `access`, `workspace`, `instructions`, ...) are refused in a job's
  dispatch (`InvalidDispatch`, `is_a_job`), and so is steering it. Give them to `job.delegate`. A job
  has no limit of its own on how many agents it starts; where an agent in its tree has a
  `maxRuns`, it counts the whole tree.
- Your code runs in the worker's process, with that process's rights: a job is not sandboxed.

## Reading one

A job's thread has a [timeline](runs-and-threads.md#the-timeline) whose items are its steps (`kind: "step"`:
`name`, `status`, `progress`, `value`, `error`, and `run` for a child's) and its questions. The events
are `job.started`, `step.started`, `step.completed`, `step.failed`, and `step.progress` (live only).

## In Effect

`Job.make` from `@anyrange/nest/effect` takes a `run` that gives an Effect, as do its steps, and
durations as a `Duration.Input`. A step fails with a `JobError`.

```ts
import { Job } from "@anyrange/nest/effect"; // and `writer`, a `Preset.make({ ... })`

const produce = Job.make({
  name: "produce",
  runData: Schema.Struct({ piece: Schema.String }),
  run: (job) =>
    Effect.gen(function* () {
      const script = yield* job.delegate("write", writer, { message: job.runData.piece });
      const file = yield* job.step("render", render(script.output));
      const review = yield* job.ask("review", { questions, timeout: "2 days" });
      return { file, review: review.status };
    }),
});
```

One thing differs: an Effect job is interrupted when it is let go of, so its finalizers run at each
wait. Put a resource that must last inside one step.
