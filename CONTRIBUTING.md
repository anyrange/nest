# Contributing

Nest is experimental and its API still moves. Bug reports with a small reproduction are the
most useful thing you can send. Open an issue before a larger change, so we can agree on it
first.

## Setup

Node 22.18 or newer and pnpm (the version in `package.json`).

```sh
pnpm install
pnpm sync:repos   # optional: reference checkouts under .repos/ (effect, t3code, sandcastle, ai), to read
pnpm test
```

The tests need no login: harnesses are tested against a fake ACP agent and a fake Pi. To try a
real agent, sign in to Claude Code (`claude`) and run the example:

```sh
pnpm example "nest run crashes when --root does not exist"
```

Set `NEST_DEBUG=acp` or `NEST_DEBUG=pi` to see the traffic with an agent.

## Checks

```sh
pnpm typecheck
pnpm check        # vite-plus: format, and @cloudflare/oxlint-config's type-aware lint; pnpm fix to fix
pnpm test         # vite-plus test: @effect/vitest, and plain tests with no Effect import
```

CI runs the same on Node 22. The lint rules the project keeps off, or off in tests,
examples and scripts, are in `vite.config.ts` with the reason for each; an inline
`oxlint-disable-next-line` names its rule and says why after `--`.

## Rules

- The Effect rules in [AGENTS.md](AGENTS.md).
- No build step to develop: erasable TypeScript only, relative imports with `.ts`. Only the
  published package is compiled.
- A change users will notice comes with a changeset (`pnpm changeset`); see
  [docs/internals/releasing.md](docs/internals/releasing.md).
- One problem per pull request, with a test for the behaviour it changes.
- Conventional Commits for commit messages and pull request titles.
- Docs in `docs/` change with the code they describe.
