// `maxConcurrentRuns`: how many runs work at once, which one gets a place that frees up, and what
// holds none (a paused run, one that waits for its children).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as Agent from "@nest/core/Agent";
import { HarnessError } from "@nest/core/Harness";
import type * as Nest from "@nest/core/Nest";
import { Nest as NestService } from "@nest/core/Nest";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedTurn } from "../src/testing.ts";
import { faulty, echo, inTime, lastLine, until } from "./helpers.ts";

const reporter = Agent.make({ name: "reporter", instructions: "Report.", onInterrupted: "report" });
const lead = Agent.make({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { orchestration: { agents: ["echo", "lead"] } },
});

const isChildren = (prompt: string) => prompt.includes("The runs you waited for");

/** Runs a script, with how many turns were in progress at once, and the messages in order. */
const watched = (script: Script) => {
  const seen = { now: 0, most: 0, order: [] as Array<string> };
  const harness = scriptedEffect((turn) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        seen.now += 1;
        seen.most = Math.max(seen.most, seen.now);
        seen.order.push(isChildren(turn.prompt) ? "(children)" : lastLine(turn.prompt));
      }),
      () => script(turn),
      () =>
        Effect.sync(() => {
          seen.now -= 1;
        }),
    ),
  );
  return { harness: harness.harness, seen };
};

const open = (script: Script, options: Nest.Options = {}) => {
  const { harness, seen } = watched(script);
  return Effect.map(
    Layer.build(
      layer({
        agents: [echo, reporter, lead],
        harnesses: { s: harness },
        models: ["s"],
        maxPause: 60_000,
        ...options,
      }),
    ),
    (context) => ({ nest: Context.get(context, NestService), seen }),
  );
};

const ended = (run: Nest.Run) =>
  inTime(run.await, "5 seconds", `Run ${run.id} did not end in time.`);

const untilState = (run: Nest.Run, state: string) =>
  until(run.status, (now) => now.state === state);

/** Starts a thread of `agent` for each message, and arms a wait on them. */
const fanOut = (turn: ScriptedTurn, agent: string, messages: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const runs: Array<string> = [];
    for (const message of messages) {
      const started = yield* turn.callTool("start_thread", { agent, message });
      assert.isFalse(started.isError, started.text);
      runs.push((started.structured as { readonly run: string }).run);
    }
    const armed = yield* turn.callTool("wait_children", { runs });
    assert.isFalse(armed.isError, armed.text);
    return "Waiting.";
  });

