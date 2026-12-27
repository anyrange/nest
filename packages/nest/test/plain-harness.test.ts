// A provider of the host's own, made with `defineHarness` from promises alone.
import { assert, describe, it } from "@effect/vitest";
import { z } from "zod";

import { createNest, defineHarness, defineTool, HarnessFailure } from "../src/index.ts";
import type { HarnessOptions, HarnessSession, HarnessSessionOptions } from "../src/index.ts";
import { mcpClient } from "../src/testing.ts";
import { runStandalone } from "@nest/core/adapter";
import { until } from "./plain.ts";

/** An agent loop in memory, which remembers its threads and answers with `answer`. */
const loop = (
  answer: (
    text: string,
    turn: Parameters<HarnessSession["prompt"]>[1],
    options: HarnessSessionOptions,
    heard: ReadonlyArray<string>,
  ) => Promise<string>,
  more: Partial<HarnessOptions> = {},
  session: Partial<HarnessSession> = {},
) => {
  const kept = new Map<string, Array<string>>();
  const closed: Array<string> = [];
  const harness = defineHarness({
    label: "Loop",
    access: "tools",
    capabilities: { resume: true, questions: true },
    open: async (options) => {
      const known = options.resume !== undefined && kept.has(options.resume);
      const id = known && options.resume !== undefined ? options.resume : `loop-${kept.size + 1}`;
      const heard = kept.get(id) ?? [];
      kept.set(id, heard);
      return {
        id,
        prompt: async ({ text }, turn) => {
          const message = text.split("\n").at(-1) ?? "";
          heard.push(message);
          return answer(message, turn, options, heard);
        },
        close: () => {
          closed.push(id);
        },
        ...session,
      };
    },
    ...more,
  });
  return { harness, closed };
};

const only = (mine: ReturnType<typeof defineHarness>, others = {}) => ({
  model: { provider: "mine", model: "m" },
  providers: {
    mine,
    claude: false,
    codex: false,
    antigravity: false,
    pi: false,
    ...others,
  } as const,
});

