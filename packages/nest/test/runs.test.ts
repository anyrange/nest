// Several processes on one store: a worker that runs the runs, clients that write commands for it
// and read what it stores, a worker that dies and the one that takes over. Each Nest here plays a
// process; two on one SQLite file share the store, as two processes would.
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Errors from "@nest/core/Errors";
import { HarnessError } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import * as Preset from "@nest/core/Preset";
import type * as Project from "../src/project/index.ts";
import { scriptedEffect } from "../src/testing.ts";
import type { Script } from "../src/testing.ts";
import { answered, PROJECT, projectLayer, killedWorker, lastLine, withNest } from "./helpers.ts";

const script: Script = (turn) =>
  Effect.gen(function* () {
    const command = lastLine(turn.prompt);
    // A run taken up after its worker died is told its turn was cut off.
    if (turn.prompt.includes("was cut off")) {
      return `resumed ${command}`;
    }
    if (command === "wait") {
      return yield* Effect.never;
    }
    if (command === "edit") {
      return (yield* turn.ask({ kind: "edit", title: "Edit README.md" }))?.outcome ?? "released";
    }
    if (command === "typed") {
      turn.say("Looking it up.");
      yield* turn.callTool("submit_result", { answer: "stored", count: 3 });
      return "Done.";
    }
    if (command === "limit") {
      return yield* new HarnessError({
        kind: "usage_limit",
        harness: "s",
        reason: "failed",
        cause: new Error("429 secret stderr"),
      });
    }
    return command;
  });

const harness = scriptedEffect(script);
const scripted = { provider: "s", model: "default" };

const config: Project.Config = {
  providers: { s: harness.harness },
  model: scripted,
  maxPause: 0,
};

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-runs-")), "nest.db");

/** A Nest on the store in `database`, as `role`. */
const on = (database: string, overrides: Partial<Project.Config> = {}) =>
  projectLayer({
    root: PROJECT,
    config: { ...config, ...overrides },
    database,
  });

const until = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  effect.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }));

/** Runs `effect` in a client of the store in `database`. */
const asClient =
  (database: string) =>
  <A, E>(effect: Effect.Effect<A, E, Nest.Nest>) =>
    effect.pipe(Effect.provide(on(database, { role: "client" })));

