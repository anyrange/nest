// "When this is over, tell that thread": follows of runs, threads and signals, made by a host, a
// dispatch or an agent; and the signals jobs wait for. On both stores.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Agent from "@nest/core/Agent";
import * as Job from "@nest/core/Job";
import * as Nest from "@nest/core/Nest";
import type * as Storage from "@nest/core/Storage";
import type * as Store from "@nest/core/Store";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, Script, ScriptedTurn } from "../src/testing.ts";
import { lastLine, untilWithin } from "./helpers.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "nest-follows-")), "nest.db");
const storages: ReadonlyArray<readonly [string, () => Storage.Storage]> = [
  ["memory", () => memory()],
  ["sqlite", () => sqlite(file())],
];

const worker = Agent.make({ name: "worker", instructions: "ROLE:worker" });
const boss = Agent.make({
  name: "boss",
  instructions: "ROLE:boss",
  toolkits: { orchestration: { agents: ["worker"], read: "project" } },
});
const typed = Agent.make({
  name: "typed",
  instructions: "ROLE:boss",
  result: Schema.Struct({ ok: Schema.Boolean }),
  toolkits: { orchestration: { agents: ["worker"], read: "project" } },
});

/** Workers whose message starts with `slow` wait for the gate; the boss does what `lead` says. */
const setUp = (
  storage: Storage.Storage,
  options: { readonly lead?: Script; readonly agents?: ReadonlyArray<Agent.Any> } = {},
) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const harness = scriptedEffect((turn) => {
      if (turn.instructions.includes("ROLE:boss")) {
        return options.lead?.(turn) ?? Effect.succeed("noted");
      }
      const message = lastLine(turn.prompt);
      return message.startsWith("slow")
        ? Effect.as(Deferred.await(gate), `did ${message}`)
        : Effect.succeed(`did ${message}`);
    });
    return {
      gate,
      harness,
      nest: layer({
        agents: [worker, boss, typed, ...(options.agents ?? [])],
        harnesses: { s: harness.harness },
        models: ["s"],
        storage,
      }),
    };
  });

/** Reads until it is `done`, a while at most. */
const until = untilWithin("8 seconds");

const told = (id: string) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    Effect.gen(function* () {
      const follow = Option.getOrThrow(
        yield* until(
          nest.follows.read(id),
          (found) => Option.isSome(found) && found.value.state === "told",
        ),
      );
      const run = Option.getOrThrow(yield* nest.run(follow.run ?? ""));
      yield* run.await;
      return Option.getOrThrow(yield* nest.runs.read(run.id));
    }),
  );

const textOf = (run: Store.Run) => (run.input.kind === "system" ? run.input.text : "");

const answered = (outcome: Outcome) => {
  assert.isFalse(outcome.isError, outcome.text);
  return outcome.structured as Record<string, string>;
};

