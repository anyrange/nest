// What a host lets an agent choose for what it hands out: the model and its settings (any, its own
// alone, or those listed), a git worktree of its own, and the threads of its project beside those it
// started.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Preset from "@nest/core/Preset";
import type { Discovery } from "@nest/core/Harness";
import type { ModelSelection } from "@nest/core/Models";
import * as Nest from "@nest/core/Nest";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, Script, ScriptedTurn } from "../src/testing.ts";
import { git, withEnv } from "./helpers.ts";

const commit = (cwd: string, message: string) =>
  git(
    cwd,
    "-c",
    "user.email=nest@example.com",
    "-c",
    "user.name=Nest",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  );

const effort = (values: ReadonlyArray<string>) => ({
  id: "effort",
  label: "Effort",
  kind: "select" as const,
  values: values.map((id) => ({ id, label: id })),
});

const found: Discovery = {
  installed: true,
  version: "1.0.0",
  auth: "signed_in",
  models: [
    { id: "big", label: "Big", options: [effort(["low", "high"])] },
    { id: "small", label: "Small", options: [effort(["low", "high"])] },
  ],
  defaultModel: "big",
  source: "listing",
};

const big: ModelSelection = { provider: "s", model: "big" };
const small: ModelSelection = { provider: "s", model: "small" };
const at = (model: ModelSelection, effort: string): ModelSelection => ({
  ...model,
  options: { effort },
});

const worker = Preset.make({ name: "worker", instructions: "ROLE:worker" });
const pinned = Preset.make({
  name: "pinned",
  instructions: "ROLE:worker",
  model: [at(small, "low"), big],
});
/** Runs on a saved list, by its name. */
const listed = Preset.make({
  name: "listed",
  instructions: "ROLE:worker",
  model: { list: "workers" },
});
const leadWith = (delegation: Preset.DelegationOptions) =>
  Preset.make({
    name: "lead",
    instructions: "ROLE:lead",
    toolkits: { schedules: true, delegation: { preset: "worker", ...delegation } },
  });

const isLead = (turn: ScriptedTurn) => turn.instructions.includes("ROLE:lead");
/** A turn of the lead's that tells it what came of what it started. */
const isTold = (turn: ScriptedTurn) => /What you (started|waited for)/.test(turn.prompt);

const answered = (outcome: Outcome | undefined) => {
  assert.isFalse(outcome?.isError, outcome?.text);
  return outcome?.structured as Record<string, any>;
};

/** A Nest whose lead runs `script`, and whose workers say what they did. */
const nestOf = (
  delegation: Preset.DelegationOptions,
  script: Script,
  options: { readonly cwd?: string; readonly work?: Script } = {},
) => {
  const harness = scriptedEffect(
    (turn) =>
      !isLead(turn)
        ? (options.work?.(turn) ?? Effect.succeed("did it"))
        : isTold(turn)
          ? Effect.succeed("heard")
          : script(turn),
    { discovery: found },
  );
  const away = scriptedEffect(() => Effect.die("no"), {
    discovery: { ...found, installed: false, auth: "unknown" },
  });
  const other = scriptedEffect(() => Effect.succeed("did it"), { label: "Other" });
  return {
    harness,
    layer: layer({
      presets: [worker, pinned, listed, leadWith(delegation)],
      providers: { s: harness.harness, other: other.harness, away: away.harness },
      model: big,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    }),
  };
};

/** Has a lead of these options do `script` in one turn, then `then`. */
const leading = <A>(
  delegation: Preset.DelegationOptions,
  script: (turn: ScriptedTurn) => Effect.Effect<A>,
  then: (came: A, run: Nest.Run<unknown>) => Effect.Effect<void, unknown, Nest.Nest>,
  dispatch: Partial<Nest.DispatchOptions> = {},
) => {
  const came: Array<A> = [];
  const { layer: nest } = nestOf(delegation, (turn) =>
    Effect.map(script(turn), (value) => {
      came.push(value);
      return "done";
    }),
  );
  return Effect.gen(function* () {
    const run = yield* (yield* Nest.Nest).dispatch("lead", { message: "go", ...dispatch });
    yield* run.await;
    assert.lengthOf(came, 1);
    yield* then(came[0]!, run);
  }).pipe(Effect.provide(nest));
};

/** The models a run was given, the one it runs on first. */
const modelsOf = (outcome: Outcome | undefined) =>
  Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    return Option.getOrThrow(yield* nest.runs.read(answered(outcome).run as string)).models;
  });

const threadsOf = (outcome: Outcome | undefined) =>
  (answered(outcome).threads as ReadonlyArray<{ readonly thread: string }>).map(
    ({ thread }) => thread,
  );

