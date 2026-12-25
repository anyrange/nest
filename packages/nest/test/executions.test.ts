// What a schedule does with each of its times: the thread it runs on, what it is dispatched with,
// times that overlap or were missed, retries, the end of one that keeps failing, its timeout,
// who is told, and what a host may change. All of it through the store's worker, as it runs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Agent from "@nest/core/Agent";
import { ThreadError } from "@nest/core/Errors";
import * as Firing from "@nest/core/Firing";
import { HarnessError } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import type * as Schedules from "@nest/core/Schedules";
import type * as Store from "@nest/core/Store";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import { faulty, withEnv, lastLine, untilWithin } from "./helpers.ts";

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-executions-")), "nest.db");

const echo = Agent.make({ name: "echo", instructions: "ROLE:echo" });

/** Reads again until it is `done`, for ten seconds at most. */
const eventually = untilWithin("10 seconds");

/**
 * A harness whose turns do as their message's last line says: `hold` waits for `release`, `fail`
 * fails, `flaky` fails its first turns (`failures`), anything else is answered.
 */
const makeHarness = Effect.gen(function* () {
  const gate = yield* Deferred.make<void>();
  const state = { failures: 1, held: 0 };
  const failed = () => new HarnessError({ kind: "provider", harness: "s", reason: "failed" });
  const scripted = scriptedEffect((turn) =>
    Effect.gen(function* () {
      const said = lastLine(turn.prompt);
      if (said === "hold") {
        state.held += 1;
        yield* Deferred.await(gate);
      }
      if (said === "fail" || (said === "flaky" && state.failures-- > 0)) {
        return yield* failed();
      }
      return `heard ${said}`;
    }),
  );
  return { scripted, state, release: Deferred.succeed(gate, undefined) };
});

type Harnessed = Effect.Success<typeof makeHarness>;

const on = (harness: Harnessed, overrides: Partial<Nest.Options> = {}) =>
  layer({
    agents: [echo],
    harnesses: { s: harness.scripted.harness },
    models: ["s"],
    maxPause: 0,
    ...overrides,
  });

/** A Nest on a harness of its own, for one test. */
const withNest = <A, E>(
  body: (nest: Nest.Nest["Service"], harness: Harnessed) => Effect.Effect<A, E, Nest.Nest>,
  overrides: Partial<Nest.Options> = {},
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    return yield* Effect.gen(function* () {
      return yield* body(yield* Nest.Nest, harness);
    }).pipe(Effect.provide(on(harness, overrides)));
  });

const HOUR = "1 hour";
const states = (executions: ReadonlyArray<Store.ScheduleExecution>) =>
  executions.map(({ state, reason }) => (reason === undefined ? state : `${state}:${reason}`));

const ended = (nest: Nest.Nest["Service"], id: string, count: number) =>
  eventually(
    nest.schedules.history(id),
    (executions) => executions.filter(({ endedAt }) => endedAt !== undefined).length >= count,
  );

const readOf = (nest: Nest.Nest["Service"], id: string) =>
  Effect.map(nest.schedules.read(id), Option.getOrThrow);

describe("a schedule's threads", () => {
  it.live("fresh starts a thread each time, persistent keeps one, current goes on with one", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const own = yield* nest.dispatch("echo", { message: "hello" });
        yield* own.await;
        const threadsOf = (options: Partial<Schedules.CreateOptions>) =>
          Effect.gen(function* () {
            const made = yield* nest.schedules.create({
              agent: "echo",
              name: "Beat",
              message: "beat",
              every: HOUR,
              ...options,
            });
            for (const count of [1, 2]) {
              yield* nest.schedules.trigger(made.id);
              yield* ended(nest, made.id, count);
            }
            const runs = (yield* nest.runs.list({ agent: "echo" })).filter(
              ({ origin }) => origin.kind === "schedule" && origin.schedule === made.id,
            );
            return { made, threads: [...new Set(runs.map(({ thread }) => thread))] };
          });
        const apart = yield* threadsOf({});
        assert.strictEqual(apart.made.context, "fresh");
        assert.lengthOf(apart.threads, 2);
        const kept = yield* threadsOf({ context: "persistent" });
        assert.lengthOf(kept.threads, 1);
        assert.notInclude(kept.threads, own.thread);
        const current = yield* threadsOf({ thread: own.thread });
        assert.strictEqual(current.made.context, "current");
        assert.deepStrictEqual(current.threads, [own.thread]);
        // Its name is the title of the threads it starts, and leaves others' alone.
        const titles = (yield* nest.threads.list({})).map(({ id, title }) => [id, title]);
        assert.deepInclude(titles, [kept.threads[0], "Beat"]);
        assert.notDeepInclude(titles, [own.thread, "Beat"]);
      }),
    ),
  );
});

