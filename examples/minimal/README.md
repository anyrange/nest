# Minimal

One message, from one file: no agent, no config, no harness named. Nest runs it on the first
harness installed here (Claude Code, Codex, Antigravity or Pi), on its default model, and the reply prints as it
streams.

```sh
pnpm --filter minimal-example start "Name three rivers"
```

```ts
const nest = await createNest();
const run = await nest.dispatch({ message });
for await (const { event } of run.events()) {
  if (event.type === "message.delta") process.stdout.write(String(event["text"]));
}
await run.wait();
await nest.close();
```

`test/main.test.ts` runs it on a scripted harness from `nest/testing`, with no login.
