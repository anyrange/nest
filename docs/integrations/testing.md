# Testing

`@anyrange/nest/testing` provides a scripted harness so tests run without a model, login, or network. It is an in-process harness (`inProcessTools`): a script calls the agent's tools directly, as Nest gives them to a session, and no MCP server is opened. Nest's MCP server itself is tested with a real ACP or Pi harness, or `mcpClient`.

To test a storage of your own, see [Checking yours](./storage.md#checking-yours).

## Plain API (`scripted`)

A test gives Nest a scripted harness as a provider and names it as the `model`, so that no built-in one
is asked. To test what Nest does with no model named, or with a built-in's name, replace the
built-ins by name and turn off the others, so nothing real runs:

```ts
const nest = await createNest({
  providers: { claude: harness.harness, codex: false, antigravity: false, pi: false },
});

await nest.dispatch({ message: "hi" }); // runs on the script, as if it were Claude Code
```

`@anyrange/nest/core` (`createNest` with no built-in provider) is the other way to be sure.

```ts
import { assert, it } from "vitest";
import { createNest } from "@anyrange/nest";
import { scripted } from "@anyrange/nest/testing";
import { cook } from "../main.ts";

it("checks the pantry and returns a typed result", async () => {
  const harness = scripted(async (turn) => {
    const stock = await turn.callTool("check_pantry", { ingredients: ["flour", "milk"] });
    assert.deepStrictEqual(JSON.parse(stock.text), { flour: 500, milk: 0 });
    await turn.callTool("submit_result", { canCook: false, missing: ["milk"] });
    return "No milk.";
  });

  const nest = await createNest({
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
  });

  try {
    const run = await nest.dispatch(cook, { message: "Can I make pancakes?" });

    assert.deepInclude(await run.wait(), {
      status: "succeeded",
      output: { canCook: false, missing: ["milk"] },
    });

    assert.match(harness.opened[0]?.instructions ?? "", /submit_result/);
  } finally {
    await nest.close();
  }
});
```

### `scripted(script, options?)`

- Options (`ScriptedOptions`): `{ label?, resume?, structuredOutput?, nativeSkills?, subagents?, steer?, attachments?, compaction?, fork?, modes?, questions?, externalMcp?, interrupt?, planUsage?, discovery?, auth?, access? }`:
  - `label` is what the catalog and messages call it (default `Scripted`): a demo harness in an app.
  - `resume: false` simulates non-resumable sessions.
  - `structuredOutput: true` passes `result` as a JSON Schema on `turn.output`.
  - `subagents: false` has none to allow, so a run with `access: { subagents: true }` says so. By default a script reports them with `emit({ type: "subagent.updated", ... })` and events with an `agent`.
  - `nativeSkills: true` takes skills itself, so Nest does not list them in the instructions.
  - `steer` (default `true`): a turn takes `run.steer` while it runs, and `turn.steered()` gives it to the script; `"decline"` declares the capability but declines every steer; `"uncertain"` cannot say whether the turn took it; `false` has none. A steer it does not take is queued as the thread's next message.
  - `attachments` (default `true`): `turn.attachments` has the dispatch's attachments, with the bytes of a stored `id`; with `false`, Nest lists them in `turn.prompt` instead.
  - `compaction` (default `false`): `true` compacts to `{ summary: "Compacted." }` when `nest.threads.compact` asks, or a function `(session, instructions) => CompactionResult` says what it came to; without it, compacting is `UnsupportedCapability`.
  - `fork` (default `false`): a session can be copied (`nest.threads.fork`), and the copy remembers what it heard (`turn.history`).
  - `modes` (default none): the modes a session takes, or `true` for any; a mode it does not have fails the open, or `setMode`.
  - `questions` (default `true`): with `permissions: "ask"`, `turn.question(request)` opens a request of kind `question` and waits for its answer.
  - `externalMcp` (default `false`): the session takes the host's `mcpServers` (`turn.options.mcpServers`).
  - `interrupt` (default `true`): `run.interrupt()` ends the turn with what it said so far; `turn.interrupted()` waits for it.
  - `planUsage` is what `nest.planUsage` answers for it (or a function, called each time), `unsupported` without it.
  - `discovery` is what it tells the catalog: installed, signed in, its models with their efforts, its default model. Without it the script is taken as there, with no models listed, and takes any model as given. A function is called each time it is asked, for a harness whose sign-in changes.
  - `auth` is how `nest.auth` signs it in and out: `{ methods?, signIn?, signOut? }`. `signIn(flow)` shows or asks with `flow.show(...)` and `await flow.ask(...)`, and fails with what it throws; `signOut: false` cannot. With `{}` it has one method, `account`, and is signed in at once. Without it Nest cannot sign it in.
  - `access` says whether, and by what, it holds each access (`(settings) => ({ held, by, note? })`); by default it holds every one by its tool list.
- Inspect recorded calls via `harness.opened` (each session's `SessionOptions`, with its tool set), `harness.prompts`, `harness.steers`, `harness.closed` (sessions closed, by ID), `harness.compactions`, `harness.forks`, `harness.modes` and `harness.interrupts`.
- Return a string (final message) or `{ text, output }` to complete the turn.
- Throw `new HarnessFailure(kind, message?, { resetsAt? })` to simulate failures:
  - Failover kinds: `"usage_limit"`, `"auth"`, `"provider"`, `"timeout"`, `"idle"` (`resetsAt` takes a `Date` or Unix seconds)
  - Stop kind: `"cancelled"`
  - Any other thrown error is treated as a defect.

### `Turn` API

| Member                        | Description                                                                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`, `instructions`      | Current user prompt and system prompt                                                                                                                                   |
| `attachments`                 | The message's attachments (when the harness takes them)                                                                                                                 |
| `model`, `effort`, `cwd`      | Resolved model, effort, and working directory (the workspace)                                                                                                           |
| `session`, `resumed`, `index` | Session ID, whether resumed, and 0-based turn index                                                                                                                     |
| `history`                     | What the session heard before this message, its forks' too                                                                                                              |
| `mode`, `options`             | The session's mode now, and the `SessionOptions` it opened with (`context`, `mcpServers`, `modelOptions`, `instructionsMode`)                                           |
| `output`                      | Result JSON Schema (when `structuredOutput: true`)                                                                                                                      |
| `signal`                      | `AbortSignal` aborted on cancel or timeout                                                                                                                              |
| `tools()`                     | Lists the session's tools, as MCP would list them                                                                                                                       |
| `callTool(name, input)`       | Calls a tool directly, in-process, as an agent would: `{ text, isError, structured?, content? }`, with `content` the blocks of a rich answer                            |
| `steered()`                   | Waits for the next `run.steer` this turn takes                                                                                                                          |
| `ask(request)`                | Asks leave: answered by `access`, or opens a request (`ask`)                                                                                                            |
| `question(request)`           | Asks the person: the answer, or `undefined` with nobody to ask                                                                                                          |
| `interrupted()`               | Waits until `run.interrupt()` asks the turn to end                                                                                                                      |
| `say(text, kind?)`            | Emits `"message"` or `"reasoning"` text chunks                                                                                                                          |
| `emit(event)`                 | Emits any `SessionEvent`: a tool call with `locations`, `diffs` and `content`, `tool.output.delta`, `plan.updated`, `commands.updated`, `compaction.completed`, `usage` |

## Effect API (`scriptedEffect`)

Use `scriptedEffect`, `layer`, and `projectLayer` with `@effect/vitest`:

```ts
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Nest from "@anyrange/nest/effect";
import { projectLayer, scriptedEffect } from "@anyrange/nest/testing";
import triage from "../presets/triage/preset.ts";

it.live("triage labels a crash as a bug", () => {
  const harness = scriptedEffect((turn) =>
    Effect.gen(function* () {
      yield* turn.callTool("search_issues", { query: "crash root" });

      yield* turn.callTool("submit_result", {
        summary: "It crashes.",
        labels: ["bug", "cli"],
        priority: "high",
        duplicateOf: 101,
      });

      return "Done.";
    }),
  );

  return Effect.gen(function* () {
    const { output } = yield* Nest.run(triage, { key: "t", message: "It crashes" });
    assert.deepStrictEqual(output.labels, ["bug", "cli"]);
  }).pipe(
    Effect.provide(
      projectLayer(".", {
        config: {
          providers: { s: harness.harness },
          model: { provider: "s", model: "default" },
        },
      }),
    ),
  );
});
```

- `layer(options)` provides `Nest.layer(options)` with `NodeServices.layer` and `FetchHttpClient.layer`.
- A scripted turn calls any tool its session has, toolkits' included: `turn.callTool("delegate",
  { task, mode: "wait" })`, and end the turn; the run's next turn (`turn.prompt`) has the children's
  outcomes. With `mode: "async"` they come in a new run of the thread. `turn.tools` lists what the agent
  is offered.
- `projectLayer(root, { config, storage? })` loads a project with `config` replacing `nest.config.ts`, and its store in memory unless `storage` says otherwise.
- Fail with `Harness.HarnessError` inside `scriptedEffect` to test failover; return `Effect.never` to wait for cancellation.
- Use `it.live` for tests that spawn processes, touch the network/localhost MCP, or wait on real timers (`it.effect` uses Effect's `TestClock`).
- To test a worker and its clients (a client's dispatch, cancel or answer; a takeover), give two Nests `sqlite(file)` of one file: the first is the worker, the second (`role: "auto"` or `"client"`) a client. A worker in a child process that is killed (`SIGKILL`) leaves its runs for the client to recover once its lease runs out; give both a short `lease`.
- `nest.export({ run })` gives a run's stored events, to assert on what it did.
- `mcpClient(endpoint)` (Effect) is an MCP client over Streamable HTTP, as an agent would be, for
  a session's tools served with `mountMcp` or for Nest's `/mcp`: an Effect of `{ tools, callTool }`,
  whose `callTool(name, input)` answers as `turn.callTool` does, a rich answer's blocks in
  `content` and its text in `text`.
