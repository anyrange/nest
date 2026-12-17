// The product example on a scripted harness that stands in for Claude Code: no login, no
// network, no Effect.
import { assert, describe, it } from "vite-plus/test";

import { scripted } from "nest/testing";

import { chat, choices, start } from "../main.ts";

const asked: Array<string> = [];
const harness = scripted(
  async (turn) => {
    asked.push(`${turn.model ?? "?"} ${turn.effort ?? "-"}`);
    turn.say("Rhine, ");
    turn.say("Nile.");
    return "Rhine, Nile.";
  },
  {
    discovery: {
      installed: true,
      auth: "signed_in",
      models: [
        {
          id: "thinker",
          label: "Thinker",
          options: [
            {
              id: "effort",
              label: "Effort",
              values: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
        { id: "quick", label: "Quick", options: [] },
      ],
      defaultModel: "quick",
      source: "listing",
    },
  },
);

/** Claude Code replaced by the script; Codex and Pi off, so nothing real is asked. */
const options = { harnesses: { claude: harness.harness, codex: false, pi: false } } as const;

describe("product example", () => {
  it("lists the models a picker offers, with their efforts", async () => {
    const nest = await start(options);
    try {
      assert.deepStrictEqual(choices(await nest.catalog()), [
        {
          ref: "claude/thinker",
          label: "Scripted: Thinker",
          efforts: ["low", "high"],
          isDefault: false,
        },
        { ref: "claude/quick", label: "Scripted: Quick", efforts: [], isDefault: true },
      ]);
    } finally {
      await nest.close();
    }
  });

  it("sends a message to the chosen model and effort, and streams the reply", async () => {
    const nest = await start(options);
    try {
      let written = "";
      const settled = await chat(
        nest,
        { model: "claude/thinker", effort: "high" },
        "Name two rivers",
        (text) => {
          written += text;
        },
      );
      assert.strictEqual(settled.status, "succeeded");
      // Streamed as it came, or whole at the end for a reader that came late.
      assert.strictEqual(written, "Rhine, Nile.");
      assert.deepStrictEqual(asked, ["thinker high"]);
      // An effort the model does not take is refused before anything runs.
      const refused = await chat(
        nest,
        { model: "claude/thinker", effort: "max" },
        "x",
        () => {},
      ).then(
        () => "",
        (error: unknown) => (error instanceof Error ? error.message : ""),
      );
      assert.match(refused, /effort max is not one it takes: low, high/);
    } finally {
      await nest.close();
    }
  });
});
