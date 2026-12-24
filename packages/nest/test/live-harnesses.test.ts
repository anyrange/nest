// The harnesses changed while Nest runs: added, replaced and removed, between runs, during one, and
// with runs waiting that name one that is gone; and what the catalog and the plan usage say after.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as Access from "@nest/core/Access";
import * as Agent from "@nest/core/Agent";
import { NestError } from "@nest/core/adapter";
import * as Harness from "@nest/core/Harness";
import type { Discovery, PlanUsage } from "@nest/core/Harness";
import type * as Nest from "@nest/core/Nest";
import { Nest as NestService } from "@nest/core/Nest";
import { withBuiltins } from "../src/Builtins.ts";
import { acp, claude } from "../src/acp.ts";
import { createNest } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scripted, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedOptions } from "../src/testing.ts";
import { FAKE_ACP } from "./helpers.ts";

const echo = Agent.make({ name: "echo", instructions: "Echo." });
const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-live-")), "nest.db");

const listing = (...models: Array<string>): Discovery => ({
  installed: true,
  auth: "signed_in",
  models: models.map((id) => ({ id, label: id, options: [] })),
  ...(models[0] === undefined ? {} : { defaultModel: models[0] }),
  source: "listing",
});

/**
 * A scripted harness that answers with its own name, and counts what a process of its own would
 * do: started when it is built, stopped when its scope closes, and asked what it is.
 */
const counted = (name: string, options: ScriptedOptions & { readonly script?: Script } = {}) => {
  const counts = { started: 0, stopped: 0, asked: 0 };
  const inner = scriptedEffect(options.script ?? (() => Effect.succeed(name)), options);
  const harness = Harness.define(
    Effect.gen(function* () {
      const built = yield* Harness.build(inner.harness);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          counts.started += 1;
        }),
        () =>
          Effect.sync(() => {
            counts.stopped += 1;
          }),
      );
      const discover = built.discover;
      return {
        ...built,
        ...(discover === undefined
          ? {}
          : {
              discover: Effect.suspend(() => {
                counts.asked += 1;
                return discover;
              }),
            }),
      };
    }),
  );
  return { harness, counts, opened: inner.opened, prompts: inner.prompts };
};

const open = (options: Nest.Options) =>
  Effect.map(Layer.build(layer({ agents: [echo], maxPause: 60_000, ...options })), (context) =>
    Context.get(context, NestService),
  );

const until = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
  within: Duration.Input = "5 seconds",
) =>
  effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeoutOrElse({
      duration: within,
      orElse: () => Effect.die(new Error("The condition was not met in time.")),
    }),
  );

/** Waits for a harness to stop: a run settles a moment before it lets go of its harnesses. */
const stopped = ({ counts }: ReturnType<typeof counted>) =>
  until(
    Effect.sync(() => counts.stopped),
    (times) => times === 1,
  );

const stateOf = (nest: NestService["Service"], id: string) =>
  Effect.map(nest.runs.read(id), (run) => Option.getOrThrow(run).state);

/** A run's end by its id, which fails as its `await` does. */
const ended = (nest: NestService["Service"], id: string) =>
  Effect.flatMap(nest.run(id), (run) =>
    Option.getOrThrow(run).await.pipe(
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.die(new Error(`Run ${id} did not end in time.`)),
      }),
    ),
  );

/** What a run that no model could answer says of each. */
const attemptsOf = (nest: NestService["Service"], id: string) =>
  Effect.map(Effect.flip(ended(nest, id)), (error) => {
    assert.strictEqual(error._tag, "ModelsExhausted");
    return error._tag === "ModelsExhausted"
      ? error.attempts.map(({ model, kind }) => [model, kind])
      : [];
  });

