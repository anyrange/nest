// The orchestration toolkit, as an agent inside a run uses it: children started, waited for
// (the run suspends, and resumes when they end), read and cancelled; the limits and refusals
// that bound it. The agents are scripted: each turn calls the tools a model would, by the role
// in its instructions.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Agent from "@nest/core/Agent";
import * as Events from "@nest/core/Events";
import { HarnessError } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import type * as Store from "@nest/core/Store";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, Script, ScriptedTurn } from "../src/testing.ts";
import { memory } from "@nest/core/storage/memory";
import { FIXTURES, faulty } from "./helpers.ts";

// --- the agents ------------------------------------------------------------------------------------

const worker = Agent.make({ name: "worker", instructions: "ROLE:worker" });
const lead = Agent.make({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { orchestration: { agents: ["worker", "mid"] } },
});
const mid = Agent.make({
  name: "mid",
  instructions: "ROLE:mid",
  toolkits: { orchestration: { agents: ["worker"] } },
});
const typedLead = Agent.make({
  name: "typed-lead",
  instructions: "ROLE:typed",
  result: Schema.Struct({ ok: Schema.Number, failed: Schema.Number }),
  toolkits: { orchestration: { agents: ["worker"] } },
});

const roleOf = (turn: ScriptedTurn) => /ROLE:([\w-]+)/.exec(turn.instructions)?.[1] ?? "";
const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";
const isChildren = (prompt: string) => prompt.includes("The runs you waited for");

/** A tool's structured answer, failing the turn when the tool refused. */
const call = (turn: ScriptedTurn, name: string, input: unknown) =>
  Effect.flatMap(turn.callTool(name, input), (outcome: Outcome) =>
    outcome.isError
      ? Effect.die(new Error(`${name} refused: ${outcome.text}`))
      : Effect.succeed(outcome.structured as Record<string, any>),
  );

/** Starts workers, one per message, and arms a wait on them. */
const fanOut = (
  turn: ScriptedTurn,
  agent: string,
  messages: ReadonlyArray<string>,
  wait: { readonly timeoutSeconds?: number } = {},
) =>
  Effect.gen(function* () {
    const runs: Array<string> = [];
    for (const message of messages) {
      runs.push((yield* call(turn, "start_thread", { agent, message })).run);
    }
    const waited = yield* call(turn, "wait_children", { runs, ...wait });
    assert.strictEqual(waited.status, "waiting");
    return "Waiting for my children.";
  });

/** A line per child in a children turn: how many succeeded and failed. */
const tally = (prompt: string) => {
  const lines = prompt.split("\n");
  const ok = lines.filter((line) => line.includes(") succeeded")).length;
  const failed = lines.filter((line) => line.includes(") failed")).length;
  return `${ok} succeeded, ${failed} failed`;
};

interface Gates {
  /** Opens the workers' turns, which wait for it. */
  readonly open: Deferred.Deferred<void>;
}

/** The workers wait for the gate, then answer; `fail` fails, a cut-off turn answers at once. */
const workerScript = (turn: ScriptedTurn, gates: Gates) =>
  Effect.gen(function* () {
    const message = lastLine(turn.prompt);
    if (turn.prompt.includes("was cut off")) {
      return `recovered ${message}`;
    }
    yield* Deferred.await(gates.open);
    if (message === "fail") {
      return yield* new HarnessError({ kind: "provider", harness: "s", reason: "failed" });
    }
    return `did ${message}`;
  });

const harnessOf = (
  lead: (turn: ScriptedTurn) => Effect.Effect<string, HarnessError>,
  gates: Gates,
  options: { readonly resume?: boolean } = {},
) => {
  const script: Script = (turn) => {
    switch (roleOf(turn)) {
      case "worker":
        return workerScript(turn, gates);
      case "mid":
        return isChildren(turn.prompt)
          ? Effect.succeed(`mid: ${tally(turn.prompt)}`)
          : fanOut(turn, "worker", ["g1", "g2"]);
      default:
        return lead(turn);
    }
  };
  return scriptedEffect(script, options);
};

const agents = [worker, lead, mid, typedLead];

const nestLayer = (
  harness: ReturnType<typeof scriptedEffect>,
  overrides: Partial<Nest.Options> = {},
) =>
  layer({
    agents,
    harnesses: { s: harness.harness },
    models: ["s"],
    maxPause: 0,
    ...overrides,
  });

/**
 * `read` again after each event the store keeps, until `done`: a wait on Nest's feed, not a
 * timer. The feed replays the stored events first, so one that came before the wait counts.
 */
const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    nest.events({ live: false }).pipe(
      Stream.mapEffect(() => read),
      Stream.filter(done),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const stateOf = (id: string) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    Effect.map(nest.runs.read(id), (run) => Option.getOrThrow(run).state),
  );

const reach = (id: string, state: Store.Run["state"]) => until(stateOf(id), (now) => now === state);

/** A run's log as the tests read it: its lifecycle events and its turns, with why. */
const logOf = (id: string) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    Effect.map(nest.export({ run: id }), (events) =>
      events.flatMap(({ event }) => {
        const fields = event as {
          readonly type: string;
          readonly input?: { readonly kind: string };
          readonly mode?: string;
          readonly targets?: ReadonlyArray<string>;
          readonly reason?: string;
        };
        switch (fields.type) {
          case "turn.started":
            return [`turn.started ${fields.input?.kind ?? ""}`.trim()];
          case "run.waiting":
            return [`run.waiting ${fields.mode ?? ""} ${fields.targets?.length ?? 0}`];
          case "run.resumed":
            return [`run.resumed ${fields.reason ?? ""}`];
          case "run.cancel_requested":
          case "run.cancelled":
            return [`${fields.type} ${fields.reason ?? ""}`.trim()];
          case "run.paused":
          case "run.started":
          case "run.succeeded":
          case "run.failed":
          case "run.interrupted":
            return [fields.type];
          default:
            return [];
        }
      }),
    ),
  );

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-orchestration-")), "nest.db");

