<img src="https://raw.githubusercontent.com/anyrange/nest/main/docs/assets/logo.svg" width="88" alt="Nest logo">

# Nest

An orchestration layer to build on, over native harnesses like Claude Code, Codex, and Antigravity, as well as OpenCode, Pi, or any [ACP](https://agentclientprotocol.com) agent.

[![npm version](https://img.shields.io/npm/v/@anyrange/nest)](https://www.npmjs.com/package/@anyrange/nest)
[![CI](https://github.com/anyrange/nest/actions/workflows/release.yml/badge.svg)](https://github.com/anyrange/nest/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> [!WARNING]
> Experimental and not stable yet. APIs and behavior change often, including between minor versions.

Nest gives you a harness orchestration toolkit to embed agents in your product and build anything from in-app AI workflows to a full agentic development environment (ADE). [Project mode](#project-mode) adds a folder-based convention for organizing agents and skills. A [CLI](#cli) is included for dispatching runs, inspecting harnesses, and serving HTTP or MCP.

## Install

```sh
pnpm add @anyrange/nest
```

## Configure

The machine that runs Nest needs Node.js 22.18+ and at least one harness CLI installed and signed in: Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), Pi (`pi`), or any ACP agent. Run `pnpm nest catalog` or call `nest.catalog()` to see what is available.

## Usage

See what this machine can run:

```ts
import { createNest } from "@anyrange/nest";

const nest = await createNest();

for (const harness of await nest.catalog()) {
  console.log(harness.name, harness.available);

  for (const model of harness.models) {
    console.log(`  ${harness.name}/${model.id}`);
  }
}
// claude true
//   claude/claude-opus-5-5
//   claude/claude-fable-5-2
//   claude/claude-sonnet-5-5
//   claude/claude-haiku-5-5
//   ...
// codex true
//   codex/gpt-6.3-astra
//   ...
```

Pick a model from it and send a message:

```ts
const run = await nest.dispatch({
  model: "claude/claude-opus-5-5",
  options: { effort: "medium" },
  message: "Summarize README.md in three lines.",
});

for await (const { event } of run.events()) {
  if (event.type === "message.delta") {
    process.stdout.write(String(event["text"]));
  }
}

await nest.close();
```

To not name it every time, [save a default model](#nestdefaultmodel).

## API

### `createNest(options?)`

Starts Nest with lazy built-in harnesses (`claude`, `codex`, `antigravity`, `pi`) and an in-memory store. Pass `harnesses` to add, override, or disable (`false`) harnesses, `agents` to register, or `storage` (such as `sqlite(file)`) for persistence across processes. All options: [docs/guide/harnesses.md](docs/guide/harnesses.md) and [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

```ts
import { createNest } from "@anyrange/nest";
import { acp } from "@anyrange/nest/acp";
import { sqlite } from "@anyrange/nest/storage/sqlite";

const nest = await createNest({
  harnesses: { opencode: acp({ command: "opencode", args: ["acp"] }), codex: false },
  storage: sqlite(".nest/nest.db"),
});
```

### `nest.catalog(options?)`

Inspects each configured harness without a model turn: installation, sign-in state, models, efforts, and access support. Cached for 5 minutes; pass `{ refresh: true }` to re-check. Never throws. ([docs/guide/harnesses.md](docs/guide/harnesses.md))

### `nest.defaultModel`

The model a dispatch runs on when neither it, its agent nor `createNest({ models })` names one. `set` checks it against the catalog and keeps it in the store, so use `sqlite(file)` to have it the next time. With none saved, the first available harness's own default is used. ([docs/guide/models.md](docs/guide/models.md#the-saved-default))

```ts
await nest.defaultModel.set("claude/claude-opus-5-5", { effort: "medium" });
await nest.defaultModel.get(); // { model: "claude/claude-opus-5-5", options: { effort: "medium" } }
await nest.defaultModel.clear();
```

### `nest.providers`

The harnesses as a person sets them up on a settings page, kept in the store: more accounts of one, any ACP agent, what each runs with, which are off, their order, and the models a picker shows. A secret stays in your keychain or secret manager: Nest keeps a reference to it. ([docs/guide/harnesses.md](docs/guide/harnesses.md#providers-a-person-sets-up))

```ts
await nest.providers.add("claude-work", { kind: "claude", home: "~/.claude-work" });
await nest.providers.update("claude-work", { env: { API_TOKEN: secret(value) } });
await nest.providers.disable("codex");
await nest.dispatch({ message: "Hello", model: "claude-work" });
```

### `nest.models`, `nest.cooldowns` and `nest.usage`

What a settings screen is made of: failover lists saved by a name (`models: "router"` on a dispatch or an agent), what is passed over after a usage limit, how much of each plan is used, and what the runs used and cost. `nest.changes()` says when to read them again. ([docs/guide/models.md](docs/guide/models.md#saved-lists))

```ts
await nest.models.set("router", ["claude/claude-haiku-5-5", { model: "codex", effort: "low" }]);
await nest.cooldowns.clear("claude");
await nest.usage.limits(); // every harness's plan
await nest.usage.totals({ by: "agent", since: "7 days" });
```

### `nest.dispatch([agent,] options)`

Queues a run on Nest's `default` agent or a registered `agent` and returns a `Run` handle. Pass `message` and optionally `thread` or `key` for a conversation, `model` (with `options: { effort }`), or `access`. All options: [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

### `run.wait(options?)`

Resolves when the run settles to a union on `status`: `"succeeded"`, `"failed"`, `"cancelled"`, or `"interrupted"`. Never throws on run failures; pass `{ signal }` to stop waiting without cancelling the run.

### `run.events(options?)`

Returns an async iterator of stored events and live deltas until the run settles. Pass `{ after }` (a `gseq`) to resume without gaps, or `{ signal }` to stop.

### `run.steer(text, options?)`

Injects a message into a turn in progress, or queues it as the thread's next message if no turn can take it. Pass `{ idempotencyKey }` to make retries safe. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#steering))

### `run.interrupt(options?)`

Ends the turn in progress where it is, as a chat's Stop button does: the run succeeds with what the agent had said, and the thread's next message goes on in the same session. `run.cancel()` stops the run instead. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#interrupting-a-turn))

### `nest.threads`

Lists, reads and changes threads: `timeline` (a thread as a chat shows it), `fork`, `compact`, `rollback` (with its files, where `checkpoints` are on), `diff`, `rename`, `archive` and `remove`. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#thread-operations))

### `defineJob(options)`

Defines work in code instead of a prompt: start agents, do steps of your own, ask a person and wait. Finished steps are kept in the store, so a job whose process stopped goes on where it was, and one that waits for an answer holds no process. Dispatched, scheduled and cancelled as an agent is. ([docs/guide/jobs.md](docs/guide/jobs.md))

```ts
const produce = defineJob({
  name: "produce",
  run: async (job) => {
    const script = await job.agent("write", writer, { message: job.message });
    const file = await job.step("render", () => render(script.text));
    const review = await job.ask("review", {
      questions: [{ id: "ok", prompt: `Publish ${file}?` }],
    });
    return { file, review: review.status };
  },
});
```

### `defineAgent(options)` and `defineTool(options)`

`defineAgent` bundles `instructions`, `tools`, `models`, and an optional Standard Schema `result` (validated and retried) into a reusable agent. `defineTool` defines an async function with a schema-checked input that runs in your Node process. All options: [docs/guide/agents.md](docs/guide/agents.md) and [docs/guide/tools.md](docs/guide/tools.md).

```ts
import { createNest, defineAgent, defineTool } from "@anyrange/nest";
import { z } from "zod";

const stock = defineTool({
  name: "stock",
  description: "Check stock.",
  input: z.object({ item: z.string() }),
  run: async ({ item }) => ({ item, count: 0 }),
});

const cook = defineAgent({
  name: "cook",
  instructions: "Check stock first.",
  tools: [stock],
  result: z.object({ ok: z.boolean() }),
});

const nest = await createNest({ agents: [cook] });
const settled = await (await nest.dispatch(cook, { message: "Pancakes?" })).wait();

if (settled.status === "succeeded") {
  console.log(settled.output.ok);
}
```

### `nest.schedules`

Creates and manages scheduled dispatches firing once (`at`), on an interval (`every`), or by `cron` in an IANA `timezone`. All methods and policies: [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#schedules).

### `nest.fetch(request)`

Standard Web Fetch handler for Nest's HTTP API behind the `http` option's token, host, and origin checks ([docs/integrations/http.md](docs/integrations/http.md)).

### `nest.machines`

Other machines, each with a Nest of its own, reached through this one: a phone or a laptop holds one address and one token, and `machines.connect("box")` gives it the box's Nest. A token names the machines it may reach. ([docs/integrations/remote.md](docs/integrations/remote.md#one-nest-for-many-machines))

### `connectNest({ url, token })`

The same calls for a Nest that runs on another machine, over its HTTP routes, from `@anyrange/nest/remote`: its runs go on when this process ends or the network drops. `nest.tokens` makes a token for each client, which may only read, or use it without managing it. ([docs/integrations/remote.md](docs/integrations/remote.md))

### `nest.close()`

Stops active sessions, harness processes, and the worker lease (also supports `await using`); unfinished runs remain in the store for recovery.

Also on `nest`: `runs`, `requests` (approvals and questions), `attachments` (bytes a message carries, by id), `workspaces`, `events()`, `planUsage()`, and `auth`, which [signs the harnesses in and out](docs/guide/harnesses.md#signing-in-and-out). Use `@anyrange/nest/effect` for Effect 4, or `@anyrange/nest/core` without built-in harnesses.

## Project mode

`@anyrange/nest/project` loads a directory layout into `createNest` options (every file and folder is optional):

```text
my-project/
├── nest.config.ts              # export default defineConfig({ harnesses, models, ... })
├── agents/<name>/
│   ├── instructions.md         # system prompt
│   ├── agent.ts                # optional: export default defineAgent({ ... })
│   └── skills/<skill>/SKILL.md # optional: agent-local skills
├── skills/<skill>/SKILL.md     # optional: shared skills
├── app.ts                      # optional: Effect HTTP routes for `pnpm nest serve`
└── .nest/nest.db               # SQLite store created on first use
```

```ts
import { createNest } from "@anyrange/nest";
import { loadProject } from "@anyrange/nest/project";

const nest = await createNest(await loadProject("."));
```

## CLI

Runs in any directory, with or without a project layout:

```sh
pnpm nest catalog
pnpm nest model set claude/claude-opus-5-5 --effort medium
pnpm nest run "What does this repository do?"
pnpm nest run triage --key issue-42 --model claude/claude-haiku-5-5 "CLI crashes on missing --root"
pnpm nest serve --port 4317
pnpm nest mcp
```

All commands and flags: [docs/integrations/cli.md](docs/integrations/cli.md).

## Examples

- [`minimal`](examples/minimal): one message to whichever harness is installed, streamed.
- [`kitchen-sink`](examples/kitchen-sink): the plain API end to end: a tool and a typed result,
  threads by key, child runs, a worktree with approvals, the catalog, a SQLite store and HTTP.
- [`project`](examples/project): the file convention, run by the CLI, with Effect tools, HTTP
  routes and a GitHub webhook.

[`playground/perch`](playground/perch) is a desktop app for coding agents with Nest as its only
engine. Its interface is [nestcn](packages/components), a shadcn registry of agent UI components
that lives here and does not need Nest.

## Documentation

[Getting started](docs/guide/getting-started.md) · [Harnesses](docs/guide/harnesses.md) · [Runs and threads](docs/guide/runs-and-threads.md) · [Agents](docs/guide/agents.md) · [Tools](docs/guide/tools.md) · [Effect API](docs/integrations/effect.md)

[All docs](docs/README.md) has the full list.

## Acknowledgements

- [Flue](https://github.com/withastro/flue) (Apache 2.0)
- [Eve](https://github.com/vercel/eve) (Apache 2.0)
- [T3 Code](https://github.com/pingdotgg/t3code) (MIT)
- [Modal](https://modal.com)

## License

[MIT](LICENSE)
