// Schedules an agent makes: those that belong to its run, and, where the host opts in, those that
// stand on their own. What each may do, for whom, how many and how often, and who may change
// them: every refusal here is one a model would meet.
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Preset from "@nest/core/Preset";
import * as Nest from "@nest/core/Nest";
import type * as Store from "@nest/core/Store";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, ScriptedTurn } from "../src/testing.ts";
import { untilWithin } from "./helpers.ts";

const eventually = untilWithin("10 seconds");

const worker = Preset.make({
  name: "upstream-sync",
  instructions: "ROLE:sync",
  access: "workspace",
  toolkits: { delegation: true },
});
const outsider = Preset.make({ name: "outsider", instructions: "ROLE:outsider" });

/** A planner whose one turn does what a test says, with the schedules options it is given. */
const planner = (schedules: Preset.SchedulesOptions, more: { access?: "read" | "full" } = {}) =>
  Preset.make({
    name: "planner",
    instructions: "ROLE:planner",
    access: more.access ?? "workspace",
    toolkits: { schedules },
  });

type Act = (turn: ScriptedTurn) => Effect.Effect<unknown>;

const PROJECT = { scope: "project", presets: ["upstream-sync"] } as const;

/** Runs `act` in a planner's turn, then `then` outside it. */
const planning = <A, E>(
  options: {
    readonly schedules: Preset.SchedulesOptions;
    readonly access?: "read" | "full";
  },
  act: Act,
  then: (nest: Nest.Nest["Service"], run: Nest.Run) => Effect.Effect<A, E>,
  dispatch: Partial<Nest.DispatchOptions> = {},
) =>
  Effect.gen(function* () {
    const harness = scriptedEffect((turn) =>
      turn.instructions.includes("ROLE:planner")
        ? Effect.as(act(turn), "planned")
        : Effect.succeed(`done with ${turn.options.access.level}`),
    );
    return yield* Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("planner", { message: "plan", ...dispatch });
      yield* run.await;
      return yield* then(nest, run);
    }).pipe(
      Effect.provide(
        layer({
          presets: [
            planner(options.schedules, options.access === undefined ? {} : options),
            worker,
            outsider,
          ],
          providers: { s: harness.harness },
          model: { provider: "s", model: "default" },
          maxPause: 0,
        }),
      ),
    );
  });

const nightly = {
  name: "Nightly sync",
  preset: "upstream-sync",
  message: "sync",
  cron: "0 3 * * *",
  timezone: "Asia/Almaty",
};

/** The schedule a tool answered with. */
const scheduleOf = (outcome: Outcome | undefined): Store.Schedule => {
  if (outcome === undefined || outcome.isError) {
    return assert.fail(outcome?.text ?? "it was not called");
  }
  return outcome.structured as Store.Schedule;
};
const idOf = (outcome: Outcome | undefined) => scheduleOf(outcome).id;

