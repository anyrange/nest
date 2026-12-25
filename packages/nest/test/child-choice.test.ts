// What a host lets an agent choose for the runs it starts: their model and effort, a git worktree
// of their own, and messages to the threads of its project it did not start. Off by default.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Agent from "@nest/core/Agent";
import type { Discovery } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, Script, ScriptedTurn } from "../src/testing.ts";
import { withEnv } from "./helpers.ts";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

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

const worker = Agent.make({ name: "worker", instructions: "ROLE:worker" });
const pinned = Agent.make({
  name: "pinned",
  instructions: "ROLE:worker",
  models: [{ model: "s/small", effort: "low" }, "s/big"],
});
/** Runs on a saved list, by its name. */
const listed = Agent.make({ name: "listed", instructions: "ROLE:worker", models: "workers" });
const leadWith = (orchestration: Agent.OrchestrationOptions) =>
  Agent.make({
    name: "lead",
    instructions: "ROLE:lead",
    toolkits: {
      schedules: true,
      orchestration: { agents: ["worker", "pinned", "listed"], ...orchestration },
    },
  });

const isLead = (turn: ScriptedTurn) => turn.instructions.includes("ROLE:lead");

const answered = (outcome: Outcome) => {
  assert.isFalse(outcome.isError, outcome.text);
  return outcome.structured as Record<string, any>;
};

/** A Nest whose lead runs `script`, and whose workers say what they did. */
const nestOf = (
  orchestration: Agent.OrchestrationOptions,
  script: Script,
  options: { readonly cwd?: string; readonly work?: Script } = {},
) => {
  const harness = scriptedEffect(
    (turn) => (isLead(turn) ? script(turn) : (options.work?.(turn) ?? Effect.succeed("did it"))),
    { discovery: found },
  );
  return {
    harness,
    layer: layer({
      agents: [worker, pinned, listed, leadWith(orchestration)],
      harnesses: { s: harness.harness },
      models: ["s/big"],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    }),
  };
};

/** The models and efforts a run was given, the one it runs on first. */
const modelsOf = (id: string) =>
  Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    const run = Option.getOrThrow(yield* nest.runs.read(id));
    return run.models.map((entry) =>
      typeof entry === "string" ? entry : `${entry.model}@${entry.effort ?? ""}`,
    );
  });