describe("names and order", () => {
  it.live("a harness is added after those given and before the built-in ones", () =>
    Effect.gen(function* () {
      const nest = yield* open({
        harnesses: withBuiltins({ a: counted("a").harness, antigravity: false, pi: false }),
      });
      assert.deepStrictEqual(yield* nest.harnesses.names, ["a", "claude", "codex"]);
      yield* nest.harnesses.set("b", counted("b").harness);
      assert.deepStrictEqual(yield* nest.harnesses.names, ["a", "b", "claude", "codex"]);
      // One of the host's keeps its place; a built-in one the host replaces becomes the host's.
      yield* nest.harnesses.set("a", counted("a2").harness);
      yield* nest.harnesses.set("codex", counted("codex").harness);
      assert.deepStrictEqual(yield* nest.harnesses.names, ["a", "b", "codex", "claude"]);
      yield* nest.harnesses.remove("a");
      yield* nest.harnesses.remove("claude");
      assert.deepStrictEqual(yield* nest.harnesses.names, ["b", "codex"]);
    }).pipe(Effect.scoped),
  );

  it.live("a bad name, a value that is not a harness and an unknown name are refused", () =>
    Effect.gen(function* () {
      const nest = yield* open({ harnesses: { a: counted("a").harness } });
      const bad = yield* Effect.flip(nest.harnesses.set("a/b", counted("b").harness));
      assert.strictEqual(bad.reason, "bad_harness_name");
      const none = yield* Effect.flip(nest.harnesses.set("b", {} as Harness.Definition));
      assert.strictEqual(none.reason, "not_a_harness");
      const unknown = yield* Effect.flip(nest.harnesses.remove("b"));
      assert.strictEqual(unknown._tag, "UnknownHarness");
      assert.deepStrictEqual(yield* nest.harnesses.names, ["a"]);
    }).pipe(Effect.scoped),
  );

  it("is a Promise in the plain API", async () => {
    const nest = await createNest({
      harnesses: { claude: false, codex: false, antigravity: false, pi: false },
    });
    try {
      assert.deepStrictEqual(await nest.harnesses.names(), []);
      await nest.harnesses.set("s", scripted(async () => "hello").harness);
      const settled = await (await nest.dispatch({ message: "hi" })).wait();
      assert.strictEqual(settled.status === "succeeded" ? settled.text : settled.status, "hello");
      await nest.harnesses.remove("s");
      const error: unknown = await nest.harnesses.remove("s").catch((error_: unknown) => error_);
      assert.strictEqual(error instanceof NestError ? error.tag : "", "UnknownHarness");
    } finally {
      await nest.close();
    }
  });
});

