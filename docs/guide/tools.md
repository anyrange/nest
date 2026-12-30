# Tools

Tools run in your Node process. Nest gives a provider the session's tool set; one whose agent runs in another process (Claude Code, Codex, any ACP agent, Pi) serves it over a per-session localhost MCP server authenticated with a bearer token (Claude Code and Pi display them as `mcp__nest__<name>`), and one that runs in-process (`inProcessTools`, such as `scripted()` in `@anyrange/nest/testing`) calls the tools directly, with no server ([providers.md](providers.md#capabilities)).

Give them to a dispatch (`tools: [searchIssues]`) or to a [preset](presets.md). A dispatch's are only for
the process that runs it: a run another process takes up needs them from a preset it knows by name.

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

| Option        | Required | Description                                                                                     |
| ------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `name`        | yes      | `snake_case` identifier. Nest keeps `submit_result` and `report_problem` for itself             |
| `description` | yes      | Shown to the model                                                                              |
| `input`       | yes      | Standard Schema with JSON Schema. Validated before `run` is called.                             |
| `output`      | no       | Optional output schema; adds MCP `structuredContent` alongside JSON text                        |
| `timeout`     | no       | Milliseconds a call may take ([below](#how-long-a-call-may-take)). Default: as long as its turn |
| `run`         | yes      | `async (input, context) => result`                                                              |

### `context` (`ToolContext`)

| Field       | Type                  | Description                                                                           |
| ----------- | --------------------- | ------------------------------------------------------------------------------------- |
| `preset`    | `string \| undefined` | The preset the run was dispatched with, by its name                                   |
| `project`   | `string`              | The thread's project                                                                  |
| `thread`    | `string`              | Thread ID                                                                             |
| `run`       | `string`              | The run the call is part of                                                           |
| `turn`      | `number`              | The run's turn the call is part of, from 0                                            |
| `actor`     | `Actor \| undefined`  | Who dispatched the run, where the dispatch said                                       |
| `data`      | `unknown`             | Thread creation data ([presets.md](presets.md#creation-data-data))                    |
| `runData`   | `unknown`             | The run's own data, or `undefined` ([presets.md](presets.md#a-runs-own-data-rundata)) |
| `signal`    | `AbortSignal`         | Aborts if the turn is cancelled or times out                                          |
| `workspace` | `Workspace`           | The run's workspace: `path` and `exec` ([below](#the-runs-workspace))                 |

### Return values and errors

- Returning a `string` sends it as text; a `result(...)` or `content(...)` as its content blocks ([below](#images-audio-and-resources)); any other value is serialized as JSON.
- Invalid tool inputs are rejected automatically with per-field validation errors so the model can retry.
- Throwing an error returns an error response to the model so it can recover.

### Images, audio and resources

A tool that shows the agent more than text answers with MCP's content blocks:

```ts
import { content, defineTool, image, resourceLink, result, text } from "@anyrange/nest";

const screenshot = defineTool({
  name: "screenshot",
  description: "Takes a screenshot of the page.",
  input: z.object({ url: z.string().url() }),
  run: async ({ url }) => {
    const png = await capture(url); // a Buffer
    return result([text(`The page at ${url}:`), image(png.toString("base64"), "image/png")]);
  },
});
```

| Helper                                                 | Block                                                     |
| ------------------------------------------------------ | --------------------------------------------------------- |
| `text(value)`                                          | `{ type: "text", text }`                                  |
| `image(data, mimeType)`, `audio(data, mimeType)`       | The bytes in base64                                       |
| `resource({ uri, mimeType?, text?, blob? })`           | A resource with its contents: `text`, or `blob` in base64 |
| `resourceLink({ uri, name, description?, mimeType? })` | A link to a resource the agent may read                   |

- `result(blocks, { structured?, isError? })` is the answer (`RichResult`): `structured` is MCP's
  `structuredContent`, checked by the tool's `output` where it has one; `isError: true` tells the
  agent the call failed, as a throw does, with the blocks.
- `content(...blocks)` is `result(blocks)`.
- What is not text reaches the agent as it is, over MCP. Where only text is read (`Outcome.text`,
  for an in-process provider), each other block is named instead, never its bytes. The run's events keep a block's bytes only when they are small
  ([providers.md](providers.md#session-events)).
- A plain value that looks like one is not taken for a `RichResult`: only these helpers make one.

### How long a call may take

A call may take as long as its turn. With `timeout`, one that takes longer is stopped: its `signal` is aborted, and the agent is told so as an error it can answer (`<tool> was stopped: it took longer than its timeout (30 seconds).`). `Tool.make` takes a `Duration` (`"30 seconds"`), and a tool of a [toolkit](toolkits.md) takes `timeout` too.

An agent may give up on a call by itself while the tool goes on:

- **Claude Code** does after a minute by default. `claude()` raises that to a day (`MCP_TOOL_TIMEOUT`, in milliseconds), unless the environment or its `env` sets the variable. It applies to every MCP server of the session.
- **Codex** was seen to wait for a call of 130 seconds. Its adapter has no setting for a server's limit.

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

A rich answer is `Tool.result([Tool.text("Before:"), Tool.image(png, "image/png")])`, with
`Tool.content`, `Tool.audio`, `Tool.resource`, `Tool.resourceLink` and `Tool.RichResult`, as above.

Available services inside `Tool.make`'s `run`:

- `FileSystem.FileSystem`
- `Path.Path`
- `ChildProcessSpawner.ChildProcessSpawner`
- `HttpClient.HttpClient`
- `Tool.ToolContext`

Tools created with `defineTool` and `Tool.make` are interchangeable across `@anyrange/nest` and `@anyrange/nest/effect`.

## Dynamic tools from creation data

Pass a function to `definePreset({ tools })` to construct tools bound to a thread's creation `data`:

```ts
const commentOn = (issue: IssueRef) =>
  defineTool({
    name: "comment_on_issue",
    description: "Post a comment on the current GitHub issue.",
    input: z.object({ body: z.string().min(1) }),
    run: async ({ body }) => postComment(issue.owner, issue.repo, issue.number, body),
  });

const triage = definePreset({
  name: "triage",
  instructions: "...",
  data: IssueRef.optional(),
  tools: (issue) => (issue ? [searchIssues, commentOn(issue)] : [searchIssues]),
});
```

## Tools that change between runs

A thread's session stays open between its runs, and its agent was told its tools once, when it
opened. A run whose tools have the same names and schemas as the session's goes on in it, with the
new values behind them: a dispatch's `tools`, or a preset's `tools(data)`, may be new closures over
this run's state each time.

```ts
await nest.dispatch({ thread, message, tools: [replyTo(firstMessage)] });
await nest.dispatch({ thread, message, tools: [replyTo(secondMessage)] }); // same session
```

A call in progress finishes with the tool it began with. A run whose tools differ by a name or a
schema, or whose instructions, toolkits, model settings or MCP servers differ, closes the session
and opens it again with them, resuming the provider's own where it can.

## MCP servers of your own

`mcpServers` gives the agent MCP servers of your own, beside Nest's. The agent connects
to them itself, from its own process: their tools are not Nest's, run outside your process, and
are neither seen nor recorded by Nest.

```ts
const nest = await createNest({
  mcpServers: [
    {
      name: "github",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    },
  ],
});

await nest.dispatch({
  message: "...",
  mcpServers: [{ name: "fs", transport: "stdio", command: "npx", args: ["-y", "@acme/fs-mcp"] }],
});
```

| Field       | `stdio`                                                   | `http`                     |
| ----------- | --------------------------------------------------------- | -------------------------- |
| `name`      | required, unique, not `nest`                              | the same                   |
| `transport` | `"stdio"`                                                 | `"http"` (Streamable HTTP) |
| What        | `command`, `args?`, `env?`, `cwd?` (default: the agent's) | `url`, `headers?`          |

- On Nest (`createNest({ mcpServers })`, `layer`), a preset and a dispatch. A server of a name
  replaces the one of that name before it: a preset's Nest's, a dispatch's the preset's.
- A provider without `externalMcp` runs without them, and a session that cannot reach one (an
  `http` server where an ACP agent takes only stdio) runs without that one; the run says so with a
  `session.updated` `notice`.
- Below `full`, the provider's own MCP configuration is off ([presets.md](presets.md#access-and-permissions));
  these are the servers it has besides Nest's. With `permissions: "auto"` their tools are allowed,
  as the host chose to give them; with `ask`, a call the provider asks leave for is a request.
- A bad list (a duplicate name, `nest`, a missing `command` or `url`) is `InvalidOptions`
  (`bad_mcp_servers`), without what it was given.

> [!WARNING]
> A dispatch's `mcpServers` are recorded with its run, `env` and `headers` too: the run's
> `run.started` event is stored, and read back by anyone who reads the run. Put a server whose
> `env` or `headers` hold a secret on Nest or on a preset with a name, which are values of your process and
> never stored.

## Built-in tools

Depending on the run's options, Nest attaches:

| Tool             | Attached when                                                 |
| ---------------- | ------------------------------------------------------------- |
| `submit_result`  | The run has a `result` and its provider no `structuredOutput` |
| `report_problem` | `reportProblems !== false` (default `true`)                   |

Nest serves no tool that runs commands for the agent: an agent that must run one uses its
provider's own shell, held by its `access`.

## Toolkits

A tool is given to a run or a preset; a toolkit is a named set of tools Nest serves to any run that
switches it on (`toolkits: { delegation: true }`) and, for tools whose audience is a client,
to an MCP client. Nest's delegation and schedule tools are toolkits, and a host defines its own
with `defineToolkit` or `Toolkit.make`: see [toolkits.md](toolkits.md).