describe("a worker and its clients on one store", () => {
  it.live("a client's dispatch runs on the worker; the client reads what it stores", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const worker = yield* Nest.Nest;
      assert.strictEqual(yield* worker.role, "worker");
      const key = randomUUID();
      const { id, thread } = yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        assert.strictEqual(yield* client.role, "client");
        const run = yield* client.dispatch("typed", {
          key,
          message: "typed",
          title: "Typed",
        });
        const result = yield* run.await;
        assert.deepStrictEqual(result.output, { answer: "stored", count: 3 });
        assert.strictEqual(result.text, "Done.");
        // Its events, from the store: no deltas, which only the worker's process sees.
        const types = yield* run.events().pipe(
          Stream.map(({ event }) => event.type),
          Stream.runCollect,
        );
        assert.deepStrictEqual(types, [
          "run.started",
          "attempt.started",
          "turn.started",
          "message.completed",
          "message.completed",
          "turn.completed",
          "run.succeeded",
        ]);
        assert.deepInclude(Option.getOrThrow(yield* client.runs.read(run.id)), {
          state: "succeeded",
          model: scripted,
          text: "Done.",
          output: { answer: "stored", count: 3 },
        });
        assert.deepStrictEqual(
          (yield* client.runs.list({ thread: run.thread })).map(({ id }) => id),
          [run.id],
        );
        assert.isTrue(Option.isNone(yield* client.runs.handle("run_nope")));
        return { id: run.id, thread: run.thread };
      }).pipe(asClient(database));
      // The worker reads the same.
      const read = Option.getOrThrow(yield* worker.threads.read(thread));
      assert.deepInclude(read.thread, {
        key,
        title: "Typed",
        runs: 1,
      });
      assert.strictEqual(read.runs[0]?.preset, "typed");
      assert.deepStrictEqual(
        read.runs.map((run) => run.id),
        [id],
      );
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("a failed run's error is read back as the same error, without its cause", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const { error, thread } = yield* Effect.gen(function* () {
        const run = yield* Nest.dispatch("echo", { message: "limit" });
        return { error: yield* Effect.flip(run.await), thread: run.thread };
      }).pipe(asClient(database));
      assert.strictEqual(error._tag, "ModelsExhausted");
      assert.match(error.message, /s: usage_limit: s hit its usage limit/);
      assert.notMatch(JSON.stringify(error), /secret stderr/);
      // Stored with its message, for a client that knows none of its fields.
      const nest = yield* Nest.Nest;
      const [row] = yield* nest.runs.list({ thread });
      assert.deepInclude(row?.error, { _tag: "ModelsExhausted", message: error.message });
      const timeline = yield* nest.threads.timeline(thread);
      assert.deepInclude(timeline.runs[0]?.error, { message: error.message });
      assert.deepStrictEqual(timeline.runs[0]?.model, scripted);
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("an idempotency key finds the run another process started, or none once released", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const idempotencyKey = randomUUID();
      const first = yield* Nest.dispatch("echo", {
        message: "one",
        idempotencyKey,
      });
      yield* first.await;
      const again = yield* Nest.dispatch("echo", {
        message: "one",
        idempotencyKey,
      }).pipe(asClient(database));
      assert.strictEqual(again.id, first.id);
      // A key `once`: never run again, whatever its run ended in.
      const once = randomUUID();
      const failed = yield* Nest.dispatch("echo", {
        message: "limit",
        idempotencyKey: once,
        idempotency: "once",
      });
      yield* Effect.flip(failed.await);
      const retried = yield* Nest.dispatch("echo", {
        message: "limit",
        idempotencyKey: once,
        idempotency: "once",
      }).pipe(asClient(database));
      assert.strictEqual(retried.id, failed.id);
      // A key `retry` (the default) is released by a failure: a new run.
      const retry = randomUUID();
      const failing = yield* Nest.dispatch("echo", {
        message: "limit",
        idempotencyKey: retry,
      });
      yield* Effect.flip(failing.await);
      const next = yield* Nest.dispatch("echo", {
        message: "two",
        idempotencyKey: retry,
      });
      assert.notStrictEqual(next.id, failing.id);
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("a blank idempotency key is no key: each dispatch with one runs", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const first = yield* Nest.dispatch("echo", { message: "one", idempotencyKey: "" });
      yield* first.await;
      const second = yield* Nest.dispatch("echo", { message: "two", idempotencyKey: " " });
      assert.notStrictEqual(second.id, first.id);
      assert.strictEqual((yield* second.await).text, "two");
      const [row] = yield* (yield* Nest.Nest).runs.list({ thread: first.thread });
      assert.isUndefined(row?.idempotencyKey);
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("a client answers a request, and cancels a run, running or queued", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const asking = yield* Nest.dispatch("echo", {
        message: "edit",
        permissions: "ask",
      });
      yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        const [request] = yield* until(
          client.requests.list({ run: asking.id }),
          (pending) => pending.length > 0,
        );
        assert.strictEqual(request?.kind, "approval");
        yield* client.requests.answer(request?.id ?? "", {
          outcome: "allow_once",
        });
        const gone = yield* Effect.flip(
          client.requests.answer(request?.id ?? "", { outcome: "reject" }),
        );
        assert.strictEqual(gone._tag, "UnknownRequest");
      }).pipe(asClient(database));
      assert.strictEqual((yield* asking.await).text, "allow_once");

      // One thread runs one run at a time: the second waits its turn, queued.
      const key = randomUUID();
      const running = yield* Nest.dispatch("echo", { key, message: "wait" });
      const queued = yield* Nest.dispatch("echo", { key, message: "after" });
      yield* until(running.status, (status) => status.state === "running");
      assert.strictEqual((yield* queued.status).state, "queued");
      yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        const cli = { kind: "user", id: "cli" } as const;
        yield* Option.getOrThrow(yield* client.runs.handle(queued.id)).cancel({
          actor: cli,
        });
        yield* Option.getOrThrow(yield* client.runs.handle(running.id)).cancel({
          actor: cli,
          reason: "enough",
        });
      }).pipe(asClient(database));
      const stopped = yield* Effect.flip(running.await);
      assert.deepInclude(stopped, { _tag: "RunCancelled", reason: "enough" });
      assert.deepStrictEqual((stopped as Errors.RunCancelled).by, {
        kind: "user",
        id: "cli",
      });
      assert.strictEqual((yield* Effect.flip(queued.await))._tag, "RunCancelled");
      // The queued one never started a turn.
      assert.notInclude(
        (yield* (yield* Nest.Nest).export({ run: queued.id })).map(({ event }) => event.type),
        "turn.started",
      );
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("a client's dispatch supersedes the worker's run with the same supersede key", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const key = randomUUID();
      const first = yield* Nest.dispatch("echo", {
        key,
        message: "wait",
        supersede: "head",
      });
      yield* until(first.status, (status) => status.state === "running");
      const second = yield* Nest.dispatch("echo", {
        key,
        message: "next",
        supersede: "head",
      }).pipe(asClient(database));
      const cancelled = yield* Effect.flip(first.await);
      assert.deepInclude(cancelled, {
        _tag: "RunCancelled",
        reason: "superseded",
        supersededBy: second.id,
      });
      const next = Option.getOrThrow(yield* (yield* Nest.Nest).runs.handle(second.id));
      assert.strictEqual((yield* next.await).text, "next");
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("a second would-be worker is refused; an auto one is a client", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const refused = yield* Effect.flip(
        Layer.build(on(database, { role: "worker" })).pipe(Effect.scoped),
      );
      assert.instanceOf(refused, Errors.WorkerUnavailable);
      assert.match(refused.message, /Another process is this store's worker/);
      const role = yield* Effect.gen(function* () {
        return yield* (yield* Nest.Nest).role;
      }).pipe(Effect.provide(on(database, { role: "auto" })));
      assert.strictEqual(role, "client");
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });

  it.live("events() follows every run, from any process; readEvents pages", () => {
    const database = fresh();
    return Effect.gen(function* () {
      const project = `p-${randomUUID().slice(0, 8)}`;
      // A client follows from before the runs start, and stays open until both have ended.
      yield* Effect.gen(function* () {
        const client = yield* Nest.Nest;
        const follower = yield* client
          .events({ project, types: ["run.succeeded"] })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        const one = yield* Nest.dispatch("echo", { project, message: "one" });
        const two = yield* Nest.dispatch("echo", { project, message: "two" });
        yield* one.await;
        yield* two.await;
        const followed = yield* Fiber.join(follower);
        assert.deepStrictEqual(
          followed.map((event) => ("run" in event ? event.run : undefined)),
          [one.id, two.id],
        );
      }).pipe(asClient(database));
      const nest = yield* Nest.Nest;
      // The worker's own feed replays them too.
      const replayed = yield* nest
        .events({ project, types: ["run.succeeded"] })
        .pipe(Stream.take(2), Stream.runCollect);
      const ids = replayed.map((event) => ("run" in event ? event.run : undefined));
      const first = yield* nest.readEvents({
        project,
        types: ["run.succeeded"],
        limit: 1,
      });
      assert.strictEqual(first.length, 1);
      const rest = yield* nest.readEvents({
        project,
        types: ["run.succeeded"],
        after: first[0]?.gseq ?? 0,
      });
      assert.deepStrictEqual(
        [...first, ...rest].map(({ run }) => run),
        ids,
      );
    }).pipe(Effect.provide(on(database, { role: "worker" })));
  });
});