describe("what it is dispatched with", () => {
  it.live("a nightly job: its model, effort, instructions, worktree, access and timeout", () =>
    Effect.gen(function* () {
      yield* withEnv("NEST_HOME", mkdtempSync(join(tmpdir(), "nest-home-")));
      const cwd = mkdtempSync(join(tmpdir(), "nest-nightly-"));
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
      git("init", "-q");
      writeFileSync(join(cwd, "a.txt"), "a");
      git("add", ".");
      git("commit", "-qm", "a");
      yield* withNest(
        (nest) =>
          Effect.gen(function* () {
            const original = yield* nest.dispatch("echo", { message: "set it up" });
            yield* original.await;
            const made = yield* nest.schedules.create({
              name: "Nightly upstream sync",
              agent: "echo",
              message: "Follow the sync skill",
              cron: "0 3 * * *",
              timezone: "Asia/Almaty",
              context: "fresh",
              workspace: "worktree",
              model: "s/large",
              options: { effort: "high" },
              instructions: "Be brief.",
              access: { level: "workspace", network: false },
              permissions: "ask",
              overlap: "skip",
              misfire: "once",
              timeout: HOUR,
              notify: { thread: original.thread, on: "failure" },
            });
            assert.strictEqual(new Date(made.nextRunAt ?? 0).getUTCHours(), 22);
            assert.deepInclude(made, { timezone: "Asia/Almaty", timeout: 3_600_000 });
            const execution = yield* nest.schedules.trigger(made.id);
            assert.strictEqual(execution.state, "queued");
            const [done] = yield* ended(nest, made.id, 1);
            assert.strictEqual(done?.state, "succeeded", done?.error);
            const run = Option.getOrThrow(yield* nest.runs.read(done?.runs[0] ?? ""));
            assert.deepInclude(run, {
              model: "s/large",
              instructions: "Be brief.",
              permissions: "ask",
              workspace: "worktree",
              turnTimeout: 3_605_000,
            });
            assert.deepStrictEqual(run.access, { level: "workspace", network: false });
            assert.deepStrictEqual(run.models, [{ model: "s/large", effort: "high" }]);
            const thread = Option.getOrThrow(yield* nest.threads.read(run.thread)).thread;
            assert.notStrictEqual(thread.workspace?.path, undefined);
            assert.notStrictEqual(thread.workspace?.path, cwd);
            // It succeeded, and only a failure is told.
            assert.lengthOf(yield* nest.runs.list({ thread: original.thread }), 1);
          }),
        { cwd },
      );
    }),
  );

  it.live("refuses settings that do not go together, or name nothing", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const refused = (options: Partial<Schedules.CreateOptions>) =>
          Effect.map(
            Effect.flip(
              nest.schedules.create({ agent: "echo", message: "x", every: HOUR, ...options }),
            ),
            (error) => error.message,
          );
        const cases: ReadonlyArray<readonly [Partial<Schedules.CreateOptions>, RegExp]> = [
          [{ cron: "0 3 * * *" }, /one of them/],
          [{ timezone: "UTC" }, /goes with `cron`/],
          [{ every: undefined, cron: "nope" }, /not a cron expression/],
          [{ every: undefined, cron: "0 3 * * *", timezone: "Nope/Nope" }, /not a time zone/],
          [{ context: "current" }, /name it by `thread`/],
          [{ context: "fresh", key: "k" }, /for `context: persistent`/],
          [{ context: "persistent", thread: "thr_1" }, /for `context: current`/],
          [{ overlap: "skip", misfire: "catch-up" }, /use `queue`/],
          [{ maxExecutions: 0 }, /`maxExecutions`/],
          [{ suspendAfter: 1.5 }, /`suspendAfter`/],
          [{ retry: { max: 11 } }, /`retry.max`/],
          [{ timeout: 0 }, /`timeout`/],
          [{ until: Date.now() + 1000 }, /would not fire before its end/],
          [{ until: "soon" }, /`until`/],
          [{ every: undefined, at: Date.now() * 1e6 }, /`at`/],
          [{ every: 9e15 }, /never comes/],
          [{ model: "s", models: ["s"] }, /not both/],
          [{ workspace: "current", ref: "main" }, /no worktree/],
          [{ name: " " }, /its name/],
          [{ notify: { thread: "thr_nope" } }, /no thread thr_nope/],
        ];
        for (const [options, expected] of cases) {
          assert.match(yield* refused(options), expected);
        }
        assert.deepStrictEqual(yield* nest.schedules.list(), []);
      }),
    ),
  );

  it.live("refuses a fresh thread for an agent that makes its threads with data", () => {
    const typed = Agent.make({
      name: "typed",
      instructions: "ROLE:typed",
      data: Schema.Struct({ pr: Schema.Int }),
    });
    return withNest(
      (nest) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(
            nest.schedules.create({ agent: "typed", message: "x", every: HOUR }),
          );
          assert.match(refused.message, /creation data/);
        }),
      { agents: [echo, typed] },
    );
  });
});