const idsOf = (outcome: Outcome) =>
  (answered(outcome).models as ReadonlyArray<ModelSelection>).map(
    ({ provider, model }) => `${provider} ${model}`,
  );

describe("a child's model", () => {
  it.live("is by default its parent's, or any that can run now, with its settings", () =>
    leading(
      {},
      (turn) =>
        Effect.gen(function* () {
          const start = (more: Readonly<Record<string, unknown>>) =>
            turn.callTool("delegate", { task: "go", ...more });
          return {
            can: yield* turn.callTool("capabilities", {}),
            search: yield* turn.callTool("capabilities", { search: "SMALL scripted" }),
            none: yield* turn.callTool("capabilities", { search: "small other" }),
            own: yield* start({}),
            chosen: yield* start({ target: at(big, "low") }),
            other: yield* start({ target: { provider: "other", model: "default" } }),
            unknown: yield* start({ target: { provider: "s", model: "huge" } }),
            setting: yield* start({ target: at(small, "extreme") }),
            provider: yield* start({ target: { provider: "nobody", model: "default" } }),
            text: yield* start({ target: "s/small" }),
          };
        }),
      (seen) =>
        Effect.gen(function* () {
          const can = answered(seen.can);
          assert.deepStrictEqual(can.own, at(small, "high"));
          // Not one of the provider that is not installed.
          assert.deepStrictEqual(idsOf(seen.can), ["s big", "s small", "other default"]);
          assert.deepStrictEqual(can.models[0], {
            ...big,
            label: "Big (Scripted)",
            options: { effort: { values: ["low", "high"] } },
          });
          assert.deepStrictEqual(idsOf(seen.search), ["s small"]);
          assert.deepStrictEqual(idsOf(seen.none), []);
          assert.deepStrictEqual(yield* modelsOf(seen.own), [at(small, "high")]);
          assert.deepStrictEqual(yield* modelsOf(seen.chosen), [at(big, "low")]);
          assert.deepStrictEqual(yield* modelsOf(seen.other), [
            { provider: "other", model: "default" },
          ]);
          assert.match(seen.unknown.text, /huge[^]*Its models: big, small/);
          assert.match(seen.setting.text, /effort extreme is not one it takes: low, high/);
          assert.match(seen.provider.text, /nobody/);
          for (const refused of [seen.unknown, seen.setting, seen.provider, seen.text]) {
            assert.isTrue(refused.isError);
          }
        }),
      { model: at(small, "high") },
    ),
  );

  it.live('is its parent\'s alone with "inherit"', () =>
    leading(
      { models: "inherit" },
      (turn) =>
        Effect.gen(function* () {
          assert.notInclude(turn.instructions, "`target`");
          return {
            can: yield* turn.callTool("capabilities", {}),
            chosen: yield* turn.callTool("delegate", { task: "go", target: small }),
            own: yield* turn.callTool("delegate", { task: "go" }),
          };
        }),
      (seen) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(answered(seen.can).models, []);
          assert.match(seen.chosen.text, /^Refused: what you start runs on your own model/);
          assert.deepStrictEqual(yield* modelsOf(seen.own), [big]);
        }),
    ),
  );

  it.live("is one of those its host lists, and its thread goes on with it", () =>
    leading(
      { models: [small] },
      (turn) =>
        Effect.gen(function* () {
          const chosen = yield* turn.callTool("delegate", {
            task: "go",
            target: at(small, "high"),
          });
          const { thread } = answered(chosen);
          return {
            can: yield* turn.callTool("capabilities", {}),
            big: yield* turn.callTool("delegate", { task: "go", target: big }),
            chosen,
            next: yield* turn.callTool("thread_send", { thread, message: "more" }),
            // Its parent's own needs no leave.
            own: yield* turn.callTool("delegate", { task: "go" }),
          };
        }),
      (seen) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(idsOf(seen.can), ["s small"]);
          assert.match(seen.big.text, /^Refused: you may not choose s\/big/);
          assert.deepStrictEqual(yield* modelsOf(seen.chosen), [at(small, "high")]);
          assert.deepStrictEqual(yield* modelsOf(seen.next), [at(small, "high")]);
          assert.deepStrictEqual(yield* modelsOf(seen.own), [big]);
        }),
    ),
  );

  it.live("is any of a provider its host lists as `default`", () =>
    leading(
      { models: [{ provider: "s", model: "default" }] },
      (turn) =>
        Effect.all({
          can: turn.callTool("capabilities", {}),
          chosen: turn.callTool("delegate", { task: "go", target: small }),
          other: turn.callTool("delegate", {
            task: "go",
            target: { provider: "other", model: "default" },
          }),
        }),
      (seen) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(idsOf(seen.can), ["s big", "s small"]);
          assert.deepStrictEqual(yield* modelsOf(seen.chosen), [small]);
          assert.match(seen.other.text, /^Refused: you may not choose other/);
        }),
    ),
  );

  it.live("is that of the preset its host names, where it has one, unless it chooses", () =>
    leading(
      { preset: "pinned" },
      (turn) =>
        Effect.all({
          own: turn.callTool("delegate", { task: "go" }),
          chosen: turn.callTool("delegate", { task: "go", target: big }),
        }),
      (seen) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* modelsOf(seen.own), [at(small, "low"), big]);
          assert.deepStrictEqual(yield* modelsOf(seen.chosen), [big]);
        }),
    ),
  );

  it.live("is of the saved list its preset names, else its parent's while no one saved it", () => {
    const seen: Array<Outcome> = [];
    const { layer: nest } = nestOf({ preset: "listed" }, (turn) =>
      Effect.gen(function* () {
        seen.push(yield* turn.callTool("delegate", { task: "go" }));
        return "done";
      }),
    );
    return Effect.gen(function* () {
      const service = yield* Nest.Nest;
      const go = Effect.flatMap(
        service.dispatch("lead", { message: "go", model: small }),
        (run) => run.await,
      );
      yield* go;
      yield* service.models.set("workers", [at(big, "low"), small]);
      yield* go;
      assert.deepStrictEqual(yield* Effect.forEach(seen, modelsOf), [
        [small],
        [at(big, "low"), small],
      ]);
    }).pipe(Effect.provide(nest));
  });
});

