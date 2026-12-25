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
  message: "Build a small browser game. Ask Neon for the copy and Astra to review the code.",
  model: { provider: "claude", model: "claude-opus-5-6" },
  access: "workspace",
  toolkits: {
    delegation: {
      models: [
        { provider: "antigravity", model: "gemini-4-neon" },
        { provider: "codex", model: "gpt-6.3-astra" },
      ],
    },
  },
  result: z.object({ files: z.array(z.string()), summary: z.string() }),
});

if (result.status === "succeeded") {
  console.log(result.output.files, result.output.summary);
}

await nest.close();
```

Claude Code leads the run, [delegates](docs/guide/delegation.md) child runs to Antigravity and Codex, and waits for both before returning the typed result.

A **model** belongs to a **provider** (Claude Code, Codex, Antigravity, Pi, or any ACP agent). Each message starts a **run** on a **thread**; threads span multiple turns and can switch models between runs. Nothing needs to be configured up front, and [presets](docs/guide/presets.md) save reusable run options under a name.

Embed Nest in your product for anything from in-app AI workflows to a full agentic development environment (ADE). [Project mode](#project-mode) adds a folder convention for presets, jobs, and skills. A [CLI](#cli) is included for dispatching runs, inspecting providers, and serving HTTP or MCP.

## nestcn

[nestcn](https://nestcn.anyranges.workers.dev) is a shadcn registry of agent UI components: transcripts, tool calls, approvals, composers, model pickers, usage, and traces. It works with or without Nest.

## Install

```sh
pnpm add @anyrange/nest
```

## Configure

Nest requires Node.js 22.18+ and at least one provider CLI installed and signed in: Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), Pi (`pi`), or any ACP agent. Run `pnpm nest catalog` or call `nest.catalog()` to see what is available.

## Usage

List available providers, their models, and the reasoning effort each defaults to:

```ts
import { createNest } from "@anyrange/nest";

const nest = await createNest();

for (const provider of await nest.catalog()) {
  console.log(provider.name, provider.available);

  for (const model of provider.models) {
    const effort = model.options.find((option) => option.id === "effort");
    console.log(`  ${model.id}`, effort?.default);
  }
}
// claude true
//   claude-opus-5-6 medium
//   claude-fable-5-2 medium
//   claude-sonnet-5-6 medium
//   claude-haiku-5-5 medium
//   ...
// codex true
//   gpt-6.3-astra low
//   ...
```

Start a run and stream its output:

```ts
const run = await nest.dispatch({
  model: { provider: "claude", model: "claude-opus-5-6", options: { effort: "medium" } },
  message: "Summarize README.md in three lines.",
});

