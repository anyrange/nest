// The idle timeout: a turn whose harness says nothing for that long fails its attempt (`idle`),
// and the next model is tried; waiting for an approval or inside one of Nest's tools does not
// count, and 0 turns it off.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Agent from "@nest/core/Agent";
import * as Nest from "@nest/core/Nest";
import * as Tool from "@nest/core/Tool";
import { memory } from "@nest/core/storage/memory";
import { layer, scriptedEffect } from "../src/testing.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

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

const worker = Agent.make({ name: "worker", instructions: "Work.", tools: () => [slow] });
const asker = Agent.make({ name: "asker", instructions: "Ask.", permissions: "ask" });

const nestWith = (options: Partial<Nest.Options> = {}) => {
  const a = harnessNamed("a");
  const b = harnessNamed("b");
  return {
    a,
    b,
    layer: layer({
      agents: [worker, asker],
      harnesses: { a: a.harness, b: b.harness },
      models: ["a", "b"],
      storage: memory(),
      maxPause: 0,
      idleTimeout: "200 millis",
      ...options,
    }),
  };
};

describe("the idle timeout", () => {
  it.live("fails a quiet attempt as idle, and the next model answers", () => {
    const { layer: nest } = nestWith();
    return Effect.gen(function* () {
      const run = yield* Nest.dispatch(worker, { message: "quiet" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "b");
      assert.strictEqual(result.model, "b");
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
    const { layer: nest } = nestWith();
    return Effect.gen(function* () {
      const result = yield* Nest.run(worker, { message: "tool" });
      assert.strictEqual(result.text, "slowly");
      assert.strictEqual(result.model, "a");
    }).pipe(Effect.provide(nest));
  });

  it.live("does not count a wait for an approval", () => {
    const { layer: nest } = nestWith();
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
      assert.strictEqual(result.model, "a");
    }).pipe(Effect.provide(nest));
  });

  it.live("is off at 0, on Nest, on an agent or on a dispatch", () => {
    const { layer: nest } = nestWith({ idleTimeout: 0 });
    const patient = Agent.make({ name: "patient", instructions: "Wait.", idleTimeout: 0 });
    const { layer: strictNest } = nestWith({ agents: [patient, worker] });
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
