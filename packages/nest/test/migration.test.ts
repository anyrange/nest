// A store the Nest before presets wrote (`fixtures/store-v7.sql`, dumped from one), opened by this
// one: what its rows and its events say now, that a rebuild from the events comes to the rows, and
// that a Nest goes on with the work that was open.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Errors from "@nest/core/Errors";
import * as Job from "@nest/core/Job";
import * as Lineups from "@nest/core/Lineups";
import * as Preset from "@nest/core/Preset";
import * as Store from "@nest/core/Store";
import * as Usage from "@nest/core/Usage";
import * as Sqlite from "@nest/core/storage/sqlite";

import { layer, scriptedEffect } from "../src/testing.ts";
import { FIXTURES, awaitRunWithin, lastLine, open } from "./helpers.ts";

const opus = { provider: "claude", model: "opus" };
const codex = { provider: "codex", model: "default", options: { effort: "high", fastMode: true } };

/** A copy of the old store, in a file of its own. */
const oldFile = () => {
  const filename = join(mkdtempSync(join(tmpdir(), "nest-old-")), "nest.db");
  const db = new DatabaseSync(filename);
  db.exec(readFileSync(join(FIXTURES, "store-v7.sql"), "utf8"));
  db.close();
  return filename;
};

const migrated = Effect.suspend(() =>
  Effect.map(Layer.build(Sqlite.layer({ filename: oldFile() })), (context) =>
    Context.get(context, Store.Store),
  ),
);
type Service = Store.Store["Service"];

const runOf = (store: Service, id: string) => Effect.map(store.runs.get(id), Option.getOrThrow);
const threadOf = (store: Service, id: string) =>
  Effect.map(store.threads.get(id), Option.getOrThrow);
const scheduleOf = (store: Service, id: string) =>
  Effect.map(store.schedules.get(id), Option.getOrThrow);

/** A run's events of a type, or a thread's. */
const eventsOf = (store: Service, kind: "run" | "thread", id: string, type: string) =>
  Effect.map(store.stream({ kind, id }), (events) =>
    events.flatMap(({ event }) => (event.type === type ? [event] : [])),
  );

/** What a ceiling of `orchestration` and `schedules` is now. */
const toolkits = ["delegation", "schedules"];

