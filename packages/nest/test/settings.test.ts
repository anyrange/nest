// What a person sets and a settings page shows, in the plain API: lists of models saved by a name,
// the cooldowns after a usage limit, the plans' limits, what the runs used and what it cost, and the
// feed of what changed.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { assert, describe, it } from "vite-plus/test";

import { definePreset } from "@nest/core";
import type { SettingsChange } from "@nest/core";
import type { Discovery, PlanUsage } from "@nest/core/Harness";
import { createNest } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { HarnessFailure, scripted } from "../src/testing.ts";
import type { ScriptedOptions, Turn } from "../src/testing.ts";
import { errorOf, off, text } from "./serving.ts";

const effort = {
  id: "effort",
  label: "Effort",
  values: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
};
const listing = (...models: Array<string>): Discovery => ({
  installed: true,
  auth: "signed_in",
  models: models.map((id) => ({ id, label: id, options: [effort] })),
  source: "listing",
});
const said = async (turn: Turn) => `${turn.model ?? "?"} ${turn.effort ?? "-"}`;
const harness = (options: ScriptedOptions, script = said) => scripted(script, options).harness;

const rejection = async (promise: Promise<unknown>) => (await errorOf(promise))[2];

const plan = (fiveHour: number, resetsAt?: string): PlanUsage => ({
  available: true,
  checkedAt: new Date().toISOString(),
  plan: "max",
  windows: [
    { id: "five_hour", usedPercent: fiveHour, ...(resetsAt === undefined ? {} : { resetsAt }) },
    { id: "seven_day_opus", usedPercent: 10 },
  ],
});

describe("nest.models", () => {
  const providers = () => ({
    ...off,
    a: harness({ discovery: listing("fast", "slow") }),
    b: harness({ discovery: listing("other") }),
  });

  it("saves lists by a name, which a dispatch, a preset and Nest's options may give", async () => {
    const router = definePreset({
      name: "router",
      instructions: "Route.",
      model: { list: "router" },
    });
    const nest = await createNest({
      providers: providers(),
      presets: [router],
      model: { list: "house" },
    });
    try {
      assert.deepStrictEqual(await nest.models.list(), {});
      assert.isUndefined(await nest.models.get("router"));
      // No one has saved any of them: the first provider's own model.
      assert.strictEqual(await text(nest, { message: "x" }, "router"), "? -");
      await nest.models.set("default", [{ provider: "a", model: "fast" }]);
      assert.strictEqual(await text(nest, { message: "x" }, "router"), "fast -");
      await nest.models.set("house", [{ provider: "a", model: "slow" }]);
      assert.strictEqual(await text(nest, { message: "x" }, "router"), "slow -");
      const saved = await nest.models.set("router", [
        { provider: "b", model: "other", options: { effort: "low" } },
        { provider: "a", model: "fast" },
      ]);
      assert.deepStrictEqual(saved, [
        { provider: "b", model: "other", options: { effort: "low" } },
        { provider: "a", model: "fast" },
      ]);
      assert.deepStrictEqual(await nest.models.get("router"), saved);
      assert.strictEqual(await text(nest, { message: "x" }, "router"), "other low");
      assert.strictEqual(
        await text(nest, { message: "x", model: { list: "router" } }),
        "other low",
      );
      // A dispatch's model is in place of the list, its settings with it.
      const other = { provider: "b", model: "other" };
      assert.strictEqual(
        await text(
          nest,
          { message: "x", model: { ...other, options: { effort: "high" } } },
          "router",
        ),
        "other high",
      );
      assert.strictEqual(await text(nest, { message: "x", model: other }, "router"), "other -");
      await nest.models.remove("router");
      assert.strictEqual(await text(nest, { message: "x" }, "router"), "slow -");
      assert.deepStrictEqual(Object.keys(await nest.models.list()), ["default", "house"]);
    } finally {
      await nest.close();
    }
  });

  it("passes over a saved model that has gone, while another is left", async () => {
    const nest = await createNest({ providers: providers() });
    try {
      await nest.models.set("pair", [
        { provider: "b", model: "other" },
        { provider: "a", model: "fast" },
      ]);
      await nest.harnesses.remove("b");
      const pair = { message: "x", model: { list: "pair" } };
      assert.strictEqual(await text(nest, pair), "fast -");
      await nest.harnesses.remove("a");
      assert.match(await rejection(nest.dispatch(pair)), /provider "b"/);
    } finally {
      await nest.close();
    }
  });

  it("refuses a name, or a model, that is not one", async () => {
    const nest = await createNest({ providers: providers() });
    try {
      assert.match(
        await rejection(nest.models.set("a/fast", [{ provider: "a", model: "fast" }])),
        /not the name of a list/,
      );
      // By the id its provider has it by: a name is not guessed at.
      for (const model of ["gone", "FAST"]) {
        assert.match(
          await rejection(nest.models.set("x", [{ provider: "a", model }])),
          /Its models: fast, slow/,
        );
      }
      assert.match(await rejection(nest.models.set("x", [])), /no models/);
      assert.match(
        await rejection(nest.dispatch({ message: "x", model: { list: "a/fast" } })),
        /not the name of a list/,
      );
      assert.deepStrictEqual(await nest.models.list(), {});
    } finally {
      await nest.close();
    }
  });

  it("is the same list the default model is the first of", async () => {
    const nest = await createNest({ providers: providers() });
    try {
      const slow = { provider: "a", model: "slow", options: { effort: "high" } };
      const other = { provider: "b", model: "other", options: { effort: "low" } };
      await nest.defaultModel.set(slow);
      assert.deepStrictEqual(await nest.models.get("default"), [slow]);
      await nest.models.set("default", [other, { provider: "a", model: "fast" }]);
      assert.deepStrictEqual(await nest.defaultModel.get(), other);
      await nest.defaultModel.clear();
      assert.isUndefined(await nest.models.get("default"));
    } finally {
      await nest.close();
    }
  });
});

