// Schedules an agent makes: those that belong to its run, and, where the host opts in, those that
// stand on their own. What each may do, for whom, how many and how often, and who may change
// them: every refusal here is one a model would meet.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Agent from "@nest/core/Agent";
import * as Nest from "@nest/core/Nest";
import type * as Store from "@nest/core/Store";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, ScriptedTurn } from "../src/testing.ts";
import { untilWithin } from "./helpers.ts";

const eventually = untilWithin("10 seconds");

const worker = Agent.make({
  name: "upstream-sync",
  instructions: "ROLE:sync",
  access: "workspace",
  toolkits: { orchestration: true },
});
const outsider = Agent.make({ name: "outsider", instructions: "ROLE:outsider" });

/** A planner whose one turn does what a test says, with the schedules options it is given. */
const planner = (schedules: Agent.SchedulesOptions, more: { access?: "read" | "full" } = {}) =>
  Agent.make({
    name: "planner",
    instructions: "ROLE:planner",
    access: more.access ?? "workspace",
    toolkits: { schedules },
  });

type Act = (turn: ScriptedTurn) => Effect.Effect<unknown>;

const PROJECT = { scope: "project", agents: ["upstream-sync"] } as const;

/** Runs `act` in a planner's turn, then `then` outside it. */
const planning = <A, E>(
  options: {
    readonly schedules: Agent.SchedulesOptions;
    readonly access?: "read" | "full";
    readonly agents?: ReadonlyArray<Agent.Any>;
  },
  act: Act,
  then: (nest: Nest.Nest["Service"], run: Nest.Run) => Effect.Effect<A, E>,
  dispatch: Partial<Nest.DispatchOptions> = {},
) =>
  Effect.gen(function* () {
    const harness = scriptedEffect((turn) =>
      turn.instructions.includes("ROLE:planner")
        ? Effect.as(act(turn), "planned")
        : Effect.succeed("done"),
    );
    return yield* Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("planner", { message: "plan", ...dispatch });
      yield* run.await;
      return yield* then(nest, run);
    }).pipe(
      Effect.provide(
        layer({
          agents: [
            planner(options.schedules, options.access === undefined ? {} : options),
            worker,
            outsider,
            ...(options.agents ?? []),
          ],
          harnesses: { s: harness.harness },
          models: ["s"],
          maxPause: 0,
        }),
      ),
    );
  });

const nightly = {
  name: "Nightly sync",
  agent: "upstream-sync",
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
        layer({ agents: [planner({})], harnesses: { s: harness.harness }, models: ["s"] }),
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
            { message: "x", everySeconds: 60, model: "s/large" },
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
          assert.match(apart?.text ?? "", /only your own thread/);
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
      assert.deepStrictEqual(kept?.madeBy, { agent: "planner", run: run.id });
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
      assert.deepInclude(fired, { rootRun: fired.id, depth: 0, agent: "upstream-sync" });
    }).pipe(
      Effect.provide(
        layer({
          agents: [planner(PROJECT), worker, outsider],
          harnesses: { s: harness.harness },
          models: ["s"],
          maxPause: 0,
        }),
      ),
    );
  });

  it.live("is for the agents the host named, as many and as often as it said", () => {
    const seen: Array<Outcome> = [];
    return planning(
      { schedules: { ...PROJECT, maxSchedules: 1, minEverySeconds: 3600 } },
      (turn) =>
        Effect.gen(function* () {
          for (const input of [
            { ...nightly, agent: "outsider" },
            { ...nightly, agent: "planner" },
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

  it.live("may do no more than the run that made it, nor than its own agent", () => {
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
          assert.match(seen[1]?.text ?? "", /above upstream-sync's own/);
          const levelOf = Effect.fnUntraced(function* (id: string) {
            yield* nest.schedules.trigger(id);
            const [execution] = yield* eventually(
              nest.schedules.history(id),
              ([first]) => first?.endedAt !== undefined,
            );
            const run = Option.getOrThrow(yield* nest.runs.read(execution?.runs[0] ?? ""));
            assert.deepStrictEqual(run.ceiling?.toolkits, ["schedules"]);
            return run.access?.level;
          });
          // The sync agent has `workspace`; the planner that scheduled it has `read`.
          assert.strictEqual(yield* levelOf(idOf(seen[0])), "read");
          assert.strictEqual(yield* levelOf(idOf(seen[2])), "none");
        }),
    );
  });

  const granted = {
    ...PROJECT,
    access: "workspace",
    toolkits: ["orchestration"],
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
            toolkits: ["orchestration"],
          });
        }),
    );
  });

  it.live("but not where the run was given less than its agent has", () => {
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
    const act: Act = (turn) =>
      Effect.gen(function* () {
        const call = (name: string, input: Record<string, string | null>, as = name) =>
          Effect.map(turn.callTool(name, input), (outcome) => {
            seen.set(as, outcome);
            return outcome;
          });
        if (mine === "") {
          mine = idOf(yield* call("schedule_run", nightly));
          return;
        }
        yield* call("list_schedules", {});
        yield* call("update_schedule", {
          schedule: mine,
          message: "sync all",
          model: "s/large",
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
        const key = "second";
        theirs = (yield* nest.schedules.create({
          agent: "outsider",
          message: "x",
          every: "1 hour",
        })).id;
        const opened = yield* nest.schedules.create({
          agent: "planner",
          key,
          message: "x",
          every: "1 hour",
        });
        const second = yield* nest.dispatch("planner", { key, message: "plan" });
        hosts = (yield* nest.schedules.create({
          agent: "planner",
          thread: second.thread,
          message: "x",
          every: "1 hour",
        })).id;
        yield* nest.schedules.remove(opened.id);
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
          model: "s/large",
          timezone: "UTC",
        });
        assert.isFalse("name" in scheduleOf(updated));
        assert.match(text("often"), /60 seconds at most often/);
        assert.match(text("raised"), /above upstream-sync's own/);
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

  it.live("is what its options must say: the agents named, and known", () => {
    const build = (schedules: Agent.SchedulesOptions) =>
      Effect.flip(
        Effect.scoped(
          Effect.provide(
            Effect.void,
            layer({
              agents: [planner(schedules), worker],
              harnesses: { s: scriptedEffect(() => Effect.succeed("ok")).harness },
            }),
          ),
        ),
      );
    return Effect.gen(function* () {
      assert.match(String(yield* build({ scope: "project" })), /names the agents/);
      assert.match(
        String(yield* build({ scope: "project", agents: ["nobody"] })),
        /nobody, which is not an agent/,
      );
      assert.match(String(yield* build({ agents: ["upstream-sync"] })), /scope: "project"/);
      assert.match(String(yield* build({ access: "full" })), /scope: "project"/);
    });
  });
});