describe("a store from before presets", () => {
  it.live("has the rows its events fold to, before a rebuild and after it", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const rows = Effect.all({
        threads: store.threads.list({ deleted: true }),
        runs: store.runs.list(),
        requests: store.requests.list(),
      });
      const before = yield* rows;
      assert.lengthOf(before.threads, 11);
      assert.lengthOf(before.runs, 11);
      yield* store.rebuild;
      const after = yield* rows;
      assert.sameDeepMembers([...after.threads], [...before.threads]);
      assert.deepStrictEqual(after.runs, before.runs);
      assert.deepStrictEqual(after.requests, before.requests);
      // Nothing of what is folded, or told, names an agent any more, but in a thread's own data.
      const told = JSON.stringify([before, yield* store.page({ limit: 1000 })]);
      assert.deepStrictEqual([...new Set(told.match(/"agent":"[^"]*"/g))], ['"agent":"kept"']);
    }).pipe(Effect.scoped),
  );

  it.live("tells a run's preset, a job, and neither, each found by it", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const found = (filter: Store.RunFilter) =>
        Effect.map(store.runs.list(filter), (runs) => runs.map(({ id }) => id));
      assert.deepStrictEqual(yield* found({ preset: "review" }), [
        "run_review",
        "run_exhausted",
        "run_unknown",
        "run_harness",
      ]);
      assert.deepStrictEqual(yield* found({ job: "nightly" }), ["run_nightly"]);
      assert.deepStrictEqual(yield* found({ job: "review@box" }), ["run_away_a"]);
      assert.deepStrictEqual(yield* found({ preset: "default" }), []);
      const plain = yield* runOf(store, "run_plain");
      assert.doesNotHaveAnyKeys(plain, ["preset", "job", "agent"]);
      const [start] = yield* eventsOf(store, "run", "run_plain", "run.started");
      assert.doesNotHaveAnyKeys(start, ["preset", "job", "agent"]);
    }).pipe(Effect.scoped),
  );

  it.live("has each model as a selection, with its effort and the settings beside the list", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const run = yield* runOf(store, "run_review");
      const models = [
        { ...opus, options: { fastMode: true } },
        codex,
        { provider: "gone", model: "x", options: { fastMode: true } },
      ];
      assert.deepInclude(run, {
        models,
        model: codex,
        usageByModel: [
          {
            ...opus,
            usage: { inputTokens: 10, outputTokens: 1, cost: { amount: 0.5, currency: "USD" } },
          },
          { provider: "codex", model: "default", usage: { inputTokens: 12, outputTokens: 2 } },
        ],
      });
      const modelsIn = (type: string) =>
        Effect.map(eventsOf(store, "run", "run_review", type), (events) =>
          events.map((event) => event["model"]),
        );
      assert.deepStrictEqual(yield* modelsIn("attempt.started"), [models[0], codex]);
      assert.deepStrictEqual(yield* modelsIn("attempt.failed"), [models[0]]);
      // A turn's model is as its provider named it.
      assert.deepStrictEqual(yield* modelsIn("turn.started"), [
        { ...models[0], model: "claude-opus-4-8" },
        { ...codex, model: "gpt-5.6" },
      ]);
      assert.deepStrictEqual(yield* modelsIn("run.succeeded"), [codex]);
      const [skipped] = yield* eventsOf(store, "run", "run_review", "attempt.skipped");
      assert.deepInclude(skipped, { model: models[2], kind: "unknown_provider" });
      const [handoff] = yield* eventsOf(store, "run", "run_review", "context.handoff");
      assert.deepInclude(handoff, {
        model: codex,
        from: [opus, { provider: "pi", model: "default" }],
      });
      const [turn] = yield* eventsOf(store, "run", "run_plain", "turn.started");
      assert.doesNotHaveAnyKeys(turn, ["model"]);
    }).pipe(Effect.scoped),
  );

  it.live("reads back how runs failed, by the names of now", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const errorOf = (id: string) =>
        Effect.map(runOf(store, id), ({ error }) => Errors.readError(error));
      const exhausted = yield* errorOf("run_exhausted");
      assert.deepStrictEqual(
        exhausted._tag === "ModelsExhausted" &&
          exhausted.attempts.map(({ model, kind }) => [model, kind]),
        [
          [opus, "usage_limit"],
          [{ provider: "codex", model: "default" }, "cooling"],
          [{ provider: "gone", model: "x" }, "unknown_provider"],
        ],
      );
      assert.deepInclude(yield* errorOf("run_unknown"), {
        _tag: "UnknownPreset",
        preset: "review",
        known: ["lint"],
      });
      assert.deepInclude(yield* errorOf("run_harness"), {
        _tag: "InvalidDispatch",
        reason: "unknown_provider",
        preset: "review",
        provider: "gone",
      });
      const none = yield* errorOf("run_noresult");
      assert.deepInclude(none, { _tag: "NoResult", reason: "not_submitted" });
      assert.doesNotHaveAnyKeys(none, ["preset"]);
      assert.match(none.message, /^The agent gave no valid result/);
      const [failed] = yield* eventsOf(store, "thread", "thr_plain", "compaction.failed");
      assert.deepInclude(Errors.readCompactError(failed?.["error"]), {
        _tag: "UnknownProvider",
        provider: "gone",
      });
    }).pipe(Effect.scoped),
  );

  it.live("gives a key two agents used to the thread last used, and each other one its own", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const keys = Effect.map(store.threads.list({ project: "p", deleted: true }), (threads) =>
        Object.fromEntries(
          threads.flatMap(({ id, key }) => (key === undefined ? [] : [[id, key]])),
        ),
      );
      const expected = {
        thr_review: "issue-1",
        // `lint:issue-1` is another thread's.
        thr_lint: "lint:issue-1~",
        thr_taken: "lint:issue-1",
        thr_old: "old:issue-1",
      };
      assert.deepStrictEqual(yield* keys, expected);
      assert.strictEqual(
        Option.getOrThrow(yield* store.threads.byKey({ project: "p", key: "issue-1" })).id,
        "thr_review",
      );
      // A schedule goes on with its own agent's thread, or one of its own.
      assert.strictEqual((yield* scheduleOf(store, "sch_key")).threadKey, "lint:issue-1~");
      assert.strictEqual((yield* scheduleOf(store, "sch_new")).threadKey, "docs:issue-1");
      const taken = yield* Effect.flip(
        store.transaction((tx) =>
          tx.append({ kind: "thread", id: "thr_next" }, [
            {
              type: "thread.created",
              thread: "thr_next",
              project: "p",
              key: "issue-1",
              title: "Next",
              origin: { kind: "caller" },
            },
          ]),
        ),
      );
      assert.strictEqual(taken._tag, "ThreadKeyTaken");
    }).pipe(Effect.scoped),
  );

  it.live("turns orchestration into delegation: in toolkits, their options and ceilings", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      assert.deepStrictEqual((yield* runOf(store, "run_lead")).toolkits, {
        delegation: {
          worktrees: true,
          maxDepth: 3,
          models: [
            { provider: "claude", model: "default" },
            { provider: "codex", model: "gpt" },
          ],
          reach: "project",
        },
        schedules: {
          scope: "project",
          maxSchedules: 2,
          presets: ["review"],
          toolkits: ["delegation"],
        },
      });
      // Switched on with nothing said, it could choose no model and give no worktree.
      assert.deepStrictEqual((yield* runOf(store, "run_plain")).toolkits, {
        delegation: { models: "inherit", worktrees: false },
        own: { agents: 1 },
      });
      const looks = yield* runOf(store, "run_looks");
      assert.deepStrictEqual(looks.ceiling?.toolkits, toolkits);
      assert.deepStrictEqual(looks.models, [{ ...opus, options: { effort: "low" } }]);
      const [follow] = yield* store.follows.list();
      assert.deepStrictEqual(follow?.ceiling?.toolkits, toolkits);
    }).pipe(Effect.scoped),
  );

  it.live("tells what children ran as, in what their parent was given and is to take", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const expected = [
        { run: "run_review", thread: "thr_review", preset: "review", state: "succeeded" },
        { run: "run_nightly", thread: "thr_nightly", job: "nightly", state: "failed" },
        { run: "run_plain", thread: "thr_plain", state: "succeeded" },
      ];
      const settledOf = (input: unknown) =>
        (input as { settled: ReadonlyArray<Record<string, unknown>> }).settled.map(
          ({ text: _text, error: _error, ...child }) => child,
        );
      const [resumed] = yield* eventsOf(store, "run", "run_lead", "run.resumed");
      const turns = yield* eventsOf(store, "run", "run_lead", "turn.started");
      assert.deepStrictEqual(settledOf(resumed?.["input"]), expected);
      assert.deepStrictEqual(settledOf(turns[1]?.["input"]), expected);
      assert.deepStrictEqual(settledOf((yield* runOf(store, "run_lead")).resumeInput), expected);
      const steps = yield* eventsOf(store, "run", "run_nightly", "step.started");
      assert.deepStrictEqual(
        steps.map(({ step, kind }) => [step, kind]),
        [
          ["fetch", "step"],
          ["look", "delegate"],
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.live("keeps what stands for a run on another machine a job, with its choices", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      assert.deepInclude(yield* runOf(store, "run_away_a"), {
        job: "review@box",
        models: [],
        runData: {
          title: "There",
          data: { repo: "acme" },
          model: { ...opus, options: { effort: "low" } },
        },
        usageByModel: [
          { ...opus, usage: { inputTokens: 9, outputTokens: 1 } },
          { provider: "codex", model: "default", usage: { inputTokens: 2, outputTokens: 1 } },
        ],
      });
      assert.deepStrictEqual((yield* threadOf(store, "thr_away_a")).data, {
        machine: "mch_1",
        preset: "review",
      });
      assert.deepStrictEqual((yield* threadOf(store, "thr_away_b")).data, { machine: "mch_1" });
      assert.deepStrictEqual((yield* runOf(store, "run_away_b")).runData, {});
      // A thread's own data may have a field called `agent`: it is the host's.
      assert.deepStrictEqual((yield* threadOf(store, "thr_review")).data, {
        agent: "kept",
        repo: "acme",
      });
      assert.deepInclude((yield* threadOf(store, "thr_copy")).forkedFrom, {
        session: { model: { provider: "codex", model: "default" }, id: "s2-copy" },
      });
    }).pipe(Effect.scoped),
  );

  it.live("has schedules, settings, cooldowns and worktrees in today's shapes", () =>
    Effect.gen(function* () {
      const store = yield* migrated;
      const models = yield* scheduleOf(store, "sch_models");
      assert.deepInclude(models, {
        preset: "review",
        model: [
          { ...opus, options: { effort: "high" } },
          { provider: "codex", model: "default", options: { effort: "low" } },
        ],
        madeBy: { thread: "thr_lead", run: "run_lead" },
      });
      assert.deepStrictEqual(models.ceiling?.toolkits, toolkits);
      assert.deepStrictEqual(models.notify?.ceiling?.toolkits, toolkits);
      assert.deepInclude(yield* scheduleOf(store, "sch_key"), {
        preset: "lint",
        model: { provider: "codex", model: "gpt", options: { effort: "high", fastMode: true } },
      });
      // The run that made it is gone: so is by whom.
      assert.doesNotHaveAnyKeys(yield* scheduleOf(store, "sch_new"), ["madeBy", "model"]);
      const list = yield* scheduleOf(store, "sch_list");
      assert.deepStrictEqual(list.model, { list: "router" });
      assert.doesNotHaveAnyKeys(list, ["preset", "job"]);
      assert.strictEqual((yield* scheduleOf(store, "sch_job")).job, "nightly");

      assert.deepStrictEqual(yield* Lineups.all(store), {
        default: [{ provider: "codex", model: "gpt", options: { effort: "high" } }],
        router: [
          { provider: "claude", model: "haiku", options: { effort: "low" } },
          { provider: "claude", model: "default" },
          { provider: "pi", model: "anthropic/claude-haiku" },
        ],
      });
      assert.deepStrictEqual(yield* Lineups.favorites(store), [
        { provider: "codex", model: "gpt" },
        { provider: "claude", model: "default" },
      ]);
      assert.deepStrictEqual(yield* Usage.prices({ store }), [
        { provider: "codex", model: "gpt", input: 1, output: 2 },
      ]);
      assert.deepInclude((yield* store.cooldowns.list)[0], {
        model: "claude/*",
        window: "five_hour",
      });
      const [worktree] = yield* store.workspaces.list();
      assert.deepInclude(worktree, { id: "wt_1", details: { branch: "nest/wt_1" } });
    }).pipe(Effect.scoped),
  );

  it.live("is gone on with: a waiting job, its queued child, and a thread's next message", () => {
    const harness = scriptedEffect((turn) => Effect.succeed(`did ${lastLine(turn.prompt)}`));
    const nightly = Job.make({
      name: "nightly",
      run: (job) =>
        Effect.gen(function* () {
          const fetched = yield* job.step("fetch", Effect.succeed(2));
          const looked = yield* job.delegate("look", "lint", { message: "Go" });
          return `${fetched}: ${looked.text}`;
        }),
    });
    return Effect.gen(function* () {
      const nest = yield* open(
        layer({
          presets: ["review", "lint", "lead"].map((name) =>
            Preset.make({ name, instructions: `Be ${name}.` }),
          ),
          jobs: [nightly],
          providers: { claude: harness.harness, codex: harness.harness, pi: harness.harness },
          model: { provider: "pi", model: "default" },
          storage: Sqlite.sqlite(oldFile()),
        }),
      );
      // The step that was done is not done again, and the child it had started is waited for.
      const done = yield* awaitRunWithin("10 seconds")(nest, "run_nightly");
      assert.strictEqual(done.text, "1: did Go");
      // With no preset named, the thread goes on as its last run was.
      const next = yield* nest.dispatch({ thread: "thr_review", message: "More" });
      yield* next.await;
      const run = Option.getOrThrow(yield* nest.runs.read(next.id));
      assert.deepInclude(run, { preset: "review", thread: "thr_review" });
      assert.deepStrictEqual(run.models, [opus]);
    }).pipe(Effect.scoped);
  });
});