describe("a child's model", () => {
  it.live("is of the saved list its agent names, else its parent's while no one saved it", () => {
    const ids: Array<string> = [];
    const { layer: nest } = nestOf({ models: true }, (turn) =>
      Effect.gen(function* () {
        const start = { agent: "listed", message: "go" };
        const plain = answered(yield* turn.callTool("start_thread", start));
        const hard = answered(yield* turn.callTool("start_thread", { ...start, effort: "high" }));
        ids.push(plain.run, hard.run);
        return "done";
      }),
    );
    return Effect.gen(function* () {
      const service = yield* Nest.Nest;
      const go = Effect.flatMap(
        service.dispatch("lead", { message: "go", model: "s/small" }),
        (run) => run.await,
      );
      yield* go;
      yield* service.models.set("workers", [{ model: "s/big", effort: "low" }, "s/small"]);
      yield* go;
      assert.deepStrictEqual(yield* Effect.forEach(ids, modelsOf), [
        ["s/small"],
        ["s/small@high"],
        ["s/big@low", "s/small"],
        ["s/big@high", "s/small"],
      ]);
    }).pipe(Effect.provide(nest));
  });

  it.live("is not the agent's to choose unless its host lets it", () => {
    const seen: Record<string, Outcome> = {};
    const { layer: nest } = nestOf({}, (turn) =>
      Effect.gen(function* () {
        assert.notInclude(turn.instructions, "`model`");
        const start = { agent: "worker", message: "go" };
        seen.model = yield* turn.callTool("start_thread", { ...start, model: "s/small" });
        seen.effort = yield* turn.callTool("start_thread", { ...start, effort: "high" });
        seen.worktree = yield* turn.callTool("start_thread", { ...start, worktree: true });
        seen.list = yield* turn.callTool("list_agents", {});
        seen.threads = yield* turn.callTool("list_threads", { project: "theirs" });
        seen.schedules = yield* turn.callTool("list_schedules", { project: "theirs" });
        return "done";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* (yield* Nest.Nest).dispatch("lead", { message: "go" });
      yield* run.await;
      assert.match(seen.model?.text ?? "", /^Refused: you may not choose the model or effort/);
      assert.match(seen.effort?.text ?? "", /^Refused: you may not choose the model or effort/);
      assert.match(seen.worktree?.text ?? "", /^Refused: you may not give/);
      assert.notProperty(answered(seen.list as Outcome), "models");
      assert.match(seen.threads?.text ?? "", /^Refused: you reach project/);
      assert.match(seen.schedules?.text ?? "", /^Refused: you reach project/);
    }).pipe(Effect.provide(nest));
  });

  it.live("is one of those its host allows, and its thread goes on with it", () => {
    const seen: Record<string, Outcome> = {};
    const { layer: nest } = nestOf({ models: ["s/small"] }, (turn) =>
      Effect.gen(function* () {
        const start = { agent: "worker", message: "go" };
        seen.list = yield* turn.callTool("list_agents", {});
        seen.big = yield* turn.callTool("start_thread", { ...start, model: "s/big" });
        seen.odd = yield* turn.callTool("start_thread", {
          ...start,
          model: "s/small",
          effort: "extreme",
        });
        seen.small = yield* turn.callTool("start_thread", {
          ...start,
          model: "s/small",
          effort: "high",
        });
        const { thread } = answered(seen.small);
        seen.next = yield* turn.callTool("send_message", { thread, message: "more" });
        seen.lower = yield* turn.callTool("send_message", {
          thread,
          message: "again",
          effort: "low",
        });
        seen.pinned = yield* turn.callTool("start_thread", {
          agent: "pinned",
          message: "go",
          effort: "high",
        });
        return "done";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* (yield* Nest.Nest).dispatch("lead", { message: "go" });
      yield* run.await;
      assert.deepStrictEqual(answered(seen.list as Outcome).models, [
        { model: "s/small", label: "Small", efforts: ["low", "high"] },
      ]);
      assert.match(seen.big?.text ?? "", /^Refused: you may not choose s\/big/);
      assert.isTrue(seen.odd?.isError);
      const runOf = (name: string) => answered(seen[name] as Outcome).run as string;
      assert.deepStrictEqual(yield* modelsOf(runOf("small")), ["s/small@high"]);
      assert.deepStrictEqual(yield* modelsOf(runOf("next")), ["s/small@high"]);
      assert.deepStrictEqual(yield* modelsOf(runOf("lower")), ["s/small@low"]);
      // An effort alone is for the first of the agent's own; the others keep theirs.
      assert.deepStrictEqual(yield* modelsOf(runOf("pinned")), ["s/small@high", "s/big"]);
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
    let resumed = "";
    const worktrees: Array<string> = [];
    const nest = nestOf(
      { worktrees: true },
      (turn) =>
        Effect.gen(function* () {
          if (turn.prompt.includes("The runs you waited for")) {
            resumed = turn.prompt;
            return "merged";
          }
          const start = { agent: "worker", worktree: true };
          const runs = [
            answered(yield* turn.callTool("start_thread", { ...start, message: "one" })).run,
            answered(
              yield* turn.callTool("start_thread", { ...start, message: "two", base: "main" }),
            ).run,
          ];
          const bad = yield* turn.callTool("start_thread", {
            ...start,
            message: "three",
            base: "nowhere",
          });
          assert.isTrue(bad.isError);
          yield* turn.callTool("wait_children", { runs });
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
});

describe('message: "project"', () => {
  it.live("messages and steers threads others started, of the agents it may start", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const working = yield* Deferred.make<void>();
      const targets = { idle: "", busy: "", far: "", lead: "", schedule: "" };
      const seen: Record<string, Outcome> = {};
      const { harness, layer: nest } = nestOf(
        { message: "project" },
        (turn) =>
          Effect.gen(function* () {
            if (turn.prompt.includes("warm up")) {
              return "warm";
            }
            seen.idle = yield* turn.callTool("send_message", {
              thread: targets.idle,
              message: "more",
            });
            // The run is its own; the thread, and what else is on it, is not.
            const own = answered(seen.idle).run;
            seen.read = yield* turn.callTool("read_run", { run: own });
            seen.pause = yield* turn.callTool("pause_schedule", { schedule: targets.schedule });
            seen.steer = yield* turn.callTool("steer_run", { run: targets.busy, message: "left" });
            seen.far = yield* turn.callTool("send_message", {
              thread: targets.far,
              message: "more",
            });
            seen.lead = yield* turn.callTool("send_message", {
              thread: targets.lead,
              message: "more",
            });
            seen.cancel = yield* turn.callTool("cancel_run", { run: targets.busy });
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
        const lead = yield* service.dispatch("lead", { message: "warm up", project });
        yield* Effect.all([idle.await, far.await, lead.await]);
        const busy = yield* service.dispatch("worker", { message: "busy", project });
        yield* Deferred.await(working);
        const { id } = yield* service.schedules.create({
          agent: "worker",
          thread: idle.thread,
          message: "daily",
          every: "1 day",
        });
        Object.assign(targets, {
          schedule: id,
          idle: idle.thread,
          busy: busy.id,
          far: far.thread,
          lead: lead.thread,
        });
        const run = yield* service.dispatch("lead", { message: "go", project });
        yield* run.await;
        yield* Deferred.succeed(open, undefined);
        const next = Option.getOrThrow(
          yield* service.runs.read(answered(seen.idle as Outcome).run as string),
        );
        assert.strictEqual(next.thread, idle.thread);
        assert.strictEqual(next.parentRun, run.id);
        assert.strictEqual(answered(seen.read as Outcome).run, next.id);
        assert.match(seen.pause?.text ?? "", /^Refused: schedule/);
        assert.strictEqual(answered(seen.steer as Outcome).outcome, "accepted");
        assert.include(harness.steers.join("\n"), "left");
        assert.strictEqual(seen.far?.text, `There is no thread ${far.thread}.`);
        assert.match(seen.lead?.text ?? "", /^Refused: you may not/);
        assert.match(seen.cancel?.text ?? "", /^Refused: /);
        assert.strictEqual((yield* busy.await).text, "was busy");
      }).pipe(Effect.provide(nest));
    }),
  );
});