describe("a harness in use", () => {
  it.live("a run finishes on the harness it started with, which stops after it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const old = counted("old", {
        script: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as("old"),
          ),
      });
      const next = counted("new");
      const nest = yield* open({ harnesses: { h: old.harness }, models: ["h"] });
      const first = yield* nest.dispatch("echo", { message: "one", key: "k" });
      yield* Deferred.await(started);
      yield* nest.harnesses.set("h", next.harness);
      assert.strictEqual(old.counts.stopped, 0);
      // New work is on the new one, while the old one still runs the first.
      const other = yield* nest.dispatch("echo", { message: "two" });
      assert.strictEqual((yield* ended(nest, other.id)).text, "new");
      assert.strictEqual(yield* stateOf(nest, first.id), "running");
      // The same thread's next message waits for the first, and then is on the new one too.
      const after = yield* nest.dispatch("echo", { message: "three", key: "k" });
      yield* Deferred.succeed(gate, undefined);
      assert.strictEqual((yield* ended(nest, first.id)).text, "old");
      assert.strictEqual((yield* ended(nest, after.id)).text, "new");
      yield* stopped(old);
      assert.deepStrictEqual([old.counts.started, next.counts.started], [1, 1]);
      assert.strictEqual(next.counts.stopped, 0);
    }).pipe(Effect.scoped),
  );

  it.live("a run goes on through its own models on the harnesses it started with", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const a = counted("a", {
        script: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.andThen(
              new Harness.HarnessError({ kind: "provider", harness: "a", reason: "failed" }),
            ),
          ),
      });
      const b = counted("b");
      const nest = yield* open({ harnesses: { a: a.harness, b: b.harness }, models: ["a", "b"] });
      const run = yield* nest.dispatch("echo", { message: "one" });
      yield* Deferred.await(started);
      yield* nest.harnesses.remove("a");
      yield* nest.harnesses.remove("b");
      yield* Deferred.succeed(gate, undefined);
      assert.strictEqual((yield* ended(nest, run.id)).text, "b");
      yield* until(
        Effect.sync(() => [a.counts.stopped, b.counts.stopped]),
        (stopped) => stopped.every((times) => times === 1),
      );
    }).pipe(Effect.scoped),
  );

  it.live("a message on another model or effort goes on in the session open on the thread", () =>
    Effect.gen(function* () {
      const nest = yield* open({
        harnesses: { h: acp({ command: process.execPath, args: [FAKE_ACP], label: "fake" }) },
        models: ["h/opus"],
      });
      const said = (run: { readonly await: Effect.Effect<{ readonly text: string }, unknown> }) =>
        Effect.map(run.await, ({ text }) => JSON.parse(text) as Record<string, unknown>);
      const first = yield* nest.dispatch("echo", { message: "one", options: { effort: "high" } });
      assert.deepInclude(yield* said(first), { model: "opus", effort: "high" });
      const thread = first.thread;
      const lower = yield* nest.dispatch("echo", {
        thread,
        message: "two",
        options: { effort: "low" },
      });
      assert.deepInclude(yield* said(lower), { model: "opus", effort: "low" });
      const other = yield* nest.dispatch("echo", {
        thread,
        message: "three",
        model: "h/sonnet",
        options: { effort: "low" },
      });
      assert.deepInclude(yield* said(other), { model: "sonnet" });
      // No effort, after one: the model's own is not known, so the session is opened again.
      const plain = yield* nest.dispatch("echo", { thread, message: "four", model: "h/opus" });
      yield* plain.await;
      const attempts = yield* Effect.forEach([first, lower, other, plain], (run) =>
        Effect.map(nest.runs.events(run.id), (events) =>
          events.flatMap(({ event }) =>
            event.type === "attempt.started" ? [[event["session"], event["resumed"]]] : [],
          ),
        ),
      );
      const session = attempts[0]?.[0]?.[0];
      assert.deepStrictEqual(attempts.slice(0, 3), [
        [[session, false]],
        [[session, false]],
        [[session, false]],
      ]);
      assert.deepStrictEqual(attempts[3], [[session, true]]);
    }).pipe(Effect.scoped),
  );

  it.live("an agent with two processes, one for subagents, stops both after its last user", () =>
    Effect.gen(function* () {
      const alive = (pid: number) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      for (const change of ["replaced", "removed"] as const) {
        // Each process writes its ID, and then is the agent.
        const started = join(mkdtempSync(join(tmpdir(), "nest-live-acp-")), "pids");
        const pids = () =>
          existsSync(started) ? readFileSync(started, "utf8").trim().split("\n").map(Number) : [];
        const agent = claude({
          command: "/bin/sh",
          args: ["-c", 'echo $$ >> "$0"; exec "$1" "$2"', started, process.execPath, FAKE_ACP],
        });
        const nest = yield* open({
          agents: [echo, Agent.make({ name: "lead", instructions: "Lead.", subagents: true })],
          harnesses: { h: agent },
          models: ["h"],
        });
        const plain = yield* nest.dispatch("echo", { message: "wait" });
        const lead = yield* nest.dispatch("lead", { message: "wait" });
        for (const { id } of [plain, lead]) {
          yield* until(nest.runs.events(id), (events) =>
            events.some(({ event }) => event.type === "turn.started"),
          );
        }
        assert.strictEqual(pids().length, 2);
        yield* change === "replaced"
          ? nest.harnesses.set("h", counted("new").harness)
          : nest.harnesses.remove("h");
        yield* plain.cancel();
        yield* until(stateOf(nest, plain.id), (state) => state === "cancelled");
        // The other run still holds the harness, and both its processes.
        assert.deepStrictEqual(pids().map(alive), [true, true]);
        yield* lead.cancel();
        yield* until(
          Effect.sync(() => pids().some(alive)),
          (any) => !any,
        );
        assert.strictEqual(pids().length, 2);
      }
    }).pipe(Effect.scoped),
  );

  it.live("what a run says of subagents is of the harness it started on", () =>
    Effect.gen(function* () {
      const lead = Agent.make({ name: "lead", instructions: "Lead.", subagents: true });
      for (const change of ["replaced", "removed"] as const) {
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const first = counted("a", {
          script: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(
                new Harness.HarnessError({ kind: "provider", harness: "a", reason: "failed" }),
              ),
            ),
        });
        const nest = yield* open({
          agents: [lead],
          harnesses: { a: first.harness, b: counted("b", { subagents: false }).harness },
          models: ["a", "b"],
        });
        const run = yield* nest.dispatch("lead", { message: "one" });
        yield* Deferred.await(started);
        // Before the run opens its session on `b`: another that has them has the name, or none.
        yield* change === "replaced"
          ? nest.harnesses.set("b", counted("b2").harness)
          : nest.harnesses.remove("b");
        yield* Deferred.succeed(gate, undefined);
        assert.strictEqual((yield* ended(nest, run.id)).text, "b");
        const notices = (yield* nest.runs.events(run.id)).flatMap(({ event }) =>
          event.type === "session.updated" ? [String(event["notice"])] : [],
        );
        assert.deepStrictEqual(notices, [
          "b has no subagents Nest can allow: the agent runs without them.",
        ]);
      }
    }).pipe(Effect.scoped),
  );

  it.live("a thread's idle session does not keep a replaced harness, nor answer the next run", () =>
    Effect.gen(function* () {
      const old = counted("old");
      const next = counted("new");
      const nest = yield* open({ harnesses: { h: old.harness }, models: ["h"] });
      yield* ended(nest, (yield* nest.dispatch("echo", { message: "one", key: "k" })).id);
      assert.strictEqual(old.counts.stopped, 0);
      yield* nest.harnesses.set("h", next.harness);
      yield* stopped(old);
      const run = yield* nest.dispatch("echo", { message: "two", key: "k" });
      assert.strictEqual((yield* ended(nest, run.id)).text, "new");
      assert.strictEqual(old.opened.length, 1);
      assert.strictEqual(next.opened.length, 1);
      // It is told what the thread said on the old one.
      assert.include(next.prompts[0] ?? "", "one");
    }).pipe(Effect.scoped),
  );

  it.live("one never used is never started, and one stopped by its removal can be set again", () =>
    Effect.gen(function* () {
      const unused = counted("unused");
      const used = counted("used");
      const nest = yield* open({ harnesses: { unused: unused.harness, h: used.harness } });
      yield* nest.harnesses.remove("unused");
      assert.deepStrictEqual(unused.counts, { started: 0, stopped: 0, asked: 0 });
      yield* ended(nest, (yield* nest.dispatch({ message: "x", model: "h" })).id);
      yield* nest.harnesses.remove("h");
      yield* stopped(used);
      assert.deepStrictEqual([used.counts.started, used.counts.stopped], [1, 1]);
      yield* nest.harnesses.set("h", used.harness);
      const again = yield* nest.dispatch({ message: "x", model: "h" });
      assert.strictEqual((yield* ended(nest, again.id)).text, "used");
      assert.deepStrictEqual([used.counts.started, used.counts.stopped], [2, 1]);
    }).pipe(Effect.scoped),
  );
});

