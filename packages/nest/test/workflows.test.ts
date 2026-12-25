// A workflow an agent launches (Claude Code's `Workflow` tool): the turn goes on until it ends and
// its agent has answered it, with what its agents do told as they do it.
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Preset from "@nest/core/Preset";
import type { WorkflowUpdated } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import { memory } from "@nest/core/storage/memory";
import type * as Timeline from "@nest/core/Timeline";
import { claude } from "@nest/provider-acp";
import { withWorkflows } from "@nest/provider-acp/Claude";
import * as Workflows from "@nest/provider-acp/Workflows";
import { layer, scriptedEffect } from "../src/testing.ts";
import { FAKE_ACP } from "./helpers.ts";

const builder = Preset.make({ name: "builder", instructions: "Build." });

const nestWith = (options: Partial<Nest.Options> = {}) =>
  layer({
    presets: [builder],
    providers: {
      claude: claude({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
    },
    model: { provider: "claude", model: "default" },
    storage: memory(),
    ...options,
  });

/** The workflow in a thread's last run, once `ready`. */
const workflowOf = (
  thread: string,
  ready: (workflow: Timeline.TimelineWorkflow) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    return yield* nest.threads.timeline(thread).pipe(
      Effect.map((timeline) =>
        timeline.runs
          .at(-1)
          ?.items.flatMap((item) => (item.kind === "workflow" ? [item.workflow] : []))
          .find(ready),
      ),
      Effect.filterOrFail(
        (found) => found !== undefined,
        () => "not yet" as const,
      ),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(10)), times: 300 }),
      Effect.orDie,
    );
  });

describe("a workflow", () => {
  it.live("is part of its run, which answers once it has ended, past every idle time", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(builder, { message: "workflow 400" });
      const working = yield* workflowOf(run.thread, ({ agents }) => agents.length === 2);
      assert.strictEqual(working.state, "running");
      const result = yield* run.await;
      assert.strictEqual(result.text, "The sum is 5.");
      assert.strictEqual(result.usage?.cost?.amount, 0.5);
      const { startedAt, completedAt, ...workflow } = yield* workflowOf(run.thread);
      assert.isDefined(completedAt);
      assert.isDefined(startedAt);
      assert.deepInclude(workflow, {
        title: "probe",
        description: "Two small phases",
        phases: [
          { index: 1, title: "Count" },
          { index: 2, title: "Sum" },
        ],
        state: "completed",
        tokens: 30,
        toolCalls: 2,
      });
      assert.deepStrictEqual(
        workflow.agents.map(({ label, phase, state, result: said }) => [label, phase, state, said]),
        [
          ["two", 1, "completed", "1"],
          ["three", 1, "completed", "2"],
          ["sum", 2, "completed", undefined],
        ],
      );
      // The session is the same one, and nothing else came of it.
      yield* Effect.sleep("50 millis");
      assert.lengthOf(yield* nest.runs.list({ thread: run.thread }), 1);
    }).pipe(
      Effect.provide(
        nestWith({
          sessionIdleTimeout: "100 millis",
          idleTimeout: "200 millis",
          turnTimeout: "300 millis",
        }),
      ),
    ),
  );

  it.live("does not outlast a limit its dispatch gave", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(builder, {
        message: "workflow 5000",
        turnTimeout: "200 millis",
      });
      const error = yield* Effect.flip(run.await);
      assert.match(String(error), /200ms|timeout/i);
      const { state, agents } = yield* workflowOf(run.thread);
      assert.strictEqual(state, "cancelled");
      assert.isTrue(agents.every((agent) => agent.state !== "running" && agent.state !== "queued"));
    }).pipe(Effect.provide(nestWith())),
  );

  it.live("stops with its run, whose session goes on", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(builder, { message: "workflow 5000" });
      yield* workflowOf(run.thread, ({ agents }) => agents.length === 2);
      const session = Option.getOrThrow(yield* nest.runs.read(run.id)).session;
      yield* run.cancel();
      yield* Effect.flip(run.await);
      assert.strictEqual((yield* workflowOf(run.thread)).state, "cancelled");
      const next = yield* nest.dispatch(builder, { message: "hi", thread: run.thread });
      yield* next.await;
      assert.strictEqual(Option.getOrThrow(yield* nest.runs.read(next.id)).session, session);
      const timeline = yield* nest.threads.timeline(run.thread);
      assert.isFalse(timeline.runs.at(-1)?.items.some(({ kind }) => kind === "workflow"));
    }).pipe(Effect.provide(nestWith())),
  );

  it.live("leaves its agent free for a steer, which is part of the turn", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(builder, { message: "workflow 600" });
      yield* workflowOf(run.thread, ({ agents }) => agents.length === 2);
      yield* Effect.sleep("50 millis");
      yield* run.steer("hello");
      assert.strictEqual((yield* run.await).text, "The sum is 5.");
      const items = (yield* nest.threads.timeline(run.thread)).runs.at(-1)?.items ?? [];
      assert.isTrue(
        items.some((item) => item.kind === "message" && item.message.text.includes("hello")),
      );
      assert.lengthOf(yield* nest.runs.list({ thread: run.thread }), 1);
    }).pipe(Effect.provide(nestWith())),
  );

  it.live("is cancelled in the log when its harness ends the turn without it", () => {
    const harness = scriptedEffect((turn) =>
      Effect.sync(() => {
        turn.emit({
          type: "workflow.updated",
          workflow: "w",
          title: "audit",
          agents: [{ index: 1, label: "one", state: "running" }],
          state: "running",
        });
        return "done";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(builder, { message: "go" });
      yield* run.await;
      const events = (yield* nest.export({ run: run.id })).map(({ event }) => event);
      const last = events.findLastIndex(({ type }) => type === "workflow.updated");
      assert.deepInclude(events[last], { workflow: "w", state: "cancelled" });
      assert.strictEqual(events[last + 1]?.type, "turn.completed");
      assert.strictEqual((yield* workflowOf(run.thread)).agents[0]?.state, "cancelled");
    }).pipe(Effect.provide(nestWith({ providers: { claude: harness.harness } })));
  });
});

