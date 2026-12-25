// What Nest does with nothing said: the built-in providers, a dispatch without a preset, the model it
// runs on when it names none, and one that brings its own instructions, access and tools.
// The plain API, as `nest` gives it; the built-ins are overridden by name, so that no test runs a
// real harness.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "vite-plus/test";
import { z } from "zod";

import { definePreset, defineTool } from "@nest/core";
import type { AccessChoice, CatalogEntry, DispatchOptions, Nest, NestOptions } from "@nest/core";
import type { Settings } from "@nest/core/Access";
import type { Discovery } from "@nest/core/Harness";
import { createNest } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";
import { off, text } from "./serving.ts";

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
    ...(id.endsWith("-thinks") ? { aliases: [id.replace("-thinks", "")] } : {}),
    options: id.endsWith("-thinks") ? [effort] : [],
  })),
  ...(defaultModel === undefined ? {} : { defaultModel }),
  source: "listing",
});

/** A scripted harness that says what it ran on, and keeps each turn it was given. */
const recording = (discovery?: Discovery) => {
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
        return { held: true, by: "tools" };
      },
    },
  );
  return { harness: harness.harness, turns, asked };
};

const missing: Discovery = { installed: false, auth: "unknown", models: [], source: "none" };

/** Nest with `nest`'s built-ins in place, but each replaced: none runs a real program. */
const withBuiltins = async (
  providers: NestOptions["providers"],
  options: Pick<NestOptions, "model" | "presets"> = {},
): Promise<Nest> =>
  createNest({
    providers: { ...off, ...providers },
    ...options,
  });

const pinned = definePreset({
  name: "pinned",
  instructions: "Pinned.",
  model: { provider: "a", model: "fast" },
});

