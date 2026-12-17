import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import type * as Events from "@nest/core/Events";
import type * as Store from "@nest/core/Store";

import { activity, cli } from "../src/cli.ts";
import { FAKE_PI, PROJECT, withoutTimeLimit } from "./helpers.ts";

const run = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })([...args]);

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          resolve(typeof address === "object" && address !== null ? address.port : 0),
        );
      });
    }),
);

// The project's store is a SQLite file in it: each run of the suite starts with none.
beforeAll(() => {
  rmSync(join(PROJECT, ".nest"), { recursive: true, force: true });
});

describe("cli", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, TestConsole.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("run prints the answer, and goes on with a thread", () =>
        Effect.gen(function* () {
          const key = randomUUID();
          yield* run(["run", "echo", "hello", "there", "--root", PROJECT, "--key", key]);
          const first: { prompts: Array<string>; model: string } = JSON.parse(
            String((yield* TestConsole.logLines).at(-1)),
          );
          assert.deepStrictEqual(first.prompts.map(withoutTimeLimit), ["hello there"]);
          assert.strictEqual(first.model, "sonnet");

          // A second process (here, a second Nest) on the same thread hears the first turn.
          yield* run(["run", "echo", "again", "--root", PROJECT, "--key", key, "--json"]);
          const second = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
          assert.match(second.thread, /^thr_/);
          assert.strictEqual(second.model, "fake/sonnet");
          assert.match(
            JSON.parse(second.text).prompts[0],
            /User asked:\n> hello there[\s\S]*again$/,
          );
          const errors = (yield* TestConsole.errorLines).map(String);
          assert.isTrue(
            errors.some((line) =>
              line.startsWith(`[nest] echo, thread ${second.thread}, run run_`),
            ),
          );
          // Activity goes through the Console, a line at a time, not straight to stderr.
          assert.include(errors, "[nest] model fake/sonnet");
          assert.include(errors, "[tool] Read file");
        }),
      );

      it.effect("run fails with Nest's message", () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            run(["run", "--agent", "nobody", "hi", "--root", PROJECT]),
          );
          assert.match(String(error), /no agent "nobody"/);
          assert.isTrue(
            (yield* TestConsole.errorLines).some((line) =>
              /\[nest\] There is no agent/.test(String(line)),
            ),
          );
        }),
      );

      it.effect("schedule add, update, pause, trigger, history, resume and rm", () =>
        Effect.gen(function* () {
          const root = ["--root", PROJECT];
          const printed = Effect.map(TestConsole.logLines, (lines) => {
            const value: Partial<Store.Schedule & Store.ScheduleExecution> & { id: string } =
              JSON.parse(String(lines.at(-1)));
            return value;
          });
          const schedule = (...args: ReadonlyArray<string>) =>
            Effect.andThen(run(["schedule", ...args, ...root, "--json"]), printed);
          const made = yield* schedule(
            "add",
            "echo",
            "Follow",
            "the",
            "skill",
            "--name",
            "Nightly",
            "--cron",
            "0 3 * * *",
            "--timezone",
            "Asia/Almaty",
            "--context",
            "fresh",
            "--workspace",
            "worktree",
            "--model",
            "fake/sonnet",
            "--effort",
            "high",
            "--overlap",
            "skip",
            "--misfire",
            "once",
            "--timeout",
            "1 hour",
            "--retries",
            "2",
            "--retry-delay",
            "30 seconds",
            "--suspend-after",
            "3",
            "--max-executions",
            "10",
          );
          assert.deepInclude(made, {
            agent: "echo",
            message: "Follow the skill",
            name: "Nightly",
            cron: "0 3 * * *",
            timezone: "Asia/Almaty",
            context: "fresh",
            workspace: "worktree",
            model: "fake/sonnet",
            options: { effort: "high" },
            overlap: "skip",
            misfire: "once",
            timeout: 3_600_000,
            retry: { max: 2, delay: 30_000 },
            suspendAfter: 3,
            maxExecutions: 10,
          });
          const changed = yield* schedule(
            "update",
            made.id,
            "--every",
            "2 hours",
            "--message",
            "Again",
            "--clear",
            "timeout",
            "--clear",
            "retries",
            "--clear",
            "model",
          );
          assert.deepInclude(changed, { message: "Again", every: 7_200_000, suspendAfter: 3 });
          assert.doesNotHaveAnyKeys(changed, ["cron", "timezone", "timeout", "retry", "model"]);
          assert.isFalse((yield* schedule("pause", made.id)).enabled);
          // No worker runs here: it waits for one, and its schedule's end takes it along.
          const execution = yield* schedule("trigger", made.id);
          assert.deepInclude(execution, { state: "queued", trigger: "manual" });
          yield* run(["schedule", "history", made.id, ...root]);
          assert.match(String((yield* TestConsole.logLines).at(-1)), /^exe_.*\tmanual\tqueued\t-/);
          assert.isTrue((yield* schedule("resume", made.id)).enabled);
          yield* run(["schedule", "ls", ...root]);
          assert.match(
            String((yield* TestConsole.logLines).at(-1)),
            /every 2h.*not run yet\tNightly/,
          );
          yield* run(["schedule", "rm", made.id, ...root]);
          const both = yield* Effect.flip(
            run(["schedule", "add", "x", "--every", "1 hour", "--cron", "0 3 * * *", ...root]),
          );
          assert.match(String(both), /--at, --every or --cron/);
        }),
      );

      it.effect("export without --thread or --run fails", () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(run(["export", "--root", PROJECT]));
          assert.match(String(error), /--thread or --run/);
          const both = yield* Effect.flip(
            run(["export", "--thread", "thr_a", "--run", "run_b", "--root", PROJECT]),
          );
          assert.match(String(both), /--thread or --run/);
        }),
      );

      it.effect("thread ls, show, archive and rm", () =>
        Effect.gen(function* () {
          const key = randomUUID();
          const root = ["--root", PROJECT];
          yield* run(["run", "echo", "first", ...root, "--key", key, "--title", "A title"]);

          yield* run(["thread", "ls", ...root, "--agent", "echo", "--json"]);
          const threads: Array<{
            id: string;
            key?: string;
            agent: string;
            title: string;
            status: string;
            runs: number;
          }> = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
          const summary = threads.find((entry) => entry.key === key);
          assert.deepInclude(summary, { agent: "echo", title: "A title", status: "idle", runs: 1 });
          const thread = summary?.id ?? "";

          yield* run(["thread", "show", thread, ...root]);
          const shown = (yield* TestConsole.logLines).map(String).join("\n");
          assert.include(shown, `${thread} echo ${key}: A title`);
          assert.include(shown, "  > first");

          yield* run(["export", "--thread", thread, ...root]);
          const exported = String((yield* TestConsole.logLines).at(-1))
            .split("\n")
            .map((line) => {
              const parsed: { event: { type: string } } = JSON.parse(line);
              return parsed.event.type;
            });
          assert.strictEqual(exported[0], "thread.created");
          assert.include(exported, "run.succeeded");

          yield* run(["thread", "archive", thread, ...root]);
          yield* run(["thread", "ls", ...root, "--agent", "echo", "--json"]);
          const after: Array<{ id: string }> = JSON.parse(
            String((yield* TestConsole.logLines).at(-1)),
          );
          assert.isFalse(after.some((entry) => entry.id === thread));

          yield* run(["thread", "rm", thread, ...root]);
          const gone = yield* Effect.flip(run(["thread", "show", thread, ...root]));
          assert.match(String(gone), /does not exist/);
        }),
      );

      it.effect("a run superseded from another process says so, and cancel stops one", () =>
        Effect.gen(function* () {
          const root = ["--root", PROJECT, "--key", randomUUID()];
          const errors = Effect.map(TestConsole.errorLines, (lines) => lines.map(String));
          /** Runs `nest run` in a fiber, and the ID it prints for the run. */
          const start = (args: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const before = (yield* errors).length;
              const fiber = yield* Effect.forkChild(run(["run", "echo", "wait", ...root, ...args]));
              const id = yield* errors.pipe(
                Effect.map((lines) =>
                  lines
                    .slice(before)
                    .map((line) => /^\[nest\] echo, thread \S+, run (run_\S+)/.exec(line)?.[1])
                    .find((id) => id !== undefined),
                ),
                Effect.repeat({
                  until: (found) => found !== undefined,
                  schedule: Schedule.spaced("20 millis"),
                }),
              );
              return { fiber, id: id! };
            });

          const review = yield* start(["--supersede", "head"]);
          yield* run(["run", "echo", "next", ...root, "--supersede", "head"]);
          yield* Fiber.await(review.fiber);
          assert.isTrue(
            (yield* errors).some((line) => line.startsWith("[nest] superseded by run_")),
          );

          const waiting = yield* start([]);
          // From a client of the store: its turn takes no steer, so it is queued, once for its key.
          const steer = ["steer", waiting.id, "go", "on", "--idempotency-key", "k"];
          yield* run([...steer, "--root", PROJECT]);
          yield* run([...steer, "--root", PROJECT]);
          const queued = (yield* errors).flatMap(
            (line) => /: queued as run (run_\S+)$/.exec(line)?.[1] ?? [],
          );
          assert.strictEqual(queued.length, 2);
          assert.strictEqual(queued[0], queued[1]);
          yield* run(["cancel", queued[0] ?? "", "--root", PROJECT]);
          yield* run(["cancel", waiting.id, "--root", PROJECT]);
          yield* Fiber.await(waiting.fiber);
          assert.include(yield* errors, "[nest] cancelled by user cli");
        }),
      );

      it.effect("workspace ls lists none, and workspace rm refuses an unknown id", () =>
        Effect.gen(function* () {
          yield* run(["workspace", "ls", "--root", PROJECT]);
          assert.include((yield* TestConsole.errorLines).map(String), "[nest] no worktrees");
          const error = yield* Effect.flip(run(["workspace", "rm", "wt_nope", "--root", PROJECT]));
          assert.match(String(error), /Workspace wt_nope: there is no such workspace/);
        }),
      );

      it.effect("serve reads PORT as config, and refuses one that is not a port", () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            run(["serve", "--root", PROJECT]).pipe(
              Effect.provide(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PORT: "web" } })),
              ),
            ),
          );
          assert.match(String(error), /PORT/);
        }),
      );

      it.effect("serve answers Nest's routes with the token it prints, until it is stopped", () =>
        Effect.gen(function* () {
          const port = yield* freePort;
          const server = yield* Effect.forkChild(
            run(["serve", "--root", PROJECT, "--port", String(port)]),
          );
          const url = `http://127.0.0.1:${port}/runs/run_nope`;
          const response = yield* Effect.promise(async () => {
            for (let attempt = 0; ; attempt++) {
              try {
                return await fetch(url);
              } catch (error) {
                if (attempt > 50) {
                  throw error;
                }
                await new Promise((resolve) => {
                  setTimeout(resolve, 50);
                });
              }
            }
          });
          // No token: refused. The generated one is printed, with how to use it.
          assert.strictEqual(response.status, 401);
          const lines = (yield* TestConsole.errorLines).map(String);
          const printed = lines
            .map((line) => /^\[nest\] token \(generated.*\): (\S+)$/.exec(line)?.[1])
            .find((token) => token !== undefined);
          assert.isDefined(printed);
          assert.isTrue(lines.some((line) => line.includes("Authorization: Bearer $NEST_TOKEN")));
          const authorized = yield* Effect.promise(() =>
            fetch(url, { headers: { authorization: `Bearer ${printed}` } }),
          );
          assert.strictEqual(authorized.status, 404);
          yield* Fiber.interrupt(server);
        }),
      );

      it.effect("serve takes NEST_TOKEN, or its old name NEST_MCP_TOKEN with a warning", () =>
        Effect.gen(function* () {
          const port = yield* freePort;
          const server = yield* Effect.forkChild(
            run(["serve", "--root", PROJECT, "--port", String(port)]).pipe(
              Effect.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { NEST_MCP_TOKEN: "old-secret" } }),
                ),
              ),
            ),
          );
          const url = `http://127.0.0.1:${port}/runs/run_nope`;
          const response = yield* Effect.promise(async () => {
            for (let attempt = 0; ; attempt++) {
              try {
                return await fetch(url, { headers: { authorization: "Bearer old-secret" } });
              } catch (error) {
                if (attempt > 50) {
                  throw error;
                }
                await new Promise((resolve) => {
                  setTimeout(resolve, 50);
                });
              }
            }
          });
          assert.strictEqual(response.status, 404);
          const lines = (yield* TestConsole.errorLines).map(String);
          assert.isTrue(
            lines.some((line) => line.includes("NEST_MCP_TOKEN is read as NEST_TOKEN")),
          );
          assert.isFalse(lines.some((line) => line.includes("old-secret")));
          yield* Fiber.interrupt(server);
        }),
      );

      it.effect("serve refuses --no-auth on a host that is not loopback", () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            run(["serve", "--root", PROJECT, "--host", "0.0.0.0", "--no-auth"]),
          );
          assert.match(String(error), /--no-auth serves only a loopback host/);
        }),
      );
    },
  );

  it.effect("activity names each subagent once, and how it ended unless it answered", () =>
    Effect.gen(function* () {
      const log = activity(yield* Console.Console);
      const onEvent = (event: Events.Fields) =>
        log.onEvent({
          live: true,
          at: "2026-12-10T09:00:00.000Z",
          project: "default",
          thread: "thr_x",
          run: "run_x",
          after: 0,
          event,
        });
      const updated = (agent: string, fields: Readonly<Record<string, string>>) =>
        onEvent({ type: "subagent.updated", agent, ...fields });
      for (const agent of ["s1", "s2"]) {
        updated(agent, { title: `Verify ${agent}`, state: "running" });
        updated(agent, { launch: "call", prompt: "Refute it." });
      }
      onEvent({ type: "message.delta", item: "m1", text: "Wait" });
      onEvent({ type: "message.delta", item: "m2", agent: "s1", text: "Mine\n" });
      onEvent({ type: "message.completed", item: "m2", agent: "s1", text: "Mine\n" });
      onEvent({ type: "message.delta", item: "m1", text: "ing." });
      updated("s1", { state: "idle", stopReason: "end_turn" });
      updated("s2", { state: "idle", stopReason: "error", error: "boom" });
      assert.deepStrictEqual(yield* TestConsole.errorLines, [
        "[subagent] Verify s1",
        "[subagent] Verify s2",
        "Waiting.",
        "[subagent] Verify s2 (boom)",
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("activity shows rejections, problems, pauses and the effort", () =>
    Effect.gen(function* () {
      const log = activity(yield* Console.Console);
      const onEvent = (event: Events.Fields) =>
        log.onEvent({
          live: true,
          at: "2026-12-10T09:00:00.000Z",
          project: "default",
          thread: "thr_x",
          run: "run_x",
          after: 0,
          event,
        });
      onEvent({ type: "session.updated", effort: "high" });
      onEvent({
        type: "session.updated",
        model: "opus",
        modelName: "Opus 5.5",
        effort: "medium",
        effortName: "Medium",
      });
      onEvent({ type: "session.updated", notice: "Pi has no thinking level huge." });
      onEvent({ type: "result.rejected", attempt: 1, by: "check", failures: ["a", "b"] });
      onEvent({ type: "problem.reported", problem: "README.md is missing." });
      onEvent({ type: "run.paused", reason: "usage_limit", until: "2026-12-10T10:00:00.000Z" });
      onEvent({ type: "run.resumed" });
      assert.deepStrictEqual(yield* TestConsole.errorLines, [
        "[nest] effort high",
        "[nest] on Opus 5.5, effort Medium",
        "[nest] Pi has no thinking level huge.",
        "[nest] result 1 rejected (check): a; b",
        "[nest] problem: README.md is missing.",
        "[nest] paused for a usage limit until 2026-12-10T10:00:00.000Z",
        "[nest] resumed",
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});

/**
 * `nest` in an empty directory, as a user runs it: no config, no agent. Claude Code and Codex are
 * not on its PATH; Pi is, as the fake Pi.
 */
describe("cli with no config", () => {
  const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "nest-empty-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  mkdirSync(bin);
  mkdirSync(project);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PI}" "$@"\n`);
  chmodSync(join(bin, "pi"), 0o755);
  const nest = (...args: Array<string>) =>
    execFileSync(process.execPath, [BIN, ...args], {
      cwd: project,
      encoding: "utf8",
      env: { HOME: dir, PATH: bin, FAKE_PI_DIR: dir },
    });

  it("lists the built-in harnesses, and runs a message on the one that is there", () => {
    const table = nest("catalog");
    assert.match(table, /^claude \(Claude Code\) {2}unavailable: Claude Code is not installed/m);
    assert.match(table, /^codex \(Codex\) {2}unavailable/m);
    assert.match(table, /^pi \(Pi 1\.8\.0\) {2}available/m);
    assert.match(table, /pi\/anthropic\/claude-haiku {2}Claude Haiku/);
    const entries = JSON.parse(nest("catalog", "--json")) as Array<{
      name: string;
      available: boolean;
      models: Array<{ id: string }>;
    }>;
    assert.deepStrictEqual(
      entries.map((entry) => [entry.name, entry.available]),
      [
        ["claude", false],
        ["codex", false],
        ["pi", true],
      ],
    );
    const said = nest("run", "hello", "there");
    assert.match(said, /hello there/);
  }, 60_000);

  it("saves a default model, which the next run goes to", () => {
    assert.strictEqual(nest("model", "get", "--json").trim(), "null");
    assert.strictEqual(
      nest("model", "set", "pi/anthropic/claude-haiku").trim(),
      "pi/anthropic/claude-haiku",
    );
    assert.strictEqual(nest("model", "get").trim(), "pi/anthropic/claude-haiku");
    assert.match(nest("catalog"), /^saved default: pi\/anthropic\/claude-haiku$/m);
    const ran = JSON.parse(nest("run", "hello", "--json")) as { model: string };
    assert.strictEqual(ran.model, "pi/anthropic/claude-haiku");
    nest("model", "clear");
    assert.strictEqual(nest("model", "get", "--json").trim(), "null");
  }, 60_000);

  it("refuses nest serve with an empty --token", () => {
    let failed = false;
    try {
      execFileSync(process.execPath, [BIN, "serve", "--host", "0.0.0.0", "--token", ""], {
        cwd: project,
        encoding: "utf8",
        env: { HOME: dir, PATH: bin },
        stdio: "pipe",
      });
    } catch (error) {
      failed = true;
      assert.match(String((error as { stderr?: string }).stderr ?? error), /empty/i);
    }
    assert.isTrue(failed);
  });
});
