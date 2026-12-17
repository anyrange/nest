// The subagents of a harness's own, as a run records them: over both stores, what a finished run
// reads back, and that none looks as if it ran on however its turn or run ended.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as Agent from "@nest/core/Agent";
import type * as Events from "@nest/core/Events";
import { HarnessError } from "@nest/core/Harness";
import type { SubagentUpdated } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import * as Storage from "@nest/core/Storage";
import * as Store from "@nest/core/Store";
import { memory } from "@nest/core/storage/memory";
import * as Tool from "@nest/core/Tool";
import * as Schema from "effect/Schema";
import { createNest, defineAgent } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scripted, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedTurn } from "../src/testing.ts";

const readDiff = Tool.make("read_diff", {
  description: "The diff",
  input: Schema.Struct({}),
  run: () => Effect.succeed("diff"),
});
const reviewer = Agent.make({
  name: "reviewer",
  subagents: true,
  tools: [readDiff],
  result: Schema.Struct({ findings: Schema.Int }),
});

const subagent = (
  turn: ScriptedTurn,
  agent: string,
  fields: Omit<typeof SubagentUpdated.Type, "type" | "agent">,
) => {
  turn.emit({ type: "subagent.updated", agent, ...fields });
};
const launch = (turn: ScriptedTurn, agent: string) => {
  subagent(turn, agent, { title: `Verify ${agent}`, state: "running" });
  subagent(turn, agent, { launch: `call-${agent}`, prompt: `Refute ${agent}.` });
};
const read = (turn: ScriptedTurn, agent: string) => {
  const tool = { item: `${agent}/read`, agent, title: "Read store.py", kind: "read" };
  turn.emit({ type: "tool.started", ...tool, input: { path: "store.py" } });
  turn.emit({ type: "tool.completed", ...tool, status: "completed", output: "code" });
};
const say = (turn: ScriptedTurn, agent: string, text: string) => {
  const message = { item: `${agent}/m`, agent };
  turn.emit({ type: "message.started", ...message });
  turn.emit({ type: "message.delta", ...message, text });
  turn.emit({ type: "message.completed", ...message, text });
};

const stopped = { state: "idle", stopReason: "cancelled" };

/** Each storage, as one that a second Nest can open after the first closed. */
const storages: ReadonlyArray<
  readonly [string, Effect.Effect<Storage.Storage, never, Scope.Scope>]
> = [
  [
    "memory",
    Effect.gen(function* () {
      const backend = Storage.backendOf(memory());
      assert.isDefined(backend);
      const context = yield* Effect.orDie(Layer.build(backend));
      return Storage.make(
        "memory",
        true,
        Layer.succeed(Store.Store, Context.get(context, Store.Store)),
      );
    }),
  ],
  [
    "sqlite",
    Effect.sync(() => sqlite(join(mkdtempSync(join(tmpdir(), "nest-subagents-")), "nest.db"))),
  ],
];

const open = (storage: Storage.Storage, script: Script) =>
  Effect.map(
    Layer.build(
      layer({
        agents: [reviewer],
        harnesses: { a: scriptedEffect(script).harness },
        models: ["a/one"],
        storage,
      }),
    ),
    (context) => Context.get(context, Nest.Nest),
  );

/** What a run says of a subagent, oldest first, without its type and ID. */
const toldOf = (events: ReadonlyArray<Events.Stored>, agent: string) =>
  events.flatMap(({ event }): Array<unknown> => {
    const { type, agent: of, ...fields } = event;
    return of !== agent
      ? []
      : type === "subagent.updated"
        ? [fields]
        : [`${type} ${String(event["title"] ?? event["text"])}`];
  });

const typesOf = (events: ReadonlyArray<Events.Stored>) => events.map(({ event }) => event.type);

