<img src="https://raw.githubusercontent.com/anyrange/nest/main/docs/assets/logo.svg" width="88" alt="Nest logo">

# Nest

An orchestration layer to build on, over native harnesses like Claude Code, Codex, and Antigravity, as well as OpenCode, Pi, or any [ACP](https://agentclientprotocol.com) agent.

[![npm version](https://img.shields.io/npm/v/@anyrange/nest)](https://www.npmjs.com/package/@anyrange/nest)
[![CI](https://github.com/anyrange/nest/actions/workflows/release.yml/badge.svg)](https://github.com/anyrange/nest/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> [!WARNING]
> Experimental and not stable yet. APIs and behavior change often, including between minor versions.

```ts
import { createNest } from "@anyrange/nest";
import { z } from "zod";

const nest = await createNest();

const result = await nest.run({
  message: "Which parts of this repository have no tests?",
  model: { provider: "claude", model: "claude-opus-5-5", options: { effort: "medium" } },
  result: z.object({ files: z.array(z.string()) }),
});

if (result.status === "succeeded") {
  console.log(result.output.files);
}

await nest.close();
```

Pick a model, send a message, get a typed answer. A **model** is one of a **provider** (Claude Code, Codex, an account of one, any ACP agent). Each message is a **run** on a **thread**, which goes on over any number of messages, on any model. Nothing has to be defined first: a [preset](docs/guide/presets.md) keeps options you use often under a name, and a run's agent can [hand work to others](docs/guide/delegation.md) on any model you let it use.

Embed it in your product for anything from in-app AI workflows to a full agentic development environment (ADE). [Project mode](#project-mode) adds a folder convention for presets, jobs and skills. A [CLI](#cli) is included for sending messages, inspecting providers, and serving HTTP or MCP.

## nestcn

[nestcn](https://nestcn.anyranges.workers.dev) is a shadcn registry of agent UI components: transcripts, tool calls, approvals, composers, model pickers, usage and traces. It works with or without Nest.

```sh
npx shadcn@latest add anyrange/nest/tool-call
```

## Install

```sh
pnpm add @anyrange/nest
```

## Configure

The machine that runs Nest needs Node.js 22.18+ and at least one coding agent's CLI installed and signed in: Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), Pi (`pi`), or any ACP agent. Run `pnpm nest catalog` or call `nest.catalog()` to see what is available.

## Usage

See what this machine can run:

```ts
import { createNest } from "@anyrange/nest";

const nest = await createNest();

for (const provider of await nest.catalog()) {
  console.log(provider.name, provider.available);

  for (const model of provider.models) {
    console.log(`  ${model.id}`);
  }
}
// claude true
//   claude-opus-5-5
//   claude-fable-5-2
//   claude-sonnet-5-5
//   claude-haiku-5-5
//   ...
// codex true
//   gpt-6.3-astra
//   ...
```

Start a run on one of them and stream it:

```ts
const run = await nest.dispatch({
  model: { provider: "claude", model: "claude-opus-5-5", options: { effort: "medium" } },
  message: "Summarize README.md in three lines.",
});

for await (const { event } of run.events()) {
  if (event.type === "message.delta") {
    process.stdout.write(String(event["text"]));
  }
}
```

Go on with its thread, on another model if you like:

```ts
await nest.threads.send(run.thread, {
  message: "Check that summary against the code.",
  model: { provider: "codex", model: "gpt-6.3-astra" },
});
```

To not name a model every time, [save a default one](#nestdefaultmodel).

## API

### `createNest(options?)`

Starts Nest with its built-in providers (`claude`, `codex`, `antigravity`, `pi`), each loaded when first used, and an in-memory store. Pass `providers` to add, override, or disable (`false`) one, `presets` and `jobs` to use by name, `model` for the one to run on when nothing else names one, or `storage` (such as `sqlite(file)`) for persistence across processes. All options: [docs/guide/providers.md](docs/guide/providers.md) and [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

```ts
import { createNest } from "@anyrange/nest";
import { acp } from "@anyrange/nest/acp";
import { sqlite } from "@anyrange/nest/storage/sqlite";

const nest = await createNest({
  providers: { opencode: acp({ command: "opencode", args: ["acp"] }), codex: false },
  storage: sqlite(".nest/nest.db"),
});
```

### `nest.catalog(options?)`

Inspects each configured provider without a model turn: installation, sign-in state, models, efforts, and access support. Cached for 5 minutes; pass `{ refresh: true }` to re-check. Never throws. ([docs/guide/providers.md](docs/guide/providers.md))

### `nest.defaultModel`

The model a run is on when neither its dispatch, its thread's last run, its preset nor `createNest({ model })` names one. `set` checks it against the catalog and keeps it in the store, so use `sqlite(file)` to have it the next time. With none saved, the first available provider's own default is used. ([docs/guide/models.md](docs/guide/models.md#the-saved-default))

```ts
await nest.defaultModel.set({
  provider: "claude",
  model: "claude-opus-5-5",
  options: { effort: "medium" },
});
await nest.defaultModel.get(); // the same selection
await nest.defaultModel.clear();
```

### `nest.providers`

The providers as a person sets them up on a settings page, kept in the store: more accounts of one, any ACP agent, what each runs with, which are off, their order, and the models a picker shows. A secret stays in your keychain or secret manager: Nest keeps a reference to it. ([docs/guide/harnesses.md](docs/guide/providers.md#providers-a-person-sets-up))

```ts
await nest.providers.add("claude-work", { kind: "claude", home: "~/.claude-work" });
await nest.providers.update("claude-work", { env: { API_TOKEN: secret(value) } });
await nest.providers.disable("codex");
await nest.dispatch({ message: "Hello", model: { provider: "claude-work", model: "default" } });
```

### `nest.models`, `nest.cooldowns` and `nest.usage`

What a settings screen is made of: failover lists saved by a name (`model: { list: "router" }` on a dispatch or a preset), what is passed over after a usage limit, how much of each plan is used, and what the runs used and cost. `nest.changes()` says when to read them again. ([docs/guide/models.md](docs/guide/models.md#saved-lists))

```ts
await nest.models.set("router", [
  { provider: "claude", model: "claude-haiku-5-5" },
  { provider: "codex", model: "default", options: { effort: "low" } },
]);
await nest.cooldowns.clear({ provider: "claude" });
await nest.usage.limits(); // every provider's plan
await nest.usage.totals({ by: "preset", since: "7 days" });
```

### `nest.run([preset,] options)` and `nest.dispatch([preset,] options)`

`dispatch` queues a run and returns a `Run` handle; `run` also waits for what it came to. Pass `message`, and optionally `thread` or `key` for a conversation, `model` (one, or a list to fail over on), `result` (any Standard Schema, validated and retried), `instructions`, `tools`, `access` or `workspace`, with a preset's as the defaults if you name one. All options: [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

### `run.wait(options?)`

Resolves when the run settles to a union on `status`: `"succeeded"`, `"failed"`, `"cancelled"`, or `"interrupted"`, with its `run` and `thread`. Never throws on run failures; pass `{ signal }` to stop waiting without cancelling the run.

### `run.events(options?)`

Returns an async iterator of stored events and live deltas until the run settles. Pass `{ after }` (a `gseq`) to resume without gaps, or `{ signal }` to stop.

### `run.steer(text, options?)`

Injects a message into a turn in progress, or queues it as the thread's next message if no turn can take it. Pass `{ idempotencyKey }` to make retries safe. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#steering))

### `run.interrupt(options?)`

Ends the turn in progress where it is, as a chat's Stop button does: the run succeeds with what the agent had said, and the thread's next message goes on in the same session. `run.cancel()` stops the run instead. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#interrupting-a-turn))

### `nest.threads`

Sends to, lists, reads and changes threads: `send`, `timeline` (a thread as a chat shows it), `fork`, `compact`, `rollback` (with its files, where `checkpoints` are on), `diff`, `rename`, `archive` and `remove`. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#thread-operations))

### `defineJob(options)`

Defines work in code instead of a prompt: delegate to agents, do steps of your own, ask a person and wait. Finished steps are kept in the store, so a job whose process stopped goes on where it was, and one that waits for an answer holds no process. Dispatched, scheduled and cancelled as any run is. ([docs/guide/jobs.md](docs/guide/jobs.md))

```ts
const produce = defineJob({
  name: "produce",
  run: async (job) => {
    const script = await job.delegate("write", writer, { message: job.message });
    const file = await job.step("render", () => render(script.text));
    const review = await job.ask("review", {
      questions: [{ id: "ok", prompt: `Publish ${file}?` }],
    });
    return { file, review: review.status };
  },
});
```

### `definePreset(options)` and `defineTool(options)`

`definePreset` keeps `instructions`, `tools`, a `model`, a typed `result` and the other options of a run under a name. `defineTool` defines an async function with a schema-checked input that runs in your Node process; a dispatch takes `tools` too. All options: [docs/guide/presets.md](docs/guide/presets.md) and [docs/guide/tools.md](docs/guide/tools.md).

```ts
import { createNest, definePreset, defineTool } from "@anyrange/nest";
import { z } from "zod";

const stock = defineTool({
  name: "stock",
  description: "Check stock.",
  input: z.object({ item: z.string() }),
  run: async ({ item }) => ({ item, count: 0 }),
});

const cook = definePreset({
  name: "cook",
  instructions: "Check stock first.",
  tools: [stock],
  result: z.object({ ok: z.boolean() }),
});

const nest = await createNest({ presets: [cook] });
const result = await nest.run(cook, { message: "Pancakes?" });

if (result.status === "succeeded") {
  console.log(result.output.ok);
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

Stops active sessions, their processes, and the worker lease (also supports `await using`); unfinished runs remain in the store for recovery.

Also on `nest`: `runs`, `requests` (approvals and questions), `attachments` (bytes a message carries, by id), `workspaces`, `events()`, `planUsage()`, and `auth`, which [signs the providers in and out](docs/guide/providers.md#signing-in-and-out). Use `@anyrange/nest/effect` for Effect 4, or `@anyrange/nest/core` without built-in providers.

## Project mode

`@anyrange/nest/project` loads a directory layout into `createNest` options (every file and folder is optional):

```text
my-project/
├── nest.config.ts              # export default defineConfig({ providers, model, ... })
├── presets/<name>/
│   ├── instructions.md         # its instructions
│   ├── preset.ts               # optional: export default definePreset({ ... })
│   └── skills/<skill>/SKILL.md # optional: the preset's own skills
├── jobs/<name>.ts              # optional: export default defineJob({ ... })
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

- [`minimal`](examples/minimal): one `nest.run` with no names, on whichever provider is installed.
- [`kitchen-sink`](examples/kitchen-sink): the plain API end to end: a tool and a typed result,
  threads by key, child runs, a worktree with approvals, the catalog, a SQLite store and HTTP.
- [`project`](examples/project): the file convention, run by the CLI, with Effect tools, HTTP
  routes and a GitHub webhook.

[`playground/perch`](playground/perch) is a desktop app for coding agents with Nest as its only
engine, and its interface is built with [nestcn](packages/components).

## Documentation

[Getting started](docs/guide/getting-started.md) · [Models](docs/guide/models.md) · [Runs and threads](docs/guide/runs-and-threads.md) · [Presets](docs/guide/presets.md) · [Delegation](docs/guide/delegation.md) · [Providers](docs/guide/providers.md) · [Tools](docs/guide/tools.md) · [Effect API](docs/integrations/effect.md)

[All docs](docs/README.md) has the full list.

## Acknowledgements

- [Flue](https://github.com/withastro/flue) (Apache 2.0)
- [Eve](https://github.com/vercel/eve) (Apache 2.0)
- [T3 Code](https://github.com/pingdotgg/t3code) (MIT)
- [Modal](https://modal.com)

## License

[MIT](LICENSE)
