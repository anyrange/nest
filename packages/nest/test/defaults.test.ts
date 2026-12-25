// What Nest does with nothing said: the built-in harnesses, Nest's own agent, the model a dispatch
// runs on when it names none, and a dispatch that brings its own instructions, access and tools.
// The plain API, as `nest` gives it; the built-ins are overridden by name, so that no test runs a
// real harness.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "vite-plus/test";
import { z } from "zod";

import { defineAgent, defineTool } from "@nest/core";
import type { AccessChoice, Agent, CatalogEntry, DispatchOptions, Nest } from "@nest/core";
import type { Settings } from "@nest/core/Access";
import type { Discovery } from "@nest/core/Harness";
import { createNest } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";

const effort = {
  id: "effort",
  label: "Effort",
  values: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
  default: "low",
};

const listing = (models: Array<string>, defaultModel = models[0]): Discovery => ({
  installed: true,
  version: "1.0.0",
  auth: "signed_in",
  models: models.map((id) => ({
    id,
    label: id.replaceAll("-", " "),
    options: id.endsWith("-thinks") ? [effort] : [],
  })),
  ...(defaultModel === undefined ? {} : { defaultModel }),
  source: "listing",
});

/** A scripted harness that says what it ran on, and keeps each turn it was given. */
const recording = (discovery?: Discovery, access?: (settings: Settings) => void) => {
  const turns: Array<Turn> = [];
  const asked: Array<Settings> = [];
  const harness = scripted(
    async (turn) => {
      turns.push(turn);
      return `${turn.model ?? "?"} ${turn.effort ?? "-"}`;
    },
    {
      ...(discovery === undefined ? {} : { discovery }),
      access: (settings) => {
        asked.push(settings);
        access?.(settings);
        return { held: true, by: "tools" };
      },
    },
  );
  return { harness: harness.harness, turns, asked };
};

const missing: Discovery = { installed: false, auth: "unknown", models: [], source: "none" };

/** Nest with `nest`'s built-ins in place, but each replaced: none runs a real program. */
const withBuiltins = async (
  harnesses: Parameters<typeof createNest>[0] extends infer O
    ? O extends { harnesses?: infer H }
      ? H
      : never
    : never,
  options: { readonly models?: Array<string>; readonly agents?: Array<Agent> } = {},
): Promise<Nest> =>
  createNest({
    harnesses: { claude: false, codex: false, antigravity: false, pi: false, ...harnesses },
    ...options,
  });

const rejection = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("Nest with nothing said", () => {
  it("runs Nest's own agent, with no instructions, on the first available harness's model", async () => {
    const off = recording(missing);
    const on = recording(listing(["small", "big"], "big"));
    const nest = await withBuiltins({ off: off.harness, on: on.harness });
    try {
      assert.include([...nest.agents], "default");
      const run = await nest.dispatch({ message: "hi" });
      assert.strictEqual(run.agent, "default");
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      assert.strictEqual(settled.status === "succeeded" ? settled.text : "", "big -");
      assert.strictEqual(off.turns.length, 0);
      const [turn] = on.turns;
      assert.notMatch(turn?.instructions ?? "", /Be /);
    } finally {
      await nest.close();
    }
  });

  it("names the built-in harnesses by their names, and false turns one off", async () => {
    const claude = recording(listing(["haiku"]));
    const nest = await createNest({
      harnesses: { claude: claude.harness, codex: false, antigravity: false, pi: false },
    });
    try {
      const entries: ReadonlyArray<CatalogEntry> = await nest.catalog();
      assert.deepStrictEqual(
        entries.map((entry) => [entry.name, entry.defaultModel]),
        [["claude", "haiku"]],
      );
      const settled = await (await nest.dispatch({ message: "hi" })).wait();
      assert.strictEqual(settled.status === "succeeded" ? settled.text : "", "haiku -");
    } finally {
      await nest.close();
    }
  });

  it("fails when no harness is there, saying why each is not", async () => {
    const nest = await withBuiltins({ gone: recording(missing).harness });
    try {
      const message = await rejection(nest.dispatch({ message: "hi" }));
      assert.match(message, /no harness/i);
      assert.match(message, /gone .*not installed/);
    } finally {
      await nest.close();
    }
  });
});

