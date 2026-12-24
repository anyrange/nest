import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { HarnessError } from "@nest/core/Harness";
import { classifyFailure } from "@nest/core/Harness";
import * as Failover from "@nest/core/Failover";
import * as Models from "@nest/core/Models";
import * as Store from "@nest/core/Store";

const refs = (...names: Array<string>) => Effect.forEach(names, (name) => Models.parse(name));

const failing = (kind: HarnessError["kind"], said: string = kind) =>
  new HarnessError({ kind, harness: "test", reason: "failed", cause: new Error(said) });

class Other extends Schema.TaggedError<Other>()("Other", {}) {}

describe("models", () => {
  it.effect("parses harness/model refs", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* Models.parse("claude/sonnet"), {
        ref: "claude/sonnet",
        harness: "claude",
        model: "sonnet",
        effort: undefined,
      });
      assert.deepStrictEqual(yield* Models.parse("pi/openai-codex/gpt-5.5"), {
        ref: "pi/openai-codex/gpt-5.5",
        harness: "pi",
        model: "openai-codex/gpt-5.5",
        effort: undefined,
      });
      assert.deepStrictEqual(yield* Models.parse("codex"), {
        ref: "codex",
        harness: "codex",
        model: undefined,
        effort: undefined,
      });
      const error = yield* Effect.flip(Models.parse("/sonnet"));
      assert.strictEqual(error._tag, "InvalidModel");
    }),
  );

  it("classifies failures by their words", () => {
    assert.strictEqual(classifyFailure("You've hit your usage limit"), "usage_limit");
    assert.strictEqual(classifyFailure("429 Too Many Requests"), "usage_limit");
    assert.strictEqual(classifyFailure("Not logged in · Please run /login"), "auth");
    assert.strictEqual(classifyFailure("No API key found for anthropic"), "auth");
    assert.strictEqual(
      classifyFailure('OAuth refresh failed for anthropic: {"error": "invalid_grant"}'),
      "auth",
    );
    assert.strictEqual(classifyFailure("socket hang up"), "provider");
  });

  it.effect("fails over in order, and says how each model failed", () =>
    Effect.gen(function* () {
      const failover = yield* Models.Failover;
      const models = yield* refs("a/1", "b/2", "c/3");
      const tried: Array<string> = [];
      const switched: Array<string> = [];
      const answer = yield* failover.run(
        models,
        (model) => {
          tried.push(model.ref);
          return model.harness === "c" ? Effect.succeed(model.ref) : Effect.fail(failing("auth"));
        },
        (from, to) => switched.push(`${from}->${to}`),
      );
      assert.strictEqual(answer, "c/3");
      assert.deepStrictEqual(tried, ["a/1", "b/2", "c/3"]);
      assert.deepStrictEqual(switched, ["a/1->b/2", "b/2->c/3"]);

      const exhausted = yield* Effect.flip(
        failover.run(models, () => Effect.fail(failing("provider", "down"))),
      );
      assert.instanceOf(exhausted, Models.ModelsExhausted);
      assert.deepStrictEqual(
        exhausted.attempts.map((attempt) => attempt.kind),
        ["provider", "provider", "provider"],
      );
      // The message is built from each failure's fields; what the provider said is the cause.
      assert.match(exhausted.message, /a\/1: provider: test failed\./);
      assert.notMatch(exhausted.message, /down/);
      const first = exhausted.attempts[0]!.cause as HarnessError;
      assert.strictEqual((first.cause as Error).message, "down");
    }).pipe(Effect.provide(Failover.layer().pipe(Layer.provide(Store.layerMemory())))),
  );

  it.effect("a cancelled turn and other errors are not failed over", () =>
    Effect.gen(function* () {
      const failover = yield* Models.Failover;
      const models = yield* refs("a/1", "b/2");
      let tries = 0;
      const cancelled = yield* Effect.flip(
        failover.run(models, () => {
          tries++;
          return Effect.fail(failing("cancelled"));
        }),
      );
      assert.strictEqual((cancelled as HarnessError).kind, "cancelled");
      const other = yield* Effect.flip(
        failover.run(models, () => {
          tries++;
          return Effect.fail(new Other());
        }),
      );
      assert.instanceOf(other, Other);
      assert.strictEqual(tries, 2);
    }).pipe(Effect.provide(Failover.layer().pipe(Layer.provide(Store.layerMemory())))),
  );

  it.effect("skips a model that hit its usage limit until its cooldown passes", () =>
    Effect.gen(function* () {
      const failover = yield* Models.Failover;
      const models = yield* refs("a/1", "b/2");
      let limited = true;
      const tried: Array<string> = [];
      const attempt = (model: Models.ModelRef) => {
        tried.push(model.ref);
        return model.harness === "a" && limited
          ? Effect.fail(failing("usage_limit"))
          : Effect.succeed(model.ref);
      };

      assert.strictEqual(yield* failover.run(models, attempt), "b/2");
      assert.strictEqual(yield* failover.run(models, attempt), "b/2");
      assert.deepStrictEqual(tried, ["a/1", "b/2", "b/2"]);

      // With every model cooling, they are all tried again rather than none.
      const both = yield* Effect.flip(
        failover.run(models, () => Effect.fail(failing("usage_limit"))),
      );
      assert.deepStrictEqual(
        (both as Models.ModelsExhausted).attempts.map(({ model, kind }) => `${model}:${kind}`),
        ["a/1:cooling", "b/2:usage_limit"],
      );

      limited = false;
      tried.length = 0;
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* failover.run(models, attempt), "a/1");
      assert.deepStrictEqual(tried, ["a/1"]);
    }).pipe(Effect.provide(Failover.layer().pipe(Layer.provide(Store.layerMemory())))),
  );
  it.effect("keeps cooldowns in the store, where another process's failover sees them", () =>
    Effect.gen(function* () {
      const store = yield* Store.Store;
      const models = yield* refs("a/1", "b/2");
      // Two failovers over one store: two processes over one database.
      const build = Effect.map(Layer.build(Failover.layer()), Context.get(Models.Failover));
      const first = yield* build;
      const second = yield* build;
      yield* Effect.flip(first.run(models.slice(0, 1), () => Effect.fail(failing("usage_limit"))));
      assert.deepStrictEqual(
        (yield* store.cooldowns.list).map(({ model }) => model),
        ["a/1"],
      );
      const tried: Array<string> = [];
      const ran = yield* second.run(models, (model) => {
        tried.push(model.ref);
        return Effect.succeed(model.ref);
      });
      assert.strictEqual(ran, "b/2");
      assert.deepStrictEqual(tried, ["b/2"]);
    }).pipe(Effect.scoped, Effect.provide(Store.layerMemory())),
  );

  it.effect("a limit of the whole account passes over every model of its harness", () =>
    Effect.gen(function* () {
      const failover = yield* Models.Failover;
      const store = yield* Store.Store;
      const models = yield* refs("a/1", "a/2", "b/3");
      const limited = (window: string) =>
        new HarnessError({ kind: "usage_limit", harness: "test", reason: "failed", window });
      const tried: Array<string> = [];
      const switched: Array<string> = [];
      const attempt = (window: string) => (model: Models.ModelRef) => {
        tried.push(model.ref);
        return model.harness === "a" ? Effect.fail(limited(window)) : Effect.succeed(model.ref);
      };
      const note = (from: string, to: string) => switched.push(`${from}->${to}`);
      // Its second model shares the window that ran out: it is not asked in vain.
      assert.strictEqual(yield* failover.run(models, attempt("five_hour"), note), "b/3");
      assert.deepStrictEqual(tried, ["a/1", "b/3"]);
      assert.deepStrictEqual(switched, ["a/1->b/3"]);
      assert.deepStrictEqual(
        (yield* store.cooldowns.list).map(({ model, window }) => [model, window]),
        [["a/*", "five_hour"]],
      );
      assert.strictEqual(yield* failover.cooling(models.slice(0, 2)), 5 * 60_000);
      yield* store.transaction((tx) => tx.cooldowns.clear("a/*"));
      // A model's own week is that model's alone.
      tried.length = 0;
      assert.strictEqual(yield* failover.run(models, attempt("seven_day_opus")), "b/3");
      assert.deepStrictEqual(tried, ["a/1", "a/2", "b/3"]);
    }).pipe(Effect.provide(Failover.layer().pipe(Layer.provideMerge(Store.layerMemory())))),
  );

  it("cools a model until the reset its limit names, within bounds", () => {
    const now = Date.parse("2026-12-10T09:00:00Z");
    const fiveMinutes = 5 * 60_000;
    const inAnHour = now / 1000 + 3600;
    assert.strictEqual(Models.coolUntil(now, inAnHour, fiveMinutes), now + 3_600_000);
    // None, one in the past or a nonsense one: the fixed cooldown.
    assert.strictEqual(Models.coolUntil(now, undefined, fiveMinutes), now + fiveMinutes);
    assert.strictEqual(Models.coolUntil(now, now / 1000 - 60, fiveMinutes), now + fiveMinutes);
    assert.strictEqual(Models.coolUntil(now, Number.NaN, fiveMinutes), now + fiveMinutes);
    // One absurdly far off is capped.
    assert.strictEqual(
      Models.coolUntil(now, now / 1000 + 365 * 86_400, fiveMinutes),
      now + Models.MAX_COOLDOWN_MILLIS,
    );
  });

  it.effect("says when every model of a list is cooling, and until when", () =>
    Effect.gen(function* () {
      const failover = yield* Models.Failover;
      const models = yield* refs("a/1", "b/2");
      const limited = (resetsAt: number) =>
        new HarnessError({ kind: "usage_limit", harness: "test", reason: "failed", resetsAt });
      assert.strictEqual(yield* failover.cooling(models), undefined);
      // a resets in an hour, b in ten minutes (the test clock starts at 0).
      yield* Effect.flip(
        failover.run(models, (model) => Effect.fail(limited(model.harness === "a" ? 3600 : 600))),
      );
      assert.strictEqual(yield* failover.cooling(models), 600_000);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(yield* failover.cooling(models), undefined);
      assert.strictEqual(yield* failover.run(models, (model) => Effect.succeed(model.ref)), "b/2");
    }).pipe(Effect.provide(Failover.layer().pipe(Layer.provide(Store.layerMemory())))),
  );
});
