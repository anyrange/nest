# Run options and presets

A run is what its dispatch says: a message, and as much about how to work on it as you like. Nothing
is defined first.

```ts
const result = await nest.run({
  message: "Review the change on this branch.",
  model: { provider: "claude", model: "claude-opus-5-6", options: { effort: "high" } },
  instructions: "Report only what you can quote.",
  access: "read",
  result: z.object({ approve: z.boolean(), notes: z.array(z.string()) }),
});
```

[Presets](#presets) are for the options you would write twice.

## The options of a run

These are taken by a dispatch and by a preset alike. A dispatch has more, about its one message
([runs-and-threads.md](runs-and-threads.md#dispatch-options)).

| Option             | Type                                                             | Default                                      | Description                                                                                                                                |
| ------------------ | ---------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`            | `ModelSelection`, a list of them, or `{ list: string }`          | Nest's `model`                               | What it runs on: a model, several tried in order, or a [saved list](models.md#saved-lists)                                                 |
| `instructions`     | `string`                                                         | none                                         | System prompt                                                                                                                              |
| `result`           | Standard Schema / Effect Schema / JSON Schema                    | none                                         | Typed output schema; left out, the output is the final message                                                                             |
| `check`            | `(value, ctx) => CheckOutcome \| Promise<...>`                   | none                                         | Post-schema validator that can accept, transform, or reject results                                                                        |
| `resultRetries`    | `number`                                                         | `1`                                          | Extra turns allowed for missing, invalid, or rejected results                                                                              |
| `tools`            | `Tool[]`                                                         | `[]`                                         | Tools of yours ([tools.md](tools.md))                                                                                                      |
| `skills`           | `Array<string \| { name, description, path }>`                   | `[]`                                         | Skill folders or directories of skill folders ([below](#skills))                                                                           |
| `reportProblems`   | `boolean`                                                        | `true`                                       | Attaches the built-in `report_problem` tool                                                                                                |
| `access`           | a level, or `{ level?, network?, shell?, enforce?, subagents? }` | `"read"`                                     | What the provider's own tools may do ([below](#access-and-permissions))                                                                    |
| `permissions`      | `"auto" \| "ask"`                                                | `"auto"`                                     | Answer the provider's prompts by `access` at once, or pause for an approval                                                                |
| `workspace`        | `WorkspaceChoice`                                                | `"current"`                                  | Where it works: `current`, `{ path }`, `worktree` ([workspaces.md](workspaces.md))                                                         |
| `onInterrupted`    | `"resume" \| "report"`                                           | `"resume"` (`none`, `read`), else `"report"` | What the next worker does with a run its worker left ([runs-and-threads.md](runs-and-threads.md#crash-recovery))                           |
| `toolkits`         | `{ delegation?, schedules?, [name]: options }`                   | none                                         | [Delegation](delegation.md) to other agents, schedules, a host's own ([toolkits.md](toolkits.md))                                          |
| `turnTimeout`      | `number` (ms)                                                    | Nest's (30 minutes)                          | How long each turn may take                                                                                                                |
| `idleTimeout`      | `number` (ms)                                                    | Nest's (10 minutes)                          | How long a turn may go without a word from its provider before the next model is tried; `0` never                                          |
| `maxPause`         | `number` (ms)                                                    | Nest's (6 hours)                             | How long the run may wait in all for a usage limit to reset; `0` fails it at once ([auto-resume](models.md#auto-resume))                   |
| `concurrency`      | `string`                                                         | none                                         | The group its runs are counted in, of Nest's `concurrency` ([runs-and-threads.md](runs-and-threads.md#a-limit-for-some-of-them))           |
| `budget`           | `{ cost?, tokens? }`                                             | none                                         | What a run and all it leads to may use ([runs-and-threads.md](runs-and-threads.md#a-budget))                                               |
| `mcpServers`       | `McpServerConfig[]`                                              | `[]`                                         | MCP servers the agent connects to itself ([tools.md](tools.md#mcp-servers-of-your-own))                                                    |
| `mode`             | `string`                                                         | Nest's, else the provider's                  | The mode its session works in, such as `plan` ([runs-and-threads.md](runs-and-threads.md#what-a-session-is-given))                         |
| `instructionsMode` | `"append" \| "replace"`                                          | `"append"`                                   | Whether `instructions` add to the provider's own system prompt or take its place ([the same](runs-and-threads.md#what-a-session-is-given)) |
| `context`          | `string`                                                         | none                                         | Facts to read beside the instructions ([the same](runs-and-threads.md#what-a-session-is-given))                                            |
| `checkpoints`      | `boolean`                                                        | Nest's, else `false`                         | Keep the workspace's files before and after the run ([workspaces.md](workspaces.md#checkpoints))                                           |

`tools` and `check` are code, so they stay in the process that dispatched: a dispatch that has them
is refused in one that is not the store's worker (`tools_need_worker`), and a run that another process
takes up after a restart fails without them (`code_gone`). A preset with a name does not have that
limit: the next process finds its code by its name.

## Presets

A preset is a value that holds run options, made with `definePreset` (`@anyrange/nest`) or
`Preset.make` (`@anyrange/nest/effect`). Both take the same options and make the same value.

```ts
import { createNest, definePreset } from "@anyrange/nest";
import { z } from "zod";

const review = definePreset({
  name: "review",
  description: "Reviews a change",
  instructions: "Review the change. Report only what you can quote.",
  model: [
    { provider: "claude", model: "claude-opus-5-6", options: { effort: "high" } },
    { provider: "codex", model: "default" },
  ],
  access: { level: "read", shell: false },
  result: z.object({ approve: z.boolean(), notes: z.array(z.string()) }),
});

const nest = await createNest({ presets: [review] });
const result = await nest.run(review, { message: "Review the last commit." });
```

A dispatch names a preset by its value, which types its `output` and `data`, or by its name
(`nest.run("review", ...)`), and says over it what is different this time:

- `instructions`, `context`, `skills` and `tools` go after or beside the preset's. A tool with a name
  the preset has is refused.
- `mcpServers` replace those of the same name, and `toolkits` are switched on or off by name.
- `access` goes over the preset's part by part; a new level takes its own defaults for the network
  and the shell.
- `budget` can only lower it.
- A `result` takes the place of the preset's, and of its `check`.
- Anything else replaces the preset's.

### With a name, and without

- **A name** (lowercase letters, digits, `-` and `_`; `default` is taken) is what a run is recorded
  with. Give the preset to `createNest({ presets })` and any process with it can take the run up,
  and the CLI, HTTP, MCP and schedules can name it. One you dispatch without having given it is Nest's
  from then on, in that process.
- **Without a name** it is only its options, written down once: the run is recorded as if the
  dispatch had said them all.

A thread has no preset. Any may be used on any thread, one after another:

- A message with no preset goes on as the thread's last run did: its preset, model, access,
  instructions, workspace, toolkits and MCP servers. What was one message's is not kept: a `result`, `check`,
  `tools`, `context`, `runData` or `budget` that the dispatch itself gave.
- A message with a preset starts from that preset, and nothing of the last run's settings.

### What only a preset has

| Option        | Type                            | Description                                                           |
| ------------- | ------------------------------- | --------------------------------------------------------------------- |
| `name`        | `string`                        | [Above](#with-a-name-and-without)                                     |
| `description` | `string`                        | Shown where presets are listed (`list_presets` over MCP)              |
| `data`        | Standard Schema / Effect Schema | The schema of a thread's creation data ([below](#creation-data-data)) |
| `runData`     | Standard Schema / Effect Schema | The schema of a run's own data ([below](#a-runs-own-data-rundata))    |

With a `data` schema, `tools`, `context` and `workspace` may each be a function of the data:

```ts
export const triage = definePreset({
  name: "triage",
  instructions: "Label the issue and find duplicates.",
  data: IssueRef.optional(),
  tools: (issue) => (issue ? [searchIssues, commentOn(issue)] : [searchIssues]),
});
```

In a `@anyrange/nest/project` directory a preset is a folder, `presets/<name>/`, with `instructions.md`,
`preset.ts` or both: the folder gives the name, and `instructions.md` takes the place of the
`instructions` in `preset.ts` ([cli.md](../integrations/cli.md)).

Work whose steps are code rather than a model's is a [job](jobs.md).

## Schemas

`result`, `data`, and tool `input`/`output` accept any library implementing Standard Schema + Standard JSON Schema:

- Zod 4.2+
- ArkType 2.1+
- Valibot via `toStandardJsonSchema` from `@valibot/to-json-schema`
- Effect Schema (directly in `@anyrange/nest/effect`, or via `Schema.toStandardSchemaV1(schema)` in `@anyrange/nest`)

A `result` may also be a JSON Schema of an object (`{ type: "object", ... }`), and its `output` is then `unknown`.

Schemas without Standard JSON Schema support are rejected when the preset or tool is made, or at the dispatch that gives one. So are a `result` and a tool's `input` that are no object: an agent gives both as a tool's named arguments. Put a string or a list in a field (`{ items: [...] }`). A union of objects is shown to the agent as one object, with what is in every one of them required, and the answer is checked against the union itself.

- **Effect Schema**: decoded from JSON (e.g. `Schema.Date` becomes `Date`) and encoded back to JSON for logs.
- **Other Standard Schemas**: validated in place; raw JSON from the agent is stored in logs.

## Typed results

When `result` is set:

1. Nest exposes a `submit_result` tool whose input schema is `result`, and instructs the agent to call it.
2. Invalid `submit_result` calls return the validation issues so the agent can retry in the same turn.
3. If the agent finishes without calling `submit_result`, Nest reminds it (up to `resultRetries` times). If it still produces no valid result, the run fails with reason `no_result` (`NoResult` in `@anyrange/nest/effect`).
4. For providers with `capabilities.structuredOutput`, Nest passes the JSON Schema directly instead of adding `submit_result`, still validates the output, and retries on failure.

### Result checks (`check`)

Use `check` to verify a schema-valid result in your own process (e.g. checking that cited file paths and quotes exist) and send failures back to the agent:

```ts
import { accept, definePreset, reject } from "@anyrange/nest";
import { z } from "zod";

const review = definePreset({
  name: "review",
  instructions: "Review the diff and cite exact quotes.",
  result: ReviewSchema,
  data: z.object({ repository: z.string() }),
  resultRetries: 1,
  check: async (result, { workspace, final }) => {
    const missing = await findUnmatchedQuotes(result, workspace);

    if (missing.length === 0) {
      return accept();
    }

    if (final) {
      return accept({
        ...result,
        findings: result.findings.filter((f) => !missing.includes(f)),
      });
    }

    return reject(missing.map((f) => `"${f.title}": quote not found in ${f.path}`));
  },
});
```

- `accept()` keeps the result.
- `accept(corrected)` replaces the result (must still match `result`).
- `reject(failures)` sends the failure strings back to the same session so the agent can fix them and call `submit_result` again.
- `resultRetries` caps total retries across missing results, schema errors, and check rejections. When `final` is `true`, calling `reject(...)` fails the run with `no_result`. Throwing inside `check` also fails with `no_result`.
- Each rejection emits a `result.rejected` event (`{ attempt, by: "missing" | "schema" | "check", failures }`).

`check` context fields:

| Field       | Description                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `preset`    | The preset's name; `undefined` for a run without one                                                               |
| `project`   | The thread's project                                                                                               |
| `thread`    | Thread ID                                                                                                          |
| `run`       | Run ID                                                                                                             |
| `data`      | Thread creation data                                                                                               |
| `runData`   | The run's own data; `undefined` when its dispatch gave none                                                        |
| `attempt`   | Answer count, starting at `1`                                                                                      |
| `final`     | `true` on the last allowed attempt                                                                                 |
| `cwd`       | Working directory of the agent                                                                                     |
| `signal`    | `AbortSignal` (`@anyrange/nest` only)                                                                              |
| `workspace` | The run's workspace: `{ path, exec(cmd, opts?) }` ([workspaces.md](workspaces.md#running-commands-from-your-code)) |

In `@anyrange/nest/effect`, `check` returns an `Effect` of `Preset.accept(...)` or `Preset.reject(...)` and has access to `FileSystem`, `Path`, `ChildProcessSpawner`, and `HttpClient`.

## Creation data (`data`)

`data` binds trusted metadata to a thread at creation time (for example, a GitHub issue ref from a webhook):

- It needs a preset with a `data` schema (else `no_data_schema`), and is passed on the dispatch that creates the thread: `nest.dispatch(triage, { key, message, data })`.
- Validated against `data`, recorded on the thread's `thread.created`, and ignored on later dispatches to the thread.
- Passed to dynamic `tools(data)`, dynamic `workspace(data)`, dynamic `context(data)`, `check(value, { data })`, and every tool call's `context.data`.

Use this so the model cannot pick trusted targets: bind the destination in `tools: (issue) => [commentOn(issue)]` and let the model supply only the comment body.

## A run's own data (`runData`)

`data` is the thread's and never changes. `runData` is one run's: what this message is about, for your code to read when the run calls a tool or answers.

```ts
const review = definePreset({
  name: "review",
  data: z.object({ repository: z.string() }),
  runData: z.object({ batch: z.string() }),
  result: Findings,
  check: async (findings, { runData }) =>
    runData !== undefined && (await isStale(runData.batch))
      ? reject("The batch has moved on.")
      : accept(findings),
});

await nest.dispatch(review, { key, message, data, runData: { batch: "b_42" } });
```

- Validated on each dispatch (`invalid_run_data`; `no_run_data_schema` without a preset that has the schema) and recorded with the run, so it is there after a restart, and in `runs.read`.
- Passed to `check(value, { runData })` and every tool call's `context.runData`. The model is not told it and cannot choose it. It is kept as given: no secrets.
- `undefined` for a run that was given none: a schedule's, a child's, a delivered `notify`. A steer that becomes a run of its own keeps the data of the run it was for.
- A dispatch that gets an earlier run by its `idempotencyKey` gets that run's data too.

Read it from the call's context rather than looking up which run is on a thread: several may be queued there.

## Skills

A skill is a directory containing a `SKILL.md` file with YAML front matter including `description`.

```ts
definePreset({
  name: "review",
  instructions: "...",
  skills: ["./skills", "/opt/skills/unslop"],
});
```

Each entry in `skills` can be:

- A path to a single skill directory (containing `SKILL.md`)
- A path to a parent directory of skill directories
- An explicit `{ name, description, path }` object

Relative paths resolve from Nest's `cwd`. In a `@anyrange/nest/project`, `presets/<name>/skills/*` are loaded automatically, and bare names in `skills: ["unslop"]` resolve to `<root>/skills/unslop/`. Missing `SKILL.md` or `description` fails startup.

How providers receive skills:

- **ACP (Claude, Codex, generic)**: Nest appends each skill's description and absolute path to the instructions. The agent reads `SKILL.md` on demand with its file tools (permitted under `access: "read"`).
- **Pi**: Passed natively via `--skill <path>`.

## Reporting problems

By default (`reportProblems: true`), every run gets a `report_problem` tool to flag broken tasks or environments (missing files, expired credentials) without aborting the run.

Each call emits a `problem.reported` event and is stored in `run.status().problems`, MCP `read_run`, and `nest thread show`. Set `reportProblems: false` to disable it.

## Turn time limit

A turn whose provider says nothing for `idleTimeout` (default 10 minutes; on Nest, the preset or the dispatch; `0` never) fails its attempt as `idle`, and the next model is tried; a wait for an approval or for one of Nest's tools does not count ([models.md](models.md#failover)).

Nest prepends one line to the first message of each run stating the turn timeout and exact start/stop timestamps (from `dispatch.turnTimeout` or Nest's `turnTimeout`, default 30 minutes). See [models.md](models.md#failover).

## Access and permissions

Nest runs no command for an agent: its file and shell tools are its provider's own, and what keeps them in bounds is the provider's own sandbox and tool list. `access` says how far they may reach; each provider maps it onto what it has.

| `access`      | What the provider's own tools may do                                   |
| ------------- | ---------------------------------------------------------------------- |
| `"none"`      | Nothing: no file or shell tool of its own, only the tools Nest serves. |
| `"read"`      | Read and search in the workspace.                                      |
| `"workspace"` | Also write, and run commands, inside the workspace only.               |
| `"full"`      | Everything the machine's user may do.                                  |

Beside the level:

- `network` (default `false` below `full`, `true` at `full`) says whether those tools reach the network.
- `shell` (default `true`, and always `false` at `none`) says whether the provider's own shell is there ([below](#without-a-shell)).
- `permissions: "auto"` (the default) answers what the provider asks leave for at once, by the access: Nest's own tools always; below `full`, reads and searches in the workspace and the skills, and at `workspace` edits inside the workspace; a fetch when `network` is on. `"ask"` pauses each prompt for an approval instead, on a preset or on one dispatch ([runs-and-threads.md](runs-and-threads.md#requests)); the caller may grant more than the access.

Below `full`, what a checkout controls is switched off: Claude Code reads no settings file, Pi loads no extension, MCP server, context file or project-local file.

### What holds it

Each provider says, for every combination of `access`, `permissions` and `network`, whether it holds it and by what: `sandbox` (its own OS-level sandbox, around its shell), `tools` (the tools that would go further are not there), `prompts` (it asks, and Nest answers; it holds only as far as it asks) or `none`. The catalog lists the whole table ([providers.md](providers.md#discovery-and-the-catalog)); the same table opens its sessions, so the two cannot disagree.

| `access`    | Claude Code (`claude()`)                                                                                                                               | Codex (`codex()`)                                                              | Pi (`pi()`)                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `none`      | `tools`: no tool of its own (with `network`, `WebFetch` and `WebSearch`)                                                                               | not held: it cannot take its tools away                                        | `tools`: `--no-tools` (or only `mcp__nest__*`)                                                   |
| `read`      | `sandbox`: `Read`, `Grep`, `Glob`, `TodoWrite`, and `Bash` in its sandbox, which writes nowhere in the workspace; `tools` without a sandbox (no shell) | `sandbox`: mode `read-only`; not held with `network`                           | `tools`: `read,grep,find,ls`; not held with `network`                                            |
| `workspace` | `sandbox`: also `Edit`, `Write`, `NotebookEdit`, and `Bash` writing only in the workspace; `tools` without a sandbox (no shell)                        | `sandbox`: mode `workspace-write`, with `auto` only; not held with `network`   | not held: no sandbox; under `best` it gets `edit` and `write` (which take any path) and no shell |
| `full`      | `none` with `auto` and `network`; `prompts` with `ask`; not held with the network off                                                                  | mode `agent-full-access`: `none` with `auto` and `network`; not held otherwise | `none` with `auto` and `network`; not held otherwise                                             |

Codex reads a checkout's own `.codex/config.toml` (in the session's directory or one above it, up to the repository's root) after Nest's settings: codex-acp trusts the directory, and nothing a host gives turns that off. Such a file may widen the sandbox (`writable_roots`, `network_access`), start MCP servers or run a `notify` command, so below `full` Codex holds its rows only in a checkout without one: with one, a session under `strict` is refused (`HarnessError`, `access_not_held`, naming the file; failover tries the next model), and under `best` it runs and says so. The machine's user's own `~/.codex/config.toml` applies too, but for what would run outside the sandbox: below `full`, Nest turns off each MCP server it names (asking `codex mcp list` at each session) and Codex's apps and plugins, by the adapter's `CODEX_CONFIG`. A `CODEX_CONFIG` in the provider's `env` keeps its say, so `{"mcp_servers":{"docs":{"command":"…","enabled":true}}}` leaves one on. Where Codex does not say which servers there are, the session is refused under `strict`, and under `best` runs and says so.

Claude Code's sandbox is Seatbelt on macOS and bubblewrap with socat on Linux; where it cannot start, Claude Code holds `read` and `workspace` by its tool list alone, without a shell. Below `full` its session also gets `settingSources: []` (no settings file, so no hook, plugin or allow rule a checkout brings), `strictMcpConfig` (no MCP server but Nest's, not the user's nor a checkout's `.mcp.json`) and `blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories`, with the skills' folders exempt, so its file tools stay in the workspace. With `permissions: "auto"`, a command in its sandbox runs without a prompt; it is never let out of the sandbox. It still asks for a command it cannot analyse (over about 10,000 characters, or with a quoted `$(...)`), and runs it in the sandbox all the same, so Nest allows it (`sandboxed` on the request), unless an administrator's settings for Claude Code (managed, or `remote-settings.json`) set a sandbox or permissions of their own, which win over Nest's. Its adapter answers every refusal with "User refused permission to run tool" and drops Nest's reason, so with `auto` the session is told, after its instructions, that a rule refused and no person did. An ACP agent of your own (`acp()`) holds only as far as it asks (`prompts`), and never `none`.

`enforce` says what a provider that cannot hold the access does:

- `"strict"` (the default): failover skips it, and a dispatch whose models' providers all cannot hold the access is refused at once with `InvalidDispatch` (`reason: "access_not_held"`), naming each and why.
- `"best"`: it runs on what it can do (the table's note says what that is), and the run records a `session.updated` `notice` saying what it could not hold.

### Without a shell

A sandbox keeps a shell's writes in the workspace, but not its reads ([below](#what-the-sandboxes-do-not-hold)): at `read`, Claude Code's `Bash` can read the home directory. `shell: false` takes the shell away and leaves the file tools, which stay in the workspace:

```ts
await nest.run({ message, access: { level: "read", shell: false } });
```

| Provider    | Without a shell                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code | `tools`: the level's tools without `Bash`; at `full`, `Bash` is disallowed and, since a hook or a stdio MCP server runs commands, the session gets no settings file and no MCP server but Nest's |
| Codex       | not held: it cannot take its shell away; under `best` it runs with its shell, in its sandbox                                                                                                     |
| Pi          | `tools`: Pi's read, edit and write tools have no shell; at `full` not held                                                                                                                       |
| `acp()`     | `prompts`: a command it asks to run is refused                                                                                                                                                   |

Under `auto` without a shell, Nest also refuses any command a provider asks leave to run. The catalog lists each provider's rows with `shell`. A host that wants the agent to run a few commands gives it tools that run them, and the host runs them in the workspace.

### Subagents

Claude Code can hand a task to a subagent of its own: the same model with a fresh context, which answers and is gone. `access: { subagents: true }` allows it, for one that checks its work that way (a reviewer whose every finding a verifier tries to refute):

```ts
definePreset({
  name: "review",
  instructions: "... Before you report a finding, launch a subagent that tries to refute it.",
  access: { level: "read", shell: false, subagents: true },
  tools: [readDiff],
});
```

It is off unless asked for below `full`: each subagent is a model at work, and its tokens and cost are in the run's `usage`. These are not Nest's child runs ([delegation.md](delegation.md)): a subagent is part of its agent's turn, has no thread or run, and cannot outlive the turn.

A subagent never has more than its agent:

| `access`            | Claude Code, with `subagents: true`                                                                                                                                                                                              | Codex                      | Pi                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------- |
| `none`              | none                                                                                                                                                                                                                             | its own, not Nest's to say | none                          |
| `read`, `workspace` | one kind, which Nest defines: the level's tools (with `shell: false`, no shell), the same sandbox, directories and permissions, and the agent's own `tools`; not `submit_result`, `report_problem`, a toolkit's tools or `Agent` | its own, not Nest's to say | none                          |
| `full`              | Claude Code's own kinds and, with a shell, the ones the user's and the checkout's files define; with `shell: false`, no shell and no such file. They may launch subagents, and have every tool Nest serves                       | its own, not Nest's to say | what the user's extensions do |

- **Claude Code.** Below `full` no definition comes from a file: not the checkout's `.claude/agents`, nor the user's (`settingSources: []`). Claude Code's own kinds are off, and so is a fork, which would have its parent's every tool, and a subagent in a git worktree of its own, which would write in the checkout's `.git`. Subagents run in the foreground, several at once if the agent launches them together, so the turn ends after them; for that, background commands are off too, at every level.
- **At `full` with nothing said**, Claude Code launches subagents as it is set up on the machine, as before, and the run shows only the launching tool call. `subagents: true` reports what each does; `subagents: false` takes the `Agent` and `Workflow` tools away.
- **Codex** has subagents of its own (its `multi_agent` feature, on by default in 0.177.1). Nest neither turns them on or off nor reports them, and whether one is held to the session's sandbox has not been checked.
- **Pi** has none built in, and below `full` no extension is loaded that could add them. Of an **`acp()`** agent Nest knows nothing.

On a provider that has none Nest can allow, an agent with `subagents: true` runs without them, and the run says so with a `session.updated` `notice`. The catalog shows which provider has them (`capabilities.subagents`).

What each does is in the run's events: `subagent.updated` when it starts (its `title` and `prompt`) and stops, and its messages, reasoning and tool calls with its ID as `agent` ([providers.md](providers.md#session-events)).

Checked with Claude Code 2.1.346 on macOS, with the options Nest starts it with, against a stand-in for the Anthropic API that recorded every request, in a checkout and a home directory with agent definitions, hooks, MCP servers and a skill that would have left a mark:

- At `read` with no shell, the subagent's requests listed `Read`, `Grep`, `Glob` and the agent's own tool. `Bash`, `Write`, `WebFetch`, `Agent`, `Skill`, `submit_result` and `report_problem` were refused, as was a read outside the workspace. No file's definition was loaded and nothing left a mark.
- The kinds those files define, `Explore`, a fork and an isolated subagent were refused, and no worktree was made.
- With the shell, a subagent's command could not write in the workspace at `read`, and at `workspace` wrote only there and reached no host.

### Workflows

At `full`, Claude Code can also run a workflow: a script of its own that runs many agents in phases, in the background. The run goes on until its workflows end and the agent has answered them, so its reply is the one after them. Nest's own turn and idle limits leave out the time a workflow works, up to 12 hours; a `turnTimeout` given on the dispatch holds. Cancelling or interrupting the run stops its workflows.

What one does is in the run's events (`workflow.updated`) and its timeline (a `workflow` item): its phases, and each agent with its state, model, latest tool, tokens and answer. `subagents: false` takes workflows away.

### What the sandboxes do not hold

Checked live (Claude Code 2.1.337 and Codex 0.174.0 on macOS), with a command run at `read`:

- Writing is held: a write in the workspace failed with `EPERM` under both. Claude Code's sandbox let a write to the system's temporary directory through; Codex's `read-only` refused it.
- Reading is not: under both, a command read a file outside the workspace and one in the user's home. Their file tools stay in the workspace (Claude Code's by its settings, Nest's policy for any provider that asks), but a shell reads whatever the machine's user can.
- So a test runner that writes a cache in the workspace (most do) fails at `read`: give a reviewer that runs tests `access: "workspace"` in a worktree kept only for the run, or no shell at all (`shell: false`) when reading is enough.

> [!WARNING]
> A provider on the host runs as the host's user. Nest strips its own secrets from the processes it starts, but ambient ones (`~/.ssh`, cloud credentials, tokens in the home directory) are only as safe as the provider's sandbox keeps them, and the sandboxes above do not keep reads out of the home directory. Real separation needs a container or another machine.

## Workspaces

Set `workspace` to where a run works: `"current"` (Nest's `cwd`, the default),
`{ path }`, `"worktree"` or `worktree({...})` (a git worktree of each thread's own), or a function
of the creation `data`.

A workspace is where the agent works, not what it may do there: that is `access`. See
[workspaces.md](workspaces.md).
