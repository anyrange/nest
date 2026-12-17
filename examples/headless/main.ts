// Nest from one file: no config, no folders, no Effect, no harness named. An agent with a typed
// result and a tool, both with Zod schemas, one dispatch, and its typed result. It runs on the
// first harness installed here (Claude Code, Codex, Pi), on its default model; NEST_MODEL names
// another (`claude/claude-haiku-5-5`, as `nest catalog` lists them).
//
//   node main.ts "Can I make pancakes?"
import { createNest, defineAgent, defineTool } from "nest";
import type { NestOptions } from "nest";
import { z } from "zod";

const PANTRY: Readonly<Record<string, number>> = { eggs: 6, flour: 500, milk: 0, butter: 120 };

export const checkPantry = defineTool({
  name: "check_pantry",
  description: "Says how much of each ingredient the pantry has: grams, or a count for eggs.",
  input: z.object({ ingredients: z.array(z.string().min(1)).min(1) }),
  run: async ({ ingredients }) =>
    Object.fromEntries(ingredients.map((name) => [name, PANTRY[name.toLowerCase()] ?? 0])),
});

export const cook = defineAgent({
  name: "cook",
  instructions:
    "You say whether a dish can be cooked from the pantry. Check the pantry for the main ingredients first. Be brief.",
  result: z.object({
    canCook: z.boolean(),
    missing: z.array(z.string()).describe("Main ingredients the pantry has none of"),
  }),
  tools: [checkPantry],
});

/** The Nest: the cook, on the harnesses Nest has built in; a test gives it a scripted one. */
export const start = (options: NestOptions = {}) => createNest({ agents: [cook], ...options });

const model = process.env["NEST_MODEL"];

/** Asks the cook, prints what it does as it goes, and returns its typed answer. */
export const ask = async (options: NestOptions, question: string) => {
  const nest = await start(options);
  try {
    // No thread or key: a new thread.
    const run = await nest.dispatch(cook, {
      message: question,
      ...(model === undefined ? {} : { model }),
      signal: AbortSignal.timeout(120_000),
    });
    for await (const { event } of run.events()) {
      if (event.type === "tool.started") {
        console.error(`… ${String(event["title"])}`);
      }
    }
    return await run.wait();
  } finally {
    await nest.close();
  }
};

if (import.meta.filename === process.argv[1]) {
  const settled = await ask({}, process.argv[2] ?? "Can I make pancakes?");
  switch (settled.status) {
    case "succeeded":
      // `output` is typed from the Zod schema: { canCook: boolean; missing: string[] }.
      console.log(settled.output.canCook ? "Yes." : `No: no ${settled.output.missing.join(", ")}.`);
      break;
    case "failed":
      console.error(`Failed (${settled.reason}): ${settled.message}`);
      process.exitCode = 1;
      break;
    default:
      console.error(`The run was ${settled.status}.`);
      process.exitCode = 130;
  }
}