describe("a child's worktree", () => {
  it.live("starts at its parent's commit, and its outcome names the branch and commits", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "nest-choice-")));
    const home = realpathSync(mkdtempSync(join(tmpdir(), "nest-home-")));
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, "app"));
    writeFileSync(join(repo, "app", "a.txt"), "a\n");
    git(repo, "add", ".");
    commit(repo, "first");
    git(repo, "switch", "-q", "-c", "feature");
    commit(repo, "second");
    const cwd = join(repo, "app");
    const worktrees: Array<string> = [];
    const nest = nestOf(
      {},
      (turn) =>
        Effect.gen(function* () {
          const start = { isolation: "worktree", mode: "wait" };
          answered(yield* turn.callTool("delegate", { ...start, task: "one" }));
          answered(yield* turn.callTool("delegate", { ...start, task: "two", base: "main" }));
          const bad = yield* turn.callTool("delegate", {
            ...start,
            task: "three",
            base: "nowhere",
          });
          assert.isTrue(bad.isError);
          return "waiting";
        }),
      {
        cwd,
        work: (turn) =>
          Effect.sync(() => {
            worktrees.push(turn.cwd);
            if (turn.prompt.endsWith("one")) {
              commit(turn.cwd, "the work");
            }
            return "did it";
          }),
      },
    );
    return Effect.gen(function* () {
      const service = yield* Nest.Nest;
      const run = yield* service.dispatch("lead", { message: "go" });
      yield* run.await;
      const children = yield* service.runs.children(run.id);
      assert.strictEqual(children.length, 2);
      assert.strictEqual(new Set(worktrees).size, 2);
      // Each keeps the directory of the repository Nest works in.
      assert.isTrue(worktrees.every((at) => at.startsWith(home) && at.endsWith("/app")));
      assert.sameMembers(
        worktrees.map((at) => git(at, "log", "-1", "--format=%s")),
        ["the work", "first"],
      );
      const resumed = nest.harness.prompts.find((prompt) => prompt.includes("waited for")) ?? "";
      const made = worktrees.find((at) => git(at, "log", "-1", "--format=%s") === "the work") ?? "";
      // It started where its parent was, not at the repository's main branch.
      assert.strictEqual(git(made, "log", "-1", "--format=%s", "HEAD~1"), "second");
      assert.match(resumed, /Its worktree: branch nest\/\S+, commits [0-9a-f]{12} the work\n/);
      assert.match(resumed, /Its worktree: branch nest\/\S+, no commits/);
    }).pipe(
      Effect.provide(nest.layer),
      (test) => Effect.andThen(withEnv("NEST_HOME", home), test),
      Effect.scoped,
    );
  });

  it.live(
    "is its parent's own directory unless it is given one, and none where its host says",
    () => {
      const places: Array<string> = [];
      const root = realpathSync(mkdtempSync(join(tmpdir(), "nest-choice-")));
      const seen: Record<string, Outcome> = {};
      const { layer: nest } = nestOf(
        { worktrees: false },
        (turn) =>
          Effect.gen(function* () {
            const start = (more: Readonly<Record<string, unknown>>) =>
              turn.callTool("delegate", { task: "go", ...more });
            places.push(turn.cwd);
            assert.notInclude(turn.instructions, "worktree");
            seen.can = yield* turn.callTool("capabilities", {});
            seen.shared = yield* start({ mode: "wait" });
            seen.worktree = yield* start({ isolation: "worktree" });
            seen.base = yield* start({ base: "main" });
            return "waiting";
          }),
        {
          cwd: root,
          work: (turn) =>
            Effect.sync(() => {
              places.push(turn.cwd);
              return "did it";
            }),
        },
      );
      return Effect.gen(function* () {
        yield* (yield* (yield* Nest.Nest).dispatch("lead", { message: "go" })).await;
        assert.deepStrictEqual(places, [root, root]);
        assert.deepStrictEqual(answered(seen.can).isolation, ["shared"]);
        assert.match(seen.worktree?.text ?? "", /^Refused: you may not give what you start/);
        assert.strictEqual(seen.base?.text, 'Give `base` with isolation: "worktree".');
      }).pipe(Effect.provide(nest));
    },
  );
});