describe("a worker that dies", () => {
  it.live(
    "leaves its lease to run out; a client takes over and recovers by onInterrupted",
    () => {
      const database = fresh();
      return Effect.gen(function* () {
        // The worker, in its own process, killed once both its runs are running.
        const runs = JSON.parse(
          yield* Effect.promise(() => killedWorker("worker.ts", database, "1500")),
        ) as { echo: string; writer: string };
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          // Its lease holds a while: this process starts as a client, and takes over once it runs out.
          assert.strictEqual(yield* nest.role, "client");
          yield* until(nest.role, (role) => role === "worker");
          const echo = Option.getOrThrow(yield* nest.runs.handle(runs.echo));
          const writer = Option.getOrThrow(yield* nest.runs.handle(runs.writer));
          // `echo` (no access) is resumed, told its turn was cut off; `writer` is reported.
          assert.strictEqual((yield* echo.await).text, "resumed wait");
          const interrupted = yield* Effect.flip(writer.await);
          assert.instanceOf(interrupted, Errors.RunInterrupted);
          const attempts = (yield* nest.export({ run: runs.echo })).filter(
            ({ event }) => event.type === "attempt.started",
          );
          assert.strictEqual(attempts.length, 2);
        }).pipe(Effect.provide(on(database, { role: "auto", lease: 300 })));
      });
    },
    20_000,
  );

  it.live(
    "a paused run holds no fiber: the outbox resumes it at its reset, in a later worker",
    () => {
      const database = fresh();
      let calls = 0;
      const limited = scriptedEffect((turn) =>
        Effect.suspend(() => {
          calls += 1;
          return calls === 1
            ? Effect.fail(
                new HarnessError({
                  kind: "usage_limit",
                  harness: "s",
                  reason: "failed",
                  // In seconds since the epoch, as harnesses report it.
                  resetsAt: (Date.now() + 2000) / 1000,
                }),
              )
            : Effect.succeed(`after the reset: ${lastLine(turn.prompt)}`);
        }),
      );
      const pausing = { providers: { s: limited.harness }, maxPause: 60_000 };
      return Effect.gen(function* () {
        const id = yield* Effect.gen(function* () {
          const run = yield* Nest.dispatch("echo", { message: "hello" });
          const paused = yield* until(run.status, (status) => status.state === "paused");
          assert.isDefined(paused.pausedUntil);
          return run.id;
        }).pipe(Effect.provide(on(database, { ...pausing, role: "worker" })));
        // That worker stopped while the run was paused; the next one resumes it at its reset.
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = Option.getOrThrow(yield* nest.runs.handle(id));
          assert.strictEqual((yield* run.status).state, "paused");
          assert.strictEqual((yield* run.await).text, "after the reset: hello");
          const types = (yield* nest.export({ run: id })).map(({ event }) => event.type);
          assert.includeMembers(types, ["run.paused", "run.resumed", "run.succeeded"]);
        }).pipe(Effect.provide(on(database, { ...pausing, role: "worker" })));
        assert.strictEqual(calls, 2);
      });
    },
  );
});

