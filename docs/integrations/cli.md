# Projects and CLI

The `nest` CLI runs in any directory, with no config: Claude Code, Codex, Antigravity and Pi are built in,
and `nest run "message"` sends the message to the first provider that is installed and signed in, or to
the `--model` you name. `@anyrange/nest/project` loads what a directory adds (presets, jobs, skills, a
config, routes) into Nest's options; every part of it is optional.

## Project layout (`@anyrange/nest/project`)

```text
my-bot/
├── nest.config.ts                  # Optional: default-exports defineConfig(...)
├── presets/
│   └── <name>/
│       ├── instructions.md         # Its instructions
│       ├── preset.ts               # Default-exports definePreset/Preset.make: tools, a result, a model
│       └── skills/<skill>/SKILL.md # Optional: the preset's own skills
├── jobs/<name>.ts                  # Optional: default-exports defineJob/Job.make
├── skills/<skill>/SKILL.md         # Optional: shared skills, by name
├── app.ts                          # Optional: default-exports an effect/http route Layer
└── .nest/nest.db                   # The store (SQLite), made on first use
```

```ts
// nest.config.ts: only what differs from the defaults
import { acp } from "@anyrange/nest/acp";
import { defineConfig } from "@anyrange/nest/project";

export default defineConfig({
  providers: { opencode: acp({ command: "opencode", args: ["acp"] }), codex: false },
  model: { provider: "claude", model: "claude-sonnet-5-6" },
});
```

- `defineConfig` takes every `createNest` option except `presets`, `jobs` and `cwd` (the project's
  directory). Without `nest.config.ts` a project has no options: the built-in providers, and the saved
  default model (`nest model set`), or else that of the first available provider.
- Each folder under `presets/` is a [preset](../guide/presets.md) named after the folder
  (`[a-z0-9_-]+`), with `instructions.md`, `preset.ts` or both. `instructions.md` replaces any
  `instructions` in `preset.ts`.
- Each file under `jobs/` is a [job](../guide/jobs.md) named after the file (`export default defineJob({ ... })`).
- `storage` defaults to `sqlite("<root>/.nest/nest.db")`, so every command on the project shares
  one store. Add `.nest/` to `.gitignore`.
- Load a project from code:

```ts
import { createNest } from "@anyrange/nest";
import { loadProject } from "@anyrange/nest/project";

const nest = await createNest(await loadProject("."));
```

For Effect, `load(root)` and `loadApp(root)` of `@anyrange/nest/project` are Effects failing with `ProjectError`.

## Workers and clients