describe("a schedule that belongs to the run that made it", () => {
  it.live("is no obstacle to removing its thread by force, with a run of it queued behind", () => {
    const harness = scriptedEffect((turn) =>
      Effect.andThen(
        turn.callTool("schedule_run", { message: "again", at: new Date().toISOString() }),
        Effect.never,
      ),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const { thread } = yield* nest.dispatch("planner", { message: "plan" });
      yield* eventually(nest.runs.list({ thread }), (runs) => runs.length === 2);
      yield* nest.threads.remove(thread, { force: true });
      const runs = yield* nest.runs.list({ thread });
      assert.deepStrictEqual(
        runs.map(({ state }) => state),
        ["cancelled", "cancelled"],
      );
    }).pipe(
      Effect.provide(
        layer({
          presets: [planner({})],
          providers: { s: harness.harness },
          model: { provider: "s", model: "default" },
        }),
      ),
    );
  });

  it.live("is all an agent makes by default: its own thread, as it is", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: {} },
      (turn) =>
        Effect.gen(function* () {
          for (const input of [
            nightly,
            { message: "x", everySeconds: 60, context: "fresh" },
            { message: "x", everySeconds: 60, model: { provider: "s", model: "large" } },
            { message: "x", everySeconds: 60, access: "full" },
            { message: "x", everySeconds: 60, workspace: "worktree" },
            { message: "x", cron: "* * * * * *" },
            { message: "x", everySeconds: 60, notify: { thread: "thr_other" } },
            { message: "x", cron: "0 9 * * 1-5", timezone: "UTC", overlap: "skip", notify: {} },
          ]) {
            seen.push(yield* turn.callTool("schedule_run", input));
          }
        }),
      (nest, run) =>
        Effect.gen(function* () {
          const [other, apart, model, access, workspace, often, told, kept] = seen;
          assert.match(other?.text ?? "", /may not schedule upstream-sync/);
          assert.match(
            apart?.text ?? "",
            /on threads of its own \(context fresh\) needs a `preset` you may schedule: none/,
          );
          assert.match(model?.text ?? "", /Refused: model/);
          assert.match(access?.text ?? "", /Refused: access/);
          assert.match(workspace?.text ?? "", /Refused: workspace/);
          assert.match(often?.text ?? "", /every 60 seconds at most often/);
          assert.match(told?.text ?? "", /outside what you started/);
          idOf(kept);
          const [schedule, ...rest] = yield* nest.schedules.list();
          assert.lengthOf(rest, 0);
          assert.deepInclude(schedule, {
            thread: run.thread,
            context: "current",
            ownerRun: run.id,
            overlap: "skip",
          });
          assert.deepInclude(schedule?.createdBy, { kind: "agent", id: run.id });
          assert.isUndefined(schedule?.madeBy);
          assert.strictEqual(schedule?.notify?.thread, run.thread);
        }),
    );
  });
});