describe("a thread whose harness's name is now another's", () => {
  /** A harness whose sessions are `<name>-1` and on, and what it does with an ID not its own. */
  const named = (name: string, foreign: "new" | "take" | "fail") => {
    const inner = scriptedEffect(() => Effect.succeed(`${name} answered`));
    const resumes: Array<string | undefined> = [];
    const harness = Harness.define(
      Effect.map(Harness.build(inner.harness), (built) => ({
        ...built,
        open: (options: Harness.SessionOptions) =>
          Effect.suspend(() => {
            resumes.push(options.resume);
            const theirs = options.resume?.startsWith(`${name}-`) === false;
            if (theirs && foreign === "fail") {
              return Effect.fail(
                new Harness.HarnessError({ kind: "provider", harness: name, reason: "failed" }),
              );
            }
            return Effect.map(
              built.open({ ...options, resume: options.resume?.replace(`${name}-`, "scripted-") }),
              (session) =>
                theirs && foreign === "take" && options.resume !== undefined
                  ? { ...session, id: options.resume, resumed: true }
                  : { ...session, id: session.id.replace("scripted-", `${name}-`) },
            );
          }),
      })),
    );
    return { harness, resumes, prompts: inner.prompts };
  };
  const say = (nest: NestService["Service"], message: string, model = "h") =>
    Effect.gen(function* () {
      const run = yield* nest.dispatch("echo", { message, key: "k", model });
      const { text } = yield* ended(nest, run.id);
      const events = (yield* nest.runs.events(run.id)).map(({ event }) => event);
      return {
        text,
        resumed: events.flatMap((event) => (event.type === "attempt.started" ? event.resumed : [])),
        told: events.flatMap((event) => (event.type === "context.handoff" ? event.scope : [])),
      };
    });

  for (const foreign of ["new", "take", "fail"] as const) {
    it.live(`is told it whole, on a harness that would ${foreign} on the other's session`, () =>
      Effect.gen(function* () {
        const old = named("old", "fail");
        const next = named("next", foreign);
        const nest = yield* open({
          harnesses: { h: old.harness, other: counted("other").harness },
        });
        yield* say(nest, "one");
        yield* say(nest, "two", "other");
        yield* nest.harnesses.set("h", next.harness);
        assert.deepStrictEqual(yield* say(nest, "three"), {
          text: "next answered",
          resumed: [false],
          told: ["thread"],
        });
        // What the old one heard too, not only what came after it.
        for (const said of ["> one", "old answered", "> two", "other answered"]) {
          assert.include(next.prompts[0] ?? "", said);
        }
        // Its own session it goes on in, after another harness's turn too.
        yield* say(nest, "four", "other");
        assert.deepStrictEqual(yield* say(nest, "five"), {
          text: "next answered",
          resumed: [true],
          told: ["missed"],
        });
        assert.notInclude(next.prompts[1] ?? "", "> one");
        assert.deepStrictEqual(next.resumes, [undefined, "next-1"]);
      }).pipe(Effect.scoped),
    );
  }

  it.live("is told it whole by one that is set after the name was removed", () =>
    Effect.gen(function* () {
      const next = named("next", "take");
      const nest = yield* open({ harnesses: { h: named("old", "fail").harness } });
      yield* say(nest, "one");
      yield* nest.harnesses.remove("h");
      yield* nest.harnesses.set("h", next.harness);
      assert.deepStrictEqual((yield* say(nest, "two")).told, ["thread"]);
      assert.deepStrictEqual(next.resumes, [undefined]);
    }).pipe(Effect.scoped),
  );

  it.live("is told it whole after a restart, where the new one has no such session", () =>
    Effect.gen(function* () {
      const database = fresh();
      yield* Effect.gen(function* () {
        const nest = yield* open({
          harnesses: { h: named("old", "fail").harness },
          storage: sqlite(database),
        });
        yield* say(nest, "one");
      }).pipe(Effect.scoped);
      const next = named("next", "new");
      const nest = yield* open({ harnesses: { h: next.harness }, storage: sqlite(database) });
      assert.deepStrictEqual(yield* say(nest, "two"), {
        text: "next answered",
        resumed: [false],
        told: ["thread"],
      });
      assert.deepStrictEqual(next.resumes, ["old-1"]);
      assert.include(next.prompts[0] ?? "", "old answered");
    }).pipe(Effect.scoped),
  );
});

