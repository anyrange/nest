// What the stack is shown: each way a run goes that somebody will want to find again, on scripted
// agents, so that it takes seconds and costs nothing.
import { setTimeout as delay } from "node:timers/promises";

import { defineJob, definePreset, defineTool } from "nest";
import type { Nest, NestOptions } from "nest";
import { HarnessFailure, scripted } from "nest/testing";
import type { Turn } from "nest/testing";
import { z } from "zod";

const searchDocs = defineTool({
  name: "search_docs",
  description: "Searches the shop's documents.",
  input: z.object({ query: z.string() }),
  run: async ({ query }) => {
    await delay(40);
    if (query === "") {
      throw new Error("the search index is offline");
    }
    return [{ id: "d1", text: `About ${query}` }];
  },
});

const researcher = definePreset({
  name: "researcher",
  instructions: "ROLE:researcher",
  tools: [searchDocs],
  model: { provider: "birch", model: "small" },
});

const lead = definePreset({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { delegation: { preset: "researcher" } },
  model: { provider: "atlas", model: "large" },
});

const editor = definePreset({
  name: "editor",
  instructions: "ROLE:editor",
  permissions: "ask",
  model: { provider: "atlas", model: "large" },
});

const publish = defineJob({
  name: "publish",
  run: async (job) => {
    const draft = await job.delegate("draft", researcher, { message: "draft the page" });
    await job.step("render", () => delay(60));
    const answer = await job.ask("approve", {
      questions: [{ id: "ok", prompt: "Publish the page?" }],
    });
    return { draft: draft.text, answer: answer.status };
  },
});

/** Tokens and cost by how large the model is, a little different each time. */
const usageOf = (model: string | undefined) => {
  const large = model === "large";
  const inputTokens = Math.round((large ? 12_000 : 3000) * (0.6 + Math.random()));
  const outputTokens = Math.round((large ? 900 : 400) * (0.4 + Math.random()));
  const [input, output] = large ? [5, 25] : [1, 5];
  return {
    type: "usage",
    inputTokens,
    outputTokens,
    cachedReadTokens: Math.round(inputTokens * 0.7),
    contextUsed: inputTokens,
    contextSize: 200_000,
    cost: {
      amount: (inputTokens * input + outputTokens * output) / 1_000_000,
      currency: "USD",
    },
  } as const;
};

/** One of the harness's own tools, as Claude Code or Codex tells of theirs. */
const ownTool = async (turn: Turn, item: string, tool: string, fails = false) => {
  const call = { item, title: tool, kind: tool === "Bash" ? "execute" : "read", tool } as const;
  turn.emit({ type: "tool.started", ...call, input: { path: "shop.ts" } });
  await delay(20 + Math.random() * 80);
  turn.emit({
    type: "tool.completed",
    ...call,
    status: fails ? "failed" : "completed",
    output: fails ? "exit 1" : "ok",
  });
};

const script = async (turn: Turn): Promise<string> => {
  const { prompt, instructions, model } = turn;
  if (model === "capped") {
    throw new HarnessFailure("usage_limit", "The plan's five-hour limit is spent.", {
      resetsAt: new Date(Date.now() + 20_000),
    });
  }
  if (prompt.includes("SCENARIO:down")) {
    throw new HarnessFailure("provider", "The provider answered 529 (overloaded).");
  }
  await delay(50 + Math.random() * (model === "large" ? 400 : 150));
  if (instructions.includes("ROLE:lead") && !prompt.includes("that has ended:")) {
    await turn.callTool("delegate", { task: "How do refunds work?", mode: "wait" });
    await turn.callTool("delegate", { task: "How does shipping work?", mode: "wait" });
    turn.emit(usageOf(model));
    return "Both are being looked into.";
  }
  if (instructions.includes("ROLE:editor")) {
    const decision = await turn.ask({ kind: "edit", title: "edit shop.ts" });
    turn.emit(usageOf(model));
    return decision?.outcome === "allow_once" ? "Edited." : "Left as it was.";
  }
  if (instructions.includes("ROLE:researcher")) {
    await turn.callTool("search_docs", {
      query: prompt.includes("SCENARIO:tool") ? "" : "refunds",
    });
  }
  await ownTool(turn, "t1", "Read");
  await ownTool(turn, "t2", "Bash", prompt.includes("SCENARIO:tool"));
  if (prompt.includes("SCENARIO:slow")) {
    await delay(3000);
  }
  turn.emit(usageOf(model));
  turn.say("Done.");
  return "Done.";
};

/** Three providers, none of which is anyone's: their names are made up, and so is what they say. */
export const options = {
  presets: [researcher, lead, editor],
  jobs: [publish],
  providers: {
    atlas: scripted(script, { label: "Atlas" }).harness,
    birch: scripted(script, { label: "Birch" }).harness,
    cedar: scripted(script, { label: "Cedar" }).harness,
    claude: false,
    codex: false,
    antigravity: false,
    pi: false,
  },
  model: { provider: "birch", model: "small" },
} satisfies NestOptions;

/** One whose quota is spent. Its own model, as a run on nothing but a cooling model waits for it. */
const capped = { provider: "atlas", model: "capped" };
const birch = { provider: "birch", model: "small" };
const cedar = { provider: "cedar", model: "medium" };

/** Answers what `run` asks until it is over. */
const answering = async (nest: Nest, run: Awaited<ReturnType<Nest["dispatch"]>>) => {
  for await (const { event } of run.events()) {
    if (event.type === "request.opened") {
      await delay(300);
      for (const request of await run.requests.pending()) {
        await run.requests.answer(
          request.id,
          request.kind === "question" ? { answers: { ok: "yes" } } : { outcome: "allow_once" },
        );
      }
    }
  }
  return run.wait();
};

/** What each is, and what its run comes to. */
export const scenarios: Readonly<Record<string, (nest: Nest) => Promise<string>>> = {
  /** A run, with the calls of its harness's own tools. */
  plain: async (nest) => (await nest.run({ message: "Say hello", project: "shop" })).status,
  /** A lead on one provider, and two researchers on another: one trace. */
  delegation: async (nest) =>
    (await nest.run(lead, { message: "Refunds and shipping?", project: "shop" })).status,
  /** A provider out of quota: the next answers, and the first is passed over while it cools. */
  failover: async (nest) => {
    const asked = { message: "Say hello", project: "shop", model: [capped, cedar] };
    await nest.run(asked);
    return (await nest.run(asked)).status;
  },
  /** Every model is down: the run fails. */
  outage: async (nest) =>
    (await nest.run({ message: "SCENARIO:down", project: "shop", model: [birch, cedar] })).status,
  /** A tool of Nest's and one of the harness's fail, and the run goes on. */
  tools: async (nest) =>
    (await nest.run(researcher, { message: "SCENARIO:tool", project: "docs" })).status,
  /** An edit that waits for somebody's leave. */
  approval: async (nest) =>
    (await answering(nest, await nest.dispatch(editor, { message: "Fix it", project: "shop" })))
      .status,
  /** A job: a run of its own, a step, a question. */
  job: async (nest) =>
    (await answering(nest, await nest.dispatch(publish, { message: "Go", project: "docs" })))
      .status,
  /** One that takes too long, and is cancelled. */
  cancelled: async (nest) => {
    const run = await nest.dispatch({ message: "SCENARIO:slow", project: "docs" });
    await delay(500);
    await run.cancel({ reason: "no longer needed" });
    return (await run.wait()).status;
  },
};
