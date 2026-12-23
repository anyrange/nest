// The agents. Each shows a different side of an agent: a tool and a typed result, child runs, a
// worktree with approvals, a job in code.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { defineAgent, defineJob, defineTool, worktree } from "nest";
import { z } from "zod";

/** The team's notes on Lantern, a made-up product: what the researcher searches. */
export const NOTES: ReadonlyArray<{ readonly id: string; readonly text: string }> = [
  { id: "n1", text: "Lantern stores every event in SQLite, one file per workspace." },
  { id: "n2", text: "Lantern's CLI prints JSON with --json; without it, a table." },
  { id: "n3", text: "Lantern syncs workspaces over HTTPS every five minutes." },
  { id: "n4", text: "Lantern 2.0 dropped Windows 7 and added an ARM build for Linux." },
  { id: "n5", text: "A Lantern workspace is capped at 2 GB; past that, sync pauses." },
];

/** A tool: its input is a Zod schema, which the model's call is checked against. */
export const searchNotes = defineTool({
  name: "search_notes",
  description:
    "Searches the team's notes on Lantern. Returns the notes that share a word with the query.",
  input: z.object({ query: z.string().min(1).describe("Words to look for") }),
  run: async ({ query }) => {
    const words = query
      .toLowerCase()
      .split(/\W+/)
      .filter((word) => word.length > 2);
    return NOTES.filter((note) => words.some((word) => note.text.toLowerCase().includes(word)));
  },
});

/** An agent with a tool and a typed result: the run ends in `{ answer, sources }`, checked. */
export const researcher = defineAgent({
  name: "researcher",
  description: "Answers one question about Lantern from the team's notes",
  instructions:
    "Answer the question from the team's notes only. Search them first, and cite the ids of the notes you used. Be brief.",
  access: "read",
  tools: [searchNotes],
  result: z.object({
    answer: z.string(),
    sources: z.array(z.string()).describe("The ids of the notes the answer rests on"),
  }),
});

/**
 * An agent that hands work to other agents: with the orchestration toolkit it starts researcher
 * threads, waits for them (its run suspends and holds no process meanwhile), and merges what they
 * found.
 */
export const lead = defineAgent({
  name: "lead",
  description: "Splits a question in parts, hands each to a researcher, and merges the answers",
  instructions:
    "Split the question into at most three parts. Start a researcher thread for each with start_thread, wait for all of them with wait_children, then merge their answers into one. Only the researchers can read the notes: never search files yourself.",
  access: "read",
  toolkits: { orchestration: { agents: ["researcher"], maxChildren: 3 } },
  result: z.object({ summary: z.string(), parts: z.number().int().min(1) }),
});

/**
 * An agent that edits files: in a git worktree of its thread's own, so your checkout is untouched,
 * and with `permissions: "ask"`, so each edit or command its harness wants waits for your answer.
 */
export const editor = defineAgent({
  name: "editor",
  description: "Makes a small change to the repository, in a worktree of its own",
  instructions:
    "Make the change you are asked for, and nothing else. Say in one line what you did.",
  access: "workspace",
  permissions: "ask",
  workspace: worktree(),
});

/**
 * A job: the order of the work is code, not a model's. It asks the researcher, asks you whether to
 * keep the answer, and writes it to a file in `folder`. What each step came to is kept: stop the
 * process while it waits for you, and the answer you give later takes it up where it was.
 */
export const briefIn = (folder: string) =>
  defineJob({
    name: "brief",
    description: "Researches a question, and keeps the answer in a file if you say so",
    run: async (job) => {
      const { output } = await job.agent("research", researcher, { message: job.message });
      const review = await job.ask("review", {
        questions: [
          {
            id: "keep",
            prompt: `${output.answer} Keep it?`,
            options: [
              { id: "yes", label: "Keep it" },
              { id: "no", label: "Drop it" },
            ],
          },
        ],
      });
      if (review.status !== "answered" || review.answers["keep"] !== "yes") {
        return { answer: output.answer };
      }
      const file = await job.step("write", async () => {
        const path = join(folder, `${job.run}.md`);
        await mkdir(folder, { recursive: true });
        await writeFile(path, `# ${job.message}\n\n${output.answer}\n`);
        return path;
      });
      return { answer: output.answer, file };
    },
  });