describe("the model a dispatch runs on", () => {
  const pinned = defineAgent({ name: "pinned", instructions: "Pinned.", models: ["a/fast"] });

  const make = async (models?: Array<string>) => {
    const a = recording(listing(["fast", "slow-thinks"]));
    const b = recording(listing(["other"]));
    const open = recording();
    const nest = await withBuiltins(
      { a: a.harness, b: b.harness, open: open.harness },
      { ...(models === undefined ? {} : { models }), agents: [pinned] },
    );
    return { nest, a, b, open };
  };

  const text = async (nest: Nest, options: DispatchOptions) => {
    const settled = await (await nest.dispatch(options)).wait();
    return settled.status === "succeeded" ? settled.text : settled.status;
  };

  it("takes the dispatch's, else the agent's, else Nest's", async () => {
    const { nest } = await make(["b/other"]);
    try {
      assert.strictEqual(await text(nest, { message: "x" }), "other -");
      assert.strictEqual(
        await (async () => {
          const settled = await (await nest.dispatch(pinned, { message: "x" })).wait();
          return settled.status === "succeeded" ? settled.text : settled.status;
        })(),
        "fast -",
      );
      assert.strictEqual(await text(nest, { message: "x", model: "a/fast" }), "fast -");
      assert.strictEqual(
        await text(nest, { message: "x", models: ["b/other", "a/fast"] }),
        "other -",
      );
    } finally {
      await nest.close();
    }
  });

  it("takes an effort, and refuses one the model does not have", async () => {
    const { nest } = await make();
    try {
      assert.strictEqual(
        await text(nest, { message: "x", model: "a/slow-thinks", options: { effort: "high" } }),
        "slow-thinks high",
      );
      // The model a dispatch names loosely: its words.
      assert.strictEqual(await text(nest, { message: "x", model: "a/slow" }), "slow-thinks -");
      const message = await rejection(
        nest.dispatch({ message: "x", model: "a/slow-thinks", options: { effort: "max" } }),
      );
      assert.match(message, /effort/);
      assert.match(message, /low, high/);
    } finally {
      await nest.close();
    }
  });

  it("puts the dispatch's effort before the one in the agent's list", async () => {
    const thinker = defineAgent({
      name: "thinker",
      instructions: "Think.",
      models: [{ model: "a/slow-thinks", effort: "low" }, "b/other"],
    });
    const { harness } = recording(listing(["fast", "slow-thinks"]));
    const nest = await withBuiltins(
      { a: harness, b: recording(listing(["other"])).harness },
      { agents: [thinker] },
    );
    try {
      const said = async (options: DispatchOptions) => {
        const settled = await (await nest.dispatch(thinker, options)).wait();
        return settled.status === "succeeded" ? settled.text : settled.status;
      };
      assert.strictEqual(await said({ message: "x" }), "slow-thinks low");
      assert.strictEqual(
        await said({ message: "x", options: { effort: "high" } }),
        "slow-thinks high",
      );
      // Passed over: the other of the list says nothing of an effort.
      assert.strictEqual(await said({ message: "x", options: { effort: "max" } }), "other max");
    } finally {
      await nest.close();
    }
  });

  it("refuses a harness Nest lacks, or a model the catalog knows its harness lacks", async () => {
    const { nest } = await make();
    try {
      const harness = await rejection(nest.dispatch({ message: "x", model: "nope/m" }));
      assert.match(harness, /nope/);
      assert.match(harness, /a, b, open/);
      const model = await rejection(nest.dispatch({ message: "x", model: "a/gpt" }));
      assert.match(model, /Its models: a\/fast, a\/slow-thinks/);
      const both = await rejection(
        nest.dispatch({ message: "x", model: "a/fast", models: ["b/other"] }),
      );
      assert.match(both, /Give model \(with its options\) or models/);
      // A harness whose catalog lists nothing takes any model, as given.
      assert.strictEqual(await text(nest, { message: "x", model: "open/anything" }), "anything -");
    } finally {
      await nest.close();
    }
  });
});

