# Nest

A small framework for server-side agents, in Effect 4. Read `README.md` and `docs/internals/design.md`
first.

## Layout

A Vite+ workspace (pnpm). Run commands from the root.

- `packages/nest` is the one published package: the entries users import (`nest`, `nest/effect`,
  `nest/core`, `nest/core/effect`, `nest/remote`, `nest/acp`, `nest/pi`, `nest/storage/memory`,
  `nest/storage/sqlite`, `nest/storage/postgres`, `nest/github`, `nest/mcp`, `nest/project`, `nest/testing`, `nest/testing/storage`,
  `nest/schemas`, `nest/remote/ssh`, `nest/observability`, `nest/observability/remote`, `nest/ai-sdk`, `nest/otlp`,
  `nest/opentelemetry`, mapped in its `package.json`) and what composes the rest: the
  built-in providers (`src/Builtins.ts`), the CLI (`src/cli.ts`, `src/bin.ts`), the MCP server, the
  project convention and the testing harness. An entry whose code is in another package re-exports it.
  The tests are in its `test/`.
- The rest of the implementation is in private packages, `@nest/<directory>`, each with its own
  `src/`:
  - `core`: the contracts and the runtime (`Harness`, `Preset`, `Job`, `Tool`, `Models`, `Store`, `StorageAdapter`,
    `Events`, `Workspace`, `ToolHost`, `Nest` with the modules it is split into, `Http`), the
    stores (`storage/memory.ts`, `storage/sqlite.ts`, `storage/postgres.ts`, adapters of `StorageAdapter.ts`), the JSON-lines child process harnesses
    share (`JsonLines`), and both entries (`index.ts` with `adapter.ts`, and `effect.ts`). It
    depends on no other package here. `docs/internals/design.md` lists its modules.
  - `provider-acp` and `provider-pi`: the harnesses, named as t3code names its own.
  - `channel-github`: the GitHub webhook channel.
  - `observability`: traces, logs, metrics and errors kept in a SQLite file of their own: OTLP in
    (`OtlpDecode.ts`), one pipeline that scrubs and writes (`Ingest.ts`), the store, its routes, its
    client and the toolkit agents read it with. The core has only the contract (`Observability.ts`).
  - `remote`: other machines reached over SSH (`Ssh.ts`), with the two scripts it runs there.
- A private package exports its modules by path, with no barrel beyond `index.ts`:
  `import * as Harness from "@nest/core/Harness"`. It lists the packages it imports in its
  `package.json`; pnpm links nothing else, so a harness cannot reach the CLI.
- `packages/` holds the libraries, `examples/` the three examples, `playground/` the apps Nest is tried
  on.
- Three examples, each a workspace package that depends on `nest`, with tests on a scripted
  harness: `examples/minimal` is one `nest.run` from one file, with nothing named;
  `examples/kitchen-sink` is the plain API end to end (presets, a tool and a typed result, threads by
  key, delegation, a worktree with approvals, the catalog, a SQLite store, HTTP on Node's server);
  `examples/project` is the file convention (`presets/`, `jobs/`, `skills/`) run by the CLI, in
  Effect, with HTTP routes and a GitHub channel. Keep it to these three: a feature goes into the one
  it fits.
- `playground/perch` is a desktop app on one Nest (Electron, React): projects and threads, a streamed
  transcript, approvals and questions, child threads, worktrees, every harness behind one
  composer. It is the stress test of Nest as a product's engine; its `FINDINGS.md` records
  where Nest was awkward. `pnpm --filter perch dev` opens it.
- `playground/telemetry` is a stack of others' tools (OpenTelemetry's collector, Tempo, Prometheus, Loki,
  Grafana, in Docker) that Nest sends its telemetry to, with scenarios to fill it (`main.ts`) and a
  check of what arrived (`check.ts`). Run both after a change to a span, a metric or `nest/otlp`:
  what a trace reads like is seen there and in no test.
