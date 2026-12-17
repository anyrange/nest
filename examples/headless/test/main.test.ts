// The headless example on a scripted harness: no login, no network, no Effect.
import { assert, describe, it } from "vite-plus/test";

import { scripted } from "nest/testing";

import { ask } from "../main.ts";

describe("headless example", () => {
  it("checks the pantry and answers with a typed result", async () => {
    const harness = scripted(async (turn) => {
      assert.match(turn.prompt, /pancakes/);
      const stock = await turn.callTool("check_pantry", { ingredients: ["flour", "eggs", "milk"] });
      assert.deepStrictEqual(JSON.parse(stock.text), { flour: 500, eggs: 6, milk: 0 });
      await turn.callTool("submit_result", { canCook: false, missing: ["milk"] });
      return "No milk.";
    });
    const settled = await ask(
      { harnesses: { s: harness.harness }, models: ["s"] },
      "Can I make pancakes?",
    );
    assert.deepStrictEqual(settled, {
      status: "succeeded",
      output: { canCook: false, missing: ["milk"] },
      text: "No milk.",
      model: "s",
    });
  });

  it("tells the agent when its tool call does not fit the schema", async () => {
    const harness = scripted(async (turn) => {
      const refused = await turn.callTool("check_pantry", { ingredients: [] });
      assert.isTrue(refused.isError);
      await turn.callTool("submit_result", { canCook: true, missing: [] });
      return "Yes.";
    });
    const settled = await ask({ harnesses: { s: harness.harness }, models: ["s"] }, "Toast?");
    assert.strictEqual(settled.status, "succeeded");
  });
});
