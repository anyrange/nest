// `timeout` and `wrapUp`: how long a run may work, and when its agent is told to finish.
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import * as Harness from "@nest/core/Harness";
import * as Job from "@nest/core/Job";
import type * as Nest from "@nest/core/Nest";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script } from "../src/testing.ts";
import { echo, inTime, lastLine, open, until } from "./helpers.ts";

const lead = Job.make({
  name: "lead",
  run: (job) =>
    job
      .delegate("work", echo, { message: "hold", timeout: "200 millis" })
      .pipe(Effect.catch((error) => Effect.succeed({ error: error.error }))),
});

/** A Nest whose sessions answer each steer with `answer`; `told` has what they got. */
const nestWith = (script: Script, answer: () => Harness.SteerAnswer = () => "accepted") => {
  const inner = scriptedEffect(script);
  const told: Array<string> = [];
  const harness = Harness.define(
    Effect.map(Harness.build(inner.harness), (built) => ({
      ...built,
      open: (options: Harness.SessionOptions) =>
        Effect.map(built.open(options), (session) => ({
          ...session,
          steer: ({ text }: Harness.Input) =>
            Effect.sync(() => {
              told.push(text);
              return answer();
            }),
        })),
    })),
  );
  return Effect.map(
    open(
      layer({
        presets: [echo],
        jobs: [lead],
        providers: { s: harness },
        model: { provider: "s", model: "default" },
      }),
    ),
    (nest) => ({ nest, told }),
  );
};

const untilState = (run: Nest.Run, state: string) =>
  until(run.status, (now) => now.state === state);

describe("a dispatch's timeout", () => {
  it.live("cancels a run past it, with a reason of its own", () =>
    Effect.gen(function* () {
      const { nest } = yield* nestWith(() => Effect.never);
      const run = yield* nest.dispatch("echo", { message: "hold", timeout: "200 millis" });
      const error = yield* Effect.flip(inTime(run.await));
      assert.include(error, { _tag: "RunCancelled", reason: "timeout" });
      assert.include(error.message, "took longer than its timeout");
      assert.deepInclude(yield* run.status, { state: "cancelled", timeout: 200 });
    }).pipe(Effect.scoped),
  );

  it.live("counts from the run's start, and is not the thread's next run's", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { nest } = yield* nestWith((turn) =>
        lastLine(turn.prompt) === "hold"
          ? Effect.as(Deferred.await(gate), "held")
          : Effect.succeed("done"),
      );
      const first = yield* nest.dispatch("echo", { message: "hold" });
      const second = yield* nest.dispatch({
        thread: first.thread,
        message: "go",
        timeout: "300 millis",
      });
      const third = yield* nest.dispatch({ thread: first.thread, message: "go on" });
      yield* Effect.sleep("400 millis");
      yield* Deferred.succeed(gate, undefined);
      assert.strictEqual((yield* inTime(second.await)).text, "done");
      assert.notProperty(yield* third.status, "timeout");
    }).pipe(Effect.scoped),
  );

  it.live("leaves out what the run was paused for a usage limit", () =>
    Effect.gen(function* () {
      let limited = true;
      const { nest } = yield* nestWith(() =>
        Effect.suspend(() => {
          if (!limited) {
            return Effect.as(Effect.sleep("200 millis"), "done");
          }
          limited = false;
          const resetsAt = (Date.now() + 1200) / 1000;
          return Effect.fail(
            new Harness.HarnessError({
              kind: "usage_limit",
              harness: "s",
              reason: "failed",
              resetsAt,
            }),
          );
        }),
      );
      const run = yield* nest.dispatch("echo", { message: "go", timeout: "900 millis" });
      yield* untilState(run, "paused");
      assert.strictEqual((yield* inTime(run.await)).text, "done");
    }).pipe(Effect.scoped),
  );

  it.live("tells a job that its run took too long", () =>
    Effect.gen(function* () {
      const { nest } = yield* nestWith(() => Effect.never);
      const { output } = yield* inTime((yield* nest.dispatch("lead", { message: "go" })).await);
      assert.include((output as { error: object }).error, {
        _tag: "RunCancelled",
        reason: "timeout",
      });
    }).pipe(Effect.scoped),
  );
});

describe("a dispatch's wrapUp", () => {
  const message = "Time is up. Hand in what you have.";

  it.live("tells the agent in its turn, once, and the run goes on", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { nest, told } = yield* nestWith(() => Effect.as(Deferred.await(gate), "partial"));
      const run = yield* nest.dispatch("echo", {
        message: "hold",
        timeout: "1 minute",
        wrapUp: { after: "100 millis", message },
      });
      yield* until(nest.steers.list({ run: run.id }), (steers) =>
        steers.some((each) => each.status === "accepted"),
      );
      yield* Effect.sleep("1200 millis");
      assert.lengthOf(told, 1);
      assert.include(told[0], message);
      yield* Deferred.succeed(gate, undefined);
      assert.strictEqual((yield* inTime(run.await)).text, "partial");
      assert.lengthOf(yield* nest.runs.list({ thread: run.thread }), 1);
    }).pipe(Effect.scoped),
  );

  it.live("tries a turn that did not take it again", () =>
    Effect.gen(function* () {
      const answers: Array<Harness.SteerAnswer> = ["declined"];
      const { nest, told } = yield* nestWith(
        () => Effect.never,
        () => answers.shift() ?? "accepted",
      );
      yield* nest.dispatch("echo", { message: "hold", wrapUp: { after: "50 millis", message } });
      yield* until(
        Effect.sync(() => told.length),
        (times) => times === 2,
      );
    }).pipe(Effect.scoped),
  );

  it.live("refuses a time that is not one, and a job's, which has no agent to tell", () =>
    Effect.gen(function* () {
      const { nest } = yield* nestWith(() => Effect.succeed("x"));
      for (const options of [
        { timeout: 0 },
        { timeout: Number.POSITIVE_INFINITY },
        { wrapUp: { after: -1, message } },
        { wrapUp: { after: 10, message: " " } },
        { timeout: 10, wrapUp: { after: 10, message } },
      ]) {
        const refused = yield* Effect.flip(nest.dispatch("echo", { message: "x", ...options }));
        assert.include(refused, { _tag: "InvalidDispatch", reason: "invalid_time" });
      }
      const refused = yield* Effect.flip(
        nest.dispatch("lead", { message: "x", wrapUp: { after: 10, message } }),
      );
      assert.include(refused, { _tag: "InvalidDispatch", reason: "is_a_job" });
    }).pipe(Effect.scoped),
  );
});