- `playground/viewer` is a page that reads the telemetry a Nest keeps, hosted beside it as a service of
  its own (`server.ts`, a `Dockerfile`). It is a client like any other: it asks the `/telemetry` routes
  alone, and nothing in `packages/` serves it, ships it or knows of it. Nest has no page of its own, and
  is not to have one.
- `packages/components` is nestcn, a generic shadcn registry of agent UI components, with its site
  (`pnpm --filter @nest/components dev`). `registry.json` at the root includes its own, so
  `npx shadcn add anyrange/nest/<name>` installs from `main`: a merge is a release. It
  imports nothing of Nest and Nest nothing of it: what maps a run to components is an app's
  (Perch's `web/src/Run.tsx`). Perch
  runs its source as it is (the alias `@`), so a change to a component is a change to Perch: look
  at it there too. Its `README.md` says how to add a component; run its `registry` script after.
  The site, https://nestcn.anyranges.workers.dev, serves the same registry
  under `/r/` (`scripts/hosted.ts`). It is deployed by hand (`run deploy`), after every
  merge that changes a component.
- The root holds the workspace config, the `vite.config.ts` for lint, format and tests, `docs/`
  and `scripts/`. `packages/nest/vite.config.ts` has only how the package is bundled.
- A package is a boundary the tooling holds, not a unit of publishing. Make one for a piece that
  depends on the core through its contracts and that nothing in the core depends on (a harness,
  a channel), once it is more than a file or two; smaller pieces are modules of
  `core` or `nest`. What is published is decided apart from that: today one package, with the
  private ones bundled into it.

## Reference checkouts

Run `pnpm sync:repos` once. It puts four checkouts under `.repos/`, which is gitignored:

- `effect`, at the installed version. Read `.repos/effect/LLMS.md` before writing Effect code.
- `t3code` (`main`), the product Nest should be able to sit under: look at how it does a thing
  (a provider, a session, its tools for child threads) before inventing one.
- `sandcastle` (`main`): one `run()` over a coding agent in a worktree or a container. Its
  `README.md` and `src/` are the comparison for a small API.
- `ai` (`main`), the AI SDK: `packages/harness` (`HarnessAgent`) and `packages/harness-*` are the
  other library that runs many harnesses behind one contract.

Take ideas from the last two, not shapes: Nest is the orchestration engine over many harnesses
(threads, runs, a store, workspaces, access, child runs), which neither is. Never edit or import
anything in `.repos/`.

## Effect rules

- Namespace imports from subpaths: `import * as Effect from "effect/Effect"`,
  `import * as HttpRouter from "effect/http/HttpRouter"`.
- A service module in this order: imports; errors and schemas; the `Context.Service` class;
  a private `make`; the `layer`.
- Errors are `Schema.TaggedError` classes. Values from outside (JSON from an agent, a file, a
  request) are decoded with `Schema` at the boundary, not cast.
- Reusable effectful functions are `Effect.fn("Service.operation")`, or `Effect.fnUntraced`
  where a span would not help.
- Resources live in scopes: a process, a session and a mounted tool set end when their scope
  closes.
- Effects are run (`runPromise`, `runFork`, a `ManagedRuntime`) only in `core/src/adapter.ts`
  and `core/src/connect.ts`, which make the plain API (of a Nest here, and of one on another
  machine), `observability/src/connect.ts` (of telemetry elsewhere), `nest/src/testing/storage.ts` (a
  suite for any Vitest), and `nest/src/bin.ts`. The one exception is `Tool.plainWorkspace`
  (`core/src/Tool.ts`), which runs a workspace's own `exec` (a closed Effect that needs no
  service) for an async tool's or check's context. Effect tests run effects with
  `@effect/vitest`; the plain API's tests import nothing from Effect.

## Project rules

- The package is published as `@anyrange/nest`, bundled into `dist/` by `prepack` (`vp pack`)
  with the private packages inside; the examples depend on it under the alias `nest`. The
  private packages are its devDependencies, and the build fails if `dist/` still imports one:
  give a value whose inferred type names another package an explicit type. A change users will notice needs a changeset
  (`pnpm changeset`); `docs/internals/releasing.md` has the release flow.