for (const [name, makeStorage] of storages) {
  describe(`subagents (${name})`, () => {
    it.live("a finished run reads back each one's work, by another Nest", () =>
      Effect.gen(function* () {
        const storage = yield* makeStorage;
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const nest = yield* open(storage, (turn) =>
              Effect.gen(function* () {
                // Two at once: their events come in turns.
                launch(turn, "s1");
                launch(turn, "s2");
                read(turn, "s1");
                read(turn, "s2");
                say(turn, "s2", "It is wrong.");
                subagent(turn, "s2", { state: "idle", stopReason: "error", error: "boom" });
                say(turn, "s1", "It holds.");
                subagent(turn, "s1", { state: "idle", stopReason: "end_turn" });
                yield* turn.callTool("submit_result", { findings: 1 });
                return "One finding.";
              }),
            );
            const run = yield* nest.dispatch("reviewer", { message: "review" });
            const done = yield* run.await;
            assert.deepStrictEqual(done.output, { findings: 1 });
            assert.strictEqual(done.text, "One finding.");
            return run.id;
          }),
        );
        const nest = yield* open(storage, () => Effect.succeed("unused"));
        const events = yield* nest.export({ run: id });
        const work = (agent: string, text: string) => [
          { title: `Verify ${agent}`, state: "running" },
          { launch: `call-${agent}`, prompt: `Refute ${agent}.` },
          "tool.started Read store.py",
          "tool.completed Read store.py",
          `message.completed ${text}`,
        ];
        assert.deepStrictEqual(toldOf(events, "s1"), [
          ...work("s1", "It holds."),
          { state: "idle", stopReason: "end_turn" },
        ]);
        assert.deepStrictEqual(toldOf(events, "s2"), [
          ...work("s2", "It is wrong."),
          { state: "idle", stopReason: "error", error: "boom" },
        ]);
      }).pipe(Effect.scoped),
    );

    it.live("one still running when its turn ends is ended with it, once", () =>
      Effect.gen(function* () {
        const nest = yield* open(yield* makeStorage, (turn) =>
          Effect.gen(function* () {
            launch(turn, "s1");
            launch(turn, "s2");
            subagent(turn, "s2", { state: "idle", stopReason: "cancelled" });
            // Said after it stopped, and without a state: it did not start again.
            subagent(turn, "s2", { title: "Verify s2 again" });
            yield* turn.callTool("submit_result", { findings: 0 });
            return "Done.";
          }),
        );
        const run = yield* nest.dispatch("reviewer", { message: "review" });
        yield* run.await;
        const events = yield* nest.export({ run: run.id });
        assert.deepStrictEqual(toldOf(events, "s1").slice(2), [stopped]);
        assert.deepStrictEqual(toldOf(events, "s2").slice(2), [
          stopped,
          { title: "Verify s2 again" },
        ]);
        const types = typesOf(events);
        assert.strictEqual(types[types.indexOf("turn.completed") - 1], "subagent.updated");
      }).pipe(Effect.scoped),
    );

    it.live("one still running when the run is cancelled, or its model fails, is ended", () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const nest = yield* open(yield* makeStorage, (turn) =>
          Effect.gen(function* () {
            launch(turn, "s1");
            if (turn.prompt.endsWith("fail")) {
              return yield* new HarnessError({ kind: "provider", harness: "a", reason: "failed" });
            }
            yield* Deferred.succeed(ready, undefined);
            return yield* Effect.never;
          }),
        );
        const failing = yield* nest.dispatch("reviewer", { message: "fail" });
        assert.isTrue((yield* Effect.exit(failing.await))._tag === "Failure");
        const failed = yield* nest.export({ run: failing.id });
        assert.deepStrictEqual(toldOf(failed, "s1").slice(2), [stopped]);
        assert.include(typesOf(failed), "attempt.failed");

        const run = yield* nest.dispatch("reviewer", { message: "hang" });
        yield* Deferred.await(ready);
        yield* run.cancel();
        yield* Effect.exit(run.await);
        const events = yield* nest.export({ run: run.id });
        assert.deepStrictEqual(toldOf(events, "s1").slice(2), [stopped]);
        assert.deepStrictEqual(typesOf(events).slice(-2), ["subagent.updated", "run.cancelled"]);
      }).pipe(Effect.scoped),
    );

    it.live("one whose worker stopped is ended before the run goes on", () =>
      Effect.gen(function* () {
        const storage = yield* makeStorage;
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const nest = yield* open(storage, (turn) => {
              launch(turn, "s1");
              return Effect.andThen(Deferred.succeed(ready, undefined), Effect.never);
            });
            const run = yield* nest.dispatch("reviewer", { message: "review" });
            yield* Deferred.await(ready);
            return run.id;
          }),
        );
        const nest = yield* open(storage, (turn) =>
          Effect.as(turn.callTool("submit_result", { findings: 2 }), "Done."),
        );
        const run = yield* Effect.flatMap(nest.run(id), Effect.fromOption);
        yield* run.await;
        const events = yield* nest.export({ run: id });
        assert.deepStrictEqual(toldOf(events, "s1").slice(2), [stopped]);
        const types = typesOf(events);
        assert.strictEqual(types[types.indexOf("run.resumed") - 1], "subagent.updated");
      }).pipe(Effect.scoped),
    );
  });
}

describe("an agent's subagents", () => {
  it.live("are off unless asked for, and have the agent's own tools only", () =>
    Effect.gen(function* () {
      const a = scriptedEffect((turn) =>
        Effect.as(turn.callTool("submit_result", { findings: 0 }), "Done."),
      );
      const spec = { tools: [readDiff], result: Schema.Struct({ findings: Schema.Int }) };
      const context = yield* Layer.build(
        layer({
          agents: [
            Agent.make({ name: "unsaid", ...spec }),
            Agent.make({ name: "never", subagents: false, ...spec }),
            Agent.make({
              name: "given",
              subagents: true,
              toolkits: { orchestration: { agents: ["unsaid"] } },
              ...spec,
            }),
          ],
          harnesses: { a: a.harness },
          models: ["a/one"],
        }),
      );
      const nest = Context.get(context, Nest.Nest);
      for (const agent of ["unsaid", "never", "given"]) {
        yield* Effect.flatMap(nest.dispatch(agent, { message: "go" }), (run) => run.await);
      }
      assert.deepStrictEqual(
        a.opened.map(({ subagents }) => subagents),
        // Not `submit_result`, `report_problem` or a toolkit's.
        [undefined, false, { tools: ["read_diff"] }],
      );
    }).pipe(Effect.scoped),
  );

  it("a harness without them runs the agent, and the run says so", async () => {
    const harness = scripted(async () => "Done.", { subagents: false });
    const nest = await createNest({
      agents: [defineAgent({ name: "lead", subagents: true })],
      harnesses: { a: harness.harness },
      models: ["a/one"],
    });
    try {
      const run = await nest.dispatch("lead", { message: "go" });
      assert.strictEqual((await run.wait()).status, "succeeded");
      const notices = (await nest.runs.events(run.id)).flatMap(({ event }) =>
        event.type === "session.updated" ? [event["notice"]] : [],
      );
      assert.deepStrictEqual(notices, [
        "a/one has no subagents Nest can allow: the agent runs without them.",
      ]);
      assert.isFalse((await nest.catalog())[0]?.capabilities.subagents);
    } finally {
      await nest.close();
    }
  });
});
