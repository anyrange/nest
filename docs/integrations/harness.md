# A provider of your own

`defineHarness` makes a provider from an agent of yours: a loop over a model API, or a program Nest has no
adapter for. Nest gives it the messages of a thread and its tools; threads, failover, approvals and the
store are Nest's. An agent that speaks ACP needs none of this: [`acp({ command })`](../guide/providers.md).

```ts
import { createNest, defineHarness } from "@anyrange/nest";

const mine = defineHarness({
  label: "My agent",
  access: "tools", // it has no tools but those Nest gives it
  capabilities: { resume: true },
  open: async ({ model, instructions, tools, callTool, resume }) => {
    const chat = await loadOrCreate(resume, instructions);
    return {
      id: chat.id,
      prompt: async ({ text }, turn) => {
        chat.add("user", text);
        while (true) {
          const answer = await callModel({ model, chat, tools, signal: turn.signal });
          if (answer.toolCalls.length === 0) {
            return answer.text;
          }
          turn.say(answer.text);
          for (const { id, name, input } of answer.toolCalls) {
            turn.emit({
              type: "tool.started",
              item: id,
              title: name,
              kind: "other",
              tool: name,
              input,
            });
            const { text: output, isError } = await callTool(name, input);
            turn.emit({
              type: "tool.completed",
              item: id,
              title: name,
              kind: "other",
              status: isError ? "failed" : "completed",
              output,
            });
            chat.add("tool", output);
          }
        }
      },
    };
  },
});

const nest = await createNest({
  providers: { mine },
  model: { provider: "mine", model: "my-model" },
});
```

- **`open(options)`** opens a session, one thread's context. With `resume`, it goes on with the session of that
  id if it has it, and opens a new one if it does not: Nest then tells it the thread. Say
  `capabilities: { resume: true }` only when a session outlives the process or the object `open` gave.
- **`prompt(input, turn)`** is one turn. It gives the final message, or `{ text, output }` with
  `structuredOutput`. `turn.say` streams text, `turn.emit` adds an event, `turn.ask` and `turn.question` wait for a
  person. `turn.signal` is aborted when the turn is cancelled or times out: stop then.
- **Failures**: throw `new HarnessFailure("usage_limit", message, { resetsAt })`, or `auth`, `provider`, `timeout`, and Nest
  tries the next model. Any other error is read by its words (`429`, `not signed in`), else it is `provider`.
- **More**: a session with `steer`, `interrupt`, `compact`, `fork`, `setMode` or `setModel` does those; without one, Nest
  does what it can another way, or says that it cannot.
- **`access`** says what holds a run to its access. `"tools"` is for an agent whose only tools are Nest's. One with
  a shell or files of its own must ask leave (`turn.ask`), which is the default, or say what it holds with a
  function.
- **An agent in another process** reaches Nest's tools by MCP: `await mountMcp()` gives the address and headers. Set
  `capabilities: { inProcessTools: false }`.
- **`discover()`** gives the catalog its models, and whether it is installed and signed in.

Signing in, plan usage and work that goes on after a turn are in the Effect contract alone:
`Harness.define` of [`@anyrange/nest/effect`](effect.md).