describe("what the SDK says of workflows", () => {
  const started = {
    subtype: "task_started",
    task_id: "w",
    task_type: "local_workflow",
    workflow_name: "audit",
  };
  const agent = (index: number, state: string, more: Record<string, unknown> = {}) => ({
    type: "workflow_agent",
    index,
    label: `a${index}`,
    state,
    ...more,
  });
  const progress = (...workflow_progress: ReadonlyArray<object>) => ({
    subtype: "task_progress",
    task_id: "w",
    workflow_progress,
  });
  const indexes = (events: ReadonlyArray<WorkflowUpdated>) =>
    events.map(({ agents = [] }) => agents.map(({ index }) => index));

  it("tells only the agents that changed, and numbers alone now and then", () => {
    const workflows = Workflows.make();
    workflows.read(started);
    workflows.read(progress(agent(1, "start", { startedAt: 1 }), agent(2, "start")));
    const [first] = workflows.news(10_000);
    assert.deepStrictEqual(
      first?.agents?.map(({ state }) => state),
      ["running", "queued"],
    );
    workflows.read(progress(agent(1, "progress", { startedAt: 1, tokens: 5 }), agent(2, "start")));
    assert.deepStrictEqual(workflows.news(10_100), []);
    // What waited comes with the next that matters.
    workflows.read(progress(agent(1, "progress", { startedAt: 1, tokens: 6 }), agent(2, "done")));
    assert.deepStrictEqual(indexes(workflows.news(10_200)), [[1, 2]]);
    workflows.read(progress(agent(1, "progress", { startedAt: 1, tokens: 7 }), agent(2, "done")));
    assert.deepStrictEqual(indexes(workflows.news(13_000)), [[1]]);
    assert.deepStrictEqual(workflows.running(), ["workflow audit"]);
  });

  it("ends one whose end was not told, and answers none that was stopped", () => {
    const workflows = Workflows.make();
    workflows.read(started);
    assert.deepStrictEqual(workflows.read({ subtype: "background_tasks_changed", tasks: [] }), []);
    assert.deepStrictEqual(
      workflows.news(0).map(({ state }) => state),
      ["cancelled"],
    );
    workflows.read({ ...started, run_id: "r2" });
    const end = { subtype: "task_notification", task_id: "w", status: "failed", summary: "Broke" };
    assert.deepStrictEqual(workflows.read(end), [{ run: "r2" }]);
    assert.deepInclude(workflows.news(0)[0], { state: "failed", error: "Broke" });
    workflows.read(started);
    assert.deepStrictEqual(workflows.read({ ...end, status: "stopped" }), []);
  });

  it("is asked for only where an agent may launch one", () => {
    const access = (level: "full" | "read") =>
      ({ level, shell: true, network: true, permissions: "auto" }) as const;
    const asks = Schema.is(
      Schema.Struct({ claudeCode: Schema.Struct({ emitRawSDKMessages: Schema.Any }) }),
    );
    const meta = { claudeCode: { options: { a: 1 } } };
    const given = withWorkflows({ access: access("full"), subagents: undefined }, meta);
    assert.isTrue(asks(given));
    assert.deepNestedInclude(given, { "claudeCode.options": { a: 1 } });
    assert.isFalse(asks(withWorkflows({ access: access("full"), subagents: false }, meta)));
    assert.isFalse(asks(withWorkflows({ access: access("read"), subagents: undefined }, meta)));
  });
});