describe("a run that names a harness that is gone", () => {
  it.live("queued, it goes to its next model, or fails with why", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const held = counted("held", {
        script: () => Effect.as(Deferred.await(gate), "held"),
      });
      const nest = yield* open({
        harnesses: { held: held.harness, gone: counted("gone").harness, b: counted("b").harness },
        maxConcurrentRuns: 1,
      });
      const first = yield* nest.dispatch("echo", { message: "x", model: "held" });
      const over = yield* nest.dispatch("echo", { message: "x", models: ["gone/m", "b"] });
      const fails = yield* nest.dispatch("echo", { message: "x", model: "gone" });
      yield* nest.harnesses.remove("gone");
      yield* Deferred.succeed(gate, undefined);
      yield* ended(nest, first.id);
      assert.strictEqual((yield* ended(nest, over.id)).text, "b");
      const skipped = (yield* nest.runs.events(over.id)).find(
        ({ event }) => event.type === "attempt.skipped",
      );
      assert.deepInclude(skipped?.event, { model: "gone/m", kind: "unknown_harness" });
      assert.deepStrictEqual(yield* attemptsOf(nest, fails.id), [["gone", "unknown_harness"]]);
      // A dispatch that names it now is refused at once.
      const refused = yield* Effect.flip(nest.dispatch("echo", { message: "x", model: "gone" }));
      assert.strictEqual(
        refused._tag === "InvalidDispatch" ? refused.reason : refused._tag,
        "unknown_harness",
      );
    }).pipe(Effect.scoped),
  );

  it.live("paused, it fails over or ends once it goes on", () =>
    Effect.gen(function* () {
      const limited = counted("limited", {
        script: () =>
          Effect.fail(
            new Harness.HarnessError({
              kind: "usage_limit",
              harness: "limited",
              reason: "failed",
              resetsAt: (Date.now() + 1500) / 1000,
            }),
          ),
      });
      const nest = yield* open({ harnesses: { l: limited.harness }, models: ["l"] });
      const run = yield* nest.dispatch("echo", { message: "x" });
      yield* until(stateOf(nest, run.id), (state) => state === "paused");
      yield* nest.harnesses.remove("l");
      // Nothing held it: a paused run has no session.
      yield* stopped(limited);
      assert.deepStrictEqual(yield* attemptsOf(nest, run.id), [["l", "unknown_harness"]]);
    }).pipe(Effect.scoped),
  );

  it.live("recovered by a worker without it, it fails over, or ends", () =>
    Effect.gen(function* () {
      const database = fresh();
      const begun = { count: 0 };
      const hanging = counted("a", {
        script: () =>
          Effect.suspend(() => {
            begun.count += 1;
            return Effect.never;
          }),
      });
      const [over, ends] = yield* Effect.gen(function* () {
        const nest = yield* open({
          harnesses: { a: hanging.harness, b: counted("b").harness },
          storage: sqlite(database),
        });
        const runs = [
          yield* nest.dispatch("echo", { message: "x", models: ["a", "b"] }),
          yield* nest.dispatch("echo", { message: "x", model: "a" }),
        ] as const;
        yield* until(
          Effect.sync(() => begun.count),
          (count) => count === 2,
        );
        return runs;
      }).pipe(Effect.scoped);
      const nest = yield* open({
        harnesses: { b: counted("b").harness },
        storage: sqlite(database),
      });
      assert.strictEqual((yield* ended(nest, over.id)).text, "b");
      assert.deepStrictEqual(yield* attemptsOf(nest, ends.id), [["a", "unknown_harness"]]);
      // Not a defect, and not left open.
      assert.strictEqual(yield* stateOf(nest, ends.id), "failed");
    }).pipe(Effect.scoped),
  );

  it.live("from a client whose harnesses the worker lacks, it runs on the worker's", () =>
    Effect.gen(function* () {
      const database = fresh();
      const here = counted("the client's", { discovery: listing("m") });
      const worker = yield* open({
        harnesses: { h: counted("the worker's").harness },
        storage: sqlite(database),
        role: "worker",
      });
      const client = yield* open({
        harnesses: { h: here.harness, extra: here.harness },
        storage: sqlite(database),
        role: "client",
      });
      // Each answers of its own harnesses.
      assert.deepStrictEqual(yield* worker.harnesses.names, ["h"]);
      assert.deepStrictEqual(
        (yield* client.catalog()).map(({ name }) => name),
        ["h", "extra"],
      );
      const shared = yield* client.dispatch("echo", { message: "x", model: "h" });
      assert.strictEqual((yield* ended(client, shared.id)).text, "the worker's");
      const extra = yield* client.dispatch("echo", { message: "x", model: "extra" });
      assert.deepStrictEqual(yield* attemptsOf(client, extra.id), [["extra", "unknown_harness"]]);
      yield* worker.harnesses.set("extra", counted("added").harness);
      const now = yield* client.dispatch("echo", { message: "x", model: "extra" });
      assert.strictEqual((yield* ended(client, now.id)).text, "added");
    }).pipe(Effect.scoped),
  );

  it.live("a schedule whose harness was removed is tried again, not disabled", () =>
    Effect.gen(function* () {
      const nest = yield* open({ harnesses: { h: counted("h").harness }, models: ["h"] });
      yield* nest.harnesses.remove("h");
      yield* nest.schedules.create({ agent: "echo", message: "tick", at: new Date() });
      yield* Effect.sleep("200 millis");
      assert.isTrue((yield* nest.schedules.list())[0]?.enabled);
      yield* nest.harnesses.set("h", counted("h").harness);
      yield* until(nest.runs.list(), (runs) => runs.some(({ state }) => state === "succeeded"));
    }).pipe(Effect.scoped),
  );
});