// --- the worked cases --------------------------------------------------------------------------

describe("wait_children: a run suspends until its children end", () => {
  it.live("one of five children fails: the parent resumes once all ended, and succeeds", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf(
        (turn) =>
          isChildren(turn.prompt)
            ? Effect.succeed(tally(turn.prompt))
            : fanOut(turn, "worker", ["a", "b", "fail", "c", "d"]),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "fan out" });
        yield* reach(run.id, "waiting_children");
        const children = yield* nest.runs.children(run.id);
        assert.strictEqual(children.length, 5);
        assert.isTrue(children.every((child) => child.depth === 1 && child.rootRun === run.id));
        yield* Deferred.succeed(open, undefined);
        const result = yield* run.await;
        assert.strictEqual(result.text, "4 succeeded, 1 failed");
        const states = (yield* nest.runs.children(run.id)).map((child) => child.state).sort();
        assert.deepStrictEqual(states, [
          "failed",
          "succeeded",
          "succeeded",
          "succeeded",
          "succeeded",
        ]);
        assert.deepStrictEqual(yield* logOf(run.id), [
          "run.started",
          "turn.started message",
          "run.waiting all 5",
          "run.resumed children",
          "turn.started children",
          "run.succeeded",
        ]);
        // The children's turn says each outcome, the failure with its error.
        const resumed = harness.prompts.find(isChildren) ?? "";
        assert.match(resumed, /worker \(run run_\S+, thread thr_\S+\) failed \(/);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a harness that cannot resume: the parent goes on in a new session, told its turns", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const seen: Array<{ resumed: boolean; prompt: string }> = [];
      const harness = harnessOf(
        (turn) => {
          if (!isChildren(turn.prompt)) {
            return fanOut(turn, "worker", ["a"]);
          }
          seen.push({ resumed: turn.resumed, prompt: turn.prompt });
          return Effect.succeed(tally(turn.prompt));
        },
        { open },
        { resume: false },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "fan out" });
        assert.strictEqual((yield* run.await).text, "1 succeeded, 0 failed");
        const [resumed] = seen;
        assert.isFalse(resumed?.resumed);
        // Its own turn before the wait, in the preamble of the new session.
        assert.include(resumed?.prompt ?? "", "fan out");
        assert.include(resumed?.prompt ?? "", "Waiting for my children.");
        const attempts = (yield* nest.runs.events(run.id))
          .map(({ event }) => event)
          .filter((event) => event.type === "attempt.started");
        assert.deepStrictEqual(
          attempts.map((event) => (event.type === "attempt.started" ? event.preamble : "")),
          ["none", "history"],
        );
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  const decodeIds = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ parent: Schema.String, child: Schema.String })),
  );
  for (const phase of ["armed", "suspended"]) {
    it.live(
      `the worker dies with the wait ${phase}: another process takes over and resumes it`,
      () =>
        Effect.gen(function* () {
          const database = fresh();
          // The first worker, in its own process, killed once the parent waits and its child runs.
          const { parent, child } = yield* Effect.callback<
            { parent: string; child: string },
            Error
          >((resume) => {
            const worker = spawn(
              process.execPath,
              [`${FIXTURES}orchestrator.ts`, database, "1000", phase],
              {
                stdio: ["ignore", "pipe", "inherit"],
              },
            );
            const lines = createInterface({ input: worker.stdout });
            lines.once("line", (line) => {
              worker.kill("SIGKILL");
              resume(Effect.succeed(decodeIds(line)));
            });
            worker.once("exit", (code, signal) => {
              if (signal !== "SIGKILL") {
                resume(Effect.fail(new Error(`The worker exited with ${code}.`)));
              }
            });
          });
          const open = yield* Deferred.make<void>();
          const harness = harnessOf(
            (turn) =>
              isChildren(turn.prompt)
                ? Effect.succeed(tally(turn.prompt))
                : fanOut(turn, "worker", ["slow"]),
            { open },
          );
          yield* Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            // The dead worker's lease holds a while: this process takes over once it runs out.
            // Acknowledging the wait suffices, even if the parent never ended its turn.
            const run = Option.getOrThrow(yield* nest.run(parent));
            const result = yield* run.await;
            assert.strictEqual(yield* nest.role, "worker");
            assert.strictEqual(result.text, "1 succeeded, 0 failed");
            assert.deepStrictEqual(
              (yield* nest.runs.children(parent)).map((run) => run.id),
              [child],
            );
            assert.deepStrictEqual(yield* logOf(parent), [
              "run.started",
              "turn.started message",
              "run.waiting all 1",
              "run.resumed children",
              "turn.started children",
              "run.succeeded",
            ]);
            assert.deepStrictEqual(yield* logOf(child), [
              "run.started",
              "turn.started message",
              "run.resumed recovery",
              "turn.started message",
              "run.succeeded",
            ]);
          }).pipe(
            Effect.provide(
              nestLayer(harness, { storage: sqlite(database), role: "auto", lease: 300 }),
            ),
          );
        }),
      20_000,
    );
  }

  for (const recovery of ["children", "timeout", "report"]) {
    it.live(`the worker stops after arming a wait and before the turn ends: ${recovery}`, () =>
      Effect.gen(function* () {
        const database = fresh();
        const open = yield* Deferred.make<void>();
        const armed = yield* Deferred.make<void>();
        const team = [
          worker,
          Agent.make({
            name: "lead",
            instructions: "ROLE:lead",
            onInterrupted: recovery === "report" ? "report" : "resume",
            toolkits: { orchestration: { agents: ["worker"] } },
          }),
        ];
        const first = harnessOf(
          (turn) =>
            Effect.gen(function* () {
              yield* fanOut(
                turn,
                "worker",
                ["w"],
                recovery === "timeout" ? { timeoutSeconds: 1 } : {},
              );
              yield* Deferred.succeed(armed, undefined);
              return yield* Effect.never;
            }),
          { open },
        );
        const parent = yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = yield* nest.dispatch("lead", { message: "go" });
          yield* Deferred.await(armed);
          if (recovery === "children") {
            yield* Deferred.succeed(open, undefined);
            const [child] = yield* nest.runs.children(run.id);
            assert.isDefined(child);
            yield* reach(child.id, "succeeded");
          }
          return run.id;
        }).pipe(Effect.provide(nestLayer(first, { agents: team, storage: sqlite(database) })));

        if (recovery === "timeout") {
          // Pass the original deadline while the worker is down.
          yield* Effect.sleep("1100 millis");
        }
        const second = harnessOf((turn) => Effect.succeed(tally(turn.prompt)), { open });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = Option.getOrThrow(yield* nest.run(parent));
          if (recovery === "report") {
            yield* reach(parent, "interrupted");
            assert.deepStrictEqual(yield* logOf(parent), [
              "run.started",
              "turn.started message",
              "run.interrupted",
            ]);
            return;
          }
          const result = yield* run.await;
          assert.strictEqual(
            result.text,
            recovery === "children" ? "1 succeeded, 0 failed" : "0 succeeded, 0 failed",
          );
          assert.deepStrictEqual(yield* logOf(parent), [
            "run.started",
            "turn.started message",
            `run.resumed ${recovery}`,
            "turn.started children",
            "run.succeeded",
          ]);
        }).pipe(Effect.provide(nestLayer(second, { agents: team, storage: sqlite(database) })));
      }),
    );
  }

  it.live("the parent is cancelled while it waits: it settles at once, and its children too", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf((turn) => fanOut(turn, "worker", ["x", "y"]), { open });
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "fan out" });
        yield* reach(run.id, "waiting_children");
        const children = yield* nest.runs.children(run.id);
        yield* Effect.forEach(children, (child) => reach(child.id, "running"));
        yield* run.cancel({ reason: "enough" });
        assert.strictEqual(yield* stateOf(run.id), "cancelled");
        for (const child of children) {
          yield* reach(child.id, "cancelled");
          const read = Option.getOrThrow(yield* nest.runs.read(child.id));
          assert.strictEqual(read.cancelReason, "parent_cancelled");
          assert.deepStrictEqual(read.cancelledBy, { kind: "system", id: "nest" });
        }
        assert.deepStrictEqual(yield* logOf(run.id), [
          "run.started",
          "turn.started message",
          "run.waiting all 2",
          "run.cancelled enough",
        ]);
        assert.deepStrictEqual(yield* logOf(children[0]?.id ?? ""), [
          "run.started",
          "turn.started message",
          "run.cancel_requested parent_cancelled",
          "run.cancelled parent_cancelled",
        ]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a child waits on its own children: each level resumes in turn", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf(
        (turn) =>
          isChildren(turn.prompt)
            ? Effect.succeed(
                `lead heard: ${turn.prompt.split("\n").find((line) => line.includes("mid:")) ?? ""}`,
              )
            : fanOut(turn, "mid", ["fan out again"]),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "fan out" });
        yield* reach(run.id, "waiting_children");
        const [middle] = yield* nest.runs.children(run.id);
        const midId = middle?.id ?? "";
        yield* reach(midId, "waiting_children");
        const grandchildren = yield* nest.runs.children(midId);
        assert.deepStrictEqual(
          grandchildren.map((child) => [child.depth, child.rootRun, child.parentRun]),
          [
            [2, run.id, midId],
            [2, run.id, midId],
          ],
        );
        assert.strictEqual((yield* nest.runs.list({ rootRun: run.id })).length, 4);
        yield* Deferred.succeed(open, undefined);
        const result = yield* run.await;
        assert.match(
          result.text,
          /lead heard: - mid \(run [^)]+\) succeeded: mid: 2 succeeded, 0 failed/,
        );
        assert.deepStrictEqual(yield* logOf(midId), [
          "run.started",
          "turn.started message",
          "run.waiting all 2",
          "run.resumed children",
          "turn.started children",
          "run.succeeded",
        ]);
        assert.deepStrictEqual(yield* logOf(run.id), [
          "run.started",
          "turn.started message",
          "run.waiting all 1",
          "run.resumed children",
          "turn.started children",
          "run.succeeded",
        ]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live(
    "the parent's model is rate-limited at resume: it pauses, and resumes with the same input",
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        let limited = 0;
        const harness = harnessOf(
          (turn) =>
            Effect.suspend(() => {
              if (!isChildren(turn.prompt)) {
                return fanOut(turn, "worker", ["a", "b"]);
              }
              limited += 1;
              return limited === 1
                ? Effect.fail(
                    new HarnessError({
                      kind: "usage_limit",
                      harness: "s",
                      reason: "failed",
                      resetsAt: (Date.now() + 500) / 1000,
                    }),
                  )
                : Effect.succeed(tally(turn.prompt));
            }),
          { open },
        );
        return yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = yield* nest.dispatch("lead", { message: "fan out" });
          yield* reach(run.id, "waiting_children");
          yield* Deferred.succeed(open, undefined);
          const result = yield* run.await;
          assert.strictEqual(result.text, "2 succeeded, 0 failed");
          assert.strictEqual(limited, 2);
          // Both tries of the resumed turn were given the same children's outcomes.
          const resumes = harness.prompts
            .filter(isChildren)
            .map((prompt) => prompt.slice(prompt.indexOf("The runs you waited for")));
          assert.strictEqual(resumes.length, 2);
          assert.strictEqual(resumes[0], resumes[1]);
          assert.deepStrictEqual(yield* logOf(run.id), [
            "run.started",
            "turn.started message",
            "run.waiting all 2",
            "run.resumed children",
            "turn.started children",
            "run.paused",
            "run.resumed limit_reset",
            "turn.started children",
            "run.succeeded",
          ]);
        }).pipe(Effect.provide(nestLayer(harness, { maxPause: 60_000 })));
      }),
    20_000,
  );

  it.live("wait_children answers inline when the children end within inlineSeconds", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            const { run } = yield* call(turn, "start_thread", {
              agent: "worker",
              message: "quick",
            });
            const waited = yield* call(turn, "wait_children", { runs: [run], inlineSeconds: 10 });
            return `${waited.status}: ${waited.settled[0]?.text}`;
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        assert.strictEqual((yield* run.await).text, "done: did quick");
        assert.notInclude(yield* logOf(run.id), "run.waiting all 1");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live(
    "a turn that went on at once with its children's outcomes fails over with them as its input",
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        const held: { nest?: Nest.Nest["Service"] } = {};
        const harness = harnessOf(
          (turn) =>
            Effect.gen(function* () {
              if (isChildren(turn.prompt)) {
                return yield* new HarnessError({
                  kind: "provider",
                  harness: "s",
                  reason: "failed",
                });
              }
              const { run } = yield* call(turn, "start_thread", { agent: "worker", message: "w" });
              const waited = yield* call(turn, "wait_children", { runs: [run] });
              assert.strictEqual(waited.status, "waiting");
              // The child ends before this turn does: the run goes on at once, in this session.
              yield* Deferred.succeed(open, undefined);
              const nest = held.nest!;
              yield* Effect.repeat(
                Effect.map(nest.runs.read(run), (read) => Option.getOrThrow(read).state),
                { until: (state) => state === "succeeded", schedule: Schedule.spaced("10 millis") },
              ).pipe(Effect.orDie);
              return "Waiting for my child.";
            }),
          { open },
        );
        const prompts: Array<string> = [];
        const backup = scriptedEffect((turn) =>
          Effect.sync(() => {
            prompts.push(turn.prompt);
            return tally(turn.prompt);
          }),
        );
        return yield* Effect.gen(function* () {
          held.nest = yield* Nest.Nest;
          const run = yield* held.nest.dispatch("lead", {
            message: "fan out",
            models: ["s", "backup"],
          });
          const result = yield* run.await;
          assert.strictEqual(result.model, "backup");
          assert.strictEqual(result.text, "1 succeeded, 0 failed");
          assert.isTrue(isChildren(prompts[0] ?? ""), "the next model was given the first message");
        }).pipe(
          Effect.provide(
            nestLayer(harness, {
              harnesses: { s: harness.harness, backup: backup.harness },
              models: ["s", "backup"],
            }),
          ),
        );
      }),
  );

  it.live("mode any: the parent resumes when its first child ends, told what still runs", () =>
    Effect.gen(function* () {
      const harness = scriptedEffect((turn) => {
        if (roleOf(turn) === "worker") {
          return lastLine(turn.prompt) === "fast" ? Effect.succeed("did fast") : Effect.never;
        }
        return isChildren(turn.prompt)
          ? Effect.succeed(tally(turn.prompt))
          : Effect.gen(function* () {
              const fast = yield* call(turn, "start_thread", { agent: "worker", message: "fast" });
              const slow = yield* call(turn, "start_thread", { agent: "worker", message: "slow" });
              const waited = yield* call(turn, "wait_children", {
                runs: [slow.run, fast.run],
                mode: "any",
              });
              assert.strictEqual(waited.status, "waiting");
              return "Waiting.";
            });
      });
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "race" });
        assert.strictEqual((yield* run.await).text, "1 succeeded, 0 failed");
        assert.include(yield* logOf(run.id), "run.waiting any 2");
        const states = (yield* nest.runs.children(run.id)).map((child) => child.state).sort();
        assert.deepStrictEqual(states, ["running", "succeeded"]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("failFast: the parent resumes when a child fails, before the others end", () =>
    Effect.gen(function* () {
      const harness = scriptedEffect((turn) => {
        if (roleOf(turn) === "worker") {
          return lastLine(turn.prompt) === "fail"
            ? Effect.fail(new HarnessError({ kind: "provider", harness: "s", reason: "failed" }))
            : Effect.never;
        }
        return isChildren(turn.prompt)
          ? Effect.succeed(tally(turn.prompt))
          : Effect.gen(function* () {
              const slow = yield* call(turn, "start_thread", { agent: "worker", message: "slow" });
              const fail = yield* call(turn, "start_thread", { agent: "worker", message: "fail" });
              const waited = yield* call(turn, "wait_children", {
                runs: [slow.run, fail.run],
                failFast: true,
              });
              assert.strictEqual(waited.status, "waiting");
              return "Waiting.";
            });
      });
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "try" });
        assert.strictEqual((yield* run.await).text, "0 succeeded, 1 failed");
        assert.include(yield* logOf(run.id), "run.waiting all 2");
        const states = (yield* nest.runs.children(run.id)).map((child) => child.state).sort();
        assert.deepStrictEqual(states, ["failed", "running"]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a typed parent cannot submit while it waits, and owes its result only at the end", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const refusals: Array<string> = [];
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (isChildren(turn.prompt)) {
              const [ok, failed] = tally(turn.prompt).match(/\d+/g) ?? [];
              yield* call(turn, "submit_result", { ok: Number(ok), failed: Number(failed) });
              return "Submitted.";
            }
            const { run } = yield* call(turn, "start_thread", { agent: "worker", message: "w" });
            yield* call(turn, "wait_children", { runs: [run] });
            const early = yield* turn.callTool("submit_result", { ok: 0, failed: 0 });
            refusals.push(early.isError ? early.text : "accepted");
            return "Waiting.";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("typed-lead", { message: "go" });
        yield* reach(run.id, "waiting_children");
        yield* Deferred.succeed(open, undefined);
        assert.deepStrictEqual((yield* run.await).output, { ok: 1, failed: 0 });
        assert.strictEqual(refusals.length, 1);
        assert.match(refusals[0] ?? "", /^Refused: you armed a wait/);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live(
    "a wait with timeoutSeconds resumes with what ended and what still runs",
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        const harness = harnessOf(
          (turn) =>
            isChildren(turn.prompt)
              ? Effect.succeed(
                  turn.prompt.includes("Still running: run_") ? "timed out" : "all done",
                )
              : fanOut(turn, "worker", ["never"], { timeoutSeconds: 1 }),
          { open },
        );
        return yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = yield* nest.dispatch("lead", { message: "go" });
          assert.strictEqual((yield* run.await).text, "timed out");
          assert.include(yield* logOf(run.id), "run.resumed timeout");
          // The child still runs: a parent that ends does not cancel it.
          const [child] = yield* nest.runs.children(run.id);
          assert.strictEqual(child?.state, "running");
        }).pipe(Effect.provide(nestLayer(harness)));
      }),
    20_000,
  );
});