describe('reach: "project"', () => {
  it.live("reads, messages and steers threads others started, and cancels none of them", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const working = yield* Deferred.make<void>();
      const targets = { idle: "", busy: "", far: "", schedule: "" };
      const seen: Record<string, Outcome> = {};
      const { harness, layer: nest } = nestOf(
        { reach: "project" },
        (turn) =>
          Effect.gen(function* () {
            assert.include(turn.instructions, "reach every thread of your project");
            seen.list = yield* turn.callTool("thread_read", {});
            seen.read = yield* turn.callTool("thread_read", { thread: targets.idle });
            seen.idle = yield* turn.callTool("thread_send", {
              thread: targets.idle,
              message: "more",
            });
            seen.steer = yield* turn.callTool("thread_send", {
              thread: targets.busy,
              message: "left",
              mode: "steer",
            });
            seen.far = yield* turn.callTool("thread_read", { thread: targets.far });
            seen.farSend = yield* turn.callTool("thread_send", {
              thread: targets.far,
              message: "more",
            });
            // To message a thread does not make it, or what else is on it, one's own.
            seen.cancel = yield* turn.callTool("thread_cancel", { thread: targets.busy });
            seen.cancelIdle = yield* turn.callTool("thread_cancel", { thread: targets.idle });
            seen.pause = yield* turn.callTool("pause_schedule", { schedule: targets.schedule });
            return "done";
          }),
        {
          work: (turn) =>
            turn.prompt.includes("busy")
              ? Effect.gen(function* () {
                  yield* Deferred.succeed(working, undefined);
                  yield* Deferred.await(open);
                  return "was busy";
                })
              : Effect.succeed("did it"),
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* Nest.Nest;
        const project = "mine";
        const idle = yield* service.dispatch("worker", { message: "hello", project });
        const far = yield* service.dispatch("worker", { message: "hello", project: "theirs" });
        yield* Effect.all([idle.await, far.await]);
        const busy = yield* service.dispatch("worker", { message: "busy", project });
        yield* Deferred.await(working);
        const { id } = yield* service.schedules.create({
          thread: idle.thread,
          message: "daily",
          every: "1 day",
        });
        Object.assign(targets, {
          schedule: id,
          idle: idle.thread,
          busy: busy.thread,
          far: far.thread,
        });
        const run = yield* service.dispatch("lead", { message: "go", project });
        yield* run.await;
        yield* Deferred.succeed(open, undefined);
        assert.sameMembers(threadsOf(seen.list), [idle.thread, busy.thread]);
        assert.strictEqual(answered(seen.read).transcript[0].text, "did it");
        const next = Option.getOrThrow(yield* service.runs.read(answered(seen.idle).run as string));
        assert.strictEqual(next.thread, idle.thread);
        assert.strictEqual(next.parentRun, run.id);
        assert.strictEqual(answered(seen.steer).outcome, "accepted");
        assert.include(harness.steers.join("\n"), "left");
        for (const name of ["far", "farSend"]) {
          assert.strictEqual(seen[name]?.text, `There is no thread ${far.thread}.`);
        }
        for (const name of ["cancel", "cancelIdle", "pause"]) {
          assert.match(seen[name]?.text ?? "", /^Refused: /);
        }
        assert.strictEqual((yield* busy.await).text, "was busy");
      }).pipe(Effect.provide(nest));
    }),
  );
});