describe("times that overlap", () => {
  it.live("skip records the time and runs nothing; queue runs it after; allow runs both", () =>
    withNest((nest, harness) =>
      Effect.gen(function* () {
        const make = (overlap: Store.Overlap) =>
          nest.schedules.create({ agent: "echo", message: "hold", every: HOUR, overlap });
        const ids = {
          skip: (yield* make("skip")).id,
          queue: (yield* make("queue")).id,
          allow: (yield* make("allow")).id,
        };
        for (const id of Object.values(ids)) {
          yield* nest.schedules.trigger(id);
        }
        yield* eventually(
          Effect.sync(() => harness.state.held),
          (held) => held === 3,
        );
        const second = yield* nest.schedules.trigger(ids.skip);
        assert.deepInclude(second, { state: "skipped", reason: "overlap" });
        yield* nest.schedules.trigger(ids.queue);
        yield* nest.schedules.trigger(ids.allow);
        yield* eventually(
          Effect.sync(() => harness.state.held),
          (held) => held === 4,
        );
        assert.deepStrictEqual(states(yield* nest.schedules.history(ids.queue)), [
          "queued",
          "running",
        ]);
        assert.deepStrictEqual(states(yield* nest.schedules.history(ids.allow)), [
          "running",
          "running",
        ]);
        yield* harness.release;
        assert.deepStrictEqual(states(yield* ended(nest, ids.queue, 2)), [
          "succeeded",
          "succeeded",
        ]);
        assert.deepStrictEqual(states(yield* ended(nest, ids.skip, 2)), [
          "skipped:overlap",
          "succeeded",
        ]);
      }),
    ),
  );

  it.live("a time that is due is held to it as one by hand is", () =>
    withNest((nest, harness) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "hold",
          every: "1 second",
          overlap: "skip",
        });
        const history = yield* eventually(
          nest.schedules.history(made.id),
          (executions) => executions.length >= 2,
        );
        assert.deepStrictEqual(states(history).slice(-2), ["skipped:overlap", "running"]);
        assert.strictEqual((yield* readOf(nest, made.id)).executions, 1);
        yield* nest.schedules.pause(made.id);
        yield* harness.release;
      }),
    ),
  );
});

describe("times missed while no worker ran", () => {
  const minute = 60_000;

  /** The executions of a schedule whose last `late` minutes passed with no worker. */
  const missed = (misfire: Store.Misfire | undefined, late: number) =>
    Effect.gen(function* () {
      const database = fresh();
      const harness = yield* makeHarness;
      const faults = faulty(sqlite(database));
      const id = yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        const made = yield* client.schedules.create({
          agent: "echo",
          message: "beat",
          every: "2 minutes",
          ...(misfire === undefined ? {} : { misfire }),
        });
        yield* faults.store!.transaction((tx) =>
          tx.schedules.put({ ...made, nextRunAt: Date.now() - late * minute }),
        );
        return made.id;
      }).pipe(Effect.provide(on(harness, { storage: faults.storage, role: "client" })));
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* eventually(readOf(nest, id), (each) => (each.nextRunAt ?? 0) > Date.now());
        return states(
          yield* eventually(nest.schedules.history(id), (all) =>
            all.every(({ endedAt }) => endedAt !== undefined),
          ),
        );
      }).pipe(Effect.provide(on(harness, { storage: sqlite(database), role: "worker" })));
    });

  it.live("once runs one for all, catch-up one for each, skip none", () =>
    Effect.gen(function* () {
      // "once" is what a schedule that names none does.
      assert.deepStrictEqual(yield* missed(undefined, 7.5), ["succeeded"]);
      assert.deepStrictEqual(yield* missed("catch-up", 5.5), [
        "succeeded",
        "succeeded",
        "succeeded",
      ]);
      assert.deepStrictEqual(yield* missed("skip", 7.5), ["skipped:missed"]);
      // One that has only just come is no miss.
      assert.deepStrictEqual(yield* missed("skip", 0.1), ["succeeded"]);
    }),
  );
});