const rejection = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("Nest with nothing said", () => {
  it("runs without a preset or instructions, on the first available provider's model", async () => {
    const gone = recording(missing);
    const on = recording(listing(["small", "big"], "big"));
    const nest = await withBuiltins({ gone: gone.harness, on: on.harness });
    try {
      assert.deepStrictEqual([...nest.presets], []);
      const run = await nest.dispatch({ message: "hi" });
      assert.isUndefined(run.preset);
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      assert.strictEqual(settled.status === "succeeded" ? settled.text : "", "big -");
      assert.strictEqual(gone.turns.length, 0);
      assert.strictEqual(on.turns[0]?.instructions, "");
    } finally {
      await nest.close();
    }
  });

  it("names the built-in providers by their names, and false turns one off", async () => {
    const claude = recording(listing(["haiku"]));
    const nest = await createNest({
      providers: { claude: claude.harness, codex: false, antigravity: false, pi: false },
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

  it("fails when no provider is there, saying why each is not", async () => {
    const nest = await withBuiltins({ gone: recording(missing).harness });
    try {
      const message = await rejection(nest.dispatch({ message: "hi" }));
      assert.match(message, /no provider is available/);
      assert.match(message, /gone .*not installed/);
    } finally {
      await nest.close();
    }
  });
});

describe("the model a dispatch runs on", () => {
  const make = (model?: NestOptions["model"]) =>
    withBuiltins(
      {
        a: recording(listing(["fast", "slow-thinks"])).harness,
        b: recording(listing(["other"])).harness,
        open: recording().harness,
      },
      { ...(model === undefined ? {} : { model }), presets: [pinned] },
    );

  it("takes the dispatch's, else the preset's, else Nest's", async () => {
    const nest = await make({ provider: "b", model: "other" });
    try {
      assert.strictEqual(await text(nest, { message: "x" }), "other -");
      assert.strictEqual(await text(nest, { message: "x" }, pinned), "fast -");
      assert.strictEqual(
        await text(nest, { message: "x", model: { provider: "a", model: "fast" } }),
        "fast -",
      );
      assert.strictEqual(
        await text(nest, {
          message: "x",
          model: [
            { provider: "b", model: "other" },
            { provider: "a", model: "fast" },
          ],
        }),
        "other -",
      );
    } finally {
      await nest.close();
    }
  });

  it("takes an effort, and refuses one the model does not have", async () => {
    const nest = await make();
    try {
      assert.strictEqual(
        await text(nest, {
          message: "x",
          model: { provider: "a", model: "slow-thinks", options: { effort: "high" } },
        }),
        "slow-thinks high",
      );
      // By another name its provider has for it.
      assert.strictEqual(
        await text(nest, { message: "x", model: { provider: "a", model: "slow" } }),
        "slow-thinks -",
      );
      const message = await rejection(
        nest.dispatch({
          message: "x",
          model: { provider: "a", model: "slow-thinks", options: { effort: "max" } },
        }),
      );
      assert.match(message, /effort/);
      assert.match(message, /low, high/);
    } finally {
      await nest.close();
    }
  });

  it("runs each model of a list with its own settings", async () => {
    const thinker = definePreset({
      name: "thinker",
      instructions: "Think.",
      model: [
        { provider: "a", model: "slow-thinks", options: { effort: "low" } },
        { provider: "b", model: "other" },
      ],
    });
    const { harness } = recording(listing(["fast", "slow-thinks"]));
    const nest = await withBuiltins(
      { a: harness, b: recording(listing(["other"])).harness },
      { presets: [thinker] },
    );
    try {
      const said = async (options: DispatchOptions) => {
        const settled = await (await nest.dispatch(thinker, options)).wait();
        return settled.status === "succeeded" ? settled.text : settled.status;
      };
      assert.strictEqual(await said({ message: "x" }), "slow-thinks low");
      const slow = { provider: "a", model: "slow-thinks" };
      // A dispatch's model takes nothing from the preset's.
      assert.strictEqual(await said({ message: "x", model: slow }), "slow-thinks -");
      // Every model a dispatch names is checked, not only the first that could run.
      const model = [
        { provider: "b", model: "other" },
        { ...slow, options: { effort: "max" } },
      ];
      assert.match(
        await rejection(nest.dispatch(thinker, { message: "x", model })),
        /slow-thinks: .*low, high/,
      );
    } finally {
      await nest.close();
    }
  });

  it("refuses a provider Nest lacks, or a model the catalog knows its provider lacks", async () => {
    const nest = await make();
    try {
      const provider = await rejection(
        nest.dispatch({ message: "x", model: { provider: "nope", model: "m" } }),
      );
      assert.match(provider, /nope/);
      assert.match(provider, /a, b, open/);
      const model = await rejection(
        nest.dispatch({ message: "x", model: { provider: "a", model: "gpt" } }),
      );
      assert.match(model, /Its models: fast, slow-thinks/);
      // A provider whose catalog lists nothing takes any model, as given.
      assert.strictEqual(
        await text(nest, { message: "x", model: { provider: "open", model: "anything" } }),
        "anything -",
      );
    } finally {
      await nest.close();
    }
  });
});

describe("the saved default model", () => {
  const providers = () => ({
    a: recording(listing(["fast", "slow-thinks"])).harness,
    b: recording(listing(["other"])).harness,
  });

  it("is what a dispatch that names none runs on, until it is cleared", async () => {
    const nest = await withBuiltins(providers(), { presets: [pinned] });
    try {
      assert.isUndefined(await nest.defaultModel.get());
      // Named by an alias, it is kept by the catalog's id.
      const options = { effort: "high" };
      const saved = await nest.defaultModel.set({ provider: "a", model: "slow", options });
      assert.deepStrictEqual(saved, { provider: "a", model: "slow-thinks", options });
      assert.deepStrictEqual(await nest.defaultModel.get(), saved);
      assert.strictEqual(await text(nest, { message: "x" }), "slow-thinks high");
      // A dispatch's own goes before it, and so does a preset's.
      assert.strictEqual(
        await text(nest, { message: "x", model: { provider: "b", model: "other" } }),
        "other -",
      );
      assert.strictEqual(await text(nest, { message: "x" }, "pinned"), "fast -");
      await nest.defaultModel.clear();
      assert.isUndefined(await nest.defaultModel.get());
      assert.strictEqual(await text(nest, { message: "x" }), "fast -");
    } finally {
      await nest.close();
    }
  });

  it("goes after the models Nest was given", async () => {
    const nest = await withBuiltins(providers(), { model: { provider: "b", model: "other" } });
    try {
      await nest.defaultModel.set({ provider: "a", model: "slow-thinks" });
      assert.strictEqual(await text(nest, { message: "x" }), "other -");
    } finally {
      await nest.close();
    }
  });

  it("refuses what the catalog does not have, and keeps the one it had", async () => {
    const nest = await withBuiltins(providers());
    try {
      const kept = await nest.defaultModel.set({ provider: "b", model: "other" });
      for (const [model, says] of [
        [{ provider: "nope", model: "m" }, /nope.*a, b/],
        [{ provider: "a", model: "gpt" }, /Its models: fast/],
        [{ provider: "a", model: "slow-thinks", options: { effort: "max" } }, /low, high/],
      ] as const) {
        assert.match(await rejection(nest.defaultModel.set(model)), says);
      }
      assert.deepStrictEqual(await nest.defaultModel.get(), kept);
    } finally {
      await nest.close();
    }
  });

  it("is there the next time, in a SQLite store", async () => {
    const file = sqlite(join(mkdtempSync(join(tmpdir(), "nest-default-")), "nest.db"));
    const first = await createNest({ providers: { ...off, ...providers() }, storage: file });
    await first.defaultModel.set({ provider: "b", model: "other" });
    await first.close();
    const second = await createNest({ providers: { ...off, ...providers() }, storage: file });
    try {
      assert.strictEqual(await text(second, { message: "x" }), "other -");
    } finally {
      await second.close();
    }
  });
});

describe("a dispatch that brings its own", () => {
  it("instructions and tools", async () => {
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
    const nest = await withBuiltins(
      { s: harness.harness },
      { model: { provider: "s", model: "default" } },
    );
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

  it("access, in place of the default", async () => {
    const s = recording();
    const nest = await withBuiltins(
      { s: s.harness },
      { model: { provider: "s", model: "default" } },
    );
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
