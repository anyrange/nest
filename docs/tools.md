# Tools

Tools run in your Node process. Nest gives a harness the session's tool set; a harness whose agent runs in another process (Claude Code, Codex, any ACP agent, Pi) serves it over a per-session localhost MCP server authenticated with a bearer token (Claude Code and Pi display them as `mcp__nest__<name>`), and one that runs in-process (`inProcessTools`, such as `scripted()` in `@anyrange/nest/testing`) calls the tools directly, with no server ([harnesses.md](harnesses.md#capabilities)).

## Plain API (`defineTool`)

```ts
import { defineTool } from "@anyrange/nest";
import { z } from "zod";

export const searchIssues = defineTool({
  name: "search_issues",
  description: "Search open and closed issues by keyword.",
  input: z.object({
    query: z.string().min(1),
    state: z.enum(["open", "closed", "all"]).optional(),
  }),
  run: async ({ query, state = "all" }, context) => {
    return await fetchIssues(query, state, { signal: context.signal });
  },
});
```

### Options

| Option        | Required | Description                                                              |
| ------------- | -------- | ------------------------------------------------------------------------ |
| `name`        | yes      | `snake_case` identifier. `submit_result` is reserved by Nest.            |
| `description` | yes      | Shown to the model                                                       |
| `input`       | yes      | Standard Schema with JSON Schema. Validated before `run` is called.      |
| `output`      | no       | Optional output schema; adds MCP `structuredContent` alongside JSON text |
| `run`         | yes      | `async (input, context) => result`                                       |

### `context` (`ToolContext`)

| Field       | Type                 | Description                                                           |
| ----------- | -------------------- | --------------------------------------------------------------------- |
| `agent`     | `string`             | Agent name                                                            |
| `project`   | `string`             | The thread's project                                                  |
| `thread`    | `string`             | Thread ID                                                             |
| `run`       | `string`             | The run the call is part of                                           |
| `turn`      | `number`             | The run's turn the call is part of, from 0                            |
| `actor`     | `Actor \| undefined` | Who dispatched the run, where the dispatch said                       |
| `data`      | `unknown`            | Thread creation data ([agents.md](agents.md#creation-data-data))      |
| `signal`    | `AbortSignal`        | Aborts if the turn is cancelled or times out                          |
| `workspace` | `Workspace`          | The run's workspace: `path` and `exec` ([below](#the-runs-workspace)) |

### Return values and errors

- Returning a `string` sends it as text; any other value is serialized as JSON.
- Invalid tool inputs are rejected automatically with per-field validation errors so the model can retry.
- Throwing an error returns an error response to the model so it can recover.

### The run's workspace

A tool's `context.workspace` is the same one a result `check` gets: its `path` (the directory the
agent works in) and `exec(command, { cwd?, env?, timeoutMillis? })`, which runs `sh -c command`
there, on the host, and resolves to `{ exitCode, output, truncated, timedOut }`. `exec` rejects
only when the command could not be run (with a `WorkspaceError`); a command that fails resolves
with its exit code.

The tool runs in your process, not the agent's: `exec` is your code running a command, whatever
the agent's `access`. That makes trusted, narrow commands for a read-only agent:

```ts
const readFileAt = defineTool({
  name: "read_file_at",
  description: "Reads a file as it is at a commit.",
  input: z.object({ commit: z.string().regex(/^[0-9a-f]{7,40}$/), path: z.string() }),
  run: async ({ commit, path }, { workspace }) => {
    // What the model chose goes in `env`, never into the command's text.
    const shown = await workspace.exec('git show "$COMMIT:$FILE"', {
      env: { COMMIT: commit, FILE: path },
    });

    if (shown.exitCode !== 0) {
      throw new Error(shown.output);
    }

    return shown.output;
  },
});
```

Pass the model's values through `env` and quote them in the command (`"$FILE"`): interpolated into
the text, a value is shell code. A path the model gives may still point outside the workspace, so
check it where that matters.

In `@anyrange/nest/effect` the context is `Tool.ToolContext`, whose `workspace` is a `Workspace.Workspace`,
with `exec` an Effect:

```ts
const { workspace } = yield * Tool.ToolContext;

const diff =
  yield * workspace.exec('git diff "$BASE" -- "$FILE"', { env: { BASE: base, FILE: path } });
```

## Effect API (`Tool.make`)

In `@anyrange/nest/effect`, `Tool.make` accepts Effect Schemas (or Standard Schemas) and returns an `Effect`:

```ts
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { Tool } from "@anyrange/nest/effect";

export const readConfig = Tool.make("read_config", {
  description: "Reads config.json from disk.",
  input: Schema.Struct({ path: Schema.String }),
  run: ({ path }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ctx = yield* Tool.ToolContext;
      return { thread: ctx.thread, body: yield* fs.readFileString(path) };
    }),
});
```

Available services inside `Tool.make`'s `run`:

- `FileSystem.FileSystem`
- `Path.Path`
- `ChildProcessSpawner.ChildProcessSpawner`
- `HttpClient.HttpClient`
- `Tool.ToolContext`

Tools created with `defineTool` and `Tool.make` are interchangeable across `@anyrange/nest` and `@anyrange/nest/effect`.

## Dynamic tools from creation data

Pass a function to `defineAgent({ tools })` to construct tools bound to a thread's creation `data`:

```ts
const commentOn = (issue: IssueRef) =>
  defineTool({
    name: "comment_on_issue",
    description: "Post a comment on the current GitHub issue.",
    input: z.object({ body: z.string().min(1) }),
    run: async ({ body }) => postComment(issue.owner, issue.repo, issue.number, body),
  });

const triage = defineAgent({
  name: "triage",
  instructions: "...",
  data: IssueRef.optional(),
  tools: (issue) => (issue ? [searchIssues, commentOn(issue)] : [searchIssues]),
});
```

## Built-in tools

Depending on agent configuration, Nest automatically attaches:

| Tool             | Attached when                                                    |
| ---------------- | ---------------------------------------------------------------- |
| `submit_result`  | Agent sets `result` and harness does not have `structuredOutput` |
| `report_problem` | `reportProblems !== false` (default `true`)                      |

Nest serves no tool that runs commands for the agent: an agent that must run one uses its
harness's own shell, held by its `access`.

## Toolkits

A tool belongs to one agent; a toolkit is a named set of tools Nest serves to any agent that
switches it on (`toolkits: { orchestration: {...} }`) and, for tools whose audience is a client,
to an MCP client. Nest's orchestration and schedule tools are toolkits, and a host defines its own
with `defineToolkit` or `Toolkit.make`: see [toolkits.md](toolkits.md).