describe("executions that fail", () => {
  it.live("are tried again as `retry` says, as one execution of several runs", () =>
    withNest((nest, harness) =>
      Effect.gen(function* () {
        harness.state.failures = 2;
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "flaky",
          at: Date.now(),
          retry: { max: 2, delay: 20 },
        });
        const [execution] = yield* ended(nest, made.id, 1);
        assert.strictEqual(execution?.state, "succeeded");
        assert.lengthOf(execution?.runs ?? [], 3);
        assert.isUndefined(execution?.error);
        const after = yield* readOf(nest, made.id);
        // It had fired its one time: that does not take its retries away.
        assert.strictEqual(after.stopped?.reason, "completed");
        assert.strictEqual(after.consecutiveFailures, 0);
        assert.strictEqual(after.lastOutcome?.state, "succeeded");
        assert.strictEqual(after.lastRun, execution?.runs[2]);
      }),
    ),
  );

  it.live("suspend it after so many in a row, once each is told; resumed, it starts anew", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const told = yield* nest.dispatch("echo", { message: "hello" });
        yield* told.await;
        const made = yield* nest.schedules.create({
          name: "Doomed",
          agent: "echo",
          message: "fail",
          every: HOUR,
          retry: { max: 1, delay: 0 },
          suspendAfter: 2,
          notify: { thread: told.thread, on: "failure" },
        });
        yield* nest.schedules.trigger(made.id);
        yield* ended(nest, made.id, 1);
        assert.isTrue((yield* readOf(nest, made.id)).enabled);
        yield* nest.schedules.trigger(made.id);
        const executions = yield* ended(nest, made.id, 2);
        // A run that fails and is tried again is one failure, not two.
        assert.deepStrictEqual(
          executions.map(({ runs }) => runs.length),
          [2, 2],
        );
        const suspended = yield* readOf(nest, made.id);
        assert.isFalse(suspended.enabled);
        assert.strictEqual(suspended.stopped?.reason, "failures");
        assert.strictEqual(suspended.consecutiveFailures, 2);
        assert.isUndefined(suspended.nextRunAt);
        const runs = yield* eventually(
          nest.runs.list({ thread: told.thread }),
          (all) => all.length === 3 && all.every(({ state }) => state === "succeeded"),
        );
        const texts = runs.flatMap(({ input }) =>
          input.kind === "system" && input.reason === "schedule" ? [input.text] : [],
        );
        assert.lengthOf(texts, 2);
        assert.isTrue(
          texts.every((each) => /Schedule "Doomed" .* failed, after 2 runs/.test(each)),
        );
        assert.isTrue(texts.some((each) => /It is suspended/.test(each)));
        const resumed = yield* nest.schedules.resume(made.id);
        assert.isTrue(resumed.enabled);
        assert.isUndefined(resumed.stopped);
        assert.strictEqual(resumed.consecutiveFailures, 0);
      }),
    ),
  );

  it.live("stop one that can never be dispatched, its failure recorded", () =>
    Effect.gen(function* () {
      const database = fresh();
      const harness = yield* makeHarness;
      const id = yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        return (yield* nest.schedules.create({ agent: "echo", message: "x", at: Date.now() })).id;
      }).pipe(Effect.provide(on(harness, { storage: sqlite(database), role: "client" })));
      const other = Agent.make({ name: "other", instructions: "ROLE:other" });
      yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const [execution] = yield* ended(nest, id, 1);
        assert.deepInclude(execution, { state: "failed", reason: "dispatch" });
        const after = yield* readOf(nest, id);
        assert.strictEqual(after.stopped?.reason, "error");
        assert.match(after.stopped?.detail ?? "", /echo/);
        // A thread whose files are being put back takes it later.
        assert.isFalse(Firing.isPermanent(new ThreadError({ thread: "thr_1", reason: "busy" })));
      }).pipe(
        Effect.provide(on(harness, { storage: sqlite(database), role: "worker", agents: [other] })),
      );
    }),
  );

  it.live("a retry that waits is there for the next worker", () =>
    Effect.gen(function* () {
      const database = fresh();
      const harness = yield* makeHarness;
      const id = yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "flaky",
          at: Date.now(),
          retry: { max: 1, delay: "1 second" },
        });
        yield* eventually(nest.schedules.history(made.id), ([only]) => only?.state === "retrying");
        return made.id;
      }).pipe(Effect.provide(on(harness, { storage: sqlite(database), role: "worker" })));
      yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const [execution] = yield* ended(nest, id, 1);
        assert.strictEqual(execution?.state, "succeeded");
        assert.lengthOf(execution?.runs ?? [], 2);
      }).pipe(Effect.provide(on(harness, { storage: sqlite(database), role: "worker" })));
    }),
  );
});

