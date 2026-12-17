# Headless example

Nest from one file, `main.ts`: no `nest.config.ts`, no `agents/` folder, no CLI and no Effect.
It defines a tool and an agent with Zod schemas, makes a Nest with nothing but the agent,
dispatches once and prints the typed result. No harness or model is named.

```sh
pnpm --filter headless-example start "Can I make pancakes?"
```

It runs on the first harness installed and signed in here (Claude Code, Codex, then Pi), on
that harness's default model; `NEST_MODEL=claude/claude-haiku-5-5` picks another model (`nest catalog`
lists them). `test/main.test.ts` runs the same code on a scripted harness, with no login.