describe("the catalog and the plan usage after a change", () => {
  it.live("a replaced harness is discovered again, a removed one is gone, the rest are kept", () =>
    Effect.gen(function* () {
      const kept = counted("kept", { discovery: listing("k") });
      const old = counted("old", { discovery: listing("old-model") });
      const next = counted("new", { discovery: listing("new-model") });
      const nest = yield* open({ harnesses: { h: old.harness, kept: kept.harness } });
      const modelsOf = Effect.map(nest.catalog(), (entries) =>
        entries.map(({ name, models }) => [name, models.map(({ id }) => id)]),
      );
      assert.deepStrictEqual(yield* modelsOf, [
        ["h", ["old-model"]],
        ["kept", ["k"]],
      ]);
      yield* nest.harnesses.set("h", next.harness);
      assert.deepStrictEqual(yield* modelsOf, [
        ["h", ["new-model"]],
        ["kept", ["k"]],
      ]);
      // A dispatch is checked against what it says now.
      const refused = yield* Effect.flip(nest.dispatch({ message: "x", model: "h/old-model" }));
      assert.strictEqual(
        refused._tag === "InvalidDispatch" ? refused.reason : refused._tag,
        "unknown_model",
      );
      yield* nest.harnesses.remove("h");
      assert.deepStrictEqual(yield* modelsOf, [["kept", ["k"]]]);
      assert.deepStrictEqual([old.counts.asked, next.counts.asked, kept.counts.asked], [1, 1, 1]);
      assert.deepStrictEqual([old.counts.stopped, next.counts.stopped], [1, 1]);
    }).pipe(Effect.scoped),
  );

  it.live("a harness replaced while it is asked is not what the catalog answers", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const slow = Harness.define(
        Effect.map(
          Harness.build(scriptedEffect(() => Effect.succeed("slow")).harness),
          (built) => ({
            ...built,
            discover: Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.as(listing("slow-model")),
            ),
          }),
        ),
      );
      const nest = yield* open({ harnesses: { h: slow } });
      const listed = yield* Effect.forkScoped(nest.catalog());
      yield* Deferred.await(asked);
      yield* nest.harnesses.set("h", counted("new", { discovery: listing("new-model") }).harness);
      yield* Deferred.succeed(gate, undefined);
      const [entry] = yield* until(
        Effect.sync(() => listed.pollUnsafe()),
        (exit) => exit !== undefined,
      ).pipe(Effect.flatMap((exit) => exit ?? Effect.die(new Error("no answer"))));
      assert.strictEqual(entry?.defaultModel, "new-model");
    }).pipe(Effect.scoped),
  );

  it.live("plan usage is the harness's of now", () =>
    Effect.gen(function* () {
      const usage = (usedPercent: number): PlanUsage => ({
        available: true,
        checkedAt: "2026-01-01T00:00:00.000Z",
        windows: [{ id: "five_hour", usedPercent }],
      });
      const nest = yield* open({
        harnesses: { h: counted("a", { planUsage: usage(10) }).harness },
      });
      assert.deepStrictEqual(yield* nest.planUsage("h"), usage(10));
      yield* nest.harnesses.set("h", counted("b", { planUsage: usage(90) }).harness);
      assert.deepStrictEqual(yield* nest.planUsage("h"), usage(90));
      yield* nest.harnesses.remove("h");
      assert.strictEqual((yield* Effect.flip(nest.planUsage("h")))._tag, "UnknownHarness");
    }).pipe(Effect.scoped),
  );

  it.live("the catalog's subagents capability is the new harness's", () =>
    Effect.gen(function* () {
      const nest = yield* open({ harnesses: { h: counted("a", { subagents: false }).harness } });
      const subagents = Effect.map(nest.catalog(), (entries) =>
        entries.map(({ capabilities }) => capabilities.subagents),
      );
      assert.deepStrictEqual(yield* subagents, [false]);
      yield* nest.harnesses.set("h", counted("b").harness);
      assert.deepStrictEqual(yield* subagents, [true]);
    }).pipe(Effect.scoped),
  );

  it.live("each harness says its own access, and a run on one that cannot hold it records so", () =>
    Effect.gen(function* () {
      const shellless = (held: boolean): ScriptedOptions => ({
        access: (access) =>
          held || access.shell
            ? Access.held("tools")
            : Access.notHeld("it cannot give up its shell."),
      });
      const reader = Agent.make({
        name: "reader",
        instructions: "Read.",
        shell: false,
        enforce: "best",
      });
      const nest = yield* open({ agents: [reader], harnesses: {} });
      yield* nest.harnesses.set("claude-work", counted("claude", shellless(true)).harness);
      yield* nest.harnesses.set("codex-work", counted("codex", shellless(false)).harness);
      const rows = (yield* nest.catalog()).map(({ name, access }) => [
        name,
        access.some((row) => !row.held),
      ]);
      assert.deepStrictEqual(rows, [
        ["claude-work", false],
        ["codex-work", true],
      ]);
      const noticesOf = (model: string) =>
        Effect.gen(function* () {
          const run = yield* nest.dispatch("reader", { message: "x", model });
          yield* ended(nest, run.id);
          return (yield* nest.runs.events(run.id))
            .filter(({ event }) => event.type === "session.updated")
            .map(({ event }) => String(event["notice"]));
        });
      assert.deepStrictEqual(yield* noticesOf("claude-work"), []);
      const [notice] = yield* noticesOf("codex-work");
      assert.include(notice ?? "", "codex-work cannot hold access");
      // Under `strict` it is refused.
      const refused = yield* Effect.flip(
        nest.dispatch("reader", {
          message: "x",
          model: "codex-work",
          access: { enforce: "strict" },
        }),
      );
      assert.strictEqual(
        refused._tag === "InvalidDispatch" ? refused.reason : refused._tag,
        "access_not_held",
      );
    }).pipe(Effect.scoped),
  );
});