describe("its ends", () => {
  it.live("maxExecutions completes it, and a later limit lets it go on", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "beat",
          every: "1 second",
          maxExecutions: 1,
        });
        // By hand does not count.
        yield* nest.schedules.trigger(made.id);
        const after = yield* eventually(readOf(nest, made.id), ({ enabled }) => !enabled);
        assert.strictEqual(after.stopped?.reason, "completed");
        assert.strictEqual(after.executions, 1);
        assert.lengthOf(yield* nest.schedules.history(made.id), 2);
        const refused = yield* Effect.flip(nest.schedules.resume(made.id));
        assert.match(refused.message, /its limit \(maxExecutions 1\)/);
        yield* nest.schedules.update(made.id, { maxExecutions: 5 });
        assert.isTrue((yield* nest.schedules.resume(made.id)).enabled);
      }),
    ),
  );

  it.live("until expires it", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "beat",
          every: "1 second",
          until: Date.now() + 1500,
        });
        const after = yield* eventually(readOf(nest, made.id), ({ enabled }) => !enabled);
        assert.strictEqual(after.stopped?.reason, "expired");
        assert.strictEqual(after.executions, 1);
      }),
    ),
  );

  // Good test. Caught: CI: a run past its timeout went on to its next model (0450018).
  it.live("a run past its timeout is stopped, failed, and told", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const told = yield* nest.dispatch("echo", { message: "hello" });
        yield* told.await;
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "hold",
          at: Date.now(),
          timeout: 150,
          notify: { thread: told.thread },
        });
        const [execution] = yield* ended(nest, made.id, 1);
        assert.deepInclude(execution, { state: "failed", reason: "timeout" });
        const run = Option.getOrThrow(yield* nest.runs.read(execution?.runs[0] ?? ""));
        assert.deepInclude(run, { state: "cancelled", cancelReason: "timeout" });
        const runs = yield* eventually(
          nest.runs.list({ thread: told.thread }),
          (all) => all.length === 2,
        );
        assert.isTrue(
          runs.some(
            ({ input }) => input.kind === "system" && /failed \(timeout\)/.test(input.text),
          ),
        );
      }),
    ),
  );

  it.live("a run someone cancels is neither a failure nor tried again", () =>
    withNest((nest, harness) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "hold",
          every: HOUR,
          retry: { max: 3, delay: 0 },
          suspendAfter: 1,
        });
        yield* nest.schedules.trigger(made.id);
        yield* eventually(
          Effect.sync(() => harness.state.held),
          (held) => held === 1,
        );
        const run = (yield* nest.schedules.history(made.id))[0]?.runs[0] ?? "";
        yield* Option.getOrThrow(yield* nest.run(run)).cancel();
        const [execution] = yield* ended(nest, made.id, 1);
        assert.strictEqual(execution?.state, "cancelled");
        assert.lengthOf(execution?.runs ?? [], 1);
        const after = yield* readOf(nest, made.id);
        assert.isTrue(after.enabled);
        assert.strictEqual(after.consecutiveFailures, 0);
      }),
    ),
  );
});

