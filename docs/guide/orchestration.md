# Orchestration

An agent can hand work to other agents: start a thread of one, give a thread it started its
next message, steer it while it works, wait for what they answer, read and cancel them. These are the tools of the
`orchestration` [toolkit](toolkits.md), switched on per agent:

```ts
import { defineAgent } from "@anyrange/nest";
import { z } from "zod";

const lead = defineAgent({
  name: "lead",
  instructions: "Split the review by package, and merge what the reviewers find.",
  data: z.object({ repo: z.string() }),
  toolkits: {
    orchestration: {
      // The agents it may start; `data` makes a child thread's creation data from this one's.
      agents: ["reviewer", { agent: "fixer", data: (parent) => ({ repo: parent.repo }) }],
      maxDepth: 2, // how deep the tree of runs goes (default 2)
      maxChildren: 8, // children per run (default 8)
      maxRuns: 32, // runs in the whole tree, the root among them (default 32)
      read: "started", // what read_thread and list_threads reach (default), or "project"
      message: "started", // what send_message and steer_run reach (default), or "project"
      models: ["claude/opus", "codex"], // models it may choose for a child, or true (default none)
      worktrees: true, // whether it may give a child a git worktree of its own (default false)
      machines: ["box"], // other machines it may start its agents on, or true (default none)
    },
  },
});
```

Every agent it names must exist (unless it has `machines`: one may be there alone), and none may have more access than the agent that starts it:
Nest refuses to start otherwise (`InvalidOptions`, `bad_toolkit`).

This is for work a model divides. For steps your code knows beforehand, write a [job](jobs.md); an
agent may start one, named here as any agent is.

## The tools an agent gets

