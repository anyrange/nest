// The minimal example on a scripted harness: no login, no network.
import { assert, describe, it } from "vite-plus/test";

import { scripted } from "nest/testing";

import { ask } from "../main.ts";

describe("minimal example", () => {
  it("streams the reply and settles", async () => {
    const harness = scripted(async (turn) => {
      turn.say("Rhine, ");
      turn.say("Nile.");
      assert.include(turn.prompt, "Name two rivers");
      return "Rhine, Nile.";
    });
    let written = "";
    const settled = await ask(
      "Name two rivers",
      (text) => {
        written += text;
      },
      { harnesses: { s: harness.harness }, models: ["s"] },
    );
    assert.strictEqual(settled.status, "succeeded");
    assert.strictEqual(written, "Rhine, Nile.");
  });
});
