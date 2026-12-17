# Nest

A TypeScript framework for running server-side agents on coding-agent harnesses (Claude Code, Codex, Pi, or any ACP agent).

> [!NOTE]
> Experimental. Published to npm as `@anyrange/nest`. Requires Node 22.18+.

## Install

Install under the `nest` alias (used throughout the docs) with its peer dependencies, `effect` and `@effect/platform-node` (one copy, shared with your app's own Effect code), and a [Standard Schema](https://standardschema.dev) library such as Zod 4:

```sh
pnpm add nest@npm:@anyrange/nest effect @effect/platform-node zod
```

Sign in to whichever harness CLI you use (`claude`, `codex`, or `pi`). That is all the setup:
Nest finds them.

## With nothing said

```ts
import { createNest } from "nest";

const nest = await createNest();
const run = await nest.dispatch({ message: "Summarize README.md in three lines." });
const settled = await run.wait();
if (settled.status === "succeeded") console.log(settled.text);
await nest.close();
```

`createNest()` has Claude Code, Codex and Pi built in; the code of each loads only when it is
used. A dispatch with no agent runs Nest's own (`default`, no instructions), and with no model it
takes the default model of the first harness that is installed and signed in (Claude Code, then
Codex, then Pi). From a shell, in any directory, with no config:

```sh
nest catalog                      # each harness: available or why not, its models and efforts
nest run "What does this repository do?"
nest run --model claude/haiku --effort low "Name three rivers"
```

Every option is an override. A dispatch may name its model and effort, its own instructions,
access and tools:

```ts
const entries = await nest.catalog(); // harnesses, models, efforts, the access each holds
const run = await nest.dispatch({
  message: "Plan a weekend in Lisbon",
  model: "claude/opus",
  options: { effort: "high" },
  instructions: "Answer as a list.",
  access: { level: "read", shell: false },
});
for await (const { event } of run.events()) {
  if (event.type === "message.delta") process.stdout.write(String(event["text"]));
}
```

A model the catalog knows its harness lacks, or an effort it does not take, is refused at
dispatch with what there is. `harnesses` adds one (`opencode: acp({ command: "opencode" })`),
replaces a built-in by its name, or turns one off (`codex: false`).

## Agents

When the same instructions, tools and typed result recur, name them as an agent:

```ts
import { createNest, defineAgent, defineTool } from "nest";
import { z } from "zod";

const checkPantry = defineTool({
  name: "check_pantry",
  description: "Returns available stock for each ingredient.",
  input: z.object({ ingredients: z.array(z.string()).min(1) }),
  run: async ({ ingredients }) =>
    Object.fromEntries(ingredients.map((name) => [name, stock(name)])),
});

const cook = defineAgent({
  name: "cook",
  instructions: "Check the pantry and say whether the dish can be cooked.",
  result: z.object({ canCook: z.boolean(), missing: z.array(z.string()) }),
  tools: [checkPantry],
  models: ["claude/haiku", "codex"], // optional: a failover list
});

const nest = await createNest({ agents: [cook] });

try {
  const run = await nest.dispatch(cook, {
    key: "kitchen", // the thread of this key, or a new one that takes it
    message: "Can I make pancakes?",
  });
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

`run.wait()` returns a union (`succeeded`, `failed`, `cancelled`, `interrupted`) rather than throwing on run failures. Only API misuse throws (`NestError`).

An agent can hand work to other agents with the `orchestration` toolkit: it starts their threads,
and its run suspends while it waits for them, resuming with their outcomes in whichever process is
the worker then. A `schedules` toolkit, `nest.schedules` and `nest schedule` fire runs at a time,
every so long or by a cron expression on a time zone's clock, with retries, a timeout, a history and
a thread that is told. A host adds its own toolkits with `defineToolkit`.

```ts
const lead = defineAgent({
  name: "lead",
  instructions: "Split the review by package, then merge what the reviewers find.",
  toolkits: { orchestration: { agents: ["reviewer"], maxChildren: 4 } },
});
await nest.schedules.create({
  agent: "triage",
  message: "Triage.",
  cron: "0 9 * * 1-5",
  timezone: "Asia/Almaty",
  retry: { max: 2 },
});
```

## Project layout and CLI

The `nest` CLI runs in any directory. With agents in files, `nest/project` and the CLI load a
conventional directory; every part of it is optional:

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
└── .nest/nest.db               # Generated: the store (SQLite)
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

## Effect API

`nest/effect` exposes the underlying Effect 4 services, layers, and tagged errors. Agents, tools, harnesses and storages are interoperable between `nest` and `nest/effect`:

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { layer, run } from "nest/effect";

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

## Entry points

Importing `nest` loads the core and the names of the built-in harnesses; a harness's code loads
the first time it is used. The SQLite store, integrations and the project loader live on separate
subpaths, and `nest/core` is the core with no harness at all:

| Import                | Exports                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `nest`                | `createNest`, `defineAgent`, `defineTool`, `defineToolkit`, `worktree`, `accept`, `reject`, `NestError` |
| `nest/effect`         | `layer`, `dispatch`, `run`, `Nest`, `Agent`, `Tool`, `Toolkit`, `Workspace`, `Http`, `Harness`, `Store` |
| `nest/core`           | the same as `nest`, with no built-in harness: a host that names its own                                 |
| `nest/core/effect`    | the same as `nest/effect`, with no built-in harness                                                     |
| `nest/acp`            | `claude()`, `codex()`, `acp()`                                                                          |
| `nest/pi`             | `pi()`                                                                                                  |
| `nest/storage/memory` | `memory()` (the default store, in the process)                                                          |
| `nest/storage/sqlite` | `sqlite(file)` (the store in a SQLite file, shared by a worker and its clients)                         |
| `nest/github`         | `handler()` (Web), `webhook()` (Effect), `issueOf`, `key`, `parseKey`                                   |
| `nest/mcp`            | `handler()`, `serveStdio()`, `route()`, `routes()`, `stdio`, `toolSet()`                                |
| `nest/project`        | `defineConfig()`, `loadProject()`, `load()`, `loadApp()`                                                |
| `nest/testing`        | `scripted()`, `HarnessFailure`, `scriptedEffect()`, `layer()`, `projectLayer()`                         |
| `nest/schemas`        | `Run`, `Thread`, `Request`, `FeedEvent`, `Event`, `PlanUsage`, ... (no Node: for browsers)              |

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
- [Orchestration](docs/orchestration.md) — agents that start, wait for and cancel other agents' threads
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