| Tool            | Input                                                                                            | What it does                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `list_agents`   | `{}`                                                                                             | The agents it may start, with their result and data schemas, and the models and machines it may choose        |
| `start_thread`  | `agent`, `message`, optional `title`, `notify`, `model`, `effort`, `worktree`, `base`, `machine` | Starts a thread of the agent, and returns its `run` and `thread` at once                                      |
| `send_message`  | `thread`, `message`, optional `notify`, `model`, `effort`                                        | Gives a thread this run's thread started its next message                                                     |
| `steer_run`     | `run`, `message`, optional `idempotencyKey`                                                      | Adds a message to the turn a run it started, or one of theirs, is in now ([below](#steering-what-it-started)) |
| `wait_children` | `runs`, optional `mode`, `failFast`, `timeoutSeconds`, `inlineSeconds`                           | Waits for runs it started (below)                                                                             |
| `read_run`      | `run`, optional `events`                                                                         | A run it started, or one of theirs: state, result, last events                                                |
| `read_thread`   | `thread`                                                                                         | A thread it started, or one of theirs (any of its project with `read`)                                        |
| `list_threads`  | optional `agent`, `archived`                                                                     | The threads it started, and theirs                                                                            |
| `cancel_run`    | `run`, optional `reason`                                                                         | Cancels a run it started, or one of theirs, with the runs they started                                        |
| `notify_when`   | optional `runs`, `threads`, `signals`, `mode`, `message`, `timeoutSeconds`                       | Starts a run of its own thread once those are over, whoever started them ([follows](follows.md#for-an-agent)) |
| `cancel_notify` | `follow`                                                                                         | Takes a `notify_when` back                                                                                    |

Nest appends a paragraph to the agent's instructions on what they are for and its limits.

## What an agent inside a run may reach

Each call is checked against the run as the store has it now (a session outlives its run), and
refused, as a tool error that says the limit, when it does not hold:

- It reaches only the threads its own thread started, and theirs: never its own thread, a
  sibling, or anything a client started. With `read: "project"`, `read_thread` and `list_threads`
  reach every thread of its project, as t3code's agents read any thread (a message that names
  another thread, and the model reads it); it still messages, waits for and cancels only what it
  started, and reads nothing of another project. `message: "project"` is
  [below](#messages-to-the-projects-other-threads).
- It never chooses a child's `data`, `permissions`, `access` or `project`, and its model or a
  worktree only where the host [lets it](#a-childs-model-and-worktree).
  The child thread's data is what the host's `data` function makes of the parent's; its
  permissions are `ask` when the parent's are; its project is the parent's.
- A child never has more access than its parent. Where the parent's run was given less than its agent
  has, a child whose own access is above it runs at the parent's (the lower level; the network and a
  shell only where both have them), rather than being refused.

## Runs another run caused

A child, a run a schedule an agent made fires, and a notify's delivery are each caused by a run.
None of them has more than its cause, on every path:

- Its cause's access (level, network, shell), approvals (`ask` stays `ask`), `enforce` (`strict`
  stays `strict`) and toolkits, by name, are recorded as the run's `ceiling` (on `run.started`,
  and on an agent's schedule). The run's own agent may have less; it never gets more, even when
  its agent was changed since: the ceiling is applied again when the run starts.
- It is in its cause's tree: its origin carries the tree's `rootRun` and its `depth`, and it
  counts against the tree's `maxRuns`. A schedule's firing past `maxRuns` disables the schedule;
  a notify's delivery past it is dropped, with a warning in the log.
- A schedule an agent makes fires at most every `minEverySeconds` (default 60, a `schedules`
  toolkit option).
- A schedule that stands on its own (`scope: "project"`, which a host opts in to) is the one
  exception to the tree: its runs are roots, and go on when the run that made it is cancelled. They
  keep a `ceiling` ([toolkits.md](toolkits.md#schedules)).
- It never answers a request or waits on a run with `wait_run`: those are a client's.
- It steers only a run that may do no more than it: at most its access, `permissions: "ask"` when
  its own are, and nothing a client gave that run beyond its agent's own.
- Its tools work only while its run is `running`: a call after the run ended, or between runs,
  is refused.
- What a tree may cost is its [budget](runs-and-threads.md#a-budget).
- `maxChildren`, `maxRuns` and `maxDepth` are checked in the transaction that writes the child.
  A run at `maxDepth` is not offered `start_thread` or `send_message` at all. A child inherits the
  tree's `maxDepth` and `maxRuns`, lowered by its own agent's options.

## A child's model and worktree

By default a child runs on its agent's models, or, when its agent names none, on its parent's: the
parent's list, the model the parent runs on now first, with each one's effort and the parent's model
settings (`mode`, `fastMode`, ...), not Nest's default model. It works where its agent's `workspace`
says. Two options let the model choose, when a person says "do it
on Opus" or two children would edit the same files:

- `models`: the models `start_thread` and `send_message` take as `model`, each `harness/model`, or
  a harness for all of its models; `true` for any. `list_agents` then lists those that can run now,
  with their efforts. A chosen model runs alone, with no others to fall back to. `effort` alone keeps
  the model and changes its effort. A thread goes on with what it ran on last: a child started on a
  chosen model stays on it for its next message.
- `worktrees: true`: `start_thread({ worktree: true })` gives the child a
  [git worktree](workspaces.md) of its own, of the repository its parent works in, at the commit its
  parent is at, or at `base` (a commit, branch or tag). The parent's uncommitted changes are not in
  it. The child's outcome names its branch and commits, so the parent can merge them.

A model costs what it costs: name the ones an agent may spend on, rather than `true`, where that
matters.

## A child on another machine

With `machines`, an agent starts its agents on the [machines](../integrations/remote.md#one-nest-for-many-machines)
this Nest reaches too: the tests on the Linux box, the build on the Mac.

```ts
await nest.machines.add("box", { kind: "ssh", settings: { host: "me@box.example" } });

const lead = defineAgent({
  name: "lead",
  toolkits: { orchestration: { agents: ["tester"], machines: ["box"] } },
});
```

`list_agents` then has `machines`: each one's name, those of `agents` it has, the models that can run
there where the agent may choose one, and `problem` where it cannot be reached now.
`start_thread({ agent: "tester", machine: "box", message })` starts one. It is a child like any other:
waited for, notified of, given its next message, steered, read and cancelled with the same tools.

- **The agent is the machine's own**, by the name given: its instructions, tools, models, sign-ins and
  files, in that Nest's default project. It need not be an agent of this Nest. A host's `data`
  function is told which machine as its second argument, `{ machine }`.
- **It has no more access than its parent**: the parent's [ceiling](#runs-another-run-caused) goes with
  it, and holds for what it starts there, and so does what is left of the tree's
  [budget](runs-and-threads.md#a-budget). A machine whose Nest is too old to hold to it is refused:
  update it.
- **Here it is a run** of `tester@box`, in the parent's tree, with the outcome, the usage and the cost of
  the one there. That one's transcript, files and worktree stay there: `nest.machines.connect("box")`
  opens them.
- **What it asks is asked here too**, as a question of that run, by whoever answers for this Nest. An
  answer given on either side closes both.
- **It outlives the connection.** A machine that is away is waited for, however long, and a restart of
  this Nest finds the same run again: it is never begun twice. A cancel reaches the machine when it is
  back.
- One that is not there when a child is to start is tried for a minute; then the child fails, and the
  parent hears why.
- `worktree` and `base` are of the parent's repository, so they are refused with `machine`.

Only an agent whose host said so starts one: a client cannot dispatch `tester@box`. It talks to the
machine itself.

## Messages to the project's other threads

With `message: "project"`, `send_message` and `steer_run` reach every thread of the agent's project,
whoever started it, of the agents it may start (`agents`): "tell the thread that does the login page
that the API changed". It may read them too. Such a message is a run like any child's: in the
sender's tree, under its access, counted against its limits, waited for or notified of, and
cancelled with it. It never cancels or waits for a run it did not start, and never reaches an
archived thread, its own, or another project's.

## Steering what it started

`send_message` is a thread's next message: a child that works hears it only when its run has ended.
`steer_run({ run, message })` adds to the turn the run is in now, to correct or redirect it. It
reaches the same runs as `read_run` and `cancel_run`: its children, theirs, and the agents of a
[job](jobs.md) it started. A job itself has no turn, and is refused.

| `outcome`   | What it means                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `accepted`  | The turn has it                                                                                                   |
| `not_taken` | No turn took it (`reason`: `run_ended`, `no_turn`, `declined` by its harness, or `not_taken` by a worker in time) |
| `uncertain` | The turn may have it: read the run before saying it again                                                         |
| `cancelled` | The run was cancelled first                                                                                       |

- It is never queued: a correction heard after the work is done is of no use, and it would start a
  run the agent did not ask for.
- The run is told who speaks: `[The agent lead sent this message while you work, not the user.]`
  comes before the text. The stored text is as it was sent, with the agent as `by`.
- The same words to the same run in one turn are one message, so a call its transport repeats is
  not heard twice; after `not_taken` they are a new try. An `idempotencyKey` is the agent's own name
  for the message, one per target in its run.
- A run suspended in `wait_children` hears nothing itself, from its user or from an agent. One that
  must stay free to steer, or to be spoken to, starts its children with [`notify`](#notify-for-a-conversation)
  and ends its turn; a later run of its thread reaches the same children.

A run the host started is not the agent's, and is out of its reach, unless its toolkit has
`message: "project"`. Where the host wants an agent
to steer one, it gives the agent a tool that does: [toolkits.md](toolkits.md#acting-on-runs-the-host-started).

## Waiting: the run suspends

`wait_children({ runs, mode, failFast, timeoutSeconds, inlineSeconds })`:

- `inlineSeconds` (default 0, at most 30) blocks the call that long: children that end in time
  come back in the tool's answer, `{ status: "done", settled }`. The run keeps its place under
  `maxConcurrentRuns` meanwhile: at a full limit a queued child starts only once the run suspends.
- Otherwise the call records `run.wait_armed` and answers `{ status: "waiting" }`. The agent ends its turn.
  At the turn's end, in one transaction: if the children have ended, the next turn starts at once
  with their outcomes; if not, the run appends `run.waiting`, becomes `waiting_children`, and
  gives up its session and its lease. It keeps its thread's slot: the thread's next message waits.
- When a child ends, the transaction that settles it resumes the waiting run (an outbox row). The
  worker appends `run.resumed` and starts the next turn with the children's outcomes as its
  message, in the same session when the harness can resume it, or a new one that hears the run's
  turns so far.
- `mode: "all"` (the default) resumes when all have ended, `"any"` at the first, and `failFast`
  as soon as one ends in anything but success. A failed child does not fail the parent.
- `timeoutSeconds` resumes it with what has ended and what is still running.
- While a wait is armed, `submit_result` is refused: a typed agent submits its result only at its
  run's final end.

A waiting run holds no process, and no place under `maxConcurrentRuns`
([runs-and-threads.md](runs-and-threads.md#how-many-run-at-once)). A worker that dies does not lose it: recovery never interrupts a
waiting run, and whichever process is the worker when the children end resumes it.

If the worker stops after the tool acknowledged the wait but before the parent ends its turn,
`onInterrupted: "resume"` takes up the same wait with its original deadline. A child that already
ended counts. The parent gets the outcomes without repeating the turn that started the children.
With `onInterrupted: "report"` the unfinished parent turn still ends as `interrupted`.
A worker lost before it records the wait has no wait to recover.

Cancelling a run cancels its unfinished descendants (by the actor `{ kind: "system" }`, reason
`parent_cancelled`), down every cause: its children, the runs its schedules fired, the runs its
notify delivered, and theirs, even below a run that has ended. It also disables every schedule
that belongs to it or a descendant. A waiting run settles `cancelled` in the cancel's own transaction. A
schedule of a tree whose root was cancelled does not fire again, and a notify is not delivered
into it. A parent that ends otherwise leaves its children running and its schedules enabled.

A run's children: `nest.runs.children(id)`, or `nest.runs.list({ parentRun })`; its whole tree:
`nest.runs.list({ rootRun })`. Each run has `parentRun`, `rootRun` and `depth`.

## notify: for a conversation

For an agent whose answer is its last message (no `result` schema), `notify: true` on
`start_thread` or `send_message` asks not to wait: when the child ends, a new run of the
parent's thread starts with origin `child` and the child's outcome as its input, under the
parent run's ceiling and in its tree (above). Children of one parent run that end while the
parent's thread is busy are delivered in one run. Nothing is delivered when the
parent run was cancelled or superseded, or its thread archived or deleted. A child started with
`notify` cannot be waited for. A steer of it that is queued (a host's or a client's) runs with
`notify` too, so the parent is told of both ends.

For the end of something it did not start with `notify`, or did not start at all, an agent has
[`notify_when`](follows.md#for-an-agent).

## Examples of a run's log

As the tests read them (`packages/nest/test/orchestration.test.ts`), a parent that waits for five
children, one of which fails:

```
run.started
turn.started message
run.waiting all 5
run.resumed children
turn.started children
run.succeeded
```

A parent whose model hit a usage limit when it resumed: it pauses, and resumes with the same
children's outcomes.

```
run.started
turn.started message
run.waiting all 2
run.resumed children
turn.started children
run.paused
run.resumed limit_reset
turn.started children
run.succeeded
```
