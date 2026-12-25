// The delegation toolkit, as an agent inside a run uses it: a task handed to a thread of its own,
// whose end or question starts the parent's next turn (`async`) or is waited for with no process
// (`wait`); messages, reads, cancels and answers; and the limits, access and refusals that bound it.
// The agents are scripted: each turn calls the tools a model would, by the role in its instructions.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Preset from "@nest/core/Preset";
import * as Events from "@nest/core/Events";
import { HarnessError } from "@nest/core/Harness";
import * as Job from "@nest/core/Job";
import * as Nest from "@nest/core/Nest";
import type * as Store from "@nest/core/Store";
import * as Tool from "@nest/core/Tool";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Outcome, Script, ScriptedTurn } from "../src/testing.ts";
import { faulty, killedWorker, lastLine, until, untilOnFeed } from "./helpers.ts";

// --- the agents ------------------------------------------------------------------------------------

const worker = Preset.make({ name: "worker", instructions: "ROLE:worker" });
/** A preset whose children are of another, by its name. */
const leading = (name: string, preset: string, more: Preset.DelegationOptions = {}) =>
  Preset.make({
    name,
    instructions: `ROLE:${name}`,
    toolkits: { delegation: { preset, ...more } },
  });
const lead = leading("lead", "worker");
const mid = leading("mid", "worker");
const top = leading("top", "mid");
const typedLead = Preset.make({
  name: "typed-lead",
  instructions: "ROLE:typed",
  result: Schema.Struct({ ok: Schema.Number, failed: Schema.Number }),
  toolkits: { delegation: { preset: "worker" } },
});
/** One with the toolkit's defaults: what it starts is of its own preset. */
const plain = Preset.make({
  name: "plain",
  instructions: "ROLE:plain",
  toolkits: { delegation: true },
});

const roleOf = (turn: ScriptedTurn) => /ROLE:([\w-]+)/.exec(turn.instructions)?.[1] ?? "";
/** A turn that goes on after a wait, with what came of it. */
const isWaited = (prompt: string) => prompt.includes("What you waited for that has ended:");
/** A turn that began because something it does not wait for ended. */
const isWoken = (prompt: string) => prompt.includes("What you started has ended:");
const isAsked = (prompt: string) => prompt.includes("What you started asks");

/** A tool's structured answer, failing the turn when the tool refused. */
const call = (turn: ScriptedTurn, name: string, input: unknown) =>
  Effect.flatMap(turn.callTool(name, input), (outcome: Outcome) =>
    outcome.isError
      ? Effect.die(new Error(`${name} refused: ${outcome.text}`))
      : Effect.succeed(outcome.structured as Record<string, any>),
  );

/** Hands out each task, to be waited for. */
const fanOut = (turn: ScriptedTurn, tasks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const task of tasks) {
      assert.strictEqual((yield* call(turn, "delegate", { task, mode: "wait" })).mode, "wait");
    }
    return "Waiting for my children.";
  });

/** How many of the children a turn is told of succeeded and failed. */
const tally = (prompt: string) => {
  const lines = prompt.split("\n");
  const ok = lines.filter((line) => line.includes(") succeeded")).length;
  const failed = lines.filter((line) => line.includes(") failed")).length;
  return `${ok} succeeded, ${failed} failed`;
};

const COLOUR = {
  questions: [
    {
      id: "colour",
      prompt: "Which colour?",
      options: [
        { id: "red", label: "Red" },
        { id: "blue", label: "Blue" },
      ],
    },
  ],
};

/**
 * The workers wait for `open`, if it is given, then answer; `fail` fails, `ask` asks for a colour, a
 * cut-off turn answers at once.
 */
const workerScript = (turn: ScriptedTurn, open: Deferred.Deferred<void> | undefined) =>
  Effect.gen(function* () {
    const message = lastLine(turn.prompt);
    if (turn.prompt.includes("was cut off")) {
      return `recovered ${message}`;
    }
    if (message.startsWith("ask")) {
      const answer = yield* turn.question(COLOUR);
      return answer?.cancelled === true ? "no colour" : `painted ${answer?.answers.colour}`;
    }
    if (open !== undefined) {
      yield* Deferred.await(open);
    }
    if (message === "fail") {
      return yield* new HarnessError({ kind: "provider", harness: "s", reason: "failed" });
    }
    return `did ${message}`;
  });

const harnessOf = (
  lead: (turn: ScriptedTurn) => Effect.Effect<string, HarnessError>,
  { open, ...options }: { readonly open?: Deferred.Deferred<void>; readonly resume?: boolean } = {},
) => {
  const script: Script = (turn) => {
    switch (roleOf(turn)) {
      case "worker":
        return workerScript(turn, open);
      case "mid":
        return isWaited(turn.prompt)
          ? Effect.succeed(`mid: ${tally(turn.prompt)}`)
          : fanOut(turn, ["g1", "g2"]);
      default:
        return lead(turn);
    }
  };
  return scriptedEffect(script, options);
};

const presets = [worker, lead, mid, top, typedLead, plain];

const nestLayer = (
  harness: ReturnType<typeof scriptedEffect>,
  overrides: Partial<Nest.Options> = {},
) =>
  layer({
    presets,
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
    maxPause: 0,
    ...overrides,
  });

const read = (id: string) =>
  Effect.flatMap(Nest.Nest, (nest) => Effect.map(nest.runs.read(id), Option.getOrThrow));
const stateOf = (id: string) => Effect.map(read(id), ({ state }) => state);

const reach = (id: string, state: Store.Run["state"]) =>
  untilOnFeed(stateOf(id), (now) => now === state);

/** The runs of a thread, the oldest first, once there are `count` and all have ended. */
const endedOn = (thread: string, count: number) =>
  Effect.flatMap(Nest.Nest, (nest) =>
    untilOnFeed(
      Effect.map(nest.runs.list({ thread }), (runs) => runs.toReversed()),
      (runs) => runs.length === count && runs.every(({ state }) => Events.isSettled(state)),
    ),
  );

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

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-delegation-")), "nest.db");

// --- the defaults ----------------------------------------------------------------------------------

