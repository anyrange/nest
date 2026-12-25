// The idle timeout: a turn whose harness says nothing for that long fails its attempt (`idle`),
// and the next model is tried; waiting for an approval or inside one of Nest's tools does not
// count, and 0 turns it off.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Preset from "@nest/core/Preset";
import * as Nest from "@nest/core/Nest";
import * as Tool from "@nest/core/Tool";
import { memory } from "@nest/core/storage/memory";
import { layer, scriptedEffect } from "../src/testing.ts";
import { lastLine } from "./plain.ts";

/** Goes quiet for 600 ms on `quiet`, else answers with its own name. */
const harnessNamed = (name: string) =>
  scriptedEffect((turn) =>
    lastLine(turn.prompt) === "quiet" && name === "a"
      ? Effect.as(Effect.sleep("600 millis"), "late")
      : lastLine(turn.prompt) === "tool"
        ? Effect.map(turn.callTool("slow", {}), (outcome) => outcome.text)
        : lastLine(turn.prompt) === "ask"
          ? Effect.map(turn.ask({ kind: "edit", title: "Edit it" }), (decision) =>
              decision === undefined ? "none" : decision.outcome,
            )
          : Effect.succeed(name),
  );

const slow = Tool.make("slow", {
  description: "Takes its time.",
  input: Schema.Struct({}),
  run: () => Effect.as(Effect.sleep("600 millis"), "slowly"),
});

const worker = Preset.make({ name: "worker", instructions: "Work.", tools: () => [slow] });
const asker = Preset.make({ name: "asker", instructions: "Ask.", permissions: "ask" });

const nestWith = (options: Partial<Nest.Options> = {}) =>
  layer({
    presets: [worker, asker],
    providers: { a: harnessNamed("a").harness, b: harnessNamed("b").harness },
    model: [
      { provider: "a", model: "default" },
      { provider: "b", model: "default" },
    ],
    storage: memory(),
    maxPause: 0,
    idleTimeout: "200 millis",
    ...options,
  });

describe("the idle timeout", () => {
  it.live("fails a quiet attempt as idle, and the next model answers", () => {
    const nest = nestWith();
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(worker, { message: "quiet" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "b");
      assert.deepStrictEqual(result.model, { provider: "b", model: "default" });
      const stored = yield* (yield* Nest.Nest).export({ run: run.id });
      const failed = stored.flatMap(({ event }) =>
        event.type === "attempt.failed" ? [event] : [],
      );
      assert.lengthOf(failed, 1);
      const error = failed[0]?.["error"] as { kind: string; message: string } | undefined;
      assert.strictEqual(error?.kind, "idle");
      assert.match(error?.message ?? "", /said nothing for 200ms/);
    }).pipe(Effect.provide(nest));
  });

  it.live("does not count a call of one of Nest's tools", () => {
    const nest = nestWith();
    return Effect.gen(function* () {
      const result = yield* Nest.run(worker, { message: "tool" });
      assert.strictEqual(result.text, "slowly");
      assert.deepStrictEqual(result.model, { provider: "a", model: "default" });
    }).pipe(Effect.provide(nest));
  });

  it.live("does not count a wait for an approval", () => {
    const nest = nestWith();
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(asker, { message: "ask" });
      const nestService = yield* Nest.Nest;
      for (;;) {
        const pending = yield* run.requests.pending;
        if (pending.length > 0) {
          yield* Effect.sleep("500 millis");
          yield* nestService.requests.answer(pending[0]?.id ?? "", { outcome: "allow_once" });
          break;
        }
        yield* Effect.sleep("20 millis");
      }
      const result = yield* run.await;
      assert.strictEqual(result.text, "allow_once");
      assert.deepStrictEqual(result.model, { provider: "a", model: "default" });
    }).pipe(Effect.provide(nest));
  });

  it.live("is off at 0, on Nest, on a preset or on a dispatch", () => {
    const nest = nestWith({ idleTimeout: 0 });
    const patient = Preset.make({ name: "patient", instructions: "Wait.", idleTimeout: 0 });
    const strictNest = nestWith({ presets: [patient, worker] });
    return Effect.gen(function* () {
      assert.strictEqual((yield* Nest.run(worker, { message: "quiet" })).text, "late");
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* Nest.run(patient, { message: "quiet" })).text, "late");
        assert.strictEqual(
          (yield* Nest.run(worker, { message: "quiet", idleTimeout: 0 })).text,
          "late",
        );
        assert.strictEqual((yield* Nest.run(worker, { message: "quiet" })).text, "b");
      }).pipe(Effect.provide(strictNest));
    }).pipe(Effect.provide(nest));
  });
});