describe("defineHarness", () => {
  it("runs threads, their tools and what is said as it comes", async () => {
    const stock = defineTool({
      name: "stock",
      description: "How much there is.",
      input: z.object({ item: z.string() }),
      run: async ({ item }) => `${item}: 3`,
    });
    const { harness, closed } = loop(async (text, turn, options, heard) => {
      assert.include(
        options.tools.map(({ name }) => name),
        "stock",
      );
      turn.say("Looking. ");
      const { text: found } = await options.callTool("stock", { item: text });
      const wrong = await options.callTool("stock", { item: 1 });
      assert.isTrue(wrong.isError);
      return `${found} (${heard.length})`;
    });
    const nest = await createNest(only(harness));
    const first = await nest.run({ message: "milk", tools: [stock] });
    assert.strictEqual(first.status === "succeeded" && first.text, "milk: 3 (1)");
    const next = await nest.run({ thread: first.thread, message: "eggs", tools: [stock] });
    assert.strictEqual(next.status === "succeeded" && next.text, "eggs: 3 (2)");
    const events = await nest.export({ run: first.run });
    assert.deepStrictEqual(
      events.flatMap(({ event }) => (event.type === "message.completed" ? [event["text"]] : [])),
      ["Looking. ", "milk: 3 (1)"],
    );
    await nest.close();
    assert.isAbove(closed.length, 0);
    assert.strictEqual(new Set(closed).size, closed.length);
  });

  it("asks leave, and aborts the signal of a turn that is cancelled", async () => {
    let aborted = false;
    const { harness } = loop(async (text, turn) => {
      if (text === "ask") {
        const decision = await turn.ask({ title: "push", kind: "execute" });
        return decision?.outcome ?? "none";
      }
      await new Promise<void>((resolve) => {
        turn.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
      return "late";
    });
    await using nest = await createNest(only(harness));
    const asking = await nest.dispatch({ message: "ask", permissions: "ask" });
    const [request] = await until(
      () => asking.requests.pending(),
      (pending) => pending.length > 0,
    );
    await asking.requests.answer(request?.id ?? "", { outcome: "reject" });
    const asked = await asking.wait();
    assert.strictEqual(asked.status === "succeeded" && asked.text, "reject");
    const waiting = await nest.dispatch({ message: "wait" });
    await until(async () => (await waiting.status()).state === "running");
    await waiting.cancel();
    assert.strictEqual((await waiting.wait()).status, "cancelled");
    await until(() => aborted);
  });

  it("fails over as its failure says, and reads the words of any other error", async () => {
    const spare = loop(async () => "spare").harness;
    for (const error of [new HarnessFailure("usage_limit"), new Error("429 Too Many Requests")]) {
      const { harness } = loop(async () => {
        throw error;
      });
      await using nest = await createNest(only(harness, { spare }));
      const done = await nest.run({
        message: "hi",
        model: [
          { provider: "mine", model: "m" },
          { provider: "spare", model: "s" },
        ],
      });
      assert.strictEqual(done.status === "succeeded" && done.model?.provider, "spare");
      const events = await nest.export({ run: done.run });
      const failed = events.find(({ event }) => event.type === "attempt.failed");
      assert.include(JSON.stringify(failed?.event), "usage_limit");
    }
  });

  it("does what its session has methods for, and says what it has no way to do", async () => {
    const steered: Array<string> = [];
    let end: () => void = () => {};
    const { harness } = loop(
      async () =>
        new Promise<string>((resolve) => {
          end = () => resolve("ended");
        }),
      {},
      {
        steer: ({ text }) => {
          steered.push(text);
          return "accepted";
        },
        interrupt: () => end(),
        compact: async () => ({ summary: "short" }),
      },
    );
    await using nest = await createNest(only(harness));
    const run = await nest.dispatch({ message: "go" });
    await until(async () => (await run.status()).state === "running");
    const outcome = await until(
      () => run.steer("left"),
      () => true,
    );
    assert.strictEqual(outcome.outcome, "accepted");
    assert.deepStrictEqual(steered, ["left"]);
    assert.isTrue(await run.interrupt());
    const done = await run.wait();
    assert.strictEqual(done.status === "succeeded" && done.text, "ended");
    const compacted = await nest.threads.compact(run.thread);
    assert.strictEqual(compacted.summary, "short");
  });

  it("serves its tools over MCP for an agent of another process, until the session closes", async () => {
    const pantry = defineTool({
      name: "pantry",
      description: "What there is.",
      input: z.object({}),
      run: async () => "flour",
    });
    let url = "";
    const { harness } = loop(async (_text, _turn, options) => {
      const endpoint = await options.mountMcp();
      assert.isDefined(endpoint);
      url = endpoint?.url ?? "";
      const client = await runStandalone(mcpClient(endpoint ?? { url: "", headers: {} }));
      return (await runStandalone(client.callTool("pantry", {}))).text;
    });
    const nest = await createNest(only(harness));
    const done = await nest.run({ message: "hi", tools: [pantry] });
    assert.strictEqual(done.status === "succeeded" && done.text, "flour");
    await nest.close();
    let open = true;
    try {
      await fetch(url);
    } catch {
      open = false;
    }
    assert.isFalse(open);
  });

  it("is in the catalog as it says it is, and as failed when it throws", async () => {
    const models = [{ id: "m", label: "M", options: [] }];
    const says = loop(async () => "ok", {
      discover: async () => ({ installed: true, auth: "signed_in", models, source: "listing" }),
    });
    const breaks = loop(async () => "ok", {
      discover: async () => {
        throw new Error("no socket");
      },
    });
    await using nest = await createNest(only(says.harness, { broken: breaks.harness }));
    const entries = await nest.catalog();
    const entry = entries.find(({ name }) => name === "mine");
    assert.strictEqual(entry?.label, "Loop");
    assert.deepStrictEqual(
      entry?.models.map(({ id }) => id),
      ["m"],
    );
    const broken = entries.find(({ name }) => name === "broken");
    assert.deepInclude(broken?.unavailable, { reason: "failed" });
    assert.include(broken?.unavailable?.message, "no socket");
  });
});
