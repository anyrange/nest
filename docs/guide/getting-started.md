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

`nest catalog` lists the providers Nest has built in (Claude Code, Codex, Antigravity, Pi): whether each is
installed and signed in, and why not, its version, its models with the efforts each takes, its
default model, and the access it can hold. `nest model set` saves the one to run on from now on,
in this directory's store (`.nest/nest.db`). `nest run` sends the message.
`--model claude/claude-haiku-5-5 --effort low` names another model for one run. With
none named or saved, a run goes to the default model of the first provider that is available.

From TypeScript, `nest.run` sends a message and waits for what it came to:

```ts
// main.ts
import { createNest } from "@anyrange/nest";
import { z } from "zod";

const nest = await createNest();

try {
  const settled = await nest.run({
    message: "It crashes on start, with no --root. What kind of report is this?",
    model: { provider: "claude", model: "claude-opus-5-5", options: { effort: "medium" } },
    result: z.object({
      labels: z.array(z.enum(["bug", "feature", "docs"])).min(1),
    }),
  });

  if (settled.status === "succeeded") {
    console.log(settled.output.labels);
  } else {
    console.error(settled);
  }
} finally {
  await nest.close();
}
```

```sh
node main.ts
```

Only `message` is needed. Without `model`, the run goes where `nest run` would send it; without
`result`, `output` is the agent's last message. A run may say more, each part optional:
`instructions`, `access` (`"read"` by default, or `{ level: "read", shell: false }`), `tools`,
`workspace`, a list of models to fall back on ([all of them](presets.md#the-options-of-a-run)).

## A conversation

Each message is a run on a thread. Without one named, a run gets a thread of its own; its next
message goes to that thread, and goes on with the model and the settings of the last:

```ts
const run = await nest.dispatch({
  message: "Name three rivers.",
  model: { provider: "codex", model: "default" },
});

for await (const { event } of run.events()) {
  if (event.type === "message.delta") process.stdout.write(String(event["text"]));
}

const next = await nest.threads.send(run.thread, { message: "And three lakes." });
await next.wait();
```

`nest.dispatch` is `nest.run` without the wait: it returns once the run is stored, with its events
to follow. A `key` of yours names a thread too (`key: "issue-42"`): the thread that has it, or a new
one that takes it.

## Options you use twice

Give them a name. A preset is a set of run options, and a dispatch's own go over it:

```ts
import { createNest, definePreset } from "@anyrange/nest";
import { z } from "zod";

const triage = definePreset({
  name: "triage",
  instructions: "Label the issue report. Be brief.",
  result: z.object({
    labels: z.array(z.enum(["bug", "feature", "docs"])).min(1),
  }),
});

const nest = await createNest({ presets: [triage] });
const settled = await nest.run(triage, { key: "issue-42", message: "It crashes on start" });
```

More of them: [presets.md](presets.md).

## Keeping it

By default the store is in memory (`@anyrange/nest/storage/memory`). Pass `storage: sqlite(".nest/nest.db")` from `@anyrange/nest/storage/sqlite` to keep threads and runs in a file, which other processes can share: one of them runs the runs, the others are its clients ([runs-and-threads.md](runs-and-threads.md#storage-workers-and-clients)).

See [`examples/minimal`](../../examples/minimal) for the smallest runnable version, and
[`examples/kitchen-sink`](../../examples/kitchen-sink) for the rest of the plain API: a tool and a
typed result, threads by key, child runs, a worktree with approvals, the catalog and HTTP.

## Project and CLI

The CLI runs in any directory. Presets in files, and a config when there is something to say,
make a project:

```text
my-bot/
├── package.json              # "type": "module"
├── nest.config.ts            # optional
├── presets/
│   └── triage/
│       ├── instructions.md   # system prompt
│       └── preset.ts         # optional: tools, result schema, options
├── jobs/                     # optional: work in code, a file each
├── app.ts                    # optional: HTTP routes for `nest serve`
└── .nest/nest.db             # the store, made on first use (gitignore .nest/)
```

```ts
// nest.config.ts: only what differs from the defaults
import { defineConfig } from "@anyrange/nest/project";

export default defineConfig({
  model: [
    { provider: "claude", model: "claude-sonnet-5-5" },
    { provider: "claude", model: "claude-haiku-5-5" },
  ],
});
```

```md
<!-- presets/triage/instructions.md -->

Label the issue report as bug, feature, or docs. Be brief.
```

Run it from the CLI:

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

- [Run options and presets](presets.md): typed results, result checks, creation data, skills, access
- [Models](models.md) and [Providers](providers.md): the model a run takes, failover, the catalog, the built-ins
- [Runs and threads](runs-and-threads.md): threads and keys, events, requests, workers and clients, recovery
- [Tools](tools.md) and [Delegation](delegation.md): tools of your own, and work handed to other agents
- [Workspaces](workspaces.md): the current checkout, a directory, or a worktree per thread
- [HTTP routes](../integrations/http.md): built-in endpoints and custom routes
- [Projects and CLI](../integrations/cli.md): all CLI commands
- [Effect API](../integrations/effect.md): using `@anyrange/nest/effect`
