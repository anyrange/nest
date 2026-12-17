# Nest

A TypeScript framework, built on Effect 4, for running server-side agents on coding-agent harnesses: Claude Code, Codex, Pi, or any [Agent Client Protocol](https://agentclientprotocol.com) agent.

[![npm version](https://img.shields.io/npm/v/@anyrange/nest)](https://www.npmjs.com/package/@anyrange/nest)
[![CI](https://github.com/anyrange/nest/actions/workflows/ci.yml/badge.svg)](https://github.com/anyrange/nest/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> [!NOTE]
> Experimental. Published to npm as `@anyrange/nest`. Requires Node.js 22.18+.

Instead of maintaining a bespoke agent loop or wrapping CLI subprocesses by hand, Nest provides one orchestration runtime across harnesses: persistent threads and queued runs (in memory or SQLite, shared across worker and client processes), typed results with host-side checks, host-side TypeScript tools, model failover with rate-limit pausing, harness-enforced access controls, git worktrees, child-agent orchestration, cron/interval schedules, HTTP/SSE routes, and an MCP server. Both a plain Promise/AsyncIterable API (`nest`) and a first-class Effect 4 API (`nest/effect`) sit over the same implementation.

## Install

Install `@anyrange/nest` under the `nest` alias (used throughout these docs) alongside its peer dependencies, `effect` and `@effect/platform-node` (shared with your app's own Effect code), and a [Standard Schema](https://standardschema.dev) library such as Zod 4:

```sh
pnpm add nest@npm:@anyrange/nest effect @effect/platform-node zod
```

Sign in to whichever harness CLI you use (`claude`, `codex`, or `pi`). Nest finds them automatically; no config file is required to start.

## Quick start

```ts
import { createNest } from "nest";

const nest = await createNest();
try {
  const run = await nest.dispatch({ message: "Summarize README.md in three lines." });
  const settled = await run.wait();
  if (settled.status === "succeeded") {
    console.log(settled.text);
  }
} finally {
  await nest.close();
}
```

`createNest()` has Claude Code, Codex, and Pi built in; each harness package loads lazily the first time it is used. A dispatch with no agent runs Nest's built-in `default` agent (no instructions), and with no model picks the default model of the first installed and signed-in harness (`claude`, then `codex`, then `pi`).

From a shell, in any directory, with no config:

```sh
nest catalog                      # installed harnesses, sign-in status, models, efforts, access
nest run "What does this repository do?"
nest run --model claude/haiku --effort low "Name three rivers"
```

## Streaming events

`run.events()` yields stored run events and live deltas (`message.delta`, `reasoning.delta`, `tool.updated`) until the run settles:

```ts
const run = await nest.dispatch({ message: "Explain the store architecture." });

for await (const { event } of run.events()) {
  if (event.type === "message.delta") {
    process.stdout.write(String(event["text"]));
  } else if (event.type === "tool.started") {
    console.error(`[tool] ${String(event["title"])}`);
  }
}

const settled = await run.wait();
```

Stored events are ordered by global sequence (`gseq`) and resumable across reconnects via `run.events({ after })` or `nest.events({ after })`.

## Models, effort, and access

Inspect what the machine can run with `nest.catalog()`, and override model, effort, instructions, or access per dispatch. A model or effort that a harness's catalog does not support is rejected at dispatch time.

```ts
import { createNest } from "nest";
import { acp } from "nest/acp";

const nest = await createNest({
  harnesses: {
    opencode: acp({ command: "opencode", args: ["acp"] }), // add any ACP agent
    codex: false, // disable a built-in harness
  },
});

const entries = await nest.catalog();
const run = await nest.dispatch({
  message: "Audit package.json for unused dependencies.",
  model: "claude/opus",
  options: { effort: "high" },
  instructions: "Answer as a concise bulleted list.",
  access: { level: "read", shell: false },
});
```

`access` controls what the harness's own tools may do (`"none"`, `"read"`, `"workspace"`, or `"full"`), along with `shell`, `network`, and `enforce` (`"strict"` by default, refusing harnesses that cannot hold the requested access). See [docs/harnesses.md](docs/harnesses.md) and [docs/agents.md](docs/agents.md#access-and-permissions).

## Agents, tools, and typed results

Define an agent when instructions, tools, models, or a typed output recur. Tools run in your Node process with schema-validated inputs; typed results are validated against `result` and retried if missing or invalid.

```ts
import { createNest, defineAgent, defineTool } from "nest";
import { z } from "zod";

const PANTRY: Record<string, number> = { eggs: 6, flour: 500, milk: 0 };

const checkPantry = defineTool({
  name: "check_pantry",
  description: "Returns available stock for each ingredient.",
  input: z.object({ ingredients: z.array(z.string().min(1)).min(1) }),
  run: async ({ ingredients }) =>
    Object.fromEntries(ingredients.map((name) => [name, PANTRY[name] ?? 0])),
});

const cook = defineAgent({
  name: "cook",
  instructions: "Check the pantry and say whether the dish can be cooked.",
  result: z.object({ canCook: z.boolean(), missing: z.array(z.string()) }),
  tools: [checkPantry],
  models: ["claude/haiku", "codex"], // ordered failover list
});

const nest = await createNest({ agents: [cook] });
try {
  const run = await nest.dispatch(cook, { message: "Can I make pancakes?" });
  const settled = await run.wait();
  if (settled.status === "succeeded") {
    console.log(settled.output.missing); // string[]
  } else {
    console.error(settled);
  }
} finally {
  await nest.close();
}
```

`run.wait()` returns a discriminated union (`succeeded`, `failed`, `cancelled`, `interrupted`) rather than throwing on run failures; only API misuse throws `NestError`. Use `check` with `accept()` / `reject()` for host-side post-schema verification ([docs/agents.md](docs/agents.md#result-checks-check)).

## Threads and keys

A thread is a sequential conversation with one agent; different threads run concurrently. Address a thread by your own stable `key` (unique per agent in a project) or by Nest's `thread` ID, and persist state across processes with `sqlite()` from `nest/storage/sqlite`:

```ts
import { createNest } from "nest";
import { sqlite } from "nest/storage/sqlite";

const nest = await createNest({
  agents: [cook],
  storage: sqlite(".nest/nest.db"),
});

// Creates or continues the thread keyed by "kitchen"
const first = await nest.dispatch(cook, {
  key: "kitchen",
  message: "Can I make pancakes?",
  supersede: "plan",
});

// Same thread by ID; cancels the thread's unfinished runs dispatched with supersede: "plan"
const second = await nest.dispatch(cook, {
  thread: first.thread,
  message: "Actually, what about omelettes?",
  supersede: "plan",
});
await second.wait();
```

Use `run.steer(text)` to inject a message into a turn in progress (or queue it as the thread's next message if no turn can take it), and `idempotencyKey` to deduplicate retries. See [docs/runs-and-threads.md](docs/runs-and-threads.md).

## Orchestration and schedules

With the `orchestration` toolkit, an agent can start other agents' threads and wait for them; its run suspends in `waiting_children` (holding no process or concurrency slot) and resumes with their outcomes in whichever worker process is active when they finish.

Schedules (`nest.schedules`, `nest schedule`, or the `schedules` toolkit) fire runs at a timestamp (`at`), on an interval (`every`), or by cron expression (`cron`) in an IANA time zone, with retries, overlap handling, timeouts, and execution history:

```ts
import { createNest, defineAgent, worktree } from "nest";
import { sqlite } from "nest/storage/sqlite";

const reviewer = defineAgent({
  name: "reviewer",
  instructions: "Review the assigned package for defects.",
  access: "read",
  shell: false,
});

const lead = defineAgent({
  name: "lead",
  instructions: "Split the review by package, then merge what the reviewers find.",
  access: "read",
  shell: false,
  toolkits: {
    orchestration: { agents: ["reviewer"], maxChildren: 4, maxDepth: 2 },
  },
});

const nest = await createNest({
  agents: [reviewer, lead],
  storage: sqlite(".nest/nest.db"),
});

await nest.schedules.create({
  name: "Weekday review",
  agent: "lead",
  message: "Review packages changed in the last 24 hours.",
  cron: "0 9 * * 1-5",
  timezone: "UTC",
  workspace: worktree({ retain: "run" }),
  overlap: "skip",
  retry: { max: 2 },
});
```

Hosts can also define custom toolkits with `defineToolkit`. See [docs/orchestration.md](docs/orchestration.md), [docs/runs-and-threads.md](docs/runs-and-threads.md#schedules), and [docs/toolkits.md](docs/toolkits.md).

## Project layout and CLI

The `nest` CLI runs in any directory. To organize agents, config, skills, and HTTP routes in files, `nest/project` and the CLI load a conventional directory layout (every part optional):

```text
my-project/
├── nest.config.ts              # Optional: harnesses beyond the built-ins, models, storage
├── agents/
│   └── triage/
│       ├── instructions.md     # The agent's instructions
│       ├── agent.ts            # Optional: tools, result schema, data, models, workspace
│       └── skills/             # Optional: agent-local SKILL.md folders
├── skills/                     # Optional: shared SKILL.md folders
├── app.ts                      # Optional: Effect HTTP routes served by `nest serve`
├── channels/                   # Optional: webhook route modules (e.g. github.ts)
└── .nest/nest.db               # Generated: SQLite store (add .nest/ to .gitignore)
```

```ts
// nest.config.ts: only what differs from the defaults
import { acp } from "nest/acp";
import { defineConfig } from "nest/project";

export default defineConfig({
  harnesses: { opencode: acp({ command: "opencode", args: ["acp"] }) },
  models: ["claude/sonnet", "codex", "pi"],
});
```

```sh
nest run triage --key issue-42 "CLI crashes on missing --root"
nest thread ls
nest thread show <thread>
nest export --thread <thread> | jq .event.type
nest serve --port 4317
claude mcp add nest -- nest mcp --root .
```

Load the same project programmatically with `createNest(await loadProject("."))`. See [docs/cli.md](docs/cli.md).

## Effect API

`nest/effect` exposes the underlying Effect 4 services, layers, streams, and tagged errors. Agents, tools, harnesses, and storages are interchangeable between `nest` and `nest/effect`:

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Agent, Tool, layer, run } from "nest/effect";

const checkPantry = Tool.make("check_pantry", {
  description: "Returns available stock for each ingredient.",
  input: Schema.Struct({ ingredients: Schema.Array(Schema.String) }),
  run: ({ ingredients }) => Effect.succeed(Object.fromEntries(ingredients.map((i) => [i, 0]))),
});

const cook = Agent.make({
  name: "cook",
  instructions: "Check the pantry and say whether the dish can be cooked.",
  tools: [checkPantry],
  result: Schema.Struct({ canCook: Schema.Boolean, missing: Schema.Array(Schema.String) }),
});

const program = Effect.gen(function* () {
  const { output } = yield* run(cook, {
    key: "kitchen",
    message: "Can I make pancakes?",
  });
  return output;
}).pipe(
  Effect.provide(layer({ agents: [cook] })),
  Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
);
```

See [docs/effect.md](docs/effect.md).

## Testing

`nest/testing` provides an in-process scripted harness so tests run without a model, login, or network:

```ts
import { assert, it } from "vitest";
import { createNest } from "nest";
import { scripted } from "nest/testing";
import { cook } from "./cook.ts";

it("checks the pantry and returns a typed result", async () => {
  const harness = scripted(async (turn) => {
    const stock = await turn.callTool("check_pantry", { ingredients: ["flour", "milk"] });
    assert.deepStrictEqual(JSON.parse(stock.text), { flour: 500, milk: 0 });
    await turn.callTool("submit_result", { canCook: false, missing: ["milk"] });
    return "No milk.";
  });

  const nest = await createNest({
    harnesses: { s: harness.harness },
    models: ["s"],
    agents: [cook],
  });
  try {
    const run = await nest.dispatch(cook, { message: "Can I make pancakes?" });
    assert.deepInclude(await run.wait(), {
      status: "succeeded",
      output: { canCook: false, missing: ["milk"] },
    });
  } finally {
    await nest.close();
  }
});
```

Use `scriptedEffect`, `layer`, and `projectLayer` from `nest/testing` with `@effect/vitest` for Effect tests, and `HarnessFailure` to simulate failover and rate-limit errors. See [docs/testing.md](docs/testing.md).

## Entry points

Importing `nest` loads the core and the names of the built-in harnesses; each harness's code loads the first time it is used. The SQLite store, integrations, and the project loader live on separate subpaths, and `nest/core` is the core with no built-in harnesses:

| Import                | Exports                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `nest`                | `createNest`, `defineAgent`, `defineTool`, `defineToolkit`, `worktree`, `accept`, `reject`, `NestError`             |
| `nest/effect`         | `layer`, `dispatch`, `run`, `builtins`, `Nest`, `Agent`, `Tool`, `Toolkit`, `Workspace`, `Http`, `Harness`, `Store` |
| `nest/core`           | same as `nest`, with no built-in harnesses (for a host that supplies its own)                                       |
| `nest/core/effect`    | same as `nest/effect`, with no built-in harnesses                                                                   |
| `nest/acp`            | `claude()`, `codex()`, `acp()`                                                                                      |
| `nest/pi`             | `pi()`                                                                                                              |
| `nest/storage/memory` | `memory()` (default in-process store), `layer`                                                                      |
| `nest/storage/sqlite` | `sqlite(file)` (SQLite store shared by a worker and its clients), `layer`                                           |
| `nest/github`         | `handler()` (Web), `webhook()` (Effect), `issueOf`, `key`, `parseKey`                                               |
| `nest/mcp`            | `handler()`, `serveStdio()`, `route()`, `routes()`, `stdio`, `toolSet()`                                            |
| `nest/project`        | `defineConfig()`, `loadProject()`, `load()`, `loadApp()`, `loadAgents()`, `loadConfig()`                            |
| `nest/testing`        | `scripted()`, `HarnessFailure`, `scriptedEffect()`, `layer()`, `projectLayer()`                                     |
| `nest/schemas`        | `Run`, `Thread`, `Request`, `Schedule`, `Steer`, `FeedEvent`, `Event`, `PlanUsage`, ... (no Node: browser-safe)     |

## Examples

- [`examples/headless`](examples/headless) — single-file plain API with Zod tools and a scripted test, no harness named (`pnpm --filter headless-example start "Can I make pancakes?"`)
- [`examples/product`](examples/product) — a product's shape: no agents, the catalog as a model picker, a chosen model and effort, a streamed reply (`node examples/product/main.ts claude/haiku "Name three rivers"`)
- [`examples/triage`](examples/triage) — CLI project with Effect agents, HTTP routes, and GitHub webhooks (`pnpm example "nest run crashes on missing --root"`)
- [`examples/review`](examples/review) — read-only code reviewer with no shell, result checks, skills, and a git worktree per run (`node examples/review/review.ts <repo> <base> <head>`)

## Documentation

**Core**

- [Getting started](docs/getting-started.md) — installation, a first run with nothing configured, agents, and projects
- [Agents](docs/agents.md) — `defineAgent`, schemas, typed results, `check`, creation `data`, skills, access
- [Tools](docs/tools.md) — `defineTool`, `Tool.make`, context, dynamic tools, built-in tools
- [Runs and threads](docs/runs-and-threads.md) — `dispatch`, threads and keys, events, steering, requests, idempotency, supersede, schedules, workers and clients, recovery
- [Orchestration](docs/orchestration.md) — agents that start, wait for, and cancel other agents' threads
- [Toolkits](docs/toolkits.md) — named tool sets for agents and clients, `defineToolkit`, `CallerScope`
- [HTTP routes](docs/http.md) — `nest.fetch`, built-in endpoints, custom `effect/http` routes

**Runtime and workspaces**

- [Harnesses](docs/harnesses.md) — the built-ins, the catalog, Claude, Codex, ACP, Pi, access, custom harnesses
- [Models and failover](docs/models.md) — the model a dispatch runs on, model lists, failover, rate-limit pausing, effort, usage
- [Workspaces](docs/workspaces.md) — the current checkout, a directory, worktrees, refs, `nest workspace`

**Integrations and tooling**

- [Projects and CLI](docs/cli.md) — `nest/project` and `nest` command reference
- [MCP server](docs/mcp.md) — exposing Nest over stdio and HTTP MCP
- [Channels](docs/channels.md) — verified GitHub webhooks
- [Effect API](docs/effect.md) — services, layers, and tagged errors
- [Testing](docs/testing.md) — scripted harnesses without a model or network

**Internals**

- [Architecture](docs/design.md) — modules, the store, the worker and its clients
- [Releasing](docs/releasing.md) — changesets and npm

## Acknowledgements

- [Flue](https://github.com/withastro/flue) (Apache 2.0, see [NOTICE](NOTICE))
- [T3 Code](https://github.com/pingdotgg/t3code) (MIT)

## License

[MIT](LICENSE)