describe("delegation: true", () => {
  it.live("offers its tools, and what may be done with them", () =>
    Effect.gen(function* () {
      let names: ReadonlyArray<string> = [];
      let instructions = "";
      const seen: Array<Record<string, any>> = [];
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          names = (yield* turn.tools).map(({ name }) => name);
          instructions = turn.instructions;
          seen.push(yield* call(turn, "capabilities", {}));
          return "looked";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        yield* (yield* nest.dispatch("plain", { message: "go" })).await;
        assert.includeMembers(
          [...names],
          [
            "capabilities",
            "delegate",
            "thread_read",
            "thread_send",
            "thread_cancel",
            "pending_request",
            "notify_when",
            "cancel_notify",
          ],
        );
        for (const other of ["start_thread", "answer_request", "wait_run", "list_events"]) {
          assert.notInclude(names, other);
        }
        assert.include(instructions, "At most 8 children for a run, 32 runs in the whole tree");
        assert.include(instructions, "2 levels deep");
        assert.include(instructions, "`target`");
        assert.include(instructions, 'isolation "worktree"');
        assert.notInclude(instructions, "`machine`");
        assert.deepStrictEqual(seen, [
          {
            own: { provider: "s", model: "default" },
            models: [{ provider: "s", model: "default", label: "Scripted" }],
            access: { level: "read", network: false, shell: true, permissions: "auto" },
            isolation: ["shared", "worktree"],
            childrenLeft: 8,
            levelsLeft: 2,
          },
        ]);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a child is of its parent's preset, but for what is for the parent's own task", () =>
    Effect.gen(function* () {
      const paint = Tool.make("paint", {
        description: "Paints",
        input: Schema.Struct({}),
        run: () => Effect.succeed("painted"),
      });
      const checked: Array<number> = [];
      const painter = Preset.make({
        name: "painter",
        instructions: "ROLE:painter",
        data: Schema.Struct({ team: Schema.String }),
        tools: [paint],
        context: ({ team }) => `Team ${team}.`,
        result: Schema.Struct({ ok: Schema.Number }),
        check: ({ ok }) =>
          Effect.sync(() => {
            checked.push(ok);
            return Preset.accept();
          }),
        toolkits: { delegation: true },
      });
      const children: Array<ScriptedTurn> = [];
      const tools: Array<string> = [];
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          if (roleOf(turn) !== "painter") {
            children.push(turn);
            tools.push(...(yield* turn.tools).map(({ name }) => name));
            return (yield* turn.callTool("paint", {})).text;
          }
          if (isWaited(turn.prompt)) {
            yield* call(turn, "submit_result", { ok: 1 });
            return "done";
          }
          yield* call(turn, "delegate", { task: "Paint the door.\nAll of it." });
          return "waiting";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch(painter, {
          message: "go",
          data: { team: "core" },
          instructions: "Only for the parent.",
        });
        assert.deepStrictEqual((yield* run.await).output, { ok: 1 });
        const [child] = yield* nest.runs.children(run.id);
        assert.deepInclude(child, { preset: "painter", text: "painted", state: "succeeded" });
        const [turn] = children;
        assert.notInclude(turn?.instructions ?? "", "ROLE:painter");
        assert.notInclude(turn?.instructions ?? "", "Only for the parent.");
        assert.include(turn?.prompt ?? "", "Team core.");
        assert.include(turn?.prompt ?? "", "Paint the door.\nAll of it.");
        assert.includeMembers(tools, ["paint", "delegate"]);
        assert.notInclude(tools, "submit_result");
        // Checked once: the parent's.
        assert.deepStrictEqual(checked, [1]);
        const { thread } = Option.getOrThrow(yield* nest.threads.read(child?.thread ?? ""));
        assert.deepInclude(thread, { title: "Paint the door.", data: { team: "core" } });
        assert.strictEqual(thread.project, run.project);
        assert.deepStrictEqual(child?.origin, {
          kind: "agent",
          parentRun: run.id,
          parentThread: run.thread,
          rootRun: run.id,
          depth: 1,
        });
      }).pipe(Effect.provide(nestLayer(harness, { presets: [painter] })));
    }),
  );

  it.live("a title names the thread, and a role is told before the task", () =>
    Effect.gen(function* () {
      const harness = harnessOf((turn) =>
        isWoken(turn.prompt)
          ? Effect.succeed("heard")
          : Effect.as(
              call(turn, "delegate", { task: "Look.", title: "Review", role: "reviewer" }),
              "started",
            ),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        yield* run.await;
        const [child] = yield* nest.runs.children(run.id);
        assert.deepStrictEqual(child?.input, {
          kind: "message",
          text: "Your role: reviewer\n\nLook.",
        });
        const { thread } = Option.getOrThrow(yield* nest.threads.read(child?.thread ?? ""));
        assert.strictEqual(thread.title, "Review");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );
});

// --- async -----------------------------------------------------------------------------------------

describe("delegate, async: a child's end or question starts its parent's next turn", () => {
  it.live("by default: the parent's turn ends, and it is told on its thread, in its tree", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      let started: Record<string, any> = {};
      const harness = harnessOf(
        (turn) =>
          isWoken(turn.prompt)
            ? Effect.succeed(`heard ${tally(turn.prompt)}`)
            : Effect.gen(function* () {
                started = yield* call(turn, "delegate", { task: "a" });
                return "off it goes";
              }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        // It is done while its child works.
        assert.strictEqual((yield* run.await).text, "off it goes");
        const [child] = yield* nest.runs.children(run.id);
        assert.deepInclude(started, { run: child?.id, thread: child?.thread, mode: "async" });
        assert.match(started.next, /a new turn of yours starts when it ends or asks/);
        assert.isFalse(Events.isSettled(child?.state ?? "failed"));
        yield* Deferred.succeed(open, undefined);
        const [, woken] = yield* endedOn(run.thread, 2);
        assert.strictEqual(woken?.text, "heard 1 succeeded, 0 failed");
        assert.deepStrictEqual(woken?.origin, {
          kind: "child",
          run: child?.id ?? "",
          parentRun: run.id,
          rootRun: run.id,
          depth: 0,
        });
        assert.include(harness.prompts.find(isWoken) ?? "", "succeeded: did a");
        // The same conversation goes on.
        assert.strictEqual(woken?.session, (yield* read(run.id)).session);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("children that end while the thread is busy are told in one run", () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>();
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (isWoken(turn.prompt)) {
            return `noted ${tally(turn.prompt)}`;
          }
          yield* call(turn, "delegate", { task: "n1" });
          yield* call(turn, "delegate", { task: "fail", mode: "async" });
          // The thread stays busy until both have ended.
          yield* Deferred.await(ended);
          return "started";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        yield* untilOnFeed(
          nest.runs.children(run.id),
          (runs) => runs.length === 2 && runs.every(({ state }) => Events.isSettled(state)),
        );
        yield* Deferred.succeed(ended, undefined);
        assert.strictEqual((yield* run.await).text, "started");
        const [, noted] = yield* endedOn(run.thread, 2);
        assert.strictEqual(noted?.text, "noted 1 succeeded, 1 failed");
        assert.strictEqual(noted?.input.kind, "children");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a child's question starts a turn that answers it, and its end another", () =>
    Effect.gen(function* () {
      const answers: Array<Record<string, any>> = [];
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (isAsked(turn.prompt)) {
            const request = /request (req_\S+)/.exec(turn.prompt)?.[1];
            const answer = { request, answers: { colour: "blue" } };
            answers.push(yield* call(turn, "pending_request", answer));
            return "answered";
          }
          if (isWoken(turn.prompt)) {
            return `heard: ${/succeeded: (.*)/.exec(turn.prompt)?.[1]}`;
          }
          yield* call(turn, "delegate", { task: "ask" });
          return "started";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go", permissions: "ask" });
        const [, asked, told] = yield* endedOn(run.thread, 3);
        assert.strictEqual(asked?.text, "answered");
        assert.strictEqual(told?.text, "heard: painted blue");
        assert.match(answers[0]?.next, /a new turn of yours starts/);
        assert.include(
          harness.prompts.find(isAsked) ?? "",
          "colour: Which colour? [one of: red (Red), blue (Blue)]",
        );
        const [child] = yield* nest.runs.children(run.id);
        const answered = (yield* nest.export({ run: child?.id ?? "" })).find(
          ({ event }) => event.type === "request.resolved",
        );
        assert.deepStrictEqual(answered?.event["by"], {
          kind: "agent",
          id: asked?.id ?? "",
          label: "lead",
        });
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("tells no thread of a cancelled parent, an archived one, or a full tree", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const open = yield* Deferred.make<void>();
      const hold = yield* Deferred.make<void>();
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            yield* call(turn, "delegate", { task: "a" });
            return lastLine(turn.prompt) === "hold"
              ? yield* Effect.as(Deferred.await(hold), "held")
              : "started";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const cancelled = yield* nest.dispatch("lead", { message: "hold" });
        yield* untilOnFeed(nest.runs.children(cancelled.id), (runs) => runs.length === 1);
        yield* cancelled.cancel();
        const archived = yield* nest.dispatch("lead", { message: "go" });
        yield* archived.await;
        yield* nest.threads.archive(archived.thread);
        // Its tree has room for it and one child, and none for a run to hear of it.
        const full = yield* nest.dispatch("small", { message: "go" });
        yield* full.await;
        yield* Deferred.succeed(open, undefined);
        yield* untilOnFeed(nest.runs.list({ preset: "worker" }), (runs) =>
          runs.every(({ state }) => Events.isSettled(state)),
        );
        yield* until(
          faults.store!.outbox.list({ kind: "child.notify" }),
          (rows) => rows.length === 0,
        );
        for (const { thread } of [cancelled, archived, full]) {
          assert.lengthOf(yield* nest.runs.list({ thread }), 1);
        }
      }).pipe(
        Effect.provide(
          nestLayer(harness, {
            storage: faults.storage,
            presets: [...presets, leading("small", "worker", { maxRuns: 2 })],
          }),
        ),
      );
    }),
  );

  it.live("is refused to an agent that answers with a result, which waits by default", () =>
    Effect.gen(function* () {
      const seen: Array<Outcome> = [];
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (isWaited(turn.prompt)) {
            yield* call(turn, "submit_result", { ok: 1, failed: 0 });
            return "done";
          }
          seen.push(
            yield* turn.callTool("delegate", { task: "n", mode: "async" }),
            yield* turn.callTool("delegate", { task: "n" }),
          );
          return "waiting";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("typed-lead", { message: "go" });
        assert.deepStrictEqual((yield* run.await).output, { ok: 1, failed: 0 });
        assert.match(seen[0]?.text ?? "", /^Refused: you answer with a result.*mode "wait"/);
        assert.deepInclude(seen[1]?.structured, { mode: "wait" });
        assert.lengthOf(yield* nest.runs.children(run.id), 1);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );
});

// --- wait ------------------------------------------------------------------------------------------

describe("delegate, wait: a run suspends until its children end", () => {
  it.live("one of five children fails: the parent resumes once all ended, and succeeds", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf(
        (turn) =>
          isWaited(turn.prompt)
            ? Effect.succeed(tally(turn.prompt))
            : fanOut(turn, ["a", "b", "fail", "c", "d"]),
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
        const resumed = harness.prompts.find(isWaited) ?? "";
        assert.match(resumed, /- "fail", thread thr_\S+ \(run run_\S+\) failed \(/);
        // One it waited for starts no turn of its own.
        assert.lengthOf(yield* nest.runs.list({ thread: run.thread }), 1);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a harness that cannot resume: the parent goes on in a new session, told its turns", () =>
    Effect.gen(function* () {
      const seen: Array<{ resumed: boolean; prompt: string }> = [];
      const harness = harnessOf(
        (turn) => {
          if (!isWaited(turn.prompt)) {
            return fanOut(turn, ["a"]);
          }
          seen.push({ resumed: turn.resumed, prompt: turn.prompt });
          return Effect.succeed(tally(turn.prompt));
        },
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
          const { parent, child } = decodeIds(
            yield* Effect.promise(() => killedWorker("orchestrator.ts", database, "1000", phase)),
          );
          const open = yield* Deferred.make<void>();
          const harness = harnessOf((turn) => Effect.succeed(tally(turn.prompt)), { open });
          yield* Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            // The dead worker's lease holds a while: this process takes over once it runs out.
            // Acknowledging the wait suffices, even if the parent never ended its turn.
            const run = Option.getOrThrow(yield* nest.runs.handle(parent));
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

  for (const recovery of ["children", "report"]) {
    it.live(`the worker stops after arming a wait and before the turn ends: ${recovery}`, () =>
      Effect.gen(function* () {
        const database = fresh();
        const open = yield* Deferred.make<void>();
        const armed = yield* Deferred.make<void>();
        const team = [
          worker,
          Preset.make({
            name: "lead",
            instructions: "ROLE:lead",
            onInterrupted: recovery === "report" ? "report" : "resume",
            toolkits: { delegation: { preset: "worker" } },
          }),
        ];
        const first = harnessOf(
          (turn) =>
            Effect.gen(function* () {
              yield* fanOut(turn, ["w"]);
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
        }).pipe(Effect.provide(nestLayer(first, { presets: team, storage: sqlite(database) })));

        const second = harnessOf((turn) => Effect.succeed(tally(turn.prompt)), { open });
        yield* Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const run = Option.getOrThrow(yield* nest.runs.handle(parent));
          if (recovery === "report") {
            yield* reach(parent, "interrupted");
            assert.deepStrictEqual(yield* logOf(parent), [
              "run.started",
              "turn.started message",
              "run.interrupted",
            ]);
            return;
          }
          assert.strictEqual((yield* run.await).text, "1 succeeded, 0 failed");
          assert.deepStrictEqual(yield* logOf(parent), [
            "run.started",
            "turn.started message",
            "run.resumed children",
            "turn.started children",
            "run.succeeded",
          ]);
        }).pipe(Effect.provide(nestLayer(second, { presets: team, storage: sqlite(database) })));
      }),
    );
  }

  it.live("the parent is cancelled while it waits: it settles at once, and its children too", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf((turn) => fanOut(turn, ["x", "y"]), { open });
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
          const ended = yield* read(child.id);
          assert.strictEqual(ended.cancelReason, "parent_cancelled");
          assert.deepStrictEqual(ended.cancelledBy, { kind: "system", id: "nest" });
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
          isWaited(turn.prompt)
            ? Effect.succeed(
                `top heard: ${turn.prompt.split("\n").find((line) => line.includes("mid:")) ?? ""}`,
              )
            : fanOut(turn, ["fan out again"]),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("top", { message: "fan out" });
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
          /top heard: - "fan out again", thread \S+ \(run [^)]+\) succeeded: mid: 2 succeeded, 0 failed/,
        );
        for (const [id, count] of [
          [midId, 2],
          [run.id, 1],
        ] as const) {
          assert.deepStrictEqual(yield* logOf(id), [
            "run.started",
            "turn.started message",
            `run.waiting all ${count}`,
            "run.resumed children",
            "turn.started children",
            "run.succeeded",
          ]);
        }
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
              if (!isWaited(turn.prompt)) {
                return fanOut(turn, ["a", "b"]);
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
            .filter(isWaited)
            .map((prompt) => prompt.slice(prompt.indexOf("What you waited for")));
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
              if (isWaited(turn.prompt)) {
                return yield* new HarnessError({
                  kind: "provider",
                  harness: "s",
                  reason: "failed",
                });
              }
              const { run } = yield* call(turn, "delegate", { task: "w", mode: "wait" });
              // The child ends before this turn does: the run goes on at once, in this session.
              yield* Deferred.succeed(open, undefined);
              yield* until(
                Effect.map(held.nest!.runs.read(run), (found) => Option.getOrThrow(found).state),
                (state) => state === "succeeded",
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
            model: [
              { provider: "s", model: "default" },
              { provider: "backup", model: "default" },
            ],
          });
          const result = yield* run.await;
          assert.deepStrictEqual(result.model, { provider: "backup", model: "default" });
          assert.strictEqual(result.text, "1 succeeded, 0 failed");
          assert.isTrue(isWaited(prompts[0] ?? ""), "the next model was given the first message");
          assert.notInclude(yield* logOf(run.id), "run.waiting all 1");
        }).pipe(
          Effect.provide(
            nestLayer(harness, { providers: { s: harness.harness, backup: backup.harness } }),
          ),
        );
      }),
  );

  it.live("a typed parent cannot submit while it waits, and owes its result only at the end", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const refusals: Array<string> = [];
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (isWaited(turn.prompt)) {
              const [ok, failed] = tally(turn.prompt).match(/\d+/g) ?? [];
              yield* call(turn, "submit_result", { ok: Number(ok), failed: Number(failed) });
              return "Submitted.";
            }
            yield* call(turn, "delegate", { task: "w" });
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
        assert.match(refusals[0] ?? "", /^Refused: you wait for what you delegated/);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("one not waited for beside one that is starts its own turn afterwards", () =>
    Effect.gen(function* () {
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (isWaited(turn.prompt) || isWoken(turn.prompt)) {
            return `${isWaited(turn.prompt) ? "waited" : "woken"}: ${/did (\w+)/.exec(turn.prompt)?.[1]}`;
          }
          yield* call(turn, "delegate", { task: "loose", mode: "async" });
          return yield* fanOut(turn, ["held"]);
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        const runs = yield* endedOn(run.thread, 2);
        assert.deepStrictEqual(
          runs.map(({ text }) => text),
          ["waited: held", "woken: loose"],
        );
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a child's question resumes the parent, which answers and waits again", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const answers: Array<Record<string, any>> = [];
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (isAsked(turn.prompt)) {
              assert.match(turn.prompt, /Still running: run_\S+, run_\S+/);
              const { questions } = yield* call(turn, "pending_request", {});
              const [{ request }] = questions;
              const answer = { request, answers: { colour: "red" } };
              answers.push(yield* call(turn, "pending_request", answer));
              yield* Deferred.succeed(open, undefined);
              return "answered";
            }
            return isWaited(turn.prompt)
              ? tally(turn.prompt) +
                  (turn.prompt.includes("painted red") ? ", in red" : ", uncoloured")
              : yield* fanOut(turn, ["ask", "b"]);
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go", permissions: "ask" });
        assert.strictEqual((yield* run.await).text, "2 succeeded, 0 failed, in red");
        assert.match(answers[0]?.next, /^End your turn now/);
        const log = yield* logOf(run.id);
        assert.include(log, "run.waiting all 2");
        assert.include(log, "run.resumed question");
        assert.strictEqual(log.at(-1), "run.succeeded");
        assert.lengthOf(yield* nest.runs.list({ thread: run.thread }), 1);
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("one that ends while the parent answers another's question is told with the rest", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const held: { nest?: Nest.Nest["Service"] } = {};
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (isAsked(turn.prompt)) {
              const { questions } = yield* call(turn, "pending_request", {});
              yield* Deferred.succeed(open, undefined);
              yield* until(
                held.nest!.runs.list({ preset: "worker", states: ["succeeded"] }),
                (runs) => runs.length === 1,
              ).pipe(Effect.orDie);
              yield* call(turn, "pending_request", {
                request: questions[0].request,
                answers: { colour: "red" },
              });
              return "answered";
            }
            return isWaited(turn.prompt) ? tally(turn.prompt) : yield* fanOut(turn, ["ask", "b"]);
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        held.nest = nest;
        const run = yield* nest.dispatch("lead", { message: "go", permissions: "ask" });
        assert.strictEqual((yield* run.await).text, "2 succeeded, 0 failed");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );
});

// --- the threads it started ------------------------------------------------------------------------

/** Runs one turn of `preset` that does `act`, with workers that wait for `open` if it is given. */
const inTurn = <A>(
  act: (turn: ScriptedTurn) => Effect.Effect<A, HarnessError>,
  then: (run: Nest.Run<unknown>, came: A) => Effect.Effect<void, unknown, Nest.Nest>,
  options: {
    readonly open?: Deferred.Deferred<void>;
    readonly preset?: string;
    readonly nest?: Partial<Nest.Options>;
    readonly before?: Effect.Effect<unknown, unknown, Nest.Nest>;
    readonly dispatch?: Partial<Nest.DispatchOptions>;
  } = {},
) => {
  const came: Array<A> = [];
  const harness = harnessOf(
    (turn) =>
      isWoken(turn.prompt) || isWaited(turn.prompt) || isAsked(turn.prompt)
        ? Effect.succeed("heard")
        : Effect.map(act(turn), (value) => {
            came.push(value);
            return "acted";
          }),
    options.open === undefined ? {} : { open: options.open },
  );
  return Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    yield* options.before ?? Effect.void;
    const run = yield* nest.dispatch(options.preset ?? "lead", {
      message: "go",
      ...options.dispatch,
    });
    yield* run.await;
    assert.lengthOf(came, 1);
    yield* then(run, came[0]!);
  }).pipe(Effect.provide(nestLayer(harness, options.nest)));
};

/** The state a run of the Nest in a turn is in, once it is `wanted`: for a script, outside it. */
const settledIn = (turn: ScriptedTurn, thread: string) =>
  until(call(turn, "thread_read", { thread }), ({ thread: line }) => line.status === "idle").pipe(
    Effect.orDie,
  );

/** What `thread_read` says a thread was told, and answered. */
const transcriptOf = (answer: unknown) =>
  (
    answer as {
      readonly transcript: ReadonlyArray<{
        readonly message: string;
        readonly state: string;
        readonly text?: string;
      }>;
    }
  ).transcript;

describe("thread_send, thread_read and thread_cancel", () => {
  it.live("a queued message goes on in the same conversation, and is told of like the first", () =>
    inTurn(
      (turn) =>
        Effect.gen(function* () {
          const { thread } = yield* call(turn, "delegate", { task: "a", access: "none" });
          yield* settledIn(turn, thread);
          const sent = yield* call(turn, "thread_send", { thread, message: "b" });
          yield* settledIn(turn, thread);
          const back = yield* call(turn, "thread_read", { thread });
          const last = yield* call(turn, "thread_read", { thread, messages: 1 });
          return { thread, sent, back, last };
        }),
      (run, { thread, sent, back, last }) =>
        Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          assert.deepInclude(sent, { outcome: "queued", thread });
          assert.match(sent.next, /a new turn of yours starts/);
          assert.deepInclude(back.thread, { thread, title: "a", status: "idle" });
          assert.deepStrictEqual(
            transcriptOf(back).map(({ message, state, text }) => [message, state, text]),
            [
              ["a", "succeeded", "did a"],
              ["b", "succeeded", "did b"],
            ],
          );
          assert.lengthOf(last.transcript, 1);
          assert.strictEqual(last.transcript[0].message, "b");
          assert.notProperty(back, "questions");
          const [second, first] = yield* nest.runs.list({ thread });
          assert.strictEqual(second?.id, sent.run);
          assert.strictEqual(second?.parentRun, run.id);
          assert.strictEqual(second?.session, first?.session);
          assert.strictEqual(second?.preset, "worker");
          assert.strictEqual(second?.access?.level, "none");
          // One turn hears of both.
          const [, woken] = yield* endedOn(run.thread, 2);
          assert.strictEqual(woken?.input.kind === "children" ? woken.input.settled.length : 0, 2);
        }),
    ),
  );

  it.live('reply: "wait" waits for the message, which waits for what its thread does now', () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const harness = harnessOf(
        (turn) =>
          Effect.gen(function* () {
            if (isWaited(turn.prompt)) {
              return /did (\w+)/.exec(turn.prompt)?.[1] ?? "";
            }
            const { thread } = yield* call(turn, "delegate", { task: "first", mode: "wait" });
            const sent = yield* call(turn, "thread_send", {
              thread,
              message: "second",
              mode: "queue",
              reply: "wait",
            });
            assert.match(sent.next, /^End your turn now/);
            return "waiting";
          }),
        { open },
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch("lead", { message: "go" });
        yield* reach(run.id, "waiting_children");
        const [first, second] = yield* nest.runs.children(run.id);
        assert.strictEqual(second?.thread, first?.thread);
        assert.strictEqual(second?.state, "queued");
        yield* Deferred.succeed(open, undefined);
        assert.strictEqual((yield* run.await).text, "first");
        assert.include(yield* logOf(run.id), "run.waiting all 2");
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("a steer joins the turn at work; with none, nothing is sent", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* inTurn(
        (turn) =>
          Effect.gen(function* () {
            const { thread, run } = yield* call(turn, "delegate", { task: "a" });
            const steer = { thread, message: "left", mode: "steer" };
            const taken = yield* until(
              turn.callTool("thread_send", steer),
              ({ isError }) => !isError,
            ).pipe(Effect.orDie);
            yield* Deferred.succeed(open, undefined);
            yield* settledIn(turn, thread);
            const late = yield* turn.callTool("thread_send", steer);
            return { thread, run, taken: taken.structured, late };
          }),
        (_run, { thread, run, taken, late }) =>
          Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            assert.deepStrictEqual(taken, { outcome: "accepted", thread, run });
            assert.isTrue(late.isError);
            assert.match(late.text, /^Nothing works on thread \S+ now.*mode "queue"/);
            assert.lengthOf(yield* nest.runs.list({ thread }), 1);
            assert.deepStrictEqual(
              (yield* nest.steers.list({ run })).map(({ input }) => input),
              [{ kind: "steer", text: "left" }],
            );
          }),
        { open },
      );
    }),
  );

  it.live(
    "a cancel stops what the thread does and what waits on it; it takes another message",
    () =>
      Effect.gen(function* () {
        const open = yield* Deferred.make<void>();
        yield* inTurn(
          (turn) =>
            Effect.gen(function* () {
              const { thread, run } = yield* call(turn, "delegate", { task: "a" });
              const queued = yield* call(turn, "thread_send", { thread, message: "b" });
              const cancelled = yield* call(turn, "thread_cancel", { thread, reason: "enough" });
              yield* until(turn.callTool("thread_read", { thread }), ({ structured }) =>
                transcriptOf(structured).every(({ state }) => state === "cancelled"),
              ).pipe(Effect.orDie);
              const nothing = yield* call(turn, "thread_cancel", { thread });
              yield* Deferred.succeed(open, undefined);
              const next = yield* call(turn, "thread_send", { thread, message: "c" });
              yield* settledIn(turn, thread);
              return { runs: [run, queued.run], cancelled, nothing, next };
            }),
          (run, { runs, cancelled, nothing, next }) =>
            Effect.gen(function* () {
              assert.sameMembers(cancelled.cancelled, runs);
              assert.deepStrictEqual(nothing.cancelled, []);
              for (const id of runs) {
                assert.deepInclude(yield* read(id), {
                  state: "cancelled",
                  cancelReason: "enough",
                  cancelledBy: { kind: "agent", id: run.id, label: "lead" },
                });
              }
              assert.deepInclude(yield* read(next.run), { state: "succeeded", text: "did c" });
            }),
          { open },
        );
      }),
  );

  it.live("a cancel of a thread takes what it started with it", () =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      yield* inTurn(
        (turn) =>
          Effect.gen(function* () {
            const { thread } = yield* call(turn, "delegate", { task: "fan out" });
            yield* until(call(turn, "thread_read", {}), ({ threads }) => threads.length === 3).pipe(
              Effect.orDie,
            );
            yield* call(turn, "thread_cancel", { thread });
          }),
        (run) =>
          Effect.gen(function* () {
            const nest = yield* Nest.Nest;
            const below = yield* untilOnFeed(nest.runs.list({ rootRun: run.id }), (runs) =>
              runs.filter(({ depth }) => depth > 0).every(({ state }) => Events.isSettled(state)),
            );
            assert.deepStrictEqual(
              below.filter(({ depth }) => depth > 0).map(({ state }) => state),
              ["cancelled", "cancelled", "cancelled"],
            );
          }),
        { open, preset: "top" },
      );
    }),
  );
});

describe("pending_request", () => {
  it.live("lists what is asked and answers it once; an approval is a person's to give", () =>
    inTurn(
      (turn) =>
        Effect.gen(function* () {
          const { thread, run } = yield* call(turn, "delegate", { task: "ask" });
          const { questions } = yield* until(
            call(turn, "pending_request", {}),
            ({ questions }) => questions.length === 1,
          ).pipe(Effect.orDie);
          const [{ request }] = questions;
          const back = yield* call(turn, "thread_read", { thread });
          const both = yield* turn.callTool("pending_request", {
            request,
            answers: { colour: "red" },
            decline: true,
          });
          const neither = yield* turn.callTool("pending_request", { request });
          const wrong = yield* turn.callTool("pending_request", {
            request,
            answers: { colour: "green" },
          });
          const declined = yield* call(turn, "pending_request", { request, decline: true });
          const again = yield* turn.callTool("pending_request", { request, decline: true });
          yield* settledIn(turn, thread);
          return { thread, run, questions, back, both, neither, wrong, declined, again };
        }),
      (_run, seen) =>
        Effect.gen(function* () {
          const [question] = seen.questions;
          assert.deepInclude(question, { run: seen.run, thread: seen.thread });
          assert.strictEqual(question.asked.questions[0].prompt, "Which colour?");
          assert.deepStrictEqual(seen.back.questions, seen.questions);
          for (const refused of [seen.both, seen.neither]) {
            assert.strictEqual(refused.text, "Give `answers`, or `decline: true`: one of them.");
          }
          assert.isTrue(seen.wrong.isError);
          assert.strictEqual(seen.declined.answered, question.request);
          assert.match(seen.again.text, /^No question \S+ of what you started is open/);
          assert.strictEqual((yield* read(seen.run)).text, "no colour");
        }),
      { dispatch: { permissions: "ask" } },
    ),
  );

  it.live("shows no approval, and no question of what another started", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const asker = Preset.make({
        name: "asker",
        instructions: "ROLE:asker",
        permissions: "ask",
      });
      const seen: Array<Outcome> = [];
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          if (roleOf(turn) === "asker") {
            const decision = yield* turn.ask({ kind: "edit", title: "Edit it" });
            return decision?.outcome ?? "released";
          }
          if (roleOf(turn) === "worker") {
            return yield* workerScript(turn, undefined);
          }
          if (isWaited(turn.prompt)) {
            return "heard";
          }
          yield* fanOut(turn, ["edit"]);
          seen.push(yield* turn.callTool("pending_request", {}));
          for (const request of requests) {
            seen.push(yield* turn.callTool("pending_request", { request, decline: true }));
          }
          return "waiting";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const stranger = yield* nest.dispatch("worker", { message: "ask", permissions: "ask" });
        const [question] = yield* untilOnFeed(
          stranger.requests.pending,
          (pending) => pending.length === 1,
        );
        requests.push(question?.id ?? "");
        const run = yield* nest.dispatch("boss", { message: "go" });
        const [approval] = yield* untilOnFeed(
          nest.requests.list(),
          (open) => open.length === 2,
        ).pipe(Effect.map((open) => open.filter(({ kind }) => kind === "approval")));
        // An approval does not wake its parent, which goes on waiting.
        yield* reach(run.id, "waiting_children");
        assert.strictEqual(yield* stateOf(run.id), "waiting_children");
        yield* nest.requests.answer(approval?.id ?? "", { outcome: "allow_once" });
        yield* run.await;
        assert.notInclude(yield* logOf(run.id), "run.resumed question");
        assert.deepStrictEqual(seen[0]?.structured, { questions: [] });
        assert.match(seen[1]?.text ?? "", /^No question \S+ of what you started is open/);
        yield* stranger.cancel();
      }).pipe(
        Effect.provide(nestLayer(harness, { presets: [worker, asker, leading("boss", "asker")] })),
      );
    }),
  );
});

