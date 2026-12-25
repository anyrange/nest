# Kitchen sink

Most of the plain API (`nest`, no Effect), behind one small CLI. Each command is a function in
`main.ts` that takes the Nest; the presets and the job are in `presets.ts`.

| Command                    | What it shows                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `models`                   | The catalog: each provider here, its models and their efforts, as a model picker lists them       |
| `ask [--key k] <question>` | A tool with a Zod input, a typed result, the reply streamed, and a thread you go on with by a key |
| `research <question>`      | The delegation toolkit: a lead hands parts to researchers, waits for them, and merges             |
| `brief <question>`         | A job: code that asks the researcher, asks you, then writes a file, each step kept                |
| `edit [--key k] <task>`    | A git worktree of the thread's own, each edit asked of you first, and the run's diff              |
| `threads`                  | The store's threads, from any process on the same file                                            |
| `serve [port]`             | Nest's HTTP API (`nest.fetch`) on Node's own server, behind a bearer token                        |

From the repository root:

```sh
cd examples/kitchen-sink
node main.ts models
node main.ts ask --key k1 "Does Lantern sync?"
node main.ts ask --key k1 "How big can a workspace get?"
node main.ts research "What is Lantern, and what does it run on?"
node main.ts brief "Does Lantern sync?"
node main.ts edit "Add a line to the README saying the examples need Node 22"
node main.ts threads
NEST_TOKEN=dev node main.ts serve 4317
```

- The store is SQLite in `.nest/nest.db`, so threads and runs outlive the process.
- A run tries Claude Code, then Codex, then Antigravity, then Pi: the next takes over when one is
  missing, signed out or out of quota. `NEST_MODEL=claude/claude-haiku-5-5` picks one (`models` lists them).
- `edit` makes its worktree under `~/.nest/worktrees`, on a branch `nest/<id>`; your checkout is
  untouched.

`test/main.test.ts` runs the commands that start runs, and `threads`, on a scripted harness from
`nest/testing`: no login, no network.
