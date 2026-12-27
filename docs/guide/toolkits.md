# Toolkits

A toolkit is a named set of tools Nest serves, switched on by a dispatch or a preset. Two ship
with every Nest:

- `delegation`: hand tasks to agents on threads of their own, message, steer, read and cancel them, answer
  what they ask, and be told when something is over ([delegation](delegation.md)).
- `schedules`: schedule runs of the agent's own thread or of threads it started, and, where the
  host says so, of presets and jobs ([below](#schedules)).

A Nest that keeps its telemetry has a third, `observability`, to read it with
([observability](observability.md#read-it)).

A client (an MCP client) has tools of its own over the same Nest: those
[`@anyrange/nest/mcp`](../integrations/mcp.md) serves.

A host adds its own (a preview browser, a device, a canvas) with the same contract, and switches it
on with its `on` ([below](#defining-one-plain-api)).

```ts
await nest.dispatch({ message: "Plan the week.", toolkits: { delegation: true, schedules: true } });

const planner = definePreset({
  name: "planner",
  instructions: "Plan the week.",
  toolkits: { delegation: { maxChildren: 3 }, schedules: { maxSchedules: 3 } },
});

// Over a preset's, a dispatch switches one on (`true` for its defaults) or off (`false`).
await nest.dispatch(planner, { message: "Plan.", toolkits: { schedules: false } });
```

## Each tool

- `audience`: `"agent"` (an agent inside a run, the default), `"client"` (a caller outside any run:
  an MCP client, a host's code) or `"both"`.
- `effect`: `"read"` or `"write"` (the default); `readOnlyHint` follows it unless `annotations` say otherwise.
- `enabled(scope, options)`: whether it is offered to this caller now. Default: always.
- `annotations`: MCP's `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`.

One check decides both what a caller is listed and what it may call: a tool not offered to the
caller is refused when called.

## Who calls: `CallerScope`

```ts
type CallerScope =
  | {
      kind: "agent";
      project: string;
      preset: string | undefined; // none for a run without one
      thread: string;
      run: string;
      turn: number;
      data: unknown; // the thread's creation data
      runData: unknown; // the run's own data, or undefined
      workspace: Workspace; // its `path`, and `exec`
      access: {
        level: "none" | "read" | "workspace" | "full";
        permissions: "auto" | "ask";
        network: boolean;
        shell: boolean;
      };
      rootRun: string;
      depth: number;
      limits: { maxDepth: number; maxRuns: number };
      dispatchedBy: Actor | undefined; // who asked for the run, where its dispatch said
      actor: Actor; // { kind: "agent", id: <run>, label: <preset> }
    }
  | { kind: "client"; actor: Actor; project?: string; raiseAccess?: boolean };
```

An agent's scope is read again from the store on every call: a session (and the token of its
tool server) outlives the run it was opened for, and a call made when the session has no run
running is refused.

A client's `project` limits every tool to that project's threads, runs, requests and
schedules. `raiseAccess: false` (what `/mcp` over HTTP has, unless the server allows it) refuses
a `start_thread`, `schedule_run` or `update_schedule` that asks for more access than the preset's
own, or for a schedule's runs to work in a directory or repository other than its own, and a
`steer_run` of a run that was dispatched with more than its preset's own.

## Schedules

An agent has `schedule_run`, `list_schedules`, `update_schedule`, `pause_schedule`,
`resume_schedule`, `trigger_schedule`, `schedule_history` and `cancel_schedule`. By default what it
schedules is messages to its own thread and the threads it started, which belong to the run that
made them and stop when that run is cancelled.

`scope: "project"` lets it also make schedules that stand on their own:

```ts
const planner = definePreset({
  name: "planner",
  instructions: "Plan the week.",
  toolkits: {
    schedules: {
      scope: "project",
      presets: ["upstream-sync", "reviewer"],
      maxSchedules: 10,
    },
  },
});
```

| Option            | Default    | What it is                                                                                                  |
| ----------------- | ---------- | ----------------------------------------------------------------------------------------------------------- |
| `scope`           | `"thread"` | `"project"` also allows schedules that outlive the run that makes them                                      |
| `presets`         | none       | With `"project"`, required: the presets and jobs it may schedule so, its own only when named                |
| `maxSchedules`    | 10         | How many enabled schedules it may have, of both kinds                                                       |
| `minEverySeconds` | 60         | How often one may fire at most, `cron` included, and how often it may trigger one                           |
| `access`          | the run's  | With `"project"`: the most the runs of those schedules may do, instead of what the run that makes one could |
| `permissions`     | the run's  | With `"project"`: `"ask"` or `"auto"`, the same way                                                         |
| `toolkits`        | the run's  | With `"project"`: the toolkits those runs may have, by name, where their preset has them                    |

- Such a schedule is on a new thread each time or on one of its own (`context`), or on a thread the
  agent reaches. The agent may choose its model, effort, instructions and timeout, a worktree, and
  access lower than the scheduled preset's own; never higher, nor another directory or repository.
- Its runs have at most their own preset's access and at most the ceiling above, whichever is lower.
  The ceiling includes toolkits: a scheduled preset that needs one the planner does not have needs it
  named in `toolkits`. A run that was given less than its preset has (by its dispatch, or as a child)
  passes on no more than it was given, whatever the host granted.
- Each run is the root of its own tree. Cancelling the run that made the schedule does not stop it.
- The agent manages those it made from any of its threads in the project. It may also read, pause and
  cancel a schedule its host made on its thread, not change or start it, and it does not start again
  one its host paused.
- `notify` tells the agent's own thread by default, or one it started.

## Defining one (plain API)

```ts
import { createNest, definePreset, defineToolkit } from "@anyrange/nest";
import { z } from "zod";

const notes = defineToolkit({
  name: "notes",
  options: z.object({ prefix: z.string() }),
  instructions: (scope, options) => `Keep notes with add_note; "${options.prefix}" starts each.`,
  tools: (tool) => [
    tool({
      name: "add_note",
      description: "Adds a note.",
      input: z.object({ text: z.string() }),
      run: async ({ text }, { scope, options, signal }) => {
        await save(scope.thread, `${options.prefix}${text}`);
        return "Noted.";
      },
    }),
  ],
  release: async (scope) => {
    // When a run that had it ends.
  },
});

const writer = definePreset({
  name: "writer",
  toolkits: { ...notes.on({ prefix: "- " }), delegation: true },
});
const nest = await createNest({ presets: [writer], toolkits: [notes] });

// Off for one dispatch of a preset that has it.
await nest.dispatch(writer, { message: "Plan.", toolkits: notes.off() });
```

- **`options`** is the schema of what it is switched on with, any Standard Schema that validates at once
  (not in a Promise). `on` takes the schema's input, and tools get its output, with its defaults filled in.
  Without one a toolkit takes no options: `notes.on()`.
- **`tools`** is given `tool`, which types a tool's input by the tool's schema and its options by the
  toolkit's. A tool of [`defineTool`](tools.md) may be in the list too: agents are offered it, and its
  `run` is told what it is told in a preset's `tools`.
- **`run`** gets the decoded input and `{ scope, options, signal }`. `scope` is an agent's for the
  default audience. For `"both"` it is either's, and `options` may be `undefined`, as a client switches
  nothing on. What `run` returns is what the caller is told (a string as it is, anything else as JSON, or
  `structuredContent` with an `output` schema); what it throws is told as an error.
- **`check(options, { preset, presets, access })`** is for what a schema cannot say, such as whether a
  preset the options name is one Nest has. It returns the problem in words.

Over HTTP, or from a program that has not the toolkit's value, options are JSON under the toolkit's
name: `{ "toolkits": { "notes": { "prefix": "- " } } }`.

## Acting on runs the host started

The `delegation` toolkit reaches only what the agent's own thread started, or, with
`reach: "project"`, the other threads of its project ([delegation.md](delegation.md#limits)). A run the host
dispatched for an agent (a button the agent pressed through a tool of the host's) is the host's, and
so is the decision which agent may touch it. The host keeps which runs those are, and gives the
agent a tool for them:

```ts
tool({
  name: "message_job",
  description: "Tells the agents of a job you started something while they work.",
  input: z.object({ job: z.string(), message: z.string() }),
  run: async ({ job, message }, { scope }) => {
    // The host's own record: the runs of a job this thread asked for, and no other's.
    const runs = await runsOfJob(job, scope.thread);
    return Promise.all(
      runs.map(async (id) => {
        const run = await nest.runs.handle(id);
        // `queue: false`: heard now or not at all. `actor` says to the run who speaks.
        const steered = await run?.steer(message, { actor: scope.actor, queue: false });
        return { run: id, outcome: steered?.outcome ?? "not_taken" };
      }),
    );
  },
});
```

Nest checks nothing here that the tool does not: `run.steer` is the host's own call, and reaches any
run.

## Defining one (`@anyrange/nest/effect`)

```ts
import { Toolkit } from "@anyrange/nest/effect";

const browser = Toolkit.make({
  name: "browser",
  options: Schema.Struct({ url: Schema.String }),
  layer: Browser.layer, // built once when Nest starts, closed with it
  tools: (tool) => [
    tool({
      name: "open_page",
      description: "Opens a page.",
      input: Schema.Struct({ path: Schema.String }),
      effect: "read",
      run: ({ path }, { options }) => Effect.flatMap(Browser, (b) => b.open(options.url + path)),
    }),
  ],
});
```

`on` takes the options' encoded form (what is recorded on the run as JSON); tools get the schema's
`Type`.

## Rules

- A toolkit's name is unique, and so is each tool's name per audience across the toolkits Nest
  has; a run's own tool cannot share a name with a toolkit's tool it has mounted.
- A preset's toolkit options are checked when Nest starts: an unknown toolkit, or options
  its schema or its `check` refuses, fail the start (`InvalidOptions`, `bad_toolkit`). A dispatch's are checked when it
  is made (`InvalidDispatch`, `invalid_toolkits`), and must be JSON: they are recorded on the run. A later
  process decodes them again: a schema that changes keeps to what runs in progress were given.
- A toolkit's instruction paragraph is appended to the agent's instructions when it is mounted.
- `release` runs after every end of a run that had the toolkit: an answer, an error, a cancel
  (also while it waited or was paused), an interruption. The run's end adds an outbox row, and
  whichever process is the store's worker then runs it, with the run's scope; it is not waited
  for by `run.wait()`. It runs at least once: write it so a second call is harmless. One that
  fails is logged and tried again, later and later, up to ten times, with the run's other
  toolkits' releases.