describe("nest.cooldowns", () => {
  it("rests the whole account at its limit, as the provider's plan says", async () => {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    const nest = await createNest({
      providers: {
        ...off,
        a: harness({ planUsage: plan(100, resetsAt) }, async () => {
          throw new HarnessFailure("usage_limit");
        }),
        b: harness({}),
      },
    });
    try {
      assert.strictEqual(
        await text(nest, {
          message: "x",
          model: [
            { provider: "a", model: "1" },
            { provider: "a", model: "2" },
            { provider: "b", model: "3" },
          ],
        }),
        "3 -",
      );
      const [cooldown, ...others] = await nest.cooldowns.list();
      assert.deepStrictEqual(others, []);
      assert.deepInclude(cooldown, { provider: "a", window: "five_hour" });
      assert.isUndefined(cooldown?.model);
      assert.strictEqual(
        Math.round(Date.parse(cooldown?.until ?? "") / 1000),
        Math.round(Date.parse(resetsAt) / 1000),
      );
      assert.strictEqual(await nest.cooldowns.clear({ provider: "b" }), 0);
      assert.strictEqual(await nest.cooldowns.clear({ provider: "a" }), 1);
      assert.deepStrictEqual(await nest.cooldowns.list(), []);
    } finally {
      await nest.close();
    }
  });

  it("has a paused run go on once what it waits for is cleared", async () => {
    let limited = true;
    const nest = await createNest({
      maxPause: 24 * 3_600_000,
      providers: {
        ...off,
        a: harness({}, async (turn) => {
          if (limited) {
            throw new HarnessFailure("usage_limit", "out", {
              resetsAt: new Date(Date.now() + 3_600_000),
            });
          }
          return said(turn);
        }),
      },
    });
    try {
      const run = await nest.dispatch({ message: "x", model: { provider: "a", model: "1" } });
      while ((await run.status()).state !== "paused") {
        await sleep(10);
      }
      limited = false;
      assert.strictEqual(await nest.cooldowns.clear({ provider: "a", model: "1" }), 1);
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
    } finally {
      await nest.close();
    }
  });

  it("waits as long as its dispatch says, or fails with when to go on", async () => {
    let resetsAt = new Date(Date.now() + 3_600_000);
    let limited = true;
    const nest = await createNest({
      maxPause: 60_000,
      providers: {
        ...off,
        a: harness({}, async (turn) => {
          if (limited) {
            throw new HarnessFailure("usage_limit", "out", { resetsAt });
          }
          return said(turn);
        }),
      },
    });
    try {
      const patient = await nest.dispatch({
        message: "x",
        model: { provider: "a", model: "1" },
        maxPause: 7_200_000,
      });
      while ((await patient.status()).state !== "paused") {
        await sleep(10);
      }
      assert.closeTo(
        Date.parse((await patient.status()).pausedUntil ?? ""),
        resetsAt.getTime(),
        1000,
      );
      await patient.cancel();
      assert.strictEqual((await patient.wait()).status, "cancelled");
      await nest.cooldowns.clear();

      resetsAt = new Date(Date.now() + 2000);
      const run = await nest.dispatch({
        message: "x",
        model: [
          { provider: "a", model: "1" },
          { provider: "a", model: "2" },
        ],
        maxPause: 0,
      });
      const failed = await run.wait();
      assert.strictEqual(failed.status, "failed");
      const attempts = failed.status === "failed" ? failed.attempts : [];
      assert.deepStrictEqual(
        attempts.map(({ kind }) => kind),
        ["usage_limit", "usage_limit"],
      );
      const [first, second] = attempts.map(({ until }) => until);
      assert.strictEqual(first, second);
      assert.closeTo(Date.parse(first ?? ""), resetsAt.getTime(), 1000);
      // As the store has it, for a process that did not run it.
      assert.deepStrictEqual(await (await nest.runs.handle(run.id))?.wait(), failed);

      limited = false;
      const later = await nest.schedules.create({
        name: "Go on",
        thread: run.thread,
        message: "Continue where you left off.",
        at: first ?? "",
      });
      let read = await nest.schedules.read(later.id);
      while (read?.lastOutcome === undefined) {
        await sleep(20);
        read = await nest.schedules.read(later.id);
      }
      assert.strictEqual(read.lastOutcome.state, "succeeded");
      assert.strictEqual((await nest.schedules.history(later.id)).length, 1);
    } finally {
      await nest.close();
    }
  });

  it("is over once the provider is signed in anew", async () => {
    let limited = true;
    const nest = await createNest({
      providers: {
        ...off,
        a: harness({ auth: {} }, async (turn) => {
          if (limited) {
            throw new HarnessFailure("usage_limit");
          }
          return said(turn);
        }),
      },
    });
    try {
      const run = await nest.dispatch({ message: "x", model: { provider: "a", model: "1" } });
      while ((await run.status()).state !== "paused") {
        await sleep(10);
      }
      assert.strictEqual((await nest.cooldowns.list()).length, 1);
      limited = false;
      await nest.auth.signOut("a");
      assert.deepStrictEqual(await nest.cooldowns.list(), []);
      assert.strictEqual((await run.wait()).status, "succeeded");
    } finally {
      await nest.close();
    }
  });
});