// --- notify ----------------------------------------------------------------------------------------

describe("notify: a child's end starts a run on its parent's thread", () => {
  it.live("children that end while the thread is busy are delivered in one run", () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (turn.prompt.includes("Runs you started with notify have ended")) {
              return `noted ${tally(turn.prompt)}`;
            }
            const runs: Array<string> = [];
            for (const message of ["n1", "n2"]) {
              runs.push(
                (yield* call(turn, "start_thread", { agent: "worker", message, notify: true })).run,
              );
            }
            // A notify child is not waited for.
            const refused = yield* turn.callTool("wait_children", { runs });
            assert.isTrue(refused.isError);
            assert.match(refused.text, /was started with notify/);
            // The thread stays busy until both have ended.
            yield* Deferred.await(ended);
            return "started";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        yield* until(
          nest.runs.list({ agent: "worker" }),
          (runs) => runs.length === 2 && runs.every((each) => each.state === "succeeded"),
        );
        yield* Deferred.succeed(ended, undefined);
        assert.strictEqual((yield* run.await).text, "started");
        const delivered = yield* until(
          nest.runs.list({ thread: run.thread }),
          (runs) => runs.length === 2 && runs.every((each) => each.state === "succeeded"),
        );
        const [notified] = delivered;
        assert.strictEqual(notified?.origin.kind, "child");
        assert.strictEqual(notified?.text, "noted 2 succeeded, 0 failed");
        assert.strictEqual(notified?.input.kind, "children");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("is refused to an agent with a typed result", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const texts: Array<string> = [];
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            const outcome = yield* turn.callTool("start_thread", {
              agent: "worker",
              message: "n",
              notify: true,
            });
            texts.push(outcome.text);
            yield* call(turn, "submit_result", { ok: 0, failed: 0 });
            return "done";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("typed-lead", { message: "go" });
        yield* run.await;
        assert.match(
          texts[0] ?? "",
          /^Refused: notify is for an agent whose answer is its last message/,
        );
        assert.strictEqual((yield* nest.runs.children(run.id)).length, 0);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );
});

// --- scope and limits ----------------------------------------------------------------------------

describe("what an agent inside a run reaches", () => {
  it.live("the threads its thread started, and theirs, down the tree", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      let listed: Array<{ agent: string }> = [];
      const harness = harnessOf(
        (turn) =>
          isChildren(turn.prompt)
            ? Effect.gen(function* () {
                listed = (yield* call(turn, "list_threads", {})).threads;
                return "listed";
              })
            : fanOut(turn, "mid", ["m"]),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* (yield* nest.dispatch("worker", { message: "a stranger" })).await;
        const run = yield* nest.dispatch("lead", { message: "go" });
        assert.strictEqual((yield* run.await).text, "listed");
        assert.deepStrictEqual(listed.map((thread) => thread.agent).sort(), [
          "mid",
          "worker",
          "worker",
        ]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live(
    'with read: "project", reads every thread of its project, and still reaches no more',
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        yield* Deferred.succeed(open, undefined);
        const reader = Agent.make({
          name: "reader",
          instructions: "ROLE:reader",
          toolkits: { orchestration: { read: "project" } },
        });
        const seen: Record<string, Outcome> = {};
        const targets = { near: "", far: "" };
        const harness = harnessOf(
          (turn) =>
            Effect.gen(function* () {
              assert.include(turn.instructions, "read any thread of your project");
              seen.near = yield* turn.callTool("read_thread", { thread: targets.near });
              seen.far = yield* turn.callTool("read_thread", { thread: targets.far });
              seen.list = yield* turn.callTool("list_threads", {});
              seen.send = yield* turn.callTool("send_message", {
                thread: targets.near,
                message: "more",
              });
              return "read";
            }),
          { open },
        );
        return yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const near = yield* nest.dispatch("worker", { message: "near", project: "mine" });
          yield* near.await;
          const far = yield* nest.dispatch("worker", { message: "far", project: "theirs" });
          yield* far.await;
          targets.near = near.thread;
          targets.far = far.thread;
          const run = yield* nest.dispatch("reader", { message: "look", project: "mine" });
          assert.strictEqual((yield* run.await).text, "read");
          assert.isFalse(seen.near?.isError);
          assert.include(JSON.stringify(seen.near?.structured), "did near");
          assert.strictEqual(seen.far?.text, `There is no thread ${far.thread}.`);
          const listed =
            (seen.list?.structured as { threads: Array<Store.Thread> } | undefined)?.threads ?? [];
          assert.sameMembers(
            listed.map((thread) => thread.id),
            [near.thread, run.thread],
          );
          assert.match(
            seen.send?.text ?? "",
            /^Refused: thread thr_\S+ is outside what you started/,
          );
        }).pipe(Effect.provide(nestLayer(harness, { agents: [...agents, reader] })));
      }),
  );

  it.live("only its own subtree, never the client tools, and nothing once its run ended", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const seen: Record<string, Outcome> = {};
      let names: ReadonlyArray<string> = [];
      let later: ScriptedTurn["callTool"] | undefined;
      let sibling = "";
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            names = (yield* turn.tools).map((tool) => tool.name);
            seen.outside = yield* turn.callTool("read_thread", { thread: sibling });
            const own = /thread (thr_\S+)/.exec(turn.prompt)?.[1] ?? "";
            seen.own = yield* turn.callTool("send_message", { thread: own, message: "loop" });
            seen.answer = yield* turn.callTool("answer_request", {
              request: "req_x",
              outcome: "allow_once",
            });
            seen.list = yield* turn.callTool("list_threads", {});
            later = turn.callTool;
            return "looked";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const other = yield* nest.dispatch("worker", { message: "other" });
        yield* other.await;
        sibling = other.thread;
        const thread = (yield* nest.dispatch("lead", { message: "warm up" })).thread;
        // Its thread's next run, told its own thread's id.
        yield* until(
          nest.threads.read(thread),
          (read) => Option.isSome(read) && read.value.thread.status === "idle",
        );
        const run = yield* nest.dispatch("lead", { thread, message: `my thread ${thread}` });
        yield* run.await;
        assert.includeMembers(
          [...names],
          ["list_agents", "start_thread", "wait_children", "read_run"],
        );
        for (const client of ["answer_request", "wait_run", "list_events"]) {
          assert.notInclude(names, client);
        }
        assert.match(
          seen.outside?.text ?? "",
          /^Refused: thread thr_\S+ is outside what you started/,
        );
        assert.match(seen.own?.text ?? "", /^Refused: thread thr_\S+ is your own/);
        assert.strictEqual(seen.answer?.text, "There is no tool named answer_request.");
        assert.deepStrictEqual(
          (seen.list?.structured as { threads: Array<unknown> } | undefined)?.threads,
          [],
        );
        // The session outlives the run; its tools do not.
        const after = yield* (later ?? turnlessCall)("list_threads", {});
        assert.isTrue(after.isError);
        assert.strictEqual(
          after.text,
          "No run is in progress in this session, so the tool was not called.",
        );
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a reused session's turn calls nothing once the store says its run is not running", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const called = yield* Deferred.make<Outcome>();
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          if (lastLine(turn.prompt) !== "second") {
            return "first";
          }
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
          yield* Deferred.succeed(called, yield* turn.callTool("list_threads", {}));
          return "second";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* nest.dispatch("lead", { message: "first" });
        yield* first.await;
        const second = yield* nest.dispatch("lead", { thread: first.thread, message: "second" });
        yield* Deferred.await(reached);
        // Another process cancelled it: the store says so before this worker hears of it.
        yield* faults.store!.transaction((tx) =>
          tx.append(Events.runStream(second.id), [{ type: "run.cancelled", reason: "elsewhere" }]),
        );
        yield* Deferred.succeed(release, undefined);
        const refused = yield* Deferred.await(called);
        // One session for both runs: the second reused the first's.
        assert.strictEqual(harness.opened.length, 1);
        assert.isTrue(refused.isError);
        assert.strictEqual(
          refused.text,
          `Refused: run ${second.id} is cancelled; its tools are called only while it runs.`,
        );
      }).pipe(Effect.provide(nestLayer(harness, { storage: faults.storage })));
    }),
  );

  it.live("a child's data comes from the host's function, never from the model", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const scribe = Agent.make({
        name: "scribe",
        instructions: "ROLE:worker",
        data: Schema.Struct({ by: Schema.String }),
      });
      const boss = Agent.make({
        name: "boss",
        instructions: "ROLE:boss",
        data: Schema.Struct({ team: Schema.String }),
        toolkits: {
          orchestration: {
            agents: [{ agent: "scribe", data: (parent) => ({ by: `host for ${parent.team}` }) }],
          },
        },
      });
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            const started = yield* call(turn, "start_thread", {
              agent: "scribe",
              message: "write",
              data: { by: "the model" },
              project: "elsewhere",
            });
            return started.thread as string;
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch(boss, { message: "go", data: { team: "core" } });
        const child = (yield* run.await).text;
        const read = Option.getOrThrow(yield* nest.threads.read(child));
        assert.deepStrictEqual(read.thread.data, { by: "host for core" });
        assert.strictEqual(read.thread.project, run.project);
      }).pipe(
        Effect.provide(
          layer({
            agents: [scribe, boss],
            harnesses: { s: harness.harness },
            models: ["s"],
            maxPause: 0,
          }),
        ),
      );
    }),
  );

  it.live(
    "a child of an agent with no models runs on its parent's, and with no more than its access",
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        yield* Deferred.succeed(open, undefined);
        const script: Script = (turn) => {
          switch (roleOf(turn)) {
            case "worker":
              return workerScript(turn, { open });
            default:
              return isChildren(turn.prompt)
                ? Effect.succeed(tally(turn.prompt))
                : fanOut(turn, "worker", ["a"]);
          }
        };
        // Nest's own models are `s`; the parent is dispatched on `t`.
        const s = scriptedEffect(script);
        const t = scriptedEffect(script);
        return yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          // The worker's own access (read) is above the parent's: it is held to it.
          const run = yield* nest.dispatch("lead", {
            message: "fan out",
            model: "t",
            options: { effort: "high" },
            access: "none",
          });
          assert.strictEqual((yield* run.await).text, "1 succeeded, 0 failed");
          const [child] = yield* nest.runs.children(run.id);
          const parent = Option.getOrThrow(yield* nest.runs.read(run.id));
          assert.isDefined(child);
          assert.strictEqual(child?.state, "succeeded");
          assert.strictEqual(child?.model, parent.model);
          assert.deepStrictEqual(child?.models, parent.models);
          assert.deepInclude(child?.access, { level: "none" });
          // Only `t` ran a turn: none fell back to Nest's own model.
          assert.isAbove(t.prompts.length, 1);
          assert.strictEqual(s.prompts.length, 0);
        }).pipe(
          Effect.provide(
            layer({
              agents,
              harnesses: { s: s.harness, t: t.harness },
              models: ["s"],
              maxPause: 0,
            }),
          ),
        );
      }),
  );

  it.effect("a child never has more access than its parent, and its agents must exist", () =>
    Effect.gen(function* () {
      const harness = scriptedEffect(() => Effect.succeed("never"));
      const start = (agentsOf: ReadonlyArray<Agent.Any>) =>
        Effect.exit(
          Layer.build(
            layer({ agents: agentsOf, harnesses: { s: harness.harness }, models: ["s"] }),
          ).pipe(Effect.scoped),
        );
      const admin = Agent.make({ name: "admin", instructions: "Admin.", access: "full" });
      const reader = Agent.make({
        name: "reader",
        instructions: "Read.",
        toolkits: { orchestration: { agents: ["admin"] } },
      });
      const above = yield* start([admin, reader]);
      assert.isTrue(Exit.isFailure(above));
      assert.match(String(Exit.isFailure(above) ? above.cause : ""), /above its own/);
      const unknown = yield* start([
        Agent.make({
          name: "lonely",
          instructions: "Alone.",
          toolkits: { orchestration: { agents: ["nobody"] } },
        }),
      ]);
      assert.match(
        String(Exit.isFailure(unknown) ? unknown.cause : ""),
        /nobody, which is not an agent/,
      );
      const missing = yield* start([
        Agent.make({ name: "odd", instructions: "Odd.", toolkits: { browser: {} } }),
      ]);
      assert.match(
        String(Exit.isFailure(missing) ? missing.cause : ""),
        /toolkit browser, which Nest does not have/,
      );
    }),
  );

  it.live("the limits: maxChildren, maxRuns, and maxDepth (the start tools are not mounted)", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* Deferred.succeed(open, undefined);
      const texts: Array<string> = [];
      const toolsAt: Record<string, Array<string>> = {};
      const capped = (
        name: string,
        options: {
          readonly maxChildren?: number;
          readonly maxRuns?: number;
          readonly maxDepth?: number;
        },
      ) =>
        Agent.make({
          name,
          instructions: `ROLE:${name}`,
          toolkits: { orchestration: { agents: ["worker", "shallow"], ...options } },
        });
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          const role = roleOf(turn);
          toolsAt[role] = (yield* turn.tools).map((tool) => tool.name);
          if (role === "worker") {
            return "ok";
          }
          if (role === "shallow") {
            return "shallow";
          }
          for (let index = 0; index < 3; index++) {
            const outcome = yield* turn.callTool("start_thread", {
              agent: role === "deep" ? "shallow" : "worker",
              message: `m${index}`,
            });
            texts.push(`${role}: ${outcome.isError ? outcome.text : "started"}`);
          }
          return "done";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* (yield* nest.dispatch("children", { message: "go" })).await;
        yield* (yield* nest.dispatch("tree", { message: "go" })).await;
        yield* (yield* nest.dispatch("deep", { message: "go" })).await;
        assert.deepStrictEqual(texts.slice(0, 3), [
          "children: started",
          "children: started",
          "children: Refused: this run has started 2 children, its limit (maxChildren 2).",
        ]);
        assert.deepStrictEqual(texts.slice(3, 6), [
          "tree: started",
          "tree: Refused: this tree of runs has 2 runs, its limit (maxRuns 2).",
          "tree: Refused: this tree of runs has 2 runs, its limit (maxRuns 2).",
        ]);
        // `deep` goes 1 deep: its children start none, and are not offered the tools to.
        assert.include(toolsAt.deep ?? [], "start_thread");
        yield* until(
          nest.runs.list({ agent: "shallow" }),
          (runs) => runs.length === 3 && runs.every((run) => run.state === "succeeded"),
        );
        assert.notInclude(toolsAt.shallow ?? [], "start_thread");
        assert.notInclude(toolsAt.shallow ?? [], "send_message");
        assert.include(toolsAt.shallow ?? [], "read_run");
      }).pipe(
        Effect.provide(
          layer({
            agents: [
              worker,
              capped("children", { maxChildren: 2 }),
              capped("tree", { maxRuns: 2 }),
              capped("deep", { maxDepth: 1 }),
              Agent.make({
                name: "shallow",
                instructions: "ROLE:shallow",
                toolkits: { orchestration: { agents: ["worker"] } },
              }),
            ],
            harnesses: { s: harness.harness },
            models: ["s"],
            maxPause: 0,
          }),
        ),
      );
    }),
  );
});

