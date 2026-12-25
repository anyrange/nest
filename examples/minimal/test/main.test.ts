// The minimal example on a scripted harness: no login, no network.
import { assert, describe, it } from "vite-plus/test";

import { scripted } from "nest/testing";

import { ask } from "../main.ts";

describe("minimal example", () => {
  it("answers on the first provider that is ready", async () => {
    const harness = scripted(async (turn) => {
      assert.include(turn.prompt, "Name two rivers");
      return "Rhine, Nile.";
    });
    const settled = await ask("Name two rivers", {
      // The built-in ones are left out: a test never asks a real one.
      providers: { s: harness.harness, claude: false, codex: false, antigravity: false, pi: false },
    });
    assert.deepInclude(settled, { status: "succeeded", output: "Rhine, Nile." });
  });
});