The commands that run agents (`run`, `serve`, `mcp`) are `role: "auto"`: the store's worker when no
other process is, and otherwise clients of the one that is ([runs-and-threads.md](../guide/runs-and-threads.md#storage-workers-and-clients)).
A `nest run` beside a `nest serve` queues its run for the server, prints
`(run by the store's worker)`, and follows the run's stored events, without its deltas. The other
commands are clients: they read and write the store and never run anything.

## Commands

Run `nest <command> --help` for every option. Every command takes `--root <dir>` (default `.`).

### `nest run`

Send a message and print the answer:

```sh
nest run [options] [preset] <message...>
```

The first word is the preset (or job) when it names one of the project's and is not the whole
message; otherwise all of it is the message. `--preset <name>` says it outright.

| Flag                   | Description                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `--model <m>`          | A model, `provider/model` or `provider/model@effort`; repeat for a failover list   |
| `--effort <e>`         | The effort of the `--model` given, one the catalog lists for it                    |
| `--preset <name>`      | The preset or job. Default: the first word, if it names one, else none             |
| `--thread <id>`        | Go on with this thread, by its id. Default: a new one                              |
| `--key <key>`          | Go on with the project's thread of this key, or start one with it                  |
| `--project <name>`     | The project a new thread is in                                                     |
| `--title <text>`       | The title of a new thread. Default: the message                                    |
| `--instructions <t>`   | Instructions for this run, after the preset's                                      |
| `--access <level>`     | `none`, `read` (the default), `workspace` or `full`, in place of the preset's      |
| `--no-shell`           | Take the agent's own shell away; its file tools stay                               |
| `--no-network`         | Take the network away from the agent's own tools                                   |
| `--enforce <how>`      | `strict` refuses a provider that cannot hold the access; `best` runs with a notice |
| `--permissions <how>`  | `auto` answers by the access; `ask` waits for `nest answer`                        |
| `--workspace <w>`      | `current` (the root), `worktree` (a worktree of the thread's own), or a directory  |
| `--worktree <id>`      | Work in this worktree, by its id (`nest workspace ls`)                             |
| `--branch <name>`      | Work in a worktree on this branch, made where there is none                        |
| `--base <ref>`         | Work in a worktree started from this commit, branch or tag                         |
| `--fetch`              | Fetch the remote first, for a new worktree to start from what it has               |
| `--ref <ref>`          | The commit, branch or tag the run's worktree is put at                             |
| `--cwd <dir>`          | Where the agent works, from its workspace                                          |
| `--data <json>`        | The creation data of a new thread, as JSON                                         |
| `--run-data <json>`    | This run's own data, as JSON                                                       |
| `--attach <path\|url>` | A file or URL the message refers to; repeat for more                               |
| `--supersede <key>`    | Cancel the thread's unfinished runs sent with this key                             |
| `--json`               | Print the whole run as JSON                                                        |

- `--model` is for a person to type: the model's id, its label, an alias, or words that pick out one
  (`claude/opus-5.6`). In code a model is always [a selection](../guide/models.md).
- What the run does goes to stderr, with the thread's and the run's ids first; the answer goes to
  stdout (JSON for a typed result, its text otherwise), so it pipes:
  ```sh
  nest run triage --key issue-42 "CLI crashes on missing --root" | jq .labels
  ```
- Exit codes: `0` succeeded, `1` failed, `130` cancelled or interrupted. `Ctrl-C` cancels the run.

### `nest catalog`

What this machine can run: each provider, available or why not (not installed, signed out, did
not answer), its version, sign-in, default model, its models with their efforts, and which
accesses it holds.

```sh
nest catalog [--refresh] [--json]
```

```text
claude (Claude Code 2.1.0)  available
  auth signed_in; default model claude/claude-opus-5-6
  claude/claude-opus-5-6  Opus 5.6  [default; effort low|medium|high|xhigh|max (medium)]
  claude/claude-haiku-5-5  Haiku 5.5
  holds: none yes, read (no shell) yes, read yes, workspace yes, full yes
codex (Codex)  unavailable: Codex is not installed: there is no `codex` on PATH (or set CODEX_PATH).
```

`--json` prints the entries as `nest.catalog()` returns them, with the whole access table.
Answers are kept for five minutes; `--refresh` asks each provider again.

### `nest model`

The [saved default](../guide/models.md#the-saved-default): the model a run goes to when nothing else names
one. It is in the project's store.

```sh
nest model set <provider/model[@effort]>
nest model get [--json]
nest model clear
```

Models the config or a preset names go before it; `set` says so when the config has some.

### `nest models`, `nest limits` and `nest usage`

```sh
nest models set <name> <provider/model[@effort]>...
nest models list [--json]
nest models clear <name>
nest limits [--clear <provider | provider/model | all>] [--json]
nest usage [--by model|provider|preset|project|thread|day] [--since "7 days"] [--json]
```

The [saved lists of models](../guide/models.md#saved-lists) by name; how much of each provider's plan is used,
with the models [passed over](../guide/models.md#rate-limit-cooldowns-and-pausing) after a limit
(`--clear` ends that); and [what the runs used](../guide/models.md#usage-tracking).

### `nest provider`

```sh
nest provider list [--json]
nest provider add <name> --kind claude|codex|antigravity|pi|acp [settings]
nest provider set <name> [settings] [--unset <variable or setting>]...
nest provider enable|disable|remove|check|install <name>
nest provider agents [--json]
nest provider add-agent <agent>
nest provider order <name>...
```

The [providers](../guide/providers.md#providers-a-person-sets-up) kept in the project's store. The settings are
`--label`, `--command`, `--arg` (repeat), `--home`, `--env NAME=value` (repeat), `--secret
NAME=env:VARIABLE` (repeat: a variable of Nest's environment, or a reference of the config's
`secrets`), `--color <#rrggbb>`, `--model-order <model>` (repeat, first to last),
`--account-home` (Codex) and `--sign-in-method` (Antigravity). A secret's value is not taken here, where a shell would keep it.
`--unset` takes a variable away by its name, or a setting by its flag's: `label`, `command`, `arg`
(all of them), `home`, `account-home`, `sign-in-method`, `color` or `model-order`.

```sh
nest provider add claude-work --kind claude --home ~/.claude-work --secret API_TOKEN=env:WORK_TOKEN
nest provider add opencode --kind acp --command opencode --arg=acp
```

`install` puts its program on this machine, or updates it; `agents` prints those of the
[registry](../guide/providers.md#installing-and-updating), and `add-agent` adds one by its id there.

### `nest token`

The [tokens of clients](remote.md#a-token-for-each-client) that call `nest serve`, one for each. They are
in the project's store, so a server that runs already takes a new one, and refuses a revoked one.

```sh
nest token add <label>     # prints the token, this once
nest token add <label> --access read --machine box
nest token ls [--json]
nest token rm <id>
```

`--access` is `ingest`, `read`, `use` or `full` (the default), and `--machine`, once for each, a machine it
reaches through this Nest, or `all` ([what they mean](remote.md#what-a-token-lets-its-holder-do)).

### `nest machine`

The [other machines](remote.md#one-nest-for-many-machines) that clients of `nest serve` reach
through this one. They are in the project's store, so a server that runs already has them.

```sh
nest machine add <name> --ssh me@box.example [--directory ~/code/app]
nest machine add <name> --url https://box.example/nest --secret env:BOX_TOKEN
nest machine ls [--json]
nest machine status <name>   # ready, or why not
nest machine update <name> [--force]   # one reached by SSH, to this version
nest machine rm <name>       # what runs there goes on
```

`--ssh` puts `nest serve` on a machine you can `ssh` into, and starts it
([how](remote.md#a-machine-with-nothing-but-ssh)). With `--url`, `--secret` says where the token of the Nest there is: a variable of the environment of whoever
reaches it (the server too, not this command alone), or a reference of the project's `secrets`.

### `nest serve`

Serve Nest's routes, `/mcp` and `app.ts` if there is one, behind one token:

```sh
nest serve [--port 3000] [--host 127.0.0.1] [--root .] [--token <token> | --no-auth]
           [--allowed-host <name>]... [--allowed-origin <origin>]... [--raise-access] [--manage]
           [--observability]
```

- `--port` falls back to `$PORT`, then `3000`.
- The token is `--token`, else `$NEST_TOKEN`, else one generated for this process and printed on
  stderr with a `curl` that uses it. Every request sends it as `Authorization: Bearer <token>`.
- `--no-auth` takes requests with no token, on a loopback `--host` only; it refuses any other.
- `--allowed-host` adds a `Host` requests may name, beside the loopback ones and `--host`;
  `--allowed-origin` lets a browser page at that origin call it (none by default);
  `--raise-access` lets a dispatch ask for more access than its preset's own;
  `--manage` lets requests [set up providers and sign them in](http.md#providers-and-sign-ins).
- `--observability` [keeps traces, logs, metrics and errors](../guide/observability.md#keep-them-in-nest) in
  `.nest/telemetry.db`, and takes in what other programs send to `/otlp`. `observability` in
  `nest.config.ts` says how.
- `OTEL_EXPORTER_OTLP_ENDPOINT` in the environment has `serve`, `run` and `mcp`
  [send their telemetry there](../guide/observability.md#send-it-to-a-collector), as OpenTelemetry's other
  variables say.

See [http.md](http.md#who-may-call-them).

### `nest mcp`

Serve Nest's MCP tools over stdio, for a local coding agent (logs to stderr, the protocol on
stdout):

```sh
nest mcp [--root .]
```

See [mcp.md](mcp.md).

### `nest thread`

```sh
nest thread ls [--project <name>] [--archived] [--json]
nest thread show [--json] <thread>
nest thread archive <thread>
nest thread unarchive <thread>
nest thread rm [--force] <thread>
```

`thread ls` prints one thread a line: its id, key, status, runs, when it last changed,
and title. `thread show` prints each run (id, state, model, ref) with its message (`>`), its answer
(`<`), the requests it waits on (`?`, with their ids) and the problems it reported (`!`).
`thread rm` refuses while the thread has runs that have not ended, or its worktree has
uncommitted changes, unless `--force`.

### `nest cancel`, `nest answer` and `nest steer`

Act on a run whichever process runs it, through the store:

```sh
nest cancel [--reason <text>] <run>
nest answer [--reason <text>] <request> allow|allow-always|reject
nest steer [--attach <path|url>] [--idempotency-key <key>] [--now-only] <run> <message...>
```

`nest thread show` prints the request ids. Each records the actor `{ kind: "user", id: "cli" }`.
`nest steer` waits for what came of the message: `steered`, or `queued as run <id>`
([runs-and-threads.md](../guide/runs-and-threads.md#steering)). It fails, exit code 1, when the run was
cancelled first, or when it is not known whether the turn took it. With `--now-only` a message no turn
takes is dropped, and the command fails, instead of being queued. With an `--idempotency-key`, the
same command again sends nothing twice.

### `nest export`

Print a thread's events (its own and its runs') or a run's as JSON lines, oldest first:

```sh
nest export --thread <id>
nest export --run <id>
```

It fails when given neither, or both.

### `nest workspace`

List, clean and remove the worktrees Nest made:

```sh
nest workspace ls [--json]
nest workspace clean [--idle "7 days"] [--archived] [--merged] [--json]
nest workspace rm [--force] <id...>
```

`clean` removes the directories of those a flag is true of, or the config's `worktrees.cleanup` without
flags; their threads have them again when they go on.

See [workspaces.md](../guide/workspaces.md#listing-and-removing-worktrees).

### `nest signal`

Say that something happened outside Nest ([signals](../guide/follows.md#signals)): jobs that wait for it go on, and
threads that follow it are told, by the worker.

```sh
nest signal <name> [json] [--project <p>] [--id <id>] [--json]
nest signal deploy:staging '{"ok":true}' --id "$GITHUB_RUN_ID"
```

### `nest schedule`

List, add, change, run and remove [schedules](../guide/runs-and-threads.md#schedules), as a client of the store: the
worker (`nest serve`, or any process that is the worker) fires them.

```sh
nest schedule ls [--project <p>] [--thread <id>] [--json]   # with when each is next, and how it last went
nest schedule add [preset] <message...> --every "1 day" [--thread <id> | --key <key>] [--project <p>]
nest schedule add [preset] <message...> --at 2026-12-24T09:00:00Z
nest schedule add upstream-sync "Follow the sync skill" --name "Nightly sync" \
  --cron "0 3 * * *" --timezone Asia/Almaty --workspace worktree --model claude/claude-opus-5-6@high \
  --overlap skip --timeout "1 hour" --retries 2 --suspend-after 3 --notify <thread> --notify-on failure
nest schedule update <id> --cron "0 4 * * *" [--message <m>] [--clear timeout]
nest schedule pause|resume|trigger <id>
nest schedule history <id> [--limit <n>]
nest schedule rm <id...>
```

`add` takes `--at`, `--every` or `--cron`, one of them. `--context` is `current`, `persistent` or
`fresh`; `--until`, `--max-executions`, `--misfire`, `--retry-delay`, `--instructions` and `--ref`
are the settings of those names. `update` takes the same flags, each replacing that setting, and
`--clear <flag>` takes one away. `add` and `update` take the access flags `nest run` takes (`--access`,
`--no-network`, `--no-shell`, `--enforce`, `--permissions`) for its runs.