describe("thread identity", () => {
  it.live("a time limit that is none is refused, by its name", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      for (const [name, given] of [
        ["maxPause", "Infinity"],
        ["idleTimeout", "soon"],
        ["turnTimeout", -1],
      ] as const) {
        const refused = yield* Effect.flip(
          nest.dispatch("echo", { message: "x", [name]: given as Duration.Input }),
        );
        assert.deepInclude(refused, { _tag: "InvalidDispatch", reason: "invalid_time" });
        assert.include(refused.message, name);
      }
      assert.deepStrictEqual(yield* nest.runs.list(), []);
    }).pipe(withNest(scriptedEffect(() => Effect.succeed("done")))),
  );

  it.live("a key names one thread of its project, whichever preset works on it", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const key = randomUUID();
      const first = yield* Nest.dispatch("echo", { key, message: "one" });
      assert.match(first.thread, /^thr_/);
      assert.strictEqual(first.project, "default");
      const same = yield* Nest.dispatch("echo", { key, message: "two" });
      assert.strictEqual(same.thread, first.thread);
      const byId = yield* Nest.dispatch("echo", {
        thread: first.thread,
        message: "three",
      });
      assert.strictEqual(byId.thread, first.thread);
      // Another preset's message with the key is on the same thread; another project's is not.
      const typed = yield* Nest.dispatch("typed", { key, message: "typed" });
      assert.strictEqual(typed.thread, first.thread);
      const elsewhere = yield* Nest.dispatch("echo", {
        key,
        project: "other",
        message: "x",
      });
      assert.notStrictEqual(elsewhere.thread, first.thread);
      assert.strictEqual(elsewhere.project, "other");
      // A thread id is for its own project; with a key, it is one or the other.
      const reasonOf = (options: Nest.DispatchOptions) =>
        Effect.map(Effect.flip(Nest.dispatch("echo", options)), (error) =>
          error._tag === "InvalidDispatch" ? error.reason : error._tag,
        );
      assert.strictEqual(
        yield* reasonOf({
          thread: first.thread,
          project: "other",
          message: "x",
        }),
        "wrong_project",
      );
      assert.strictEqual(
        yield* reasonOf({ thread: first.thread, key, message: "x" }),
        "thread_and_key",
      );
      assert.strictEqual(yield* reasonOf({ thread: "thr_nope", message: "x" }), "ThreadError");
      // Neither: a new thread each time.
      const a = yield* Nest.dispatch("echo", { message: "a" });
      const b = yield* Nest.dispatch("echo", { message: "b" });
      assert.notStrictEqual(a.thread, b.thread);
      // A deleted thread's key is free again.
      for (const run of [first, same, byId, typed]) {
        yield* run.await;
      }
      yield* nest.threads.remove(first.thread);
      const fresh = yield* Nest.dispatch("echo", { key, message: "again" });
      assert.notStrictEqual(fresh.thread, first.thread);
      yield* fresh.await;
    }).pipe(Effect.provide(on(fresh()))),
  );

  it.live(
    "two presets work one thread: each has its own, and a message that names none goes on",
    () => {
      const heard: Array<{ readonly message: string; readonly instructions: string }> = [];
      const worker = scriptedEffect((turn) =>
        Effect.sync(() => {
          const message = lastLine(turn.prompt);
          heard.push({ message, instructions: turn.instructions });
          return `did ${message}`;
        }),
      );
      const builder = Preset.make({
        name: "builder",
        instructions: "ROLE:builder",
        access: "workspace",
      });
      const reviewer = Preset.make({
        name: "reviewer",
        instructions: "ROLE:reviewer",
        access: "read",
      });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const built = yield* answered(nest, "builder", { key: "pr-1", message: "build" });
        const reviewed = yield* answered(nest, "reviewer", { key: "pr-1", message: "review" });
        const again = yield* nest.dispatch({ thread: built.thread, message: "again" });
        yield* again.await;
        const fixed = yield* answered(nest, "builder", { thread: built.thread, message: "fix" });
        assert.deepStrictEqual(
          [reviewed.thread, again.thread, fixed.thread],
          [built.thread, built.thread, built.thread],
        );
        assert.deepStrictEqual(
          heard.map(({ message, instructions }) => [message, /ROLE:(\w+)/.exec(instructions)?.[1]]),
          [
            ["build", "builder"],
            ["review", "reviewer"],
            ["again", "reviewer"],
            ["fix", "builder"],
          ],
        );
        // One session for both, opened again when the preset changes, and not for "again".
        assert.deepStrictEqual(
          worker.opened.map(({ resume, access }) => [resume, access.level]),
          [
            [undefined, "workspace"],
            ["scripted-1", "read"],
            ["scripted-1", "workspace"],
          ],
        );
        const detail = Option.getOrThrow(yield* nest.threads.read(built.thread));
        assert.deepStrictEqual(
          detail.runs.map(({ preset }) => preset),
          ["builder", "reviewer", "reviewer", "builder"],
        );
        assert.notProperty(detail.thread, "preset");
        assert.deepStrictEqual(
          (yield* nest.runs.list({ thread: built.thread, preset: "reviewer" })).map(({ id }) => id),
          [again.id, reviewed.run],
        );
      }).pipe(withNest(worker, {}, [builder, reviewer]));
    },
  );

  it.live("export gives a thread's events and its runs', or a run's, in order", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const key = randomUUID();
      const one = yield* Nest.dispatch("echo", { key, message: "one" });
      yield* one.await;
      const two = yield* Nest.dispatch("echo", { key, message: "two" });
      yield* two.await;
      const thread = yield* nest.export({ thread: one.thread });
      assert.strictEqual(thread[0]?.event.type, "thread.created");
      assert.deepStrictEqual(
        thread.map(({ gseq }) => gseq),
        thread.map(({ gseq }) => gseq).toSorted((a, b) => a - b),
      );
      assert.includeMembers(
        [...new Set(thread.flatMap(({ run }) => (run === undefined ? [] : [run])))],
        [one.id, two.id],
      );
      const run = yield* nest.export({ run: two.id });
      assert.isTrue(run.every((event) => event.run === two.id));
      assert.strictEqual(run[0]?.event.type, "run.started");
      assert.strictEqual(run.at(-1)?.event.type, "run.succeeded");
      const missing = yield* Effect.flip(nest.export({ run: "run_nope" }));
      assert.strictEqual(missing._tag, "UnknownRun");
    }).pipe(Effect.provide(on(fresh()))),
  );
});

