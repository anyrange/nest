# Getting started

## Requirements

- Node.js 22.18+ (runs `.ts` files directly, no build step required)
- A signed-in coding agent CLI (`claude`, `codex`, `agy` or `pi`): Nest finds whichever is installed
- A schema library supporting [Standard Schema](https://standardschema.dev) and Standard JSON Schema (Zod 4.2+, ArkType 2.1+, Valibot via `@valibot/to-json-schema`, or Effect Schema)

## Install

```sh
pnpm add @anyrange/nest
```

The examples below use Zod for schemas (`pnpm add zod`); any Standard Schema library works.

## A first run

From a shell, in any directory:

```sh
pnpm nest catalog
pnpm nest model set claude/claude-opus-5-5 --effort medium
pnpm nest run "What does this repository do?"
```

`nest catalog` lists the harnesses Nest has built in (Claude Code, Codex, Antigravity, Pi): whether each is
installed and signed in, and why not, its version, its models with the efforts each takes, its
default model, and the access it can hold. `nest model set` saves the one to run on from now on,
in this directory's store (`.nest/nest.db`). `nest run` sends the message to Nest's own agent,
which has no instructions. `--model claude/claude-haiku-5-5 --effort low` names another for one run. With
none named or saved, a run goes to the default model of the first harness that is available.

From TypeScript:

```ts
// main.ts
import { createNest } from "@anyrange/nest";

const nest = await createNest();

try {
  for (const harness of await nest.catalog()) {
    console.log(
      harness.name,
      harness.models.map((model) => model.id),
    );
  }

  const run = await nest.dispatch({
    model: "claude/claude-opus-5-5",
    message: "Name three rivers.",
  });

  const settled = await run.wait();
  console.log(settled.status === "succeeded" ? settled.text : settled);
} finally {
  await nest.close();
}
```

```sh
node main.ts
```

A dispatch may say more, each part optional: the model's effort (`options: { effort: "high" }`),
`models` for a failover list in place of `model`, `instructions` for this run,
`access` (`"read"`, or `{ level: "read", shell: false }`), `tools` and `toolkits`.

## An agent in one file

An agent names what recurs: instructions, tools, a typed result, models. `createNest` takes
agents as values; nothing is read from disk.

```ts
// main.ts
import { createNest, defineAgent } from "@anyrange/nest";
import { z } from "zod";

const triage = defineAgent({
  name: "triage",
  instructions: "Label the issue report. Be brief.",
  result: z.object({
    labels: z.array(z.enum(["bug", "feature", "docs"])).min(1),
  }),
});

const nest = await createNest({ agents: [triage] });

try {
  const run = await nest.dispatch(triage, {
    key: "issue-42",
    message: "It crashes on start",
  });

  const settled = await run.wait();

  if (settled.status === "succeeded") {
    console.log(settled.output.labels);
  } else {
    console.error(settled);
  }
} finally {
  await nest.close();
}
```

By default the store is in memory (`@anyrange/nest/storage/memory`). Pass `storage: sqlite(".nest/nest.db")` from `@anyrange/nest/storage/sqlite` to keep threads and runs in a file, which other processes can share: one of them runs the runs, the others are its clients ([runs-and-threads.md](runs-and-threads.md#storage-workers-and-clients)).

See [`examples/minimal`](../../examples/minimal) for the smallest runnable version, and
[`examples/kitchen-sink`](../../examples/kitchen-sink) for the rest of the plain API: a tool and a
typed result, threads by key, child runs, a worktree with approvals, the catalog and HTTP.

## Project and CLI

The CLI runs in any directory. Agents in files, and a config when there is something to say,
make a project:

```text
my-bot/
├── package.json              # "type": "module"
├── nest.config.ts            # optional
├── agents/
│   └── triage/
│       ├── instructions.md   # system prompt
│       └── agent.ts          # optional: tools, result schema, options
├── app.ts                    # optional: HTTP routes for `nest serve`
└── .nest/nest.db             # the store, made on first use (gitignore .nest/)
```

```ts
// nest.config.ts: only what differs from the defaults
import { defineConfig } from "@anyrange/nest/project";

export default defineConfig({
  models: ["claude/claude-sonnet-5-5", "claude/claude-haiku-5-5"],
});
```

```md
<!-- agents/triage/instructions.md -->

Label the issue report as bug, feature, or docs. Be brief.
```

Run the agent from the CLI:

```sh
pnpm nest run triage --key issue-42 "CLI crashes on missing --root"
```

Load the same project from TypeScript:

```ts
import { createNest } from "@anyrange/nest";
import { loadProject } from "@anyrange/nest/project";

const nest = await createNest(await loadProject("."));
```

See [`examples/project`](../../examples/project) for a full project with tools, HTTP routes, and GitHub webhooks.

## Next steps

- [Agents](agents.md) — Nest's own agent, typed results, result checks, creation data, skills, access
- [Harnesses](harnesses.md) and [Models](models.md) — the built-ins, the catalog, the model a run takes
- [Tools](tools.md) — defining tools for agents
- [Runs and threads](runs-and-threads.md) — threads and keys, events, requests, workers and clients, recovery
- [Workspaces](workspaces.md) — the current checkout, a directory, or a worktree per thread
- [HTTP routes](../integrations/http.md) — built-in endpoints and custom routes
- [Projects and CLI](../integrations/cli.md) — all CLI commands
- [Effect API](../integrations/effect.md) — using `@anyrange/nest/effect`