describe("the saved default model", () => {
  const pinned = defineAgent({ name: "pinned", instructions: "Pinned.", models: ["a/fast"] });
  const harnesses = () => ({
    a: recording(listing(["fast", "slow-thinks"])).harness,
    b: recording(listing(["other"])).harness,
  });
  const text = async (nest: Nest, options: DispatchOptions, agent = "default") => {
    const settled = await (await nest.dispatch(agent, options)).wait();
    return settled.status === "succeeded" ? settled.text : settled.status;
  };

  it("is what a dispatch that names none runs on, until it is cleared", async () => {
    const nest = await withBuiltins(harnesses(), { agents: [pinned] });
    try {
      assert.isUndefined(await nest.defaultModel.get());
      // Named loosely, it is kept by the catalog's id.
      const saved = await nest.defaultModel.set("a/slow", { effort: "high" });
      assert.deepStrictEqual(saved, { model: "a/slow-thinks", options: { effort: "high" } });
      assert.deepStrictEqual(await nest.defaultModel.get(), saved);
      assert.strictEqual(await text(nest, { message: "x" }), "slow-thinks high");
      // The dispatch's own words go before it, and so does an agent's model.
      assert.strictEqual(
        await text(nest, { message: "x", options: { effort: "low" } }),
        "slow-thinks low",
      );
      assert.strictEqual(await text(nest, { message: "x", model: "b/other" }), "other -");
      assert.strictEqual(await text(nest, { message: "x" }, "pinned"), "fast -");
      await nest.defaultModel.clear();
      assert.isUndefined(await nest.defaultModel.get());
      assert.strictEqual(await text(nest, { message: "x" }), "fast -");
    } finally {
      await nest.close();
    }
  });

  it("goes after the models Nest was given", async () => {
    const nest = await withBuiltins(harnesses(), { models: ["b/other"] });
    try {
      await nest.defaultModel.set("a/slow-thinks");
      assert.strictEqual(await text(nest, { message: "x" }), "other -");
    } finally {
      await nest.close();
    }
  });

  it("refuses what the catalog does not have, and keeps the one it had", async () => {
    const nest = await withBuiltins(harnesses());
    try {
      await nest.defaultModel.set("b/other");
      assert.match(await rejection(nest.defaultModel.set("nope/m")), /nope.*a, b/);
      assert.match(await rejection(nest.defaultModel.set("a/gpt")), /Its models: a\/fast/);
      assert.match(
        await rejection(nest.defaultModel.set("a/slow-thinks", { effort: "max" })),
        /low, high/,
      );
      assert.deepStrictEqual(await nest.defaultModel.get(), { model: "b/other" });
    } finally {
      await nest.close();
    }
  });

  it("is there the next time, in a SQLite store", async () => {
    const file = sqlite(join(mkdtempSync(join(tmpdir(), "nest-default-")), "nest.db"));
    const first = await createNest({ harnesses: harnesses(), storage: file });
    await first.defaultModel.set("b/other");
    await first.close();
    const second = await createNest({ harnesses: harnesses(), storage: file });
    try {
      assert.strictEqual(await text(second, { message: "x" }), "other -");
    } finally {
      await second.close();
    }
  });
});

describe("a dispatch that brings its own", () => {
  it("instructions, after the agent's, and tools", async () => {
    const seen: Array<{ instructions: string; tools: Array<string>; said: string }> = [];
    const harness = scripted(async (turn) => {
      const tools = (await turn.tools()).map((tool) => tool.name);
      const said = (await turn.callTool("shout", { word: "hey" })).text;
      seen.push({ instructions: turn.instructions, tools, said });
      return "done";
    });
    const shout = defineTool({
      name: "shout",
      description: "Says it louder.",
      input: z.object({ word: z.string() }),
      run: async ({ word }) => word.toUpperCase(),
    });
    const nest = await withBuiltins({ s: harness.harness }, { models: ["s"] });
    try {
      const run = await nest.dispatch({
        message: "x",
        instructions: "Answer in one word.",
        tools: [shout],
      });
      assert.strictEqual((await run.wait()).status, "succeeded");
      const [turn] = seen;
      assert.match(turn?.instructions ?? "", /Answer in one word\./);
      assert.include(turn?.tools ?? [], "shout");
      assert.strictEqual(turn?.said, "HEY");
    } finally {
      await nest.close();
    }
  });

  it("access, in place of the agent's", async () => {
    const s = recording();
    const nest = await withBuiltins({ s: s.harness }, { models: ["s"] });
    try {
      const choices: Array<AccessChoice> = ["read", { level: "workspace", shell: false }];
      for (const access of choices) {
        const run = await nest.dispatch({ message: "x", access });
        assert.strictEqual((await run.wait()).status, "succeeded");
      }
      const levels = s.asked.map(({ level, shell }) => `${level}${shell ? "" : " no shell"}`);
      assert.include(levels, "read");
      assert.include(levels, "workspace no shell");
    } finally {
      await nest.close();
    }
  });
});
