// Schedules: messages the store's worker dispatches at a time or every so long, made by the host,
// by a client process, or by an agent through the schedules toolkit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Agent from "@nest/core/Agent";
import * as Nest from "@nest/core/Nest";
import * as Schedules from "@nest/core/Schedules";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, ScriptedTurn } from "../src/testing.ts";
import { faulty } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const echo = Agent.make({ name: "echo", instructions: "ROLE:echo" });
const planner = Agent.make({
  name: "planner",
  instructions: "ROLE:planner",
  toolkits: { schedules: { maxSchedules: 1 } },
});

/**
 * `read` again after each event the store keeps, until `done`: a wait on Nest's feed, not a
 * timer. The feed replays the stored events first, so one that came before the wait counts.
 */
const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    nest.events({ live: false }).pipe(
      Stream.mapEffect(() => read),
      Stream.filter(done),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-schedules-")), "nest.db");

const outcomes: Array<Outcome> = [];

const script = (turn: ScriptedTurn) =>
  Effect.gen(function* () {
    if (turn.instructions.includes("ROLE:planner") && lastLine(turn.prompt) === "plan") {
      const at = new Date(Date.now() + 60_000).toISOString();
      outcomes.length = 0;
      outcomes.push(
        yield* turn.callTool("schedule_run", { message: "later", at }),
        yield* turn.callTool("schedule_run", { message: "again", everySeconds: 60 }),
        yield* turn.callTool("list_schedules", {}),
      );
      return "planned";
    }
    return `heard ${lastLine(turn.prompt)}`;
  });

const harness = scriptedEffect(script);

const nestLayer = (overrides: Partial<Nest.Options> = {}) =>
  layer({
    agents: [echo, planner],
    harnesses: { s: harness.harness },
    models: ["s"],
    maxPause: 0,
    ...overrides,
  });

describe("schedules", () => {
  it("an every schedule that missed several times fires once, at its next time after now", () => {
    assert.strictEqual(Schedules.nextAfter(0, 1000, 5500), 6000);
    assert.strictEqual(Schedules.nextAfter(1000, 1000, 1000), 2000);
    assert.strictEqual(Schedules.nextAfter(1000, 1000, 500), 2000);
  });

  it.live("a one-off fires once, as a run with origin schedule, and is disabled", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const schedule = yield* nest.schedules.create({
        agent: "echo",
        message: "tick",
        at: Date.now() + 100,
      });
      const [run] = yield* until(nest.runs.list({ agent: "echo" }), (runs) =>
        runs.some((each) => each.state === "succeeded"),
      );
      assert.deepInclude(run?.origin, { kind: "schedule", schedule: schedule.id });
      assert.deepStrictEqual(run?.input, { kind: "schedule", schedule: schedule.id, text: "tick" });
      assert.strictEqual(run?.text, "heard tick");
      const after = (yield* nest.schedules.list()).find((each) => each.id === schedule.id);
      assert.strictEqual(after?.enabled, false);
      assert.isUndefined(after?.nextRunAt);
    }).pipe(Effect.provide(nestLayer())),
  );

  it.live(
    "every: fires again on its thread; disable, enable and remove",
    () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const started = yield* nest.dispatch("echo", { message: "first" });
        yield* started.await;
        const first = started.thread;
        const schedule = yield* nest.schedules.create({
          agent: "echo",
          thread: first,
          message: "beat",
          every: "1 second",
        });
        yield* until(
          nest.runs.list({ thread: first }),
          (runs) =>
            runs.filter((run) => run.origin.kind === "schedule" && run.state === "succeeded")
              .length >= 2,
        );
        const disabled = yield* nest.schedules.disable(schedule.id);
        assert.isFalse(disabled.enabled);
        const enabled = yield* nest.schedules.enable(schedule.id);
        assert.isTrue(enabled.enabled);
        assert.isAbove(enabled.nextRunAt ?? 0, Date.now());
        yield* nest.schedules.remove(schedule.id);
        assert.deepStrictEqual(yield* nest.schedules.list(), []);
        const missing = yield* Effect.flip(nest.schedules.remove(schedule.id));
        assert.strictEqual(missing.message, `There is no schedule ${schedule.id}.`);
      }).pipe(Effect.provide(nestLayer())),
    10_000,
  );

  it.live(
    "every, missed several times while no worker ran: it fires once, then at its next time",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const faults = faulty(sqlite(database));
        const minute = 60_000;
        // Made by a client while no worker runs; its time comes and goes five times.
        const schedule = yield* Effect.gen(function* () {
          const client = yield* Nest.Nest;
          const made = yield* client.schedules.create({
            agent: "echo",
            message: "beat",
            every: "1 minute",
          });
          yield* faults.store!.transaction((tx) =>
            tx.schedules.put({ ...made, nextRunAt: Date.now() - 5.5 * minute }),
          );
          return made;
        }).pipe(Effect.provide(nestLayer({ storage: faults.storage, role: "client" })));
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          yield* until(nest.runs.list({ agent: "echo" }), (runs) =>
            runs.some((each) => each.state === "succeeded"),
          );
          const [after] = yield* nest.schedules.list();
          const next = after?.nextRunAt ?? 0;
          assert.isAbove(next, Date.now());
          assert.isAtMost(next, Date.now() + minute);
          // Once, not once for each time it missed.
          const fired = (yield* nest.runs.list({ agent: "echo" })).filter(
            (run) => run.origin.kind === "schedule" && run.origin.schedule === schedule.id,
          );
          assert.strictEqual(fired.length, 1);
        }).pipe(Effect.provide(nestLayer({ storage: sqlite(database), role: "worker" })));
      }),
  );

  it.live("a thread archived disables its schedules, and a schedule refuses such a thread", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "first" });
      yield* run.await;
      const schedule = yield* nest.schedules.create({
        agent: "echo",
        thread: run.thread,
        message: "later",
        at: Date.now() + 60_000,
      });
      yield* nest.threads.archive(run.thread);
      const [after] = yield* nest.schedules.list();
      assert.strictEqual(after?.id, schedule.id);
      assert.isFalse(after?.enabled);
      const refused = yield* Effect.flip(
        nest.schedules.create({ agent: "echo", thread: run.thread, message: "x", every: 5000 }),
      );
      assert.match(refused.message, /is archived/);
      const invalid = yield* Effect.flip(
        nest.schedules.create({ agent: "echo", message: "x", every: 10 }),
      );
      assert.match(invalid.message, /at least a second/);
    }).pipe(Effect.provide(nestLayer())),
  );

  it.live(
    "a client process creates a schedule; the worker fires it",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        yield* Effect.gen(function* () {
          const worker = yield* Nest.Nest;
          const id = yield* Effect.gen(function* () {
            const client = yield* Nest.Nest;
            assert.strictEqual(yield* client.role, "client");
            return (yield* client.schedules.create({
              agent: "echo",
              message: "from a client",
              at: Date.now() + 100,
            })).id;
          }).pipe(Effect.provide(nestLayer({ storage: sqlite(database), role: "client" })));
          const runs = yield* until(worker.runs.list({ agent: "echo" }), (found) =>
            found.some((run) => run.state === "succeeded"),
          );
          assert.deepInclude(runs[0]?.origin, { kind: "schedule", schedule: id });
          assert.strictEqual(runs[0]?.text, "heard from a client");
        }).pipe(Effect.provide(nestLayer({ storage: sqlite(database), role: "worker" })));
      }),
    10_000,
  );

  it.live("the schedules toolkit: an agent schedules on its own thread, within maxSchedules", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("planner", { message: "plan" });
      yield* run.await;
      const [made, refused, listed] = outcomes;
      assert.isFalse(made?.isError);
      assert.deepInclude(made?.structured, {
        thread: run.thread,
        agent: "planner",
        message: "later",
      });
      assert.isTrue(refused?.isError);
      assert.strictEqual(
        refused?.text,
        "Refused: your threads have 1 schedules, the limit (maxSchedules 1). Cancel one first.",
      );
      assert.strictEqual(
        (listed?.structured as { schedules: Array<unknown> } | undefined)?.schedules.length,
        1,
      );
      const [schedule] = yield* nest.schedules.list();
      assert.deepStrictEqual(schedule?.ownerRun, run.id);
      assert.deepInclude(schedule?.createdBy, { kind: "agent", id: run.id });
      // A client sees the schedule tools, with the rest of the orchestration tools.
      const tools = nest.tools({ actor: { kind: "user", id: "me" } });
      const cancelled = yield* tools.call("cancel_schedule", { schedule: schedule?.id });
      assert.isFalse(cancelled.isError);
      assert.deepStrictEqual(yield* nest.schedules.list(), []);
    }).pipe(Effect.provide(nestLayer())),
  );
});