for await (const { event } of run.events()) {
  if (event.type === "message.delta") {
    process.stdout.write(String(event["text"]));
  }
}
```

Continue the thread on another model:

```ts
await nest.threads.send(run.thread, {
  message: "Check that summary against the code.",
  model: { provider: "codex", model: "gpt-6.3-astra" },
});
```

To avoid passing a model on every call, [save a default model](#nestdefaultmodel).

## API

### `createNest(options?)`

Starts Nest with lazy-loaded built-in providers (`claude`, `codex`, `antigravity`, `pi`) and an in-memory store. Pass `providers` to add, override, or disable (`false`) providers, `presets` and `jobs` to register by name, `model` to set a fallback model, or `storage` (such as `sqlite(file)`) for persistence across processes. All options: [docs/guide/providers.md](docs/guide/providers.md) and [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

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

Gets, sets, or clears the stored default model, used when no model is specified by the dispatch, the thread's previous run, the preset, or `createNest({ model })`. `set` validates against the catalog and writes to the store (use `sqlite(file)` to persist across restarts). If none is saved, Nest falls back to the first available provider's default model. ([docs/guide/models.md](docs/guide/models.md#the-saved-default))

```ts
await nest.defaultModel.set({
  provider: "claude",
  model: "claude-opus-5-6",
  options: { effort: "medium" },
});
await nest.defaultModel.get(); // the same selection
await nest.defaultModel.clear();
```

### `nest.providers`

Manages user-configured providers in the store: additional accounts, custom ACP agents, environment and launch settings, enabled state, ordering, and model visibility. Secrets stay in your keychain or secret manager; Nest stores only a reference. ([docs/guide/providers.md](docs/guide/providers.md#providers-a-person-sets-up))

```ts
await nest.providers.add("claude-work", { kind: "claude", home: "~/.claude-work" });
await nest.providers.update("claude-work", { env: { API_TOKEN: secret(value) } });
await nest.providers.disable("codex");
await nest.dispatch({ message: "Hello", model: { provider: "claude-work", model: "default" } });
```

### `nest.models`, `nest.cooldowns` and `nest.usage`

Manage named failover lists (`model: { list: "router" }` on a dispatch or preset), rate-limit cooldowns, provider plan limits, and token and cost totals across runs. `nest.changes()` signals when these values change so clients know when to re-read. ([docs/guide/models.md](docs/guide/models.md#saved-lists))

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

`dispatch` queues a run and returns a `Run` handle; `run` dispatches and waits for the result. Pass `message`, plus optional `thread` or `key`, `model` (a single model or failover list), `result` (any Standard Schema, validated and retried), `instructions`, `tools`, `access`, or `workspace`. Passing a preset supplies defaults for these options. All options: [docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md).

### `run.wait(options?)`

Waits for the run to finish and returns a result discriminated by `status` (`"succeeded"`, `"failed"`, `"cancelled"`, or `"interrupted"`), along with the `run` and `thread` IDs. Never throws on run failures; pass `{ signal }` to stop waiting without cancelling the run.

### `run.events(options?)`

Returns an async iterator of stored events and live deltas until the run finishes. Pass `{ after }` (a `gseq`) to resume without gaps, or `{ signal }` to stop.

### `run.steer(text, options?)`

Injects a message into a turn in progress, or queues it as the thread's next message if no turn can take it. Pass `{ idempotencyKey }` to make retries safe. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#steering))

### `run.interrupt(options?)`

Stops the current turn and finishes the run with whatever the agent has output so far (or fails with `no_result` if a typed `result` was required), keeping the session open for the next message. `run.cancel()` cancels the run instead. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#interrupting-a-turn))

### `nest.threads`

Manages threads: `send`, `list`, `read`, `timeline` (a chat-ready view of runs and items), `fork`, `compact`, `rollback` (including workspace files when `checkpoints` are enabled), `diff`, `rename`, `archive`, `unarchive`, and `remove`. ([docs/guide/runs-and-threads.md](docs/guide/runs-and-threads.md#thread-operations))

### `defineJob(options)`

Defines multi-step workflows in code: delegate to agents, run custom steps, ask a user for input, and wait. Completed steps are saved in the store, so jobs resume after a restart and hold no process while waiting. Jobs are dispatched, scheduled, and cancelled like any other run. ([docs/guide/jobs.md](docs/guide/jobs.md))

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

`definePreset` bundles reusable run options (`instructions`, `tools`, `model`, a typed `result`, and more) under a name. `defineTool` defines an async function with schema-validated input that runs in your Node process; tools can also be passed directly to `dispatch` or `run`. All options: [docs/guide/presets.md](docs/guide/presets.md) and [docs/guide/tools.md](docs/guide/tools.md).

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

Connects to remote Nest instances (over HTTP, SSH, or a custom transport) and proxies them through this Nest. Clients hold one URL and token, and `machines.connect("box")` returns a Nest client for that machine. Client tokens can be scoped to specific machines. ([docs/integrations/remote.md](docs/integrations/remote.md#one-nest-for-many-machines))

### `connectNest({ url, token })`

Remote HTTP client from `@anyrange/nest/remote` exposing the same Nest API for a remote instance; runs continue even if the client disconnects or exits. Use `nest.tokens` on the server to issue per-client bearer tokens with scoped access (`ingest`, `read`, `use`, or `full`). ([docs/integrations/remote.md](docs/integrations/remote.md))

### `nest.close()`

Stops active sessions, their processes, and the worker lease (also supports `await using`); unfinished runs remain in the store for recovery.

Also on `nest`: `runs`, `requests` (approvals and questions), `attachments` (stored binary attachments by ID), `workspaces`, `events()`, `planUsage()`, and `auth` ([provider sign-in and sign-out](docs/guide/providers.md#signing-in-and-out)). Use `@anyrange/nest/effect` for Effect 4, or `@anyrange/nest/core` without built-in providers.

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
pnpm nest model set claude/claude-opus-5-6 --effort medium
pnpm nest run "What does this repository do?"
pnpm nest run triage --key issue-42 --model claude/claude-haiku-5-5 "CLI crashes on missing --root"
pnpm nest serve --port 4317
pnpm nest mcp
```

All commands and flags: [docs/integrations/cli.md](docs/integrations/cli.md).

## Examples

- [`minimal`](examples/minimal): a single `nest.run` call with no config, preset, or model, using whichever provider is installed.
- [`kitchen-sink`](examples/kitchen-sink): the plain API end to end: tools, typed results, keyed threads, delegation, jobs, worktrees with approvals, the catalog, SQLite storage, and HTTP.
- [`project`](examples/project): the folder convention run by the CLI, with Effect tools, HTTP routes, and a GitHub webhook.

[`playground/perch`](playground/perch) is a desktop app for coding agents powered by Nest, with its UI built from [nestcn](packages/components).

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