describe("maxConcurrentRuns", () => {
  it.live("runs at most so many at once, the rest queued, in dispatch order", () =>
    Effect.gen(function* () {
      const { nest, seen } = yield* open(
        (turn) => Effect.as(Effect.sleep("30 millis"), lastLine(turn.prompt)),
        { maxConcurrentRuns: 2 },
      );
      const messages = ["1", "2", "3", "4", "5", "6"];
      const runs = yield* Effect.forEach(messages, (message) => nest.dispatch("echo", { message }));
      const last = runs.at(-1);
      assert.strictEqual(last && (yield* last.status).state, "queued");
      for (const run of runs) {
        yield* ended(run);
      }
      assert.strictEqual(seen.most, 2);
      assert.deepStrictEqual(seen.order, messages);
    }).pipe(Effect.scoped),
  );

  it.live("a queued run can be cancelled, and the next gets its place", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { nest, seen } = yield* open(
        (turn) => Effect.as(Deferred.await(gate), lastLine(turn.prompt)),
        { maxConcurrentRuns: 1 },
      );
      const first = yield* nest.dispatch("echo", { message: "1" });
      const second = yield* nest.dispatch("echo", { message: "2" });
      const third = yield* nest.dispatch("echo", { message: "3" });
      yield* second.cancel();
      yield* Deferred.succeed(gate, undefined);
      yield* ended(first);
      yield* ended(third);
      assert.deepStrictEqual(seen.order, ["1", "3"]);
    }).pipe(Effect.scoped),
  );

  it.live("a parent waiting for its children holds no place: a tree ends at a limit of 1", () =>
    Effect.gen(function* () {
      const { nest, seen } = yield* open(
        (turn) => {
          if (!turn.instructions.includes("ROLE:lead")) {
            return Effect.succeed(`did ${lastLine(turn.prompt)}`);
          }
          if (isChildren(turn.prompt)) {
            return Effect.succeed("all in");
          }
          return lastLine(turn.prompt) === "top"
            ? fanOut(turn, "lead", ["mid-1", "mid-2"])
            : fanOut(turn, "echo", ["leaf-1", "leaf-2"]);
        },
        { maxConcurrentRuns: 1 },
      );
      const run = yield* nest.dispatch("lead", { message: "top" });
      assert.strictEqual((yield* ended(run)).text, "all in");
      assert.strictEqual((yield* nest.runs.list({ rootRun: run.id })).length, 7);
      assert.strictEqual(seen.most, 1);
    }).pipe(Effect.scoped),
  );

  it.live("a run that goes on waits for a place, and gets it before the queued ones", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const gate = yield* Deferred.make<void>();
      let limited = true;
      const { nest, seen } = yield* open(
        (turn) =>
          Effect.suspend(() => {
            const message = lastLine(turn.prompt);
            if (message === "limited" && limited) {
              limited = false;
              return Effect.fail(
                new HarnessError({
                  kind: "usage_limit",
                  harness: "s",
                  reason: "failed",
                  resetsAt: (Date.now() + 1200) / 1000,
                }),
              );
            }
            return message === "long"
              ? Effect.as(Deferred.await(gate), "long")
              : Effect.succeed(message);
          }),
        { maxConcurrentRuns: 1, storage: faults.storage, models: ["s/a"] },
      );
      const paused = yield* nest.dispatch("echo", { message: "limited" });
      yield* untilState(paused, "paused");
      // Paused, it holds no place: another model's run takes it.
      const long = yield* nest.dispatch("echo", { message: "long", model: "s/b" });
      yield* untilState(long, "running");
      const queued = yield* nest.dispatch("echo", { message: "queued", model: "s/b" });
      const until = Date.parse((yield* paused.status).pausedUntil ?? "");
      yield* Effect.sleep(Math.max(0, until - Date.now()) + 100);
      // Its reset has passed: it waits for a place as it is, and the worker does not spin.
      const before = faults.transactions;
      yield* Effect.sleep("300 millis");
      assert.isBelow(faults.transactions - before, 20);
      assert.strictEqual((yield* paused.status).state, "paused");
      yield* Deferred.succeed(gate, undefined);
      yield* ended(long);
      yield* ended(paused);
      yield* ended(queued);
      assert.deepStrictEqual(seen.order, ["limited", "long", "limited", "queued"]);
      assert.strictEqual(seen.most, 1);
    }).pipe(Effect.scoped),
  );

  it.live("a worker recovers no more runs at once, and reports the others without a place", () =>
    Effect.gen(function* () {
      const untilActive = (seen: { readonly now: number }, count: number) =>
        Effect.sync(() => seen.now).pipe(
          Effect.repeat({ until: (now) => now >= count, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("5 seconds"),
        );
      const database = join(mkdtempSync(join(tmpdir(), "nest-limit-")), "nest.db");
      const ids = yield* Effect.gen(function* () {
        const { nest, seen } = yield* open(() => Effect.never, { storage: sqlite(database) });
        const runs = [
          yield* nest.dispatch("echo", { message: "1" }),
          yield* nest.dispatch("echo", { message: "2" }),
          yield* nest.dispatch("reporter", { message: "3" }),
        ];
        yield* untilActive(seen, 3);
        return runs.map(({ id }) => id);
      }).pipe(Effect.scoped);
      const gate = yield* Deferred.make<void>();
      const { nest, seen } = yield* open(() => Effect.as(Deferred.await(gate), "again"), {
        storage: sqlite(database),
        maxConcurrentRuns: 1,
      });
      const [one, two, three] = yield* Effect.forEach(ids, (id) =>
        Effect.map(nest.run(id), Option.getOrThrow),
      );
      if (one === undefined || two === undefined || three === undefined) {
        return assert.fail("the runs are gone");
      }
      yield* untilState(three, "interrupted");
      // Recovery can report the interruption before the forked turn enters its harness.
      yield* untilActive(seen, 1);
      assert.strictEqual(seen.most, 1);
      yield* Deferred.succeed(gate, undefined);
      yield* ended(one);
      yield* ended(two);
      assert.strictEqual(seen.most, 1);
    }).pipe(Effect.scoped),
  );

  it.live("no turn limit, and a cooldown without end, are taken as such", () =>
    Effect.gen(function* () {
      const prompts: Array<string> = [];
      const { nest } = yield* open(
        (turn) =>
          Effect.suspend(() => {
            prompts.push(turn.prompt);
            return turn.options.model === "a"
              ? Effect.fail(
                  new HarnessError({ kind: "usage_limit", harness: "s", reason: "failed" }),
                )
              : Effect.succeed("done");
          }),
        {
          turnTimeout: Number.POSITIVE_INFINITY,
          cooldownMillis: Number.POSITIVE_INFINITY,
          models: ["s/a", "s/b"],
        },
      );
      for (const turnTimeout of [undefined, 1e300]) {
        const run = yield* nest.dispatch("echo", {
          message: "go",
          ...(turnTimeout === undefined ? {} : { turnTimeout }),
        });
        yield* ended(run);
        assert.strictEqual((yield* run.status).model, "s/b");
      }
      assert.isAbove(prompts.length, 0);
      assert.notInclude(prompts.join("\n"), "for this message");
      // Both stores take any limit alike.
      const [run] = yield* nest.runs.list();
      const all = yield* nest.runs.events(run?.id ?? "");
      const eventsOf = (limit: number) =>
        Effect.map(nest.runs.events(run?.id ?? "", { limit }), (events) => events.length);
      assert.strictEqual(yield* eventsOf(Number.POSITIVE_INFINITY), all.length);
      assert.strictEqual(yield* eventsOf(1.5), 1);
      assert.strictEqual(yield* eventsOf(-1), 0);
    }).pipe(Effect.scoped),
  );

  it.live("a limit that is not a whole number of at least 1 is refused", () =>
    Effect.gen(function* () {
      for (const maxConcurrentRuns of [0, -1, 1.5, Number.NaN]) {
        const error = yield* Effect.flip(
          open(() => Effect.succeed("x"), { maxConcurrentRuns }).pipe(Effect.scoped),
        );
        assert.strictEqual(
          error._tag === "InvalidOptions" ? error.reason : error._tag,
          "bad_limit",
        );
      }
      // Lengths of time that would have the worker spin, or a model never cool.
      for (const options of [
        { lease: 0 },
        { lease: Number.NaN },
        { lease: Number.POSITIVE_INFINITY },
        { cooldownMillis: -1 },
        { cooldownMillis: Number.NaN },
      ]) {
        const error = yield* Effect.flip(
          open(() => Effect.succeed("x"), options).pipe(Effect.scoped),
        );
        assert.match(error.message, /^(lease|cooldownMillis) is a /);
      }
    }),
  );
});