describe("nest.usage", () => {
  it("tells every plan at once, and reads one again only when asked, or later", async () => {
    let read = 0;
    const nest = await createNest({
      providers: {
        ...off,
        a: harness({ label: "A", planUsage: () => plan(++read) }),
        b: harness({ label: "B" }),
      },
    });
    try {
      const [first, second] = await Promise.all([nest.usage.limits(), nest.usage.limits()]);
      assert.deepStrictEqual(first, second);
      assert.deepStrictEqual(
        first.map(({ provider, label, usage }) => [provider, label, usage.available]),
        [
          ["a", "A", true],
          ["b", "B", false],
        ],
      );
      await nest.usage.limits();
      assert.strictEqual(read, 1);
      await nest.usage.limits({ refresh: true });
      assert.strictEqual(read, 2);
    } finally {
      await nest.close();
    }
  });

  it("sums what the runs used, a failed model's too, and prices it as told", async () => {
    const used = (tokens: number, cost?: number, fail = false) =>
      harness({}, async (turn) => {
        turn.emit({
          type: "usage",
          inputTokens: tokens,
          outputTokens: 10,
          cachedReadTokens: tokens / 2,
          totalTokens: tokens + 10,
          ...(cost === undefined ? {} : { cost: { amount: cost, currency: "USD" } }),
        });
        if (fail) {
          throw new HarnessFailure("provider");
        }
        return "ok";
      });
    const nest = await createNest({
      providers: { ...off, a: used(100, 0.5, true), b: used(200, 0.25), c: used(400) },
      presets: [definePreset({ name: "other", instructions: "x" })],
    });
    try {
      await text(nest, {
        message: "x",
        model: [
          { provider: "a", model: "1" },
          { provider: "b", model: "2" },
        ],
      });
      await text(nest, { message: "x", model: { provider: "b", model: "2" } }, "other");
      await text(nest, { message: "x", model: { provider: "c", model: "3" } });
      const byModel = await nest.usage.totals();
      assert.deepInclude(byModel.rows[0], { provider: "b", model: "2" });
      assert.deepStrictEqual(
        byModel.rows.map((row) => [row.key, row.runs, row.totalTokens, row.cost, row.partialCost]),
        [
          ["b/2", 2, 420, 0.5, false],
          ["c/3", 1, 410, undefined, true],
          ["a/1", 1, 110, 0.5, false],
        ],
      );
      assert.deepInclude(byModel.total, { runs: 3, totalTokens: 940, cost: 1, partialCost: true });
      const byPreset = await nest.usage.totals({ by: "preset", since: "1 hour" });
      assert.deepStrictEqual(
        byPreset.rows.map(({ key, runs }) => [key, runs]),
        [
          ["default", 2],
          ["other", 1],
        ],
      );
      const byDay = await nest.usage.totals({ by: "day", timeZone: "UTC" });
      assert.match(byDay.rows[0]?.key ?? "", /^\d{4}-\d\d-\d\d$/);
      assert.strictEqual((await nest.usage.totals({ since: "2100-01-01" })).total.runs, 0);
      assert.strictEqual((await nest.usage.totals({ until: "2020-01-01" })).total.runs, 0);

      // 200 fresh and 200 cached of 400 in, and 10 out: the total says the cached are among them.
      const c3 = { provider: "c", model: "3" };
      await nest.usage.setPrice(c3, { input: 10, output: 100, cachedRead: 1 });
      const priced = (await nest.usage.totals()).rows.find(({ key }) => key === "c/3");
      assert.closeTo(priced?.cost ?? 0, (200 * 10 + 200 * 1 + 10 * 100) / 1e6, 1e-9);
      assert.isFalse(priced?.partialCost);
      assert.deepStrictEqual(await nest.usage.prices(), [
        { ...c3, input: 10, output: 100, cachedRead: 1 },
      ]);
      await nest.usage.clearPrice(c3);
      assert.deepStrictEqual(await nest.usage.prices(), []);

      assert.match(await rejection(nest.usage.totals({ since: "whenever" })), /since/);
      assert.match(await rejection(nest.usage.totals({ timeZone: "Mars/Base" })), /time zone/);
      assert.match(
        await rejection(nest.usage.setPrice({ provider: "c", model: "" }, { input: 1, output: 1 })),
        /model/,
      );
      assert.match(await rejection(nest.usage.setPrice(c3, { input: -1, output: 1 })), /price/);
    } finally {
      await nest.close();
    }
  });
});