// --- scope and limits ----------------------------------------------------------------------------

describe("what an agent inside a run reaches", () => {
  it.live("the threads its thread started, and theirs, down the tree; never a stranger's", () =>
    Effect.gen(function* () {
      const seen: Array<Outcome> = [];
      let listed: ReadonlyArray<{ readonly thread: string; readonly title: string }> = [];
      let stranger = "";
      let grandchild: Outcome | undefined;
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (!isWaited(turn.prompt)) {
            return yield* fanOut(turn, ["m"]);
          }
          listed = (yield* call(turn, "thread_read", {})).threads;
          const below = listed.find(({ title }) => title === "g1")?.thread;
          grandchild = yield* turn.callTool("thread_read", { thread: below });
          seen.push(
            yield* turn.callTool("thread_read", { thread: stranger }),
            yield* turn.callTool("thread_send", { thread: stranger, message: "x" }),
            yield* turn.callTool("thread_cancel", { thread: stranger }),
          );
          return "listed";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const other = yield* nest.dispatch("worker", { message: "a stranger" });
        yield* other.await;
        stranger = other.thread;
        const run = yield* nest.dispatch("top", { message: "go" });
        assert.strictEqual((yield* run.await).text, "listed");
        assert.sameMembers(
          listed.map(({ title }) => title),
          ["m", "g1", "g2"],
        );
        assert.isFalse(grandchild?.isError);
        assert.lengthOf(seen, 3);
        for (const { text } of seen) {
          assert.match(text, /^Refused: thread thr_\S+ is outside what you started/);
        }
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("neither its own thread nor an archived one takes its message", () =>
    Effect.gen(function* () {
      const seen: Record<string, Outcome> = {};
      let archived = "";
      const harness = harnessOf((turn) =>
        Effect.gen(function* () {
          if (isWoken(turn.prompt)) {
            return "heard";
          }
          if (lastLine(turn.prompt) === "warm up") {
            archived = (yield* call(turn, "delegate", { task: "a" })).thread;
            return "warm";
          }
          const own = /thread (thr_\S+)/.exec(turn.prompt)?.[1] ?? "";
          seen.own = yield* turn.callTool("thread_send", { thread: own, message: "loop" });
          seen.archived = yield* turn.callTool("thread_send", { thread: archived, message: "x" });
          seen.none = yield* turn.callTool("thread_send", { thread: "thr_none", message: "x" });
          seen.list = yield* turn.callTool("thread_read", {});
          return "looked";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const { thread } = yield* nest.dispatch("lead", { message: "warm up" });
        yield* endedOn(thread, 2);
        yield* nest.threads.archive(archived);
        yield* (yield* nest.dispatch("lead", { thread, message: `my thread ${thread}` })).await;
        assert.match(seen.own?.text ?? "", /^Refused: thread thr_\S+ is your own/);
        assert.match(seen.archived?.text ?? "", /^Refused: thread thr_\S+ is archived/);
        assert.strictEqual(seen.none?.text, "There is no thread thr_none.");
        assert.deepStrictEqual(seen.list?.structured, { threads: [] });
      }).pipe(Effect.provide(nestLayer(harness)));
    }),
  );

  it.live("nothing once its run ended, or the store says it is not running", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const called = yield* Deferred.make<Outcome>();
      let later: ScriptedTurn["callTool"] | undefined;
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          if (lastLine(turn.prompt) !== "second") {
            later = turn.callTool;
            return "first";
          }
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
          yield* Deferred.succeed(called, yield* turn.callTool("thread_read", {}));
          return "second";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* nest.dispatch("lead", { message: "first" });
        yield* first.await;
        // The session outlives the run; its tools do not.
        const after = yield* later!("thread_read", {});
        assert.isTrue(after.isError);
        assert.strictEqual(
          after.text,
          "No run is in progress in this session, so the tool was not called.",
        );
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
});

describe("what a child is given", () => {
  it.live("the host's preset, with data the host's function makes and the model never does", () =>
    Effect.gen(function* () {
      const scribe = Preset.make({
        name: "scribe",
        instructions: "ROLE:worker",
        data: Schema.Struct({ by: Schema.String }),
      });
      const boss = Preset.make({
        name: "boss",
        instructions: "ROLE:boss",
        data: Schema.Struct({ team: Schema.String }),
        toolkits: {
          delegation: {
            preset: "scribe",
            data: (parent: { readonly team: string }) => ({ by: `host for ${parent.team}` }),
          },
        },
      });
      const harness = harnessOf((turn) =>
        isWoken(turn.prompt)
          ? Effect.succeed("heard")
          : Effect.map(
              call(turn, "delegate", {
                task: "write",
                data: { by: "the model" },
                project: "elsewhere",
              }),
              ({ thread }) => thread as string,
            ),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const run = yield* nest.dispatch(boss, { message: "go", data: { team: "core" } });
        const child = (yield* run.await).text;
        const found = Option.getOrThrow(yield* nest.threads.read(child));
        assert.deepStrictEqual(found.thread.data, { by: "host for core" });
        assert.strictEqual(found.thread.project, run.project);
        assert.strictEqual(found.runs[0]?.preset, "scribe");
      }).pipe(Effect.provide(nestLayer(harness, { presets: [scribe, boss] })));
    }),
  );

  it.live("no more access than its parent has, nor than it asks for", () =>
    Effect.gen(function* () {
      const admin = Preset.make({ name: "admin", instructions: "ROLE:worker", access: "full" });
      const all = [
        admin,
        leading("reader", "admin"),
        Preset.make({
          name: "writer",
          instructions: "ROLE:writer",
          access: "full",
          toolkits: { delegation: { preset: "admin" } },
        }),
        Preset.make({
          name: "self",
          instructions: "ROLE:self",
          access: { level: "workspace", network: true },
          toolkits: { delegation: true },
        }),
      ];
      const harness = harnessOf((turn) =>
        roleOf(turn) === ""
          ? Effect.succeed("ok")
          : isWaited(turn.prompt)
            ? Effect.succeed("heard")
            : Effect.gen(function* () {
                for (const access of [undefined, "full", "workspace", "none"]) {
                  yield* call(turn, "delegate", {
                    task: access ?? "default",
                    mode: "wait",
                    ...(access === undefined ? {} : { access }),
                  });
                }
                return "waiting";
              }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const givenBy = (preset: string, options: Partial<Nest.DispatchOptions> = {}) =>
          Effect.gen(function* () {
            harness.opened.length = 0;
            const run = yield* nest.dispatch(preset, { message: "go", ...options });
            yield* run.await;
            // What its sessions were opened with, whatever its preset says.
            const children = yield* nest.runs.children(run.id);
            return children.map(({ access, permissions }) => [
              access?.level,
              access?.network,
              permissions,
            ]);
          });
        // The admin's own access is above the reader's: it is held to it.
        assert.deepStrictEqual(yield* givenBy("reader"), [
          ["read", false, "auto"],
          ["read", false, "auto"],
          ["read", false, "auto"],
          ["none", false, "auto"],
        ]);
        assert.isTrue(harness.opened.every(({ access }) => access.level !== "full"));
        assert.deepStrictEqual(yield* givenBy("writer"), [
          ["full", true, "auto"],
          ["full", true, "auto"],
          ["workspace", false, "auto"],
          ["none", false, "auto"],
        ]);
        // What the parent's dispatch lowered is lowered for its children, approvals too.
        assert.deepStrictEqual(yield* givenBy("writer", { access: "none", permissions: "ask" }), [
          ["none", false, "ask"],
          ["none", false, "ask"],
          ["none", false, "ask"],
          ["none", false, "ask"],
        ]);
        assert.deepStrictEqual(yield* givenBy("self"), [
          ["workspace", true, "auto"],
          ["workspace", false, "auto"],
          ["workspace", false, "auto"],
          ["none", false, "auto"],
        ]);
      }).pipe(Effect.provide(nestLayer(harness, { presets: all })));
    }),
  );

  it.live("its parent's model, with its settings", () =>
    Effect.gen(function* () {
      const act = (turn: ScriptedTurn) =>
        isWaited(turn.prompt) ? Effect.succeed(tally(turn.prompt)) : fanOut(turn, ["a"]);
      // Nest's own model is of `s`; the parent is dispatched on `t`.
      const s = harnessOf(act);
      const t = harnessOf(act);
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const model = { provider: "t", model: "default", options: { effort: "high" } };
        const run = yield* nest.dispatch("lead", { message: "fan out", model });
        assert.strictEqual((yield* run.await).text, "1 succeeded, 0 failed");
        const [child] = yield* nest.runs.children(run.id);
        assert.deepStrictEqual(child?.models, [model]);
        assert.deepStrictEqual(child?.model, (yield* read(run.id)).model);
        // Only `t` ran a turn: none fell back to Nest's own model.
        assert.isAbove(t.prompts.length, 1);
        assert.strictEqual(s.prompts.length, 0);
      }).pipe(Effect.provide(nestLayer(s, { providers: { s: s.harness, t: t.harness } })));
    }),
  );
});

describe("the limits", () => {
  /** Hands out three tasks, and what came of each. */
  const three = (turn: ScriptedTurn) =>
    Effect.gen(function* () {
      const texts: Array<string> = [];
      for (const task of ["a", "b", "c"]) {
        const outcome = yield* turn.callTool("delegate", { task });
        texts.push(outcome.isError ? outcome.text : "started");
      }
      return { texts, left: yield* call(turn, "capabilities", {}) };
    });
  const limited = (more: Preset.DelegationOptions) => ({
    preset: "capped",
    nest: { presets: [...presets, leading("capped", "worker", more)] },
  });

  it.live("maxChildren: how many one run starts", () =>
    inTurn(
      three,
      (_run, { texts, left }) =>
        Effect.sync(() => {
          assert.deepStrictEqual(texts, [
            "started",
            "started",
            "Refused: this run has started 2 children, its limit (maxChildren 2).",
          ]);
          assert.strictEqual(left.childrenLeft, 0);
        }),
      limited({ maxChildren: 2 }),
    ),
  );

  it.live("maxRuns: how many its tree has", () =>
    inTurn(
      three,
      (_run, { texts }) =>
        Effect.sync(() => {
          const full = "Refused: this tree of runs has 2 runs, its limit (maxRuns 2).";
          assert.deepStrictEqual(texts, ["started", full, full]);
        }),
      limited({ maxRuns: 2 }),
    ),
  );

  it.live("maxDepth: one as deep as its tree goes is not offered to delegate", () =>
    Effect.gen(function* () {
      const seen: Array<{ names: ReadonlyArray<string>; instructions: string; levels: number }> =
        [];
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          const names = (yield* turn.tools).map(({ name }) => name);
          const { levelsLeft } = yield* call(turn, "capabilities", {});
          if (!isWaited(turn.prompt)) {
            seen.push({ names, instructions: turn.instructions, levels: levelsLeft });
          }
          return names.includes("delegate") && !isWaited(turn.prompt)
            ? yield* fanOut(turn, ["deeper"])
            : "ok";
        }),
      );
      return yield* Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        // Its children's own options allow more, and are held to their tree's.
        const run = yield* nest.dispatch("shallow", { message: "go" });
        yield* run.await;
        assert.deepStrictEqual(
          seen.map(({ names, levels }) => [names.includes("delegate"), levels]),
          [
            [true, 1],
            [false, 0],
          ],
        );
        assert.include(seen[1]?.names ?? [], "thread_read");
        assert.include(seen[1]?.instructions ?? "", "you cannot delegate further");
        seen.length = 0;
        // By default a tree goes two deep.
        yield* (yield* nest.dispatch("plain", { message: "go" })).await;
        assert.deepStrictEqual(
          seen.map(({ levels }) => levels),
          [2, 1, 0],
        );
      }).pipe(
        Effect.provide(
          nestLayer(harness, { presets: [plain, leading("shallow", "plain", { maxDepth: 1 })] }),
        ),
      );
    }),
  );
});