describe("changing one", () => {
  it.live("update replaces what is given, takes away what is null, and keeps the rest", () =>
    withNest((nest) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          name: "Nightly",
          message: "one",
          cron: "0 3 * * *",
          timezone: "Asia/Almaty",
          model: "s/large",
          timeout: HOUR,
        });
        const changed = yield* nest.schedules.update(made.id, {
          message: "two",
          timeout: null,
          cron: "0 4 * * *",
        });
        assert.deepInclude(changed, {
          id: made.id,
          name: "Nightly",
          message: "two",
          cron: "0 4 * * *",
          timezone: "Asia/Almaty",
          model: "s/large",
          createdAt: made.createdAt,
        });
        assert.isFalse("timeout" in changed);
        assert.strictEqual(new Date(changed.nextRunAt ?? 0).getUTCHours(), 23);
        const spaced = yield* nest.schedules.update(made.id, {
          every: HOUR,
          context: "persistent",
        });
        assert.isFalse("cron" in spaced || "timezone" in spaced);
        assert.strictEqual(spaced.threadKey, `schedule:${made.id}`);
        const moved = yield* Effect.flip(nest.schedules.update(made.id, { message: "" }));
        assert.match(moved.message, /message is empty/);
        assert.match(
          (yield* Effect.flip(nest.schedules.update(made.id, { every: null }))).message,
          /has a time/,
        );
        assert.match(
          (yield* Effect.flip(nest.schedules.update("sch_nope", { name: "x" }))).message,
          /There is no schedule/,
        );
        assert.deepStrictEqual(yield* readOf(nest, made.id), spaced);
        assert.lengthOf(yield* nest.schedules.list({ name: "Nightly" }), 1);
        assert.lengthOf(yield* nest.schedules.list({ name: "Other" }), 0);
      }),
    ),
  );

  it.live("pause ends what waits, by its times, and lets it be triggered by hand", () =>
    withNest((nest, harness) =>
      Effect.gen(function* () {
        const made = yield* nest.schedules.create({
          agent: "echo",
          message: "hold",
          every: "1 second",
          overlap: "queue",
        });
        yield* eventually(nest.schedules.history(made.id), (executions) => executions.length >= 2);
        const paused = yield* nest.schedules.pause(made.id);
        assert.isFalse(paused.enabled);
        assert.strictEqual(paused.stopped?.reason, "paused");
        assert.isUndefined(paused.nextRunAt);
        const history = states(yield* nest.schedules.history(made.id));
        assert.strictEqual(history.at(-1), "running");
        assert.isTrue(history.slice(0, -1).every((each) => each === "skipped:paused"));
        yield* nest.schedules.trigger(made.id);
        yield* harness.release;
        const after = yield* eventually(nest.schedules.history(made.id), (executions) =>
          executions.every(({ endedAt }) => endedAt !== undefined),
        );
        assert.deepInclude(after[0], { trigger: "manual", state: "succeeded" });
        assert.isFalse((yield* readOf(nest, made.id)).enabled);
        assert.lengthOf(yield* nest.schedules.history(made.id, { limit: 1 }), 1);
        yield* nest.schedules.remove(made.id);
        assert.isTrue(Option.isNone(yield* nest.schedules.read(made.id)));
        const gone = yield* Effect.flip(nest.schedules.history(made.id));
        assert.match(gone.message, /There is no schedule/);
      }),
    ),
  );

  it.live("a schedule an older Nest wrote fires, and can be changed", () =>
    Effect.gen(function* () {
      const database = fresh();
      const harness = yield* makeHarness;
      const faults = faulty(sqlite(database));
      yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        yield* faults.store!.transaction((tx) =>
          tx.schedules.put({
            id: "sch_old",
            project: client.project,
            agent: "echo",
            message: "old",
            every: 3_600_000,
            enabled: true,
            nextRunAt: Date.now(),
            createdAt: new Date().toISOString(),
          }),
        );
      }).pipe(Effect.provide(on(harness, { storage: faults.storage, role: "client" })));
      yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const [execution] = yield* ended(nest, "sch_old", 1);
        assert.strictEqual(execution?.state, "succeeded");
        const changed = yield* nest.schedules.update("sch_old", { name: "Old" });
        assert.deepInclude(changed, { name: "Old", every: 3_600_000, executions: 1 });
      }).pipe(Effect.provide(on(harness, { storage: sqlite(database), role: "worker" })));
    }),
  );
});
