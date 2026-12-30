import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import type * as Store from "@nest/core/Store";

import { cli } from "../src/cli.ts";
import { PROJECT, freePort, withoutTimeLimit } from "./helpers.ts";

const run = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })([...args]);

// The project's store is a SQLite file in it: each run of the suite starts with none.
beforeAll(() => {
  rmSync(join(PROJECT, ".nest"), { recursive: true, force: true });
});

describe("cli", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, TestConsole.layer), { excludeTestServices: true })(
    (it) => {
      // Good test. Caught: the last lines of a run were cut off.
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
          assert.strictEqual(second.preset, "echo");
          assert.deepStrictEqual(second.model, { provider: "fake", model: "sonnet" });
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
            run(["run", "--preset", "nobody", "hi", "--root", PROJECT]),
          );
          assert.match(String(error), /no preset or job "nobody"/);
          assert.isTrue(
            (yield* TestConsole.errorLines).some((line) =>
              /\[nest\] There is no preset or job/.test(String(line)),
            ),
          );
        }),
      );

      it.effect(
        "run takes models as provider/model@effort, with --effort for those that say none",
        () =>
          Effect.gen(function* () {
            const root = ["--root", PROJECT];
            const modelsOf = (...args: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                yield* run(["run", "echo", "hi", "there", ...root, "--json", ...args]);
                const said: { readonly thread: string } = JSON.parse(
                  String((yield* TestConsole.logLines).at(-1)),
                );
                yield* run(["thread", "show", said.thread, "--json", ...root]);
                const shown: { readonly runs: ReadonlyArray<Store.Run> } = JSON.parse(
                  String((yield* TestConsole.logLines).at(-1)),
                );
                return shown.runs[0]?.models;
              });
            const sonnet = { provider: "fake", model: "sonnet" };
            assert.deepStrictEqual(yield* modelsOf("--model=fake/sonnet"), [sonnet]);
            assert.deepStrictEqual(yield* modelsOf("--model=fake"), [
              { provider: "fake", model: "default" },
            ]);
            assert.deepStrictEqual(
              yield* modelsOf("--model=fake/sonnet@low", "--model=fake/sonnet", "--effort=high"),
              [
                { ...sonnet, options: { effort: "low" } },
                { ...sonnet, options: { effort: "high" } },
              ],
            );
          }),
      );

      it.effect(
        "run refuses a model that is none, a provider it does not know, and an effort alone",
        () =>
          Effect.gen(function* () {
            const refused = (...args: ReadonlyArray<string>) =>
              Effect.map(Effect.flip(run(["run", "hi", "--root", PROJECT, ...args])), String);
            for (const bad of ["/sonnet", "fake/", "fake/sonnet@", "@high"]) {
              assert.include(yield* refused(`--model=${bad}`), `"${bad}" is not a model`);
            }
            assert.match(yield* refused("--effort=high"), /--effort goes with --model/);
            assert.match(yield* refused("--model=nobody/x"), /Nest has no provider "nobody"/);
            assert.match(
              yield* Effect.map(
                Effect.flip(
                  run([
                    "schedule",
                    "add",
                    "x",
                    "--every=1 hour",
                    "--effort=high",
                    "--root",
                    PROJECT,
                  ]),
                ),
                String,
              ),
              /--effort goes with --model/,
            );
          }),
      );

      it.effect("signal sends one, once for an id", () =>
        Effect.gen(function* () {
          const send = (payload: string) =>
            Effect.andThen(
              run(["signal", "deployed", payload, "--id", "d1", "--root", PROJECT, "--json"]),
              Effect.map(TestConsole.logLines, (lines) => {
                const signal: Partial<Store.Signal> = JSON.parse(String(lines.at(-1)));
                return signal;
              }),
            );
          const first = yield* send(`{"ok":true}`);
          assert.deepStrictEqual([first.name, first.payload], ["deployed", { ok: true }]);
          assert.deepStrictEqual(yield* send(`{"ok":false}`), first);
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
            preset: "echo",
            message: "Follow the skill",
            name: "Nightly",
            cron: "0 3 * * *",
            timezone: "Asia/Almaty",
            context: "fresh",
            workspace: "worktree",
            model: { provider: "fake", model: "sonnet", options: { effort: "high" } },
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

      it.effect("thread ls, show, archive and rm", () =>
        Effect.gen(function* () {
          const key = randomUUID();
          const root = ["--root", PROJECT];
          yield* run(["run", "echo", "first", ...root, "--key", key, "--title", "A title"]);

          yield* run(["thread", "ls", ...root, "--json"]);
          const threads: Array<{
            id: string;
            key?: string;
            title: string;
            status: string;
            runs: number;
          }> = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
          const summary = threads.find((entry) => entry.key === key);
          assert.deepInclude(summary, { title: "A title", status: "idle", runs: 1 });
          const thread = summary?.id ?? "";

          yield* run(["thread", "show", thread, ...root]);
          const shown = (yield* TestConsole.logLines).map(String).join("\n");
          assert.include(shown, `${thread} ${key}: A title`);
          assert.match(shown, /^run_\S+ {2}succeeded {2}echo {2}fake\/sonnet/m);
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
          yield* run(["thread", "ls", ...root, "--json"]);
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
          const dropped = yield* Effect.flip(
            run(["steer", waiting.id, "now", "--now-only", "--root", PROJECT]),
          );
          assert.match(String(dropped), /took the message, and it was not queued/);
          yield* run(["cancel", queued[0] ?? "", "--root", PROJECT]);
          yield* run(["cancel", waiting.id, "--root", PROJECT]);
          yield* Fiber.await(waiting.fiber);
          assert.include(yield* errors, "[nest] cancelled by user cli");
        }),
      );

      it.effect("refuses options that contradict each other, or are not NAME=value, once", () =>
        Effect.gen(function* () {
          const root = ["--root", PROJECT];
          const both = yield* Effect.flip(
            run(["run", "hi", "--worktree=main", "--workspace=/tmp", ...root]),
          );
          assert.match(String(both), /--worktree or --workspace, not both/);
          const newOne = yield* Effect.flip(
            run(["run", "hi", "--branch=x", "--workspace=current", ...root]),
          );
          assert.match(String(newOne), /--branch, --base and --fetch are for a new worktree/);
          const idle = yield* Effect.flip(run(["workspace", "clean", "--idle=ages", ...root]));
          assert.match(String(idle), /--idle is a length of time/);
          const folder = yield* Effect.flip(
            run(["machine", "add", "box", "--url=https://x", "--directory=/a", ...root]),
          );
          assert.match(String(folder), /--directory goes with --ssh/);
          yield* Effect.flip(run(["provider", "add", "p", "--kind=pi", "--env=nothing", ...root]));
          const lines = (yield* TestConsole.errorLines).map(String);
          assert.lengthOf(
            lines.filter((line) => line.includes("NAME=")),
            1,
          );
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

      it.effect("serve takes NEST_TOKEN, and does not print it", () =>
        Effect.gen(function* () {
          const port = yield* freePort;
          const server = yield* Effect.forkChild(
            run(["serve", "--root", PROJECT, "--port", String(port)]).pipe(
              Effect.provide(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NEST_TOKEN: "old-secret" } })),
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
});
