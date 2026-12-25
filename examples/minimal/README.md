# Minimal

One message, from one file: no config, no preset, no model named. Nest runs it on the first
provider that is ready here (Claude Code, Codex, Antigravity or Pi), on its default model, and
prints the answer.

```sh
pnpm --filter minimal-example start "Name three rivers"
```

```ts
const nest = await createNest();
const result = await nest.run({ message: "Name three rivers" });
if (result.status === "succeeded") console.log(result.output);
await nest.close();
```

`test/main.test.ts` runs it on a scripted harness from `nest/testing`, with no login.
