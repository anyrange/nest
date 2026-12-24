// Nest in a few lines: no agent, no config, no harness named. It sends one message to the first
// harness installed here (Claude Code, Codex, Antigravity or Pi), on its default model, and prints the reply
// as it streams.
//
//   node main.ts "Name three rivers"
import { createNest } from "nest";
import type { NestOptions } from "nest";

/** Sends `message`, writes the reply as it comes, and returns how the run ended. */
export const ask = async (
  message: string,
  write: (text: string) => void,
  options?: NestOptions,
) => {
  const nest = await createNest(options);
  try {
    const run = await nest.dispatch({ message });
    for await (const { event } of run.events()) {
      if (event.type === "message.delta") {
        write(String(event["text"]));
      }
    }
    return await run.wait();
  } finally {
    await nest.close();
  }
};

if (import.meta.filename === process.argv[1]) {
  const settled = await ask(process.argv[2] ?? "Say hello in one line.", (text) =>
    process.stdout.write(text),
  );
  process.stdout.write("\n");
  if (settled.status !== "succeeded") {
    console.error(settled.status === "failed" ? settled.message : `The run was ${settled.status}.`);
    process.exitCode = 1;
  }
}
