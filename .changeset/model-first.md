---
"@anyrange/nest": minor
---

Nest is now a model, a thread and a run. `nest.run({ message, model, result })` needs nothing defined first; an agent definition is now a **preset**, run options kept under a name. This breaks most code that uses Nest:

| Before                                                                         | Now                                                                                   |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `defineAgent({ name, models })`                                                | `definePreset({ name, model })`; every option of it is one of a dispatch too          |
| `createNest({ agents, harnesses, models })`                                    | `createNest({ presets, jobs, providers, model })`; jobs have an option of their own   |
| `model: "claude/claude-opus-5-5", options: { effort }`                         | `model: { provider: "claude", model: "claude-opus-5-5", options: { effort } }`        |
| `model: "claude"`                                                              | `model: { provider: "claude", model: "default" }`                                     |
| `models: ["a/b", "c/d"]`, `models: "router"`                                   | `model: [{ … }, { … }]`, `model: { list: "router" }`                                  |
| `(await nest.dispatch(agent, options)).wait()`                                 | `nest.run(options)` or `nest.run(preset, options)`; `dispatch` still gives the handle |
| `nest.run(id)`                                                                 | `nest.runs.handle(id)`                                                                |
| `nest.agents`                                                                  | `nest.presets`                                                                        |
| `nest.defaultModel.set("a/b", options)`                                        | `nest.defaultModel.set({ provider, model, options })`                                 |
| `nest.cooldowns.clear("a/b")`                                                  | `nest.cooldowns.clear({ provider, model })`                                           |
| `usage.totals({ by: "agent" })`, `"harness"`                                   | `by: "preset"`, `"provider"`                                                          |
| `job.agent(name, agent, options)`                                              | `job.delegate(name, preset, options)`, or with options alone                          |
| `agent` on runs, events, schedules, lists and a tool's context                 | `preset`, or `job` for a job's; absent where a run named none                         |
| `harness` and `harness/model` in runs, events, the catalog and usage           | `provider`, and a selection                                                           |
| `UnknownAgent`, `UnknownHarness`; the reasons `unknown_harness`, `wrong_agent` | `UnknownPreset`, `UnknownProvider`; `unknown_provider`, and none                      |
| `nest/effect`: `Agent.make`                                                    | `Preset.make`                                                                         |
| `@anyrange/nest/ssh`                                                           | `@anyrange/nest/remote/ssh`                                                           |

Threads have no agent. Any preset and any model may take a thread's next message, and one that names neither goes on as the last run did (`nest.threads.send(id, { message })`). A `key` names one thread of a project, where it was one of each agent's.

Delegation takes the place of orchestration, and needs no list of agents. `toolkits: { delegation: true }` lets an agent give a task to another on any model that can run, with its own setup and never more access:

| Before                                                 | Now                                                                                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolkits: { orchestration: { agents: [...] } }`       | `toolkits: { delegation: true }`; `preset` for what children run with                                                                                                            |
| `models` (default none), `worktrees` (default `false`) | `models` (default `"any"`, or `"inherit"`), `worktrees` (default `true`)                                                                                                         |
| `read: "project"`, `message: "project"`                | `reach: "project"`                                                                                                                                                               |
| `list_agents`                                          | `capabilities`                                                                                                                                                                   |
| `start_thread`                                         | `delegate`                                                                                                                                                                       |
| `send_message`, `steer_run`                            | `thread_send`, with `mode: "steer"` to steer                                                                                                                                     |
| `read_run`, `read_thread`, `list_threads`              | `thread_read`                                                                                                                                                                    |
| `cancel_run`                                           | `thread_cancel`                                                                                                                                                                  |
| `wait_children`, `notify`                              | nothing to call: the thread is told when a child ends or asks (`mode: "async"`), or the same run goes on with what they came to (`mode: "wait"`, for a run that owes a `result`) |
|                                                        | `pending_request`: answers what a child asks                                                                                                                                     |

Over the wire and on disk:

| Before                                                                | Now                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `POST /agents/:agent/dispatch`, `POST /agents/:agent/runs`            | `POST /dispatch`, `POST /runs`, with `preset` in the body         |
| `nest run --agent`, `nest thread ls --agent`, `nest usage --by agent` | `--preset`; gone; `--by preset`                                   |
| MCP: `list_agents`, `list_harnesses`; `agent` of `start_thread`       | `list_presets`, `list_providers`; `preset`, which may be left out |
| `agents/<name>/agent.ts`, jobs among them                             | `presets/<name>/preset.ts`, `jobs/<name>.ts`                      |
| `loadAgents` of `nest/project`                                        | `loadPresets`, `loadJobs`                                         |

- A store is migrated when it is first opened: threads, runs, events, schedules and settings are rewritten. An older Nest cannot open it after that, so keep a copy if you may go back. Where two agents had a thread of one key, the one used last keeps it and the other's is now `<agent>:<key>`.
- A Nest and those that connect to it have to be updated together: one refuses another from before this (`incompatible`).
- What a run came to (`wait()`, `nest.run`) has its `run` and `thread`. `POST /dispatch` and `POST /runs` refuse a field they do not know.
- `createNest` and `layer` refuse an option there is not, `agents`, `harnesses` and `models` among them (`InvalidOptions`, `unknown_option`).