for (const [kind, storage] of storages) {
  describe(`follows (${kind})`, () => {
    it.live("tells a thread once every run has ended, failures too, and only once", () =>
      Effect.gen(function* () {
        const { gate, nest: provided } = yield* setUp(storage());
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const me = yield* nest.dispatch("boss", { message: "hello" });
          yield* me.await;
          const one = yield* nest.dispatch("worker", { message: "slow one" });
          const two = yield* nest.dispatch("worker", { message: "slow two" });
          const follow = yield* nest.follows.create({
            runs: [one.id, two.id],
            thread: me.thread,
            message: "Write the summary.",
          });
          assert.strictEqual(follow.state, "waiting");
          yield* two.cancel();
          assert.strictEqual(
            Option.getOrThrow(yield* nest.follows.read(follow.id)).state,
            "waiting",
          );
          yield* Deferred.succeed(gate, undefined);
          const run = yield* told(follow.id);
          assert.strictEqual(run.thread, me.thread);
          assert.deepStrictEqual(run.origin, { kind: "follow", follow: follow.id });
          assert.match(textOf(run), /^Write the summary\.\n/);
          assert.include(textOf(run), "succeeded: did slow one");
          assert.match(textOf(run), /worker \(run run_\S+, thread thr_\S+\) cancelled/);
          assert.strictEqual((yield* nest.runs.list({ thread: me.thread })).length, 2);
        }).pipe(Effect.provide(provided));
      }),
    );

    it.live("a dispatch's notify; two that end while the thread is busy are told in one run", () =>
      Effect.gen(function* () {
        const busy = yield* Deferred.make<void>();
        const { nest: provided } = yield* setUp(storage(), {
          lead: (turn) =>
            turn.prompt.includes("work") && !turn.prompt.includes("follow")
              ? Effect.as(Deferred.await(busy), "worked")
              : Effect.succeed("noted"),
        });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const me = yield* nest.dispatch("boss", { message: "work" });
          const notify = { thread: me.thread };
          const one = yield* nest.dispatch("worker", { message: "one", notify });
          const two = yield* nest.dispatch("worker", { message: "two", notify });
          yield* Effect.all([one.await, two.await]);
          const met = yield* until(
            nest.follows.list({ thread: me.thread, states: ["met"] }),
            (follows) => follows.length === 2,
          );
          yield* Deferred.succeed(busy, undefined);
          const first = yield* told(met[0]?.id ?? "");
          const second = yield* told(met[1]?.id ?? "");
          assert.strictEqual(first.id, second.id);
          assert.include(textOf(first), "did one");
          assert.include(textOf(first), "did two");
          const refused = yield* Effect.flip(
            nest.dispatch("worker", { message: "x", notify: { thread: "thr_none" } }),
          );
          assert.match(String(refused), /there is no thread thr_none/);
        }).pipe(Effect.provide(provided));
      }),
    );

    it.live("any of a run, a thread and a signal; a timeout tells what has come so far", () =>
      Effect.gen(function* () {
        const { gate, nest: provided } = yield* setUp(storage());
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const me = yield* nest.dispatch("boss", { message: "hello" });
          yield* me.await;
          const slow = yield* nest.dispatch("worker", { message: "slow" });
          const any = yield* nest.follows.create({
            threads: [slow.thread],
            signals: ["pr:merged"],
            mode: "any",
            thread: me.thread,
          });
          // Another project's, and one of another name, are not it.
          yield* nest.signal("pr:merged", { project: "elsewhere" });
          yield* nest.signal("pr:closed");
          assert.strictEqual(Option.getOrThrow(yield* nest.follows.read(any.id)).state, "waiting");
          yield* nest.signal("pr:merged", { payload: { by: "ann" }, id: "d1" });
          const again = yield* nest.signal("pr:merged", { payload: { by: "bob" }, id: "d1" });
          assert.deepStrictEqual(again.payload, { by: "ann" });
          const heard = textOf(yield* told(any.id));
          assert.match(heard, /signal pr:merged, at \S+: {"by":"ann"}/);
          assert.include(heard, `Not yet: thread ${slow.thread}`);

          const late = yield* nest.follows.create({
            runs: [slow.id],
            thread: me.thread,
            timeout: "50 millis",
          });
          const text = textOf(yield* told(late.id));
          assert.include(text, "The time to wait for this is up");
          assert.include(text, `Not yet: run ${slow.id}`);

          // What is over already is told at once.
          yield* Deferred.succeed(gate, undefined);
          yield* slow.await;
          const over = yield* nest.follows.create({ threads: [slow.thread], thread: me.thread });
          assert.strictEqual(over.state, "met");
          assert.include(textOf(yield* told(over.id)), "did slow");

          const gone = yield* nest.follows.create({ signals: ["never"], thread: me.thread });
          assert.strictEqual((yield* nest.follows.cancel(gone.id)).state, "cancelled");
          const itself = yield* Effect.flip(
            nest.follows.create({ threads: [me.thread], thread: me.thread }),
          );
          assert.match(itself.message, /would follow itself/);
          const dropped = yield* nest.follows.create({ signals: ["never"], thread: me.thread });
          yield* nest.threads.archive(me.thread);
          assert.strictEqual(
            Option.getOrThrow(yield* nest.follows.read(dropped.id)).state,
            "dropped",
          );
        }).pipe(Effect.provide(provided));
      }),
    );

    it.live("a thread that is about to be told something is not over yet", () =>
      Effect.gen(function* () {
        const { gate, nest: provided } = yield* setUp(storage());
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const me = yield* nest.dispatch("boss", { message: "hello" });
          const you = yield* nest.dispatch("boss", { message: "hello" });
          yield* Effect.all([me.await, you.await]);
          const work = yield* nest.dispatch("worker", { message: "slow" });
          // The end of one run is all that both wait for: the last of them first.
          const last = yield* nest.follows.create({
            runs: [work.id],
            threads: [me.thread],
            thread: you.thread,
          });
          const first = yield* nest.follows.create({ runs: [work.id], thread: me.thread });
          yield* Deferred.succeed(gate, undefined);
          const followUp = yield* told(first.id);
          assert.include(textOf(yield* told(last.id)), followUp.id);
          const endless = yield* Effect.flip(
            nest.follows.create({ signals: ["x"], thread: me.thread, timeout: 1e300 }),
          );
          assert.deepInclude(endless, { _tag: "FollowError", reason: "invalid" });
        }).pipe(Effect.provide(provided));
      }),
    );

    it.live("a thread is not over while a run it started works", () =>
      Effect.gen(function* () {
        const { gate, nest: provided } = yield* setUp(storage(), {
          lead: (turn) =>
            turn.prompt.includes("delegate")
              ? Effect.gen(function* () {
                  answered(
                    yield* turn.callTool("start_thread", {
                      agent: "worker",
                      message: "slow child",
                      notify: true,
                    }),
                  );
                  return "started";
                })
              : Effect.succeed(turn.prompt.includes("notify have ended") ? "all done" : "noted"),
        });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const me = yield* nest.dispatch("boss", { message: "hello" });
          const other = yield* nest.dispatch("boss", { message: "delegate" });
          yield* Effect.all([me.await, other.await]);
          const follow = yield* nest.follows.create({
            threads: [other.thread],
            thread: me.thread,
          });
          assert.strictEqual(follow.state, "waiting");
          yield* Deferred.succeed(gate, undefined);
          // Not the child's end, but that of the run which heard of it.
          assert.include(textOf(yield* told(follow.id)), "all done");
        }).pipe(Effect.provide(provided));
      }),
    );

    it.live("an agent is told on its own thread, within its tree and its reach", () =>
      Effect.gen(function* () {
        const seen: Record<string, Outcome> = {};
        const targets = { run: "", far: "" };
        const lead: Script = (turn: ScriptedTurn) =>
          Effect.gen(function* () {
            if (turn.prompt.includes("What this thread")) {
              return "heard";
            }
            seen.run = yield* turn.callTool("notify_when", { runs: [targets.run], message: "Go." });
            seen.signal = yield* turn.callTool("notify_when", { signals: ["never"] });
            seen.far = yield* turn.callTool("notify_when", { runs: [targets.far] });
            return "told later";
          });
        const { gate, nest: provided } = yield* setUp(storage(), { lead });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const slow = yield* nest.dispatch("worker", { message: "slow" });
          const far = yield* nest.dispatch("worker", { message: "far", project: "theirs" });
          Object.assign(targets, { run: slow.id, far: far.id });
          const run = yield* nest.dispatch("boss", { message: "watch it" });
          yield* run.await;
          assert.match(seen.far?.text ?? "", /^There is no thread/);
          yield* Deferred.succeed(gate, undefined);
          const next = yield* told(answered(seen.run as Outcome).follow ?? "");
          assert.strictEqual(next.thread, run.thread);
          assert.strictEqual(next.rootRun, run.id);
          assert.strictEqual(next.ceiling?.level, "read");
          assert.match(textOf(next), /^Go\./);

          const refused = yield* nest.dispatch("typed", { message: "watch it" });
          yield* Effect.exit(refused.await);
          assert.match(seen.run?.text ?? "", /^Refused: notify_when is for an agent whose answer/);
        }).pipe(Effect.provide(provided));
      }),
    );
  });

  describe(`an agent's follow (${kind})`, () => {
    it.live(
      "ends when the run that made it is cancelled, and a client's tools make and end one",
      () =>
        Effect.gen(function* () {
          const made = yield* Deferred.make<string>();
          const { nest: provided } = yield* setUp(storage(), {
            lead: (turn) =>
              !turn.prompt.includes("wait for it")
                ? Effect.succeed("hi")
                : Effect.gen(function* () {
                    const asked = yield* turn.callTool("notify_when", { signals: ["paid"] });
                    yield* Deferred.succeed(made, answered(asked).follow ?? "");
                    return yield* Effect.never;
                  }),
          });
          yield* Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            const run = yield* nest.dispatch("boss", { message: "wait for it" });
            const id = yield* Deferred.await(made);
            yield* run.cancel();
            const ended = yield* until(
              nest.follows.read(id),
              (found) => Option.isSome(found) && found.value.state === "cancelled",
            );
            assert.match(Option.getOrThrow(ended).reason ?? "", /was cancelled/);

            const me = yield* nest.dispatch("boss", { message: "hello" });
            yield* me.await;
            const tools = nest.tools({ actor: { kind: "user", id: "me" } });
            const input = { thread: me.thread, signals: ["paid"] };
            const first = answered(yield* tools.call("notify_when", input));
            const second = answered(yield* tools.call("notify_when", input));
            answered(yield* tools.call("cancel_notify", { follow: second.follow }));
            answered(yield* tools.call("send_signal", { name: "paid", payload: 5 }));
            assert.include(textOf(yield* told(first.follow ?? "")), "signal paid");
            assert.strictEqual(
              Option.getOrThrow(yield* nest.follows.read(second.follow ?? "")).state,
              "cancelled",
            );
          }).pipe(Effect.provide(provided));
        }),
    );
  });

  describe(`job.wait (${kind})`, () => {
    const Merged = Schema.Struct({ pr: Schema.Number });
    const release = Job.make({
      name: "release",
      run: (job) =>
        Effect.gen(function* () {
          const seen: Array<unknown> = [];
          for (const index of [1, 2]) {
            const came = yield* job.wait(`merged-${index}`, { signal: "merged" });
            seen.push(
              came.status === "received"
                ? (yield* Schema.decodeUnknownEffect(Merged)(came.payload)).pr
                : came.status,
            );
          }
          const never = yield* job.wait("never", { signal: "never", timeout: "30 millis" });
          return { seen, never: never.status };
        }),
    });

    it.live("takes each signal once, from its dispatch on, holding nothing meanwhile", () =>
      Effect.gen(function* () {
        const { nest: provided } = yield* setUp(storage(), { agents: [release] });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          yield* nest.signal("merged", { payload: { pr: 1 } });
          yield* Effect.sleep(5);
          const run = yield* nest.dispatch("release", { message: "go" });
          const waiting = yield* until(
            nest.runs.read(run.id),
            (found) => Option.isSome(found) && found.value.state === "waiting",
          );
          assert.deepStrictEqual(Option.getOrThrow(waiting).waiting?.signals, ["merged"]);
          yield* nest.signal("merged", { payload: { pr: 2 } });
          yield* nest.signal("merged", { payload: { pr: 3 } });
          const result = yield* run.await;
          assert.deepStrictEqual(result.output, { seen: [2, 3], never: "timed_out" });
        }).pipe(Effect.provide(provided));
      }),
    );
  });
}