describe("a schedule that stands on its own", () => {
  it.live("outlives a cancel of the run that made it, and runs at the root of its own tree", () => {
    let id = "";
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        if (!turn.instructions.includes("ROLE:planner")) {
          return "synced";
        }
        id = idOf(yield* turn.callTool("schedule_run", nightly));
        yield* turn.callTool("schedule_run", { message: "mine", everySeconds: 600 });
        return yield* Effect.never;
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("planner", { message: "plan" });
      yield* eventually(nest.schedules.list(), (all) => all.length === 2);
      yield* run.cancel();
      const [kept, bound] = yield* nest.schedules.list();
      assert.deepInclude(kept, { id, enabled: true });
      assert.deepStrictEqual(kept?.madeBy, { thread: run.thread, run: run.id });
      assert.isUndefined(kept?.ownerRun);
      // The other belongs to the run, and went with it.
      assert.isFalse(bound?.enabled);
      assert.strictEqual(bound?.stopped?.reason, "cancelled");
      yield* nest.schedules.trigger(id);
      const [execution] = yield* eventually(
        nest.schedules.history(id),
        ([first]) => first?.endedAt !== undefined,
      );
      assert.strictEqual(execution?.state, "succeeded", execution?.error);
      const fired = Option.getOrThrow(yield* nest.runs.read(execution?.runs[0] ?? ""));
      assert.deepInclude(fired, { rootRun: fired.id, depth: 0, preset: "upstream-sync" });
    }).pipe(
      Effect.provide(
        layer({
          presets: [planner(PROJECT), worker, outsider],
          providers: { s: harness.harness },
          model: { provider: "s", model: "default" },
          maxPause: 0,
        }),
      ),
    );
  });

  it.live("is for the presets the host named, as many and as often as it said", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: { ...PROJECT, maxSchedules: 1, minEverySeconds: 3600 } },
      (turn) =>
        Effect.gen(function* () {
          for (const input of [
            { ...nightly, preset: "outsider" },
            { ...nightly, preset: "planner" },
            { ...nightly, cron: "*/5 * * * *" },
            nightly,
            nightly,
          ]) {
            seen.push(yield* turn.callTool("schedule_run", input));
          }
        }),
      (nest) =>
        Effect.gen(function* () {
          const [unnamed, itself, often, made, many] = seen;
          assert.match(unnamed?.text ?? "", /may not schedule outsider.*upstream-sync/);
          assert.match(itself?.text ?? "", /may not schedule planner/);
          assert.match(often?.text ?? "", /3600 seconds at most often/);
          idOf(made);
          assert.match(many?.text ?? "", /maxSchedules 1/);
          assert.lengthOf(yield* nest.schedules.list(), 1);
        }),
    );
  });

  it.live("may do no more than the run that made it, nor than its own preset", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: PROJECT, access: "read" },
      (turn) =>
        Effect.gen(function* () {
          seen.push(
            yield* turn.callTool("schedule_run", nightly),
            yield* turn.callTool("schedule_run", { ...nightly, access: "full" }),
            yield* turn.callTool("schedule_run", { ...nightly, access: "none" }),
          );
        }),
      (nest) =>
        Effect.gen(function* () {
          assert.match(seen[1]?.text ?? "", /above that of upstream-sync/);
          const ranWith = Effect.fnUntraced(function* (id: string) {
            yield* nest.schedules.trigger(id);
            const [execution] = yield* eventually(
              nest.schedules.history(id),
              ([first]) => first?.endedAt !== undefined,
            );
            const run = Option.getOrThrow(yield* nest.runs.read(execution?.runs[0] ?? ""));
            assert.deepStrictEqual(run.ceiling?.toolkits, ["schedules"]);
            return run.text;
          });
          // The sync preset has `workspace`; the planner that scheduled it has `read`.
          assert.strictEqual(yield* ranWith(idOf(seen[0])), "done with read");
          assert.strictEqual(yield* ranWith(idOf(seen[2])), "done with none");
        }),
    );
  });

  const granted = {
    ...PROJECT,
    access: "workspace",
    toolkits: ["delegation"],
  } as const;

  it.live("may do what the host granted instead", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: granted, access: "read" },
      (turn) =>
        Effect.gen(function* () {
          seen.push(yield* turn.callTool("schedule_run", nightly));
        }),
      () =>
        Effect.sync(() => {
          assert.deepInclude(scheduleOf(seen[0]).ceiling, {
            level: "workspace",
            toolkits: ["delegation"],
          });
        }),
    );
  });

  it.live("but not where the run was given less than its preset has", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: granted, access: "full" },
      (turn) =>
        Effect.gen(function* () {
          seen.push(yield* turn.callTool("schedule_run", nightly));
        }),
      () =>
        Effect.sync(() => {
          assert.deepInclude(scheduleOf(seen[0]).ceiling, {
            level: "read",
            permissions: "ask",
            toolkits: ["schedules"],
          });
        }),
      { access: "read", permissions: "ask" },
    );
  });

  it.live("is the agent's to manage from any of its threads; a host's is not", () => {
    const seen = new Map<string, Outcome>();
    let mine = "";
    let hosts = "";
    let theirs = "";
    // The schedules of the host's are there, for the second turn to see.
    const ready = Deferred.makeUnsafe<void>();
    const act: Act = (turn) =>
      Effect.gen(function* () {
        const call = (name: string, input: Record<string, unknown>, as = name) =>
          Effect.map(turn.callTool(name, input), (outcome) => {
            seen.set(as, outcome);
            return outcome;
          });
        if (mine === "") {
          mine = idOf(yield* call("schedule_run", nightly));
          return;
        }
        yield* Deferred.await(ready);
        yield* call("list_schedules", {});
        yield* call("update_schedule", {
          schedule: mine,
          message: "sync all",
          model: { provider: "s", model: "large" },
          timezone: "UTC",
          name: null,
        });
        yield* call("update_schedule", { schedule: mine, cron: "* * * * * *" }, "often");
        yield* call("update_schedule", { schedule: mine, access: "full" }, "raised");
        yield* call("pause_schedule", { schedule: mine });
        yield* call("resume_schedule", { schedule: mine });
        yield* call("trigger_schedule", { schedule: mine });
        yield* call("trigger_schedule", { schedule: mine }, "again");
        yield* call("schedule_history", { schedule: mine });
        yield* call("trigger_schedule", { schedule: hosts }, "host's, triggered");
        yield* call("update_schedule", { schedule: hosts, message: "x" }, "host's, changed");
        yield* call("pause_schedule", { schedule: hosts }, "host's, paused");
        yield* call("cancel_schedule", { schedule: theirs }, "another's");
        yield* call("cancel_schedule", { schedule: mine });
      });
    return planning({ schedules: PROJECT }, act, (nest) =>
      Effect.gen(function* () {
        // Another thread of the planner's, with a schedule of the host's on it.
        theirs = (yield* nest.schedules.create({
          preset: "outsider",
          message: "x",
          every: "1 hour",
        })).id;
        const second = yield* nest.dispatch("planner", { key: "second", message: "plan" });
        hosts = (yield* nest.schedules.create({
          preset: "planner",
          thread: second.thread,
          message: "x",
          every: "1 hour",
        })).id;
        yield* Deferred.succeed(ready, undefined);
        yield* second.await;
        const text = (name: string) => seen.get(name)?.text ?? "";
        const listed = seen.get("list_schedules")?.structured as {
          schedules: ReadonlyArray<Store.Schedule>;
        };
        assert.sameMembers(
          listed.schedules.map(({ id }) => id),
          [mine, hosts],
        );
        const updated = seen.get("update_schedule");
        assert.isFalse(updated?.isError, updated?.text);
        assert.deepInclude(updated?.structured, {
          message: "sync all",
          model: { provider: "s", model: "large" },
          timezone: "UTC",
        });
        assert.isFalse("name" in scheduleOf(updated));
        assert.match(text("often"), /60 seconds at most often/);
        assert.match(text("raised"), /above that of upstream-sync/);
        for (const name of [
          "pause_schedule",
          "resume_schedule",
          "trigger_schedule",
          "schedule_history",
          "host's, paused",
          "cancel_schedule",
        ]) {
          assert.isFalse(seen.get(name)?.isError, `${name}: ${text(name)}`);
        }
        assert.match(text("again"), /less than 60 seconds ago/);
        assert.match(text("host's, triggered"), /not made by an agent/);
        assert.match(text("host's, changed"), /not made by an agent/);
        assert.match(text("another's"), /is not on your thread/);
        assert.sameMembers(
          (yield* nest.schedules.list()).map(({ id }) => id),
          [theirs, hosts],
        );
      }),
    );
  });

  it.live("stays paused where its host paused it", () => {
    const seen: Array<Outcome> = [];
    let id = "";
    return planning(
      { schedules: PROJECT },
      (turn) =>
        Effect.gen(function* () {
          if (id === "") {
            id = idOf(yield* turn.callTool("schedule_run", nightly));
            return;
          }
          seen.push(
            yield* turn.callTool("resume_schedule", { schedule: id }),
            yield* turn.callTool("trigger_schedule", { schedule: id }),
          );
        }),
      (nest) =>
        Effect.gen(function* () {
          yield* nest.schedules.pause(id);
          yield* (yield* nest.dispatch("planner", { message: "plan" })).await;
          assert.lengthOf(seen, 2);
          for (const outcome of seen) {
            assert.match(outcome.text, /paused by its host/);
          }
          assert.isTrue((yield* nest.schedules.resume(id)).enabled);
        }),
    );
  });

  it.live("is what its options must say: the presets named, and known", () => {
    const build = (schedules: Preset.SchedulesOptions) =>
      Effect.flip(
        Effect.scoped(
          Effect.provide(
            Effect.void,
            layer({
              presets: [planner(schedules), worker],
              providers: { s: scriptedEffect(() => Effect.succeed("ok")).harness },
            }),
          ),
        ),
      );
    return Effect.gen(function* () {
      assert.match(String(yield* build({ scope: "project" })), /names the presets/);
      assert.match(
        String(yield* build({ scope: "project", presets: ["nobody"] })),
        /nobody, which is not a preset/,
      );
      assert.match(String(yield* build({ presets: ["upstream-sync"] })), /scope: "project"/);
      assert.match(String(yield* build({ access: "full" })), /scope: "project"/);
    });
  });
});