- No build step to develop. Node runs the TypeScript itself, so use only erasable syntax (no enums,
  namespaces or parameter properties) and import relative files with their `.ts` extension.
- Before you finish: `pnpm typecheck`, `pnpm check` and `pnpm test` pass.
- Lint is `@cloudflare/oxlint-config`, type-aware, in `vite.config.ts`. Fix what it reports:
  narrow with a guard (`Predicate.hasProperty`, `Schema.is`) or decode with `Schema` rather than
  cast. Where TypeScript cannot follow a narrowing, disable the one line with its reason
  (`// oxlint-disable-next-line <rule> -- <why>`). A rule kept off, or off for some files, has
  its reason beside it in `vite.config.ts`.
- Tests use the fake ACP agent, the fake Pi RPC process and `nest/testing`; they never need a
  login or a network. Add a test with each change in behaviour.
- `postgres.test.ts` starts a Postgres of its own from the programs on the machine (Homebrew's, Debian's, or
  `NEST_TEST_POSTGRES_BIN`), and is skipped where there are none: run it after a change to an adapter.
- A test marked `// Good test. Caught: ...` has stopped a real mistake: fix what it finds, and
  do not delete, loosen or skip it to get a run green.
- Commits follow Conventional Commits: `feat(acp): ...`, `fix(pi): ...`, `docs: ...`.
- Two shapes over one implementation: `nest` (`nest/src/index.ts` over `core/src/index.ts`) has
  no Effect type in any signature; `nest/effect` (`nest/src/effect.ts` over `core/src/effect.ts`)
  is complete for Effect users. A subpath that offers both shapes (`nest/github`, `nest/mcp`,
  `nest/remote`, `nest/observability/remote`, `nest/testing`) exports both from one module.
- Nest works with nothing said: `createNest()` and `layer()` from `nest` and `nest/effect` have
  Claude Code, Codex, Antigravity and Pi built in, by those names, and a dispatch needs no preset and
  no model. An option overrides a default; it is never needed to start.
- The words: a model is `{ provider, model, options? }` everywhere (code, HTTP, MCP, events, the
  store), never a `provider/model` text but in the CLI's `--model`; a thread belongs to a project
  and to no preset; a run records what it runs on. A preset is run options under a name, and a job
  a run whose work is the host's code: whatever a preset may say, a dispatch may too. "Provider" is
  what a user names, "harness" the contract that implements one, "agent" the model at work.
- The core is headless: no config file, folder convention, CLI or harness. `nest` and
  `nest/effect` add the built-in providers as definitions whose packages load the first time one
  is built (`Builtins.ts`, by dynamic `import()`), so importing them loads modules of
  `packages/core` and `Builtins.ts` alone: no harness package, `node:sqlite`, `JsonLines` or
  project loader, and a Nest that runs on none of the built-ins never loads one. `nest/core` and
  `nest/core/effect` are the core alone, for a host that assembles its harnesses itself.
  `test/entry.test.ts` checks all of it. The convention lives in `nest/project`
  (`nest/src/project/`), which only the CLI and `nest/testing` use.
- The store is the record: state that must outlive a process, or be seen by another, is events
  and projections in the `Store`, written in its transactions, never a file of its own. Only the
  store's worker runs runs; any process may write a command (`Commands.ts`) or read
  (`Queries.ts`).
- `nest/schemas`, `nest/remote` and `nest/observability/remote` run in a browser: what they import
  loads nothing of Node. A
  method added to `Nest` that can cross the wire gets its route (`Http.ts`) and its call in
  `Remote.ts`, whose `calls` tests run on both.
- On macOS's case-insensitive disk `Workspace.ts` and `workspace.ts` are one file: an entry whose
  name a module already has lives in a directory (`nest/src/<entry>/index.ts`).
- Keep the public API in the entry modules small, and document what changes in `docs/`.