describe("nest.changes", () => {
  it("says what changed, by another process on the store too", async () => {
    const storage = sqlite(join(mkdtempSync(join(tmpdir(), "nest-changes-")), "nest.db"));
    const providers = { ...off, a: harness({ discovery: listing("fast") }) };
    const nest = await createNest({ providers, storage });
    const other = await createNest({ providers, storage, role: "client" });
    const stop = new AbortController();
    const seen: Array<SettingsChange["kind"]> = [];
    try {
      const watching = (async () => {
        for await (const { kind } of nest.changes({ signal: stop.signal })) {
          seen.push(kind);
        }
      })().catch(() => {});
      const until = async (kind: SettingsChange["kind"]) => {
        const end = Date.now() + 5000;
        while (!seen.includes(kind)) {
          assert.isBelow(Date.now(), end, `no change of ${kind}: ${seen.join()}`);
          await sleep(20);
        }
      };
      await sleep(100);
      const fast = { provider: "a", model: "fast" };
      await other.models.set("router", [fast]);
      await until("models");
      await other.models.setFavorites([fast]);
      await until("favorites");
      await nest.usage.setPrice(fast, { input: 1, output: 1 });
      await until("prices");
      await nest.usage.limits();
      await until("limits");
      await nest.catalog({ refresh: true });
      await until("catalog");
      stop.abort();
      await watching;
    } finally {
      stop.abort();
      await other.close();
      await nest.close();
    }
  });
});