describe("the history a new session is told", () => {
  it.live("includes the run's own turns and steers so far, after a failover", () => {
    const prompts: Array<string> = [];
    // The first model answers without the result, and hits its limit when asked for it.
    const first = scriptedEffect((turn) =>
      Effect.gen(function* () {
        if (lastLine(turn.prompt) === "count") {
          const steered = yield* turn.steered;
          return `counted, ${steered.text}`;
        }
        return yield* new HarnessError({
          kind: "usage_limit",
          harness: "a",
          reason: "failed",
        });
      }),
    );
    const second = scriptedEffect((turn) =>
      Effect.gen(function* () {
        prompts.push(turn.prompt);
        yield* turn.callTool("submit_result", { answer: "seven", count: 7 });
        return "Seven.";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* Nest.dispatch("typed", { message: "count" });
      yield* Stream.runHead(nest.events({ run: run.id, types: ["turn.started"] }));
      assert.strictEqual((yield* run.steer("in sevens")).outcome, "accepted");
      const result = yield* run.await;
      assert.deepStrictEqual(result.output, { answer: "seven", count: 7 });
      assert.deepStrictEqual(result.model, { provider: "b", model: "default" });
      const [prompt = ""] = prompts;
      // The second model hears the first's turn and the steer, then what it is asked now.
      assert.match(
        prompt,
        /<thread>[\s\S]*User asked the message below\.[\s\S]*User added, while it worked:\n> in sevens[\s\S]* a answered:\n> counted, in sevens[\s\S]*<\/thread>/,
      );
    }).pipe(
      Effect.provide(
        on(fresh(), {
          providers: { a: first.harness, b: second.harness },
          model: [
            { provider: "a", model: "default" },
            { provider: "b", model: "default" },
          ],
        }),
      ),
    );
  });
});