describe("the toolkit's options", () => {
  const crew = Job.make({ name: "crew", run: () => Effect.succeed("done") });

  it.effect("are checked when Nest starts", () =>
    Effect.gen(function* () {
      const refusal = (toolkits: Preset.ToolkitOptions) =>
        Effect.map(
          Effect.exit(
            Layer.build(
              layer({
                presets: [Preset.make({ name: "odd", toolkits })],
                providers: { s: scriptedEffect(() => Effect.succeed("never")).harness },
              }),
            ).pipe(Effect.scoped),
          ),
          (exit) => (Exit.isFailure(exit) ? String(exit.cause) : ""),
        );
      assert.match(
        yield* refusal({ delegation: { preset: "nobody" } }),
        /nobody, which is not a preset/,
      );
      assert.match(
        yield* refusal({ delegation: { models: ["s/big"] } }),
        /its options are \{ models\?/,
      );
      assert.match(yield* refusal({ delegation: { data: { by: "me" } } }), /`data` is a function/);
      assert.match(yield* refusal({ delegation: { maxDepth: -1 } }), /its options are/);
      assert.match(yield* refusal({ browser: {} }), /toolkit browser/);
      assert.strictEqual(
        yield* refusal({ delegation: { models: "inherit", worktrees: false } }),
        "",
      );
    }),
  );

  it.live("a job named as the children's preset takes no task", () =>
    inTurn(
      (turn) => turn.callTool("delegate", { task: "a" }),
      (_run, outcome) =>
        Effect.sync(() =>
          assert.strictEqual(outcome.text, "Refused: crew is a job, which takes no task."),
        ),
      { preset: "boss", nest: { presets: [leading("boss", "crew")], jobs: [crew] } },
    ),
  );
});

describe("a client limited to a project", () => {
  const asker = Preset.make({ name: "asker", instructions: "Ask.", permissions: "ask" });
  const harness = scriptedEffect((turn) =>
    Effect.map(turn.ask({ kind: "edit", title: "Edit it" }), (decision) =>
      decision === undefined ? "released" : decision.outcome,
    ),
  );
  const asking = layer({
    presets: [asker],
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
  });

  it.live("answers only its own project's requests", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(asker, { message: "go", project: "mine" });
      const [request] = yield* untilOnFeed(run.requests.pending, (pending) => pending.length === 1);
      const id = request?.id ?? "";
      const answer = { request: id, outcome: "allow_once" };
      const elsewhere = nest.tools({ actor: { kind: "user", id: "me" }, project: "theirs" });
      const refused = yield* elsewhere.call("answer_request", answer);
      assert.isTrue(refused.isError);
      assert.strictEqual(refused.text, `No request ${id} is waiting for an answer.`);
      const own = nest.tools({ actor: { kind: "user", id: "me" }, project: "mine" });
      assert.isFalse((yield* own.call("answer_request", answer)).isError);
      assert.strictEqual((yield* run.await).output, "allow_once");
    }).pipe(Effect.provide(asking)),
  );

  it.live("reaches no thread, run or schedule of another project, by any tool", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(asker, { message: "go", project: "mine" });
      yield* untilOnFeed(run.requests.pending, (pending) => pending.length === 1);
      const thread = run.thread;
      const elsewhere = nest.tools({ actor: { kind: "user", id: "me" }, project: "theirs" });
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["schedule_run", { message: "later", thread, at: later }],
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
    }).pipe(Effect.provide(asking)),
  );

  it.live("may not raise an agent's access when its server does not allow it", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const strict = nest.tools({ actor: { kind: "user", id: "me" }, raiseAccess: false });
      const raised = yield* strict.call("start_thread", {
        preset: "asker",
        message: "go",
        permissions: "auto",
      });
      assert.isTrue(raised.isError);
      assert.match(raised.text, /permissions auto would answer what asker asks/);
      const higher = yield* strict.call("start_thread", {
        preset: "asker",
        message: "go",
        access: { level: "full" },
      });
      assert.isTrue(higher.isError);
      assert.match(higher.text, /above that of asker/);
      const scheduled = yield* strict.call("schedule_run", {
        preset: "asker",
        message: "go",
        access: "full",
        at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      assert.isTrue(scheduled.isError);
      const lower = yield* strict.call("start_thread", {
        preset: "asker",
        message: "go",
        access: { level: "none", network: false },
      });
      assert.isFalse(lower.isError, lower.text);
    }).pipe(Effect.provide(asking)),
  );

  it.live("may not steer a run that was given more than its agent's own", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const raised = yield* nest.dispatch("asker", { message: "go", access: "full" });
      const input = { run: raised.id, message: "more" };
      const by = { kind: "user", id: "me" } as const;
      const refused = yield* nest.tools({ actor: by, raiseAccess: false }).call("steer_run", input);
      assert.isTrue(refused.isError);
      assert.match(refused.text, /was dispatched with more: .*above that of asker/);
      assert.deepStrictEqual(yield* nest.steers.list({ run: raised.id }), []);
      assert.isFalse((yield* nest.tools({ actor: by }).call("steer_run", input)).isError);
      yield* raised.cancel();
    }).pipe(Effect.provide(asking)),
  );
});
