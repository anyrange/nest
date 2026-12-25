// Nest in a few lines: no config, no preset, no model named. It sends one message to the first
// provider that is ready here (Claude Code, Codex, Antigravity or Pi), on its default model, and
// prints the answer.
//
//   node main.ts "Name three rivers"
import { createNest } from "nest";
import type { NestOptions } from "nest";

/** Sends `message` and returns what the run came to. */
export const ask = async (message: string, options?: NestOptions) => {
  await using nest = await createNest(options);
  return await nest.run({ message });
};

if (import.meta.filename === process.argv[1]) {
  const result = await ask(process.argv[2] ?? "Say hello in one line.");
  if (result.status === "succeeded") {
    console.log(result.output);
  } else {
    console.error(result.status === "failed" ? result.message : `The run was ${result.status}.`);
    process.exitCode = 1;
  }
}
