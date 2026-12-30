# Delegation

An agent can hand work to other agents: start a task on a thread of its own, go on, and be told when
it ends or asks something. These are the tools of the `delegation` [toolkit](toolkits.md), switched on
with one word:

```ts
await nest.dispatch({
  message: "Review this branch: one agent for each package, then tell me what matters.",
  access: "read",
  toolkits: { delegation: true },
});
```

Nothing is set up first: the agent says what the task is and, if it wants, which model does it. A
task runs with its parent's own setup (tools, MCP servers, skills, directory) and never has more
access than its parent.

This is for work a model divides. For steps your code knows beforehand, write a [job](jobs.md).

## The options

```ts
import { definePreset } from "@anyrange/nest";

const lead = definePreset({
  name: "lead",
  instructions: "Split the review by package, and merge what the reviewers find.",
  toolkits: {
    delegation: {
      models: [
        { provider: "claude", model: "claude-opus-5-6" },
        { provider: "codex", model: "default" }, // any model of Codex
      ],
      preset: "reviewer",
      maxChildren: 4,
    },
  },
});
```

| Option        | Default      | What it is                                                                                                                                             |
| ------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `models`      | `"any"`      | The models it may choose for a child: any that can run now, `"inherit"` (its own, no other), or those listed (`model: "default"`: all of the provider) |
| `worktrees`   | `true`       | Whether it may give a child a git worktree of its own                                                                                                  |
| `preset`      | its own      | The [preset](presets.md) its children run with                                                                                                         |
| `data`        | the parent's | `(parent, { machine }) => data`: makes a child thread's creation data from this one's, for a preset that takes some                                    |
| `reach`       | `"started"`  | The threads it reads and messages: those it started and theirs, or every thread of its `"project"`                                                     |
| `machines`    | none         | The [other machines](#a-child-on-another-machine) it may start children on, by name, or `true` for any                                                 |
| `maxDepth`    | 2            | How deep the tree of runs goes                                                                                                                         |
| `maxChildren` | 8            | Children of one run                                                                                                                                    |
| `maxRuns`     | 32           | Runs in the whole tree, the root among them                                                                                                            |

A `preset` that does not exist is refused at once (`invalid_toolkits`; `bad_toolkit` when Nest starts),
unless the toolkit has `machines`: a machine may have it alone.

## The tools an agent gets

| Tool               | Input                                                                                        | What it does                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`     | optional `search`                                                                            | What it may delegate with: its own model, the models there are with their settings, its access, worktrees, machines, and how many children and levels are left                      |
| `delegate`         | `task`, optional `title`, `role`, `target`, `isolation`, `base`, `access`, `mode`, `machine` | Starts the task on a thread of its own, and returns at once with its `thread` and `run`                                                                                             |
| `move_to_worktree` | `message`, optional `base`                                                                   | Moves its own thread to a [worktree](workspaces.md#moving-a-thread-to-one): its next turn starts there with `message`. Not for a child, nor for an agent that answers with a result |
| `thread_send`      | `thread`, `message`, optional `mode` (`queue` or `steer`), `reply` (`async` or `wait`)       | Gives a thread its next message, or [steers](#steering) the turn it is in                                                                                                           |
| `thread_read`      | optional `thread`, `messages`                                                                | A thread's state, its last messages with their answers (10, at most 50) and its open questions; without `thread`, lists the threads                                                 |
| `thread_cancel`    | `thread`, optional `reason`                                                                  | Stops what a thread does and what waits on it, with all that started from it                                                                                                        |
| `pending_request`  | optional `request`, with `answers` or `decline`                                              | The [questions](#what-a-child-asks) its children wait on; answers one                                                                                                               |
| `notify_when`      | optional `runs`, `threads`, `signals`, `mode`, `message`, `timeoutSeconds`                   | Starts a run of its own thread once those are over, whoever started them ([follows](follows.md#for-an-agent))                                                                       |
| `cancel_notify`    | `follow`                                                                                     | Takes a `notify_when` back                                                                                                                                                          |

Nest adds a paragraph to the agent's instructions on what they are for and its limits.

```jsonc
// What the agent sends:
{
  "task": "Find what in packages/core breaks when the clock goes back. Answer with file:line and why.",
  "title": "Clock changes in core",
  "role": "reviewer",
  "target": { "provider": "codex", "model": "gpt-6.3-astra", "options": { "effort": "high" } },
}
// What it hears:
{ "thread": "thr_…", "run": "run_…", "mode": "async", "next": "It works on its own. …" }
```

`task` is all the child hears: it sees nothing of the conversation. `role` is one line before it
(`Your role: reviewer`).

## What a child runs with

- **Its setup** is its parent's: tools, data, MCP servers, skills, toolkits, time limits and preset, but
  not the instructions, the `result`, the `check` or the `mode`, which are for the parent's own task.
  With `preset`, it is that preset's, as it stands.
- **Its model** is its parent's: the same list, with the model the parent runs on now first. A `target`
  is `{ provider, model, options? }`, one that `capabilities` lists, and runs alone, with no other to
  fall back to. A thread goes on with what it last ran on.
- **Its directory** is its parent's (`isolation: "shared"`). With `isolation: "worktree"` it has a
  [git worktree](workspaces.md) of its own, of the repository its parent works in, at the commit its
  parent is at, or at `base` (a commit, branch or tag). The parent's uncommitted changes are not in it.
  The outcome names its branch and commits, for the parent to merge.
- **Its access** is its parent's or less: `access` lowers it, and one above the parent's is lowered to
  the parent's, not refused. `permissions` are `ask` when the parent's are.

A model costs what it costs: list those an agent may spend on, or say `"inherit"`, where that matters.
A tree's whole cost can have a [budget](runs-and-threads.md#a-budget).

## How the parent hears of it

Never by polling: what a child came to is brought to the agent that started it, in one of two ways, the
`mode` of `delegate` (and the `reply` of `thread_send`).

### async: a new turn

The default for an agent that answers with a message. It goes on, or ends its turn, and the thread is
free: a person may talk to it meanwhile. When the child ends, or asks something, Nest starts a new run
of the parent's thread with origin `child`, and the child's outcome or question as its input.

- Children that end while the thread is busy are told in one run, once it is free.
- That run has no more access than the run that delegated, is in its tree, and counts among its
  `maxRuns`: past the limit it is not started, with a warning in the log.
- Nothing is told when the parent run, or the tree's root, was cancelled, or the thread was archived
  or deleted.

### wait: the same run

The default, and the only mode, for an agent that owes a typed `result`: its run must not end before
the children do. The agent starts all it waits for and ends its turn.

- The call records `run.wait_armed`. At the turn's end, in one transaction: if the children have
  ended, the next turn starts at once with their outcomes; if not, the run appends `run.waiting`,
  becomes `waiting_children`, and gives up its session and its lease.
- It resumes when all have ended, or when one asks something: `run.resumed`, and a next turn with the
  outcomes as its message, in the same session where the provider can resume it, or in a new one that
  is told the run's turns so far. A failed child does not fail its parent.
- While a wait is armed, `submit_result` is refused: the result is for the run's real end.

A waiting run holds no process, and no place under `maxConcurrentRuns`
([runs-and-threads.md](runs-and-threads.md#how-many-run-at-once)). It keeps its thread's slot, so the
thread's next message waits. A worker that dies does not lose it: whichever process is the worker when
the children end resumes it. A worker that stops between the call and the turn's end leaves a wait that
`onInterrupted: "resume"` takes up, without repeating the turn that started the children; with `"report"`
that turn ends as `interrupted`.

## What a child asks

With `permissions: "ask"`, an agent may put [questions](runs-and-threads.md#questions) to whoever
started it. A child's reach its parent as its end does: a new turn, or the waiting run resumed. The
parent answers with `pending_request`, declines, or leaves it to a person, who sees the same request in
`nest.requests` and may answer first. After an answer, a parent that waited waits again.

An **approval** is for a person alone: an agent never sees or answers one.

## Steering

`thread_send` with `mode: "queue"` (the default) is a thread's next message: a child that works hears it
when its run has ended. `mode: "steer"` adds to the turn it is in now, to correct or redirect it:

| `outcome`   | What it means                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `accepted`  | The turn has it                                                                                                    |
| `not_taken` | No turn took it (`reason`: `run_ended`, `no_turn`, `declined` by its provider, or `not_taken` by a worker in time) |
| `uncertain` | The turn may have it: read the thread before saying it again                                                       |
| `cancelled` | The run was cancelled first                                                                                        |

- It is never queued: a correction heard after the work is done is of no use.
- The child is told that an agent speaks, and which, not the user. The stored text is as it was sent.
- The same words in one turn are one message, so a call its transport repeats is not heard twice; after
  `not_taken` they are a new try.
- It steers only a run that may do no more than itself, and never a job, which has no turn.
- A run that waits for its children hears nothing itself: one that must stay free to be spoken to
  delegates with `async`.

A run the host started is out of an agent's reach, unless its toolkit has `reach: "project"`, or the
host gives it a tool: [toolkits.md](toolkits.md#acting-on-runs-the-host-started).

## Limits

Each call is checked against the run as the store has it now, and refused, as a tool error that says the
limit, when it does not hold. An agent reaches only the threads its own thread started, and theirs:
never its own, a sibling, or anything a client started. It never chooses a child's project, data or
permissions, answers an approval, or raises an access. Its tools work only while its run is `running`.

With `reach: "project"` it also reads and messages every other thread of its project, whoever started
it: "tell the thread that does the login page that the API changed". Such a message is a run like a
child's: in the sender's tree, under its access, and counted in its limits. It still cancels only what it
started, and never reaches an archived thread or another project's.

`maxChildren`, `maxRuns` and `maxDepth` are checked in the transaction that writes the child. A run at
`maxDepth` is not offered `delegate`. A child inherits the tree's `maxDepth` and `maxRuns`, lowered by
its own toolkit's options.

### Runs another run caused

A child, a new turn on the parent's thread, and a run of a schedule an agent made are each caused by a
run, and none has more than its cause:

- The cause's access (level, network, shell), approvals (`ask` stays `ask`), `enforce` and toolkits, by
  name, are the run's `ceiling`, recorded with it (and on an agent's schedule). Its own preset may give
  less; it never gets more, even when the preset was changed since: the ceiling is applied again when
  the run starts.
- It is in its cause's tree: its origin has the tree's `rootRun` and its `depth`. A schedule's firing past
  `maxRuns` disables the schedule.
- A schedule that stands on its own (`scope: "project"`, which a host opts in to) is the one exception: its
  runs are roots of their own, and keep a `ceiling` ([toolkits.md](toolkits.md#schedules)).

Cancelling a run cancels what it caused and has not ended, all the way down (by the actor
`{ kind: "system" }`, reason `parent_cancelled`), and disables the schedules made there. A run that ends
otherwise leaves its children running and its schedules enabled.

A run's children: `nest.runs.children(id)`, or `nest.runs.list({ parentRun })`; its whole tree:
`nest.runs.list({ rootRun })`. Each run has `parentRun`, `rootRun` and `depth`.

## A child on another machine

With `machines`, an agent starts children on the
[machines](../integrations/remote.md#one-nest-for-many-machines) this Nest reaches too: the tests on the
Linux box, the build on the Mac.

```ts
await nest.machines.add("box", { kind: "ssh", settings: { host: "me@box.example" } });

await nest.dispatch({
  message: "Run the tests here and on box, and compare.",
  access: "workspace",
  toolkits: { delegation: { machines: ["box"] } },
});
```

`capabilities` then has `machines`: each one's name and the models it can run, or a `problem` where it
cannot be reached now. `delegate({ task, machine: "box" })` starts a child there, waited for, messaged,
steered, read and cancelled with the same tools.

- **It runs on that machine's setup**: its providers, sign-ins and files, in that Nest's default project, and
  on that Nest's default model unless a `target` is chosen. With `preset`, it is the preset of that name
  there. The parent's tools stay here.
- **It has no more access than its parent**: the [ceiling](#runs-another-run-caused) goes with it, and so
  does what is left of the tree's [budget](runs-and-threads.md#a-budget). A machine whose Nest is too old
  to hold to it is refused: update it.
- **Here it is a run** of the job `<preset>@box` (`default@box` with no preset), in the parent's tree, with
  the outcome, the usage and the cost of the one there. That one's transcript and files stay there:
  `nest.machines.connect("box")` opens them.
- **What it asks is asked here too**, and an answer on either side closes both.
- **It outlives the connection.** A machine that is away is waited for, however long, and a restart of this
  Nest finds the same run again. A cancel reaches the machine when it is back. One that is not there when
  a child is to start is tried for a minute; then the child fails, and the parent hears why.
- `isolation: "worktree"` is a worktree there, of that machine's repository. `base` is a commit of the
  parent's, so it is refused with `machine`.

A client cannot dispatch `default@box`: it talks to the machine itself.

## Examples of a run's log

In the log, a parent that owes a result and waits for its children:

```
run.started
turn.started message
run.waiting
run.resumed children
turn.started children
run.succeeded
```

One whose model hit a usage limit when it resumed: it pauses, and resumes with the same outcomes.

```
run.started
turn.started message
run.waiting
run.resumed children
turn.started children
run.paused
run.resumed limit_reset
turn.started children
run.succeeded
```