/** A stand-in that is never called: `later` is set by the script before it is used. */
const turnlessCall: ScriptedTurn["callTool"] = () =>
  Effect.succeed({ text: "never called", isError: true });

describe("a client limited to a project", () => {
  const asker = Agent.make({ name: "asker", instructions: "Ask.", permissions: "ask" });
  const harness = scriptedEffect((turn) =>
    Effect.map(turn.ask({ kind: "edit", title: "Edit it" }), (decision) =>
      decision === undefined ? "released" : decision.outcome,
    ),
  );

  it.live("answers only its own project's requests", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(asker, { message: "go", project: "mine" });
      const [request] = yield* until(run.requests.pending, (pending) => pending.length === 1);
      const id = request?.id ?? "";
      const answer = { request: id, outcome: "allow_once" };
      const elsewhere = nest.tools({ actor: { kind: "user", id: "me" }, project: "theirs" });
      const refused = yield* elsewhere.call("answer_request", answer);
      assert.isTrue(refused.isError);
      assert.strictEqual(refused.text, `No request ${id} is waiting for an answer.`);
      const own = nest.tools({ actor: { kind: "user", id: "me" }, project: "mine" });
      assert.isFalse((yield* own.call("answer_request", answer)).isError);
      assert.strictEqual((yield* run.await).output, "allow_once");
    }).pipe(
      Effect.provide(layer({ agents: [asker], harnesses: { s: harness.harness }, models: ["s"] })),
    ),
  );

  it.live("reaches no thread, run or schedule of another project, by any tool", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(asker, { message: "go", project: "mine" });
      yield* until(run.requests.pending, (pending) => pending.length === 1);
      const thread = run.thread;
      const elsewhere = nest.tools({ actor: { kind: "user", id: "me" }, project: "theirs" });
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["schedule_run", { agent: "asker", message: "later", thread, at: later }],
        ["send_message", { thread, message: "more" }],
        ["read_thread", { thread }],
        ["read_run", { run: run.id }],
        ["wait_run", { run: run.id, timeoutSeconds: 0 }],
        ["steer_run", { run: run.id, message: "this way" }],
        ["cancel_run", { run: run.id }],
      ];
      for (const [name, input] of calls) {
        const result = yield* elsewhere.call(name, input);
        assert.isTrue(result.isError, `${name} reached another project: ${result.text}`);
      }
      const listed = yield* elsewhere.call("list_threads", {});
      assert.notInclude(listed.text, thread);
      // Events are read within the caller's project: the thread's are not among them.
      const events = yield* elsewhere.call("list_events", { thread });
      assert.isFalse(events.isError);
      assert.notInclude(events.text, run.id);
      const own = nest.tools({ actor: { kind: "user", id: "me" }, project: "mine" });
      const scheduled = yield* own.call("schedule_run", {
        agent: "asker",
        message: "later",
        thread,
        at: later,
      });
      assert.isFalse(scheduled.isError, scheduled.text);
      const id = /"id":\s*"([^"]+)"/.exec(scheduled.text)?.[1] ?? "";
      assert.notStrictEqual(id, "", scheduled.text);
      assert.isTrue((yield* elsewhere.call("cancel_schedule", { schedule: id })).isError);
      assert.notInclude((yield* elsewhere.call("list_schedules", {})).text, id);
      for (const tool of [
        "update_schedule",
        "pause_schedule",
        "resume_schedule",
        "trigger_schedule",
        "schedule_history",
      ]) {
        assert.match((yield* elsewhere.call(tool, { schedule: id })).text, /There is no schedule/);
      }
      const changed = yield* own.call("update_schedule", {
        schedule: id,
        at: null,
        cron: "0 3 * * *",
        timezone: "Asia/Almaty",
        timeoutSeconds: 60,
        retry: { max: 1, delaySeconds: 5 },
      });
      assert.isTrue(changed.isError === false, changed.text);
      assert.deepInclude(changed.structured, {
        cron: "0 3 * * *",
        timeout: 60_000,
        retry: { max: 1, delay: 5000 },
      });
      assert.isFalse((yield* own.call("pause_schedule", { schedule: id })).isError);
      const history = yield* own.call("schedule_history", { schedule: id });
      assert.deepStrictEqual(history.structured, { executions: [] });
      assert.isFalse((yield* own.call("cancel_schedule", { schedule: id })).isError);
      yield* run.cancel();
    }).pipe(
      Effect.provide(layer({ agents: [asker], harnesses: { s: harness.harness }, models: ["s"] })),
    ),
  );

  it.live("may not raise an agent's access when its server does not allow it", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const strict = nest.tools({ actor: { kind: "user", id: "me" }, raiseAccess: false });
      const raised = yield* strict.call("start_thread", {
        agent: "asker",
        message: "go",
        permissions: "auto",
      });
      assert.isTrue(raised.isError);
      assert.match(raised.text, /permissions auto would answer what asker asks/);
      const higher = yield* strict.call("start_thread", {
        agent: "asker",
        message: "go",
        access: { level: "full" },
      });
      assert.isTrue(higher.isError);
      assert.match(higher.text, /above asker's own/);
      const scheduled = yield* strict.call("schedule_run", {
        agent: "asker",
        message: "go",
        access: "full",
        at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      assert.isTrue(scheduled.isError);
      const lower = yield* strict.call("start_thread", {
        agent: "asker",
        message: "go",
        access: { level: "none", network: false },
      });
      assert.isFalse(lower.isError, lower.text);
    }).pipe(
      Effect.provide(layer({ agents: [asker], harnesses: { s: harness.harness }, models: ["s"] })),
    ),
  );

  it.live("may not steer a run that was given more than its agent's own", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const raised = yield* nest.dispatch("asker", { message: "go", access: "full" });
      const input = { run: raised.id, message: "more" };
      const by = { kind: "user", id: "me" } as const;
      const refused = yield* nest.tools({ actor: by, raiseAccess: false }).call("steer_run", input);
      assert.isTrue(refused.isError);
      assert.match(refused.text, /was dispatched with more: .*above asker's own/);
      assert.deepStrictEqual(yield* nest.steers.list({ run: raised.id }), []);
      assert.isFalse((yield* nest.tools({ actor: by }).call("steer_run", input)).isError);
      yield* raised.cancel();
    }).pipe(
      Effect.provide(layer({ agents: [asker], harnesses: { s: harness.harness }, models: ["s"] })),
    ),
  );
});
