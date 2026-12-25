// A budget: what a run and all it leads to may use together. With it used, none of them starts
// another turn, and no run joins them.
import { assert, describe, it } from "@effect/vitest";

import { z } from "zod";

import { createNest, definePreset, defineJob } from "../src/index.ts";
import type { Nest, NestOptions } from "../src/index.ts";
import { scripted } from "../src/testing.ts";
import type { AsyncScript } from "../src/testing.ts";
import { off } from "./serving.ts";

/** Each turn uses 100 tokens and a dollar, then does what the script says. */
const nestWith = (
  script: AsyncScript,
  presets: NonNullable<NestOptions["presets"]>,
  jobs: NonNullable<NestOptions["jobs"]> = [],
) =>
  createNest({
    providers: {
      ...off,
      s: scripted(async (turn) => {
        turn.emit({
          type: "usage",
          totalTokens: 100,
          cost: { amount: 1, currency: "USD" },
        });
        return script(turn);
      }).harness,
    },
    model: { provider: "s", model: "default" },
    presets,
    jobs,
  });

const worker = definePreset({ name: "worker", instructions: "Work." });

describe("a budget", () => {
  it("refuses an agent's children, and lets the turn under way end", async () => {
    const refusals: Array<string> = [];
    const nest: Nest = await nestWith(
      async (turn) => {
        if (!turn.prompt.includes("lead")) {
          return "did it";
        }
        for (let index = 0; index < 3; index++) {
          const outcome = await turn.callTool("delegate", { task: "work" });
          refusals.push(outcome.isError ? outcome.text : "started");
          const { run } = (outcome.structured ?? {}) as { readonly run?: string };
          await (run === undefined ? undefined : (await nest.runs.handle(run))?.wait());
        }
        return "led";
      },
      [
        worker,
        definePreset({
          name: "lead",
          instructions: "Lead.",
          toolkits: { delegation: { preset: "worker" } },
          budget: { cost: 10 },
        }),
      ],
    );
    try {
      // The dispatch lowers the preset's; it could not raise it.
      const run = await nest.dispatch("lead", {
        message: "lead",
        budget: { cost: 2, tokens: 9e9 },
      });
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      // Its own turn is not counted before it ends: two children are.
      assert.deepStrictEqual(refusals.slice(0, 2), ["started", "started"]);
      assert.match(refusals[2] ?? "", /Its budget is used: \$2\.00 of \$2\.00/);
      const stored = await nest.runs.read(run.id);
      assert.deepStrictEqual(stored?.budget, { cost: 2, tokens: 9e9 });
      const children = await nest.runs.list({ rootRun: run.id });
      assert.deepStrictEqual(
        children.filter(({ id }) => id !== run.id).map(({ budget }) => budget),
        [undefined, undefined],
      );
    } finally {
      await nest.close();
    }
  });

  it("ends a run before its next turn, with what was used; the next dispatch has its own", async () => {
    const nest = await nestWith(
      async () => "no result",
      [
        definePreset({
          name: "typed",
          instructions: "Answer.",
          result: z.object({ ok: z.boolean() }),
          budget: { tokens: 100 },
        }),
      ],
    );
    try {
      const settled = await (await nest.dispatch("typed", { message: "x" })).wait();
      assert.strictEqual(settled.status, "failed");
      if (settled.status === "failed") {
        assert.strictEqual(settled.reason, "budget");
        assert.match(settled.message, /100 of 100 tokens/);
      }
      const again = await (await nest.dispatch("typed", { message: "x" })).wait();
      assert.strictEqual(again.status === "failed" ? again.reason : "", "budget");
    } finally {
      await nest.close();
    }
  });

  it("holds what a job hands out, and refuses one that is none", async () => {
    const many = defineJob({
      name: "many",
      run: async (job) => {
        for (let index = 1; ; index++) {
          await job.delegate(`work-${index}`, "worker", { message: "work" });
        }
      },
    });
    const nest = await nestWith(async () => "did it", [worker], [many]);
    try {
      const run = await nest.dispatch("many", { message: "go", budget: { cost: 2 } });
      const settled = await run.wait();
      assert.strictEqual(settled.status, "failed");
      assert.match(settled.status === "failed" ? settled.message : "", /Its budget is used/);
      assert.strictEqual((await nest.usage.totals({ rootRun: run.id })).total.cost, 2);
      const refused = await nest
        .dispatch("worker", { message: "x", budget: { cost: -1 } })
        .catch((error: unknown) => error);
      assert.strictEqual((refused as { readonly reason?: string }).reason, "invalid_budget");
    } finally {
      await nest.close();
    }
  });
});
