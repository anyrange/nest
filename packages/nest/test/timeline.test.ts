// A thread's timeline: folded whole from its runs and events, a page at a time, and kept current
// one event of the feed after another. The runs are the store's own projections of the events.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Events from "@nest/core/Events";
import type * as Models from "@nest/core/Models";
import * as Store from "@nest/core/Store";
import { memory } from "@nest/core/storage/memory";
import * as Timeline from "@nest/core/Timeline";
import { applyEvent, buildTimeline } from "../src/schemas.ts";

// --- a thread, written by hand -----------------------------------------------------------------

const THREAD = "thr_1";

const time = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();

/** Writes a thread's events as a feed gives them, numbering each. */
const feed = () => {
  let gseq = 0;
  const events: Array<Events.FeedEvent> = [];
  const stored = (stream: Events.StreamRef, event: Events.Fields) => {
    gseq += 1;
    const next: Events.Stored = {
      gseq,
      stream,
      seq: gseq,
      at: time(gseq),
      project: "p",
      thread: THREAD,
      ...(stream.kind === "run" ? { run: stream.id } : {}),
      event,
    };
    events.push(next);
    return next;
  };
  return {
    events,
    thread: (event: Events.Fields) => stored(Events.threadStream(THREAD), event),
    run: (run: string, event: Events.Fields) => stored(Events.runStream(run), event),
    live: (run: string, event: Events.Fields) => {
      const next: Events.Live = {
        live: true,
        at: time(gseq + 0.5),
        project: "p",
        thread: THREAD,
        run,
        after: gseq,
        event,
      };
      events.push(next);
      return next;
    },
  };
};
type Feed = ReturnType<typeof feed>;

const opus: Models.ModelSelection = { provider: "claude", model: "opus" };
const gpt: Models.ModelSelection = { provider: "codex", model: "gpt" };

const started = (run: string, text: string, extra: Partial<typeof Events.RunStarted.Type> = {}) =>
  Events.encode({
    type: "run.started",
    run,
    thread: THREAD,
    project: "p",
    preset: "coder",
    origin: { kind: "caller" },
    input: { kind: "message", text },
    models: [opus],
    permissions: "ask",
    ...extra,
  });

const attempt = (model = opus) =>
  Events.encode({
    type: "attempt.started",
    model,
    session: "s1",
    resumed: false,
    preamble: "none",
  });

const succeeded = (text: string, usage?: Events.UsageTotals) =>
  Events.encode({
    type: "run.succeeded",
    text,
    model: opus,
    ...(usage === undefined ? {} : { usage }),
  });

const turnStarted = (turn: string) => ({
  type: "turn.started",
  turn,
  session: "s1",
  index: 0,
  input: { kind: "message", text: "go" },
});

const thread = (extra: Partial<Store.Thread> = {}): Store.Thread => ({
  id: THREAD,
  project: "p",
  title: "Fix the bug",
  origin: { kind: "caller" },
  archived: false,
  status: "idle",
  runs: 0,
  createdAt: time(0),
  updatedAt: time(0),
  ...extra,
});

/** A run's row, as `run.started` leaves it. */
const row = (id: string, gseq: number, extra: Partial<Store.Run> = {}): Store.Run => ({
  id,
  gseq,
  thread: THREAD,
  project: "p",
  preset: "coder",
  state: "queued",
  origin: { kind: "caller" },
  rootRun: id,
  depth: 0,
  input: { kind: "message", text: `ask ${id}` },
  models: [opus],
  permissions: "ask",
  attempts: 0,
  problems: [],
  openRequests: 0,
  createdAt: time(gseq),
  updatedAt: time(gseq),
  ...extra,
});

/** A run in progress, with its events, and the timeline so far. */
const running = () => {
  const log = feed();
  log.run("run_1", started("run_1", "go"));
  log.run("run_1", attempt());
  return {
    log,
    build: (extra: Partial<Timeline.BuildInput> = {}) =>
      Timeline.buildTimeline({
        thread: thread({ status: "running" }),
        runs: [row("run_1", 1, { state: "running" })],
        events: log.events,
        ...extra,
      }),
  };
};

const only = (timeline: Timeline.ThreadTimeline): Timeline.TimelineRun => {
  assert.strictEqual(timeline.runs.length, 1);
  const [run] = timeline.runs;
  assert.isDefined(run);
  return run;
};

const kinds = (items: ReadonlyArray<Timeline.TimelineItem>) => items.map(({ kind }) => kind);

/** The one item of a kind, by what it holds. */
const pick = <K extends Timeline.TimelineItem["kind"]>(
  items: ReadonlyArray<Timeline.TimelineItem>,
  kind: K,
): Extract<Timeline.TimelineItem, { readonly kind: K }> => {
  const found = items.filter(
    (item): item is Extract<Timeline.TimelineItem, { readonly kind: K }> => item.kind === kind,
  );
  assert.strictEqual(found.length, 1, `one ${kind} among ${kinds(items).join(", ")}`);
  const [item] = found;
  assert.isDefined(item);
  return item;
};

/** A thread with no runs, for `applyEvent` to fold a whole feed into. */
const empty = () => Timeline.buildTimeline({ thread: thread(), runs: [], events: [] });

const applied = (events: ReadonlyArray<Events.FeedEvent>, from = empty()) =>
  events.reduce((timeline, event) => Timeline.applyEvent(timeline, event), from);

/** One of everything a run may have, live pieces among them. */
const everything = (log: Feed) => {
  log.run("run_1", started("run_1", "first"));
  log.run("run_1", attempt());
  log.run("run_1", turnStarted("t1"));
  log.run("run_1", { type: "session.updated", model: "opus", effort: "high", mode: "plan" });
  log.live("run_1", { type: "reasoning.started", item: "t1/r1" });
  log.live("run_1", { type: "reasoning.delta", item: "t1/r1", text: "Hm" });
  log.run("run_1", { type: "reasoning.completed", item: "t1/r1", text: "Hmm." });
  log.live("run_1", { type: "message.started", item: "t1/m2" });
  log.live("run_1", { type: "message.delta", item: "t1/m2", text: "Look" });
  log.run("run_1", { type: "message.completed", item: "t1/m2", text: "Looking." });
  log.run("run_1", { type: "tool.started", item: "c1", title: "ls", kind: "execute" });
  log.live("run_1", { type: "tool.output.delta", item: "c1", text: "a.ts" });
  log.run("run_1", {
    type: "tool.completed",
    item: "c1",
    title: "ls",
    kind: "execute",
    status: "completed",
    output: "a.ts\nb.ts",
  });
  log.run("run_1", { type: "plan.updated", steps: [{ text: "Fix", status: "pending" }] });
  log.run("run_1", { type: "usage", inputTokens: 10, contextUsed: 900, contextSize: 1000 });
  log.run("run_1", { type: "turn.completed", turn: "t1", reply: { text: "Done." } });
  log.run("run_1", succeeded("Done.", { inputTokens: 10, contextUsed: 900, contextSize: 1000 }));
  log.run("run_2", started("run_2", "second", { previousRun: "run_1" }));
  log.run("run_2", attempt());
  log.run("run_2", Events.encode({ type: "run.failed", error: { _tag: "NoModel" } }));
};

// --- tests -------------------------------------------------------------------------------------

describe("buildTimeline", () => {
  it("folds every run of a thread, with how each ended", () => {
    const log = feed();
    everything(log);
    const timeline = Timeline.buildTimeline({
      thread: thread({ status: "failed" }),
      runs: [
        // In any order: the page is in dispatch order.
        row("run_2", 13, { state: "failed", error: { _tag: "NoModel" }, endedAt: time(15) }),
        row("run_1", 1, {
          state: "succeeded",
          input: {
            kind: "message",
            text: "first",
            attachments: [{ path: "/a.png", mediaType: "image/png" }],
          },
          worktree: { worktree: "w", commits: [], uncommitted: true },
        }),
      ],
      events: log.events,
    });

    assert.deepInclude(timeline, {
      thread: THREAD,
      title: "Fix the bug",
      status: "failed",
      totalRuns: 2,
      hasMore: false,
      hasNewer: false,
      contextUsed: 900,
      contextSize: 1000,
    });
    assert.notProperty(timeline, "nextCursor");
    const [first, second] = timeline.runs;
    assert.isDefined(first);
    const { items, ...said } = first;
    assert.deepStrictEqual(said, {
      run: "run_1",
      state: "succeeded",
      preset: "coder",
      origin: { kind: "caller" },
      model: opus,
      effort: "high",
      mode: "plan",
      prompt: "first",
      attachments: [{ path: "/a.png", mediaType: "image/png" }],
      text: "Done.",
      usage: { inputTokens: 10, contextUsed: 900, contextSize: 1000 },
      worktree: { worktree: "w", commits: [], uncommitted: true },
      createdAt: time(1),
      completedAt: time(12),
    });
    assert.deepStrictEqual(kinds(items), ["reasoning", "message", "tool", "plan"]);
    assert.deepInclude(second, {
      run: "run_2",
      state: "failed",
      error: { _tag: "NoModel" },
      items: [],
    });
    // It is what its own schema says, and JSON.
    const json = JSON.stringify(Schema.encodeUnknownSync(Timeline.ThreadTimeline)(timeline));
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(Timeline.ThreadTimeline)(JSON.parse(json)),
      timeline,
    );
  });

  it("names the model a run last tried, when none answered", () => {
    const log = feed();
    log.run(
      "run_1",
      started("run_1", "go", {
        models: [opus, gpt],
      }),
    );
    const failed = (model: Models.ModelSelection) => ({
      type: "attempt.failed",
      model,
      error: { kind: "provider", reason: "failed", message: "It exited (code 127)." },
    });
    log.run("run_1", failed(opus));
    log.run("run_1", failed(gpt));
    log.run(
      "run_1",
      Events.encode({
        type: "run.failed",
        error: { _tag: "ModelsExhausted", attempts: [], message: "No model could answer." },
      }),
    );
    // Through the browser's entry, as a client folds it.
    const timeline = log.events.reduce(
      (folded, event) => applyEvent(folded, event),
      buildTimeline({ thread: thread(), runs: [], events: [] }),
    );
    assert.deepInclude(only(timeline), {
      state: "failed",
      model: gpt,
    });
    // Its row has the last that started.
    const built = Timeline.buildTimeline({
      thread: thread({ status: "failed" }),
      runs: [row("run_1", 1, { state: "failed", model: opus })],
      events: log.events,
    });
    assert.deepStrictEqual(only(built).model, gpt);
  });

  it("gives the same timeline whatever order the events come in, and however often", () => {
    const log = feed();
    everything(log);
    const input = {
      thread: thread({ status: "failed" }),
      runs: [row("run_1", 1, { state: "succeeded" }), row("run_2", 13, { state: "failed" })],
    };
    const inOrder = Timeline.buildTimeline({ ...input, events: log.events });
    const stored = log.events.filter((event) => !Events.isLive(event));
    const shuffled = [...stored.toReversed(), ...log.events.filter(Events.isLive), ...stored];
    assert.deepStrictEqual(Timeline.buildTimeline({ ...input, events: shuffled }), inOrder);
  });

  it("takes a run's end and state from its row where its events do not have them", () => {
    const { log, build } = running();
    log.run("run_1", { type: "tool.started", item: "c1", title: "ls", kind: "execute" });
    const ended = only(
      build({
        runs: [
          row("run_1", 1, {
            state: "succeeded",
            text: "ok",
            usage: { inputTokens: 3 },
            endedAt: time(9),
          }),
        ],
      }),
    );
    assert.deepInclude(ended, { state: "succeeded", text: "ok", completedAt: time(9) });
    assert.deepStrictEqual(ended.usage, { inputTokens: 3 });
    assert.strictEqual(pick(ended.items, "tool").tool.status, "failed");

    const untold = build({
      events: [],
      thread: thread({ status: "waiting_approval" }),
      runs: [
        row("run_1", 1, {
          state: "paused",
          model: { provider: "m", model: "1" },
          settings: { effort: "low" },
        }),
      ],
    });
    assert.deepInclude(only(untold), {
      state: "paused",
      model: { provider: "m", model: "1" },
      effort: "low",
    });
    assert.strictEqual(untold.status, "waiting_approval");
  });

  it("goes by the events where they go on past the rows", () => {
    const { log, build } = running();
    log.run("run_1", succeeded("Done."));
    log.run("run_2", started("run_2", "more", { previousRun: "run_1", mode: "plan" }));
    const timeline = build();
    assert.deepStrictEqual(
      timeline.runs.map(({ run, state }) => [run, state]),
      [
        ["run_1", "succeeded"],
        ["run_2", "queued"],
      ],
    );
    assert.strictEqual(timeline.runs[1]?.mode, "plan");
    assert.strictEqual(timeline.totalRuns, 2);
    assert.strictEqual(timeline.status, "queued");
  });

  it.effect("gives what the store's own projections say", () =>
    Effect.gen(function* () {
      const store = Context.get(yield* Layer.build(Store.layer(memory())), Store.Store);
      const log = feed();
      everything(log);
      yield* store.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.append(Events.threadStream(THREAD), [
            Events.encode({
              type: "thread.created",
              thread: THREAD,
              project: "p",
              title: "From the store",
              origin: { kind: "caller" },
            }),
          ]);
          for (const event of log.events) {
            if (!Events.isLive(event)) {
              yield* tx.append(event.stream, [event.event]);
            }
          }
        }),
      );
      const kept = Option.getOrThrow(yield* store.threads.get(THREAD));
      const runs = yield* store.runs.list({ thread: THREAD });
      const events = [
        ...(yield* store.stream(Events.threadStream(THREAD))),
        ...(yield* Effect.forEach(runs, ({ id }) => store.stream(Events.runStream(id)))).flat(),
      ];
      const timeline = Timeline.buildTimeline({ thread: kept, runs, events });
      assert.strictEqual(timeline.title, "From the store");
      assert.strictEqual(timeline.status, kept.status);
      assert.strictEqual(timeline.totalRuns, kept.runs);
      assert.deepStrictEqual(
        timeline.runs.map(({ run, state, usage }) => [run, state, usage]),
        runs.map(({ id, state, usage }) => [id, state, usage]),
      );
    }).pipe(Effect.scoped),
  );
});

describe("items", () => {
  it("streams a message, which its completed event replaces", () => {
    const { log, build } = running();
    const message = () => pick(only(build()).items, "message").message;
    log.live("run_1", { type: "message.started", item: "m1" });
    assert.deepStrictEqual(message(), { id: "m1", text: "", completed: false, at: time(2.5) });
    log.live("run_1", { type: "message.delta", item: "m1", text: "Hel" });
    log.live("run_1", { type: "message.delta", item: "m1", text: "lo" });
    assert.strictEqual(message().text, "Hello");
    log.run("run_1", { type: "message.completed", item: "m1", text: "Hello!" });
    // One that was still on its way.
    log.live("run_1", { type: "message.delta", item: "m1", text: "!" });
    assert.deepStrictEqual(message(), {
      id: "m1",
      text: "Hello!",
      completed: true,
      at: time(2.5),
    });
  });

  it("keeps a message where it began, before what came while it was said, live or read later", () => {
    const { log, build } = running();
    log.live("run_1", { type: "message.delta", item: "m1", text: "I am" });
    const startedAt = log.events.at(-1)?.at;
    log.run("run_1", {
      type: "turn.steered",
      turn: "t1",
      input: { kind: "steer", text: "Stop" },
    });
    log.run("run_1", { type: "message.completed", item: "m1", text: "I am done.", startedAt });
    log.run("run_1", { type: "message.completed", item: "m2", text: "Stopped." });
    const watched = build();
    assert.deepStrictEqual(kinds(only(watched).items), ["message", "steer", "message"]);
    const stored = log.events.filter((event) => !Events.isLive(event));
    assert.deepStrictEqual(only(build({ events: stored })).items, only(watched).items);
  });

  it("places each piece by its offset: one folded twice once, one that overlaps by its rest", () => {
    const { log, build } = running();
    const delta = (type: string, text: string, offset: number) => ({
      type,
      item: "m1",
      text,
      offset,
    });
    log.live("run_1", { type: "message.started", item: "m1" });
    log.live("run_1", delta("message.delta", "Hel", 0));
    log.live("run_1", delta("message.delta", "lo", 3));
    // A feed that went on from a timeline that had these already.
    log.live("run_1", delta("message.delta", "Hel", 0));
    log.live("run_1", delta("message.delta", "lo", 3));
    log.live("run_1", delta("message.delta", "lo, wor", 3));
    log.live("run_1", delta("message.delta", "ld", 10));
    // Pieces missed: what comes is put after what came.
    log.live("run_1", delta("message.delta", "?", 15));
    log.live("run_1", delta("reasoning.delta", "Why", 0));
    log.live("run_1", delta("reasoning.delta", "Why", 0));
    log.run("run_1", { type: "tool.started", item: "c1", title: "ls", kind: "execute" });
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "a.ts\n", offset: 0 });
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "a.ts\n", offset: 0 });
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "b.ts", offset: 5 });
    const { items } = only(build());
    assert.strictEqual(pick(items, "message").message.text, "Hello, world?");
    assert.strictEqual(pick(items, "reasoning").reasoning.text, "Why");
    assert.strictEqual(pick(items, "tool").tool.outputStream, "a.ts\nb.ts");
    // A piece without an offset is put after what came, as before.
    log.live("run_1", { type: "message.delta", item: "m1", text: "!" });
    assert.strictEqual(pick(only(build()).items, "message").message.text, "Hello, world?!");
  });

  it("joins a message midway, and keeps reasoning of the same id apart", () => {
    const { log, build } = running();
    log.live("run_1", { type: "message.delta", item: "x", text: "way" });
    log.live("run_1", { type: "reasoning.delta", item: "x", text: "why" });
    const { items } = only(build());
    assert.strictEqual(pick(items, "message").message.text, "way");
    assert.strictEqual(pick(items, "reasoning").reasoning.text, "why");
  });

  it("follows a tool call: its updates, locations, diffs, content and output", () => {
    const { log, build } = running();
    const tool = () => pick(only(build()).items, "tool").tool;
    log.run("run_1", {
      type: "tool.started",
      item: "c1",
      title: "Edit",
      kind: "edit",
      tool: "Edit",
      locations: [{ path: "a.ts", line: 3 }],
    });
    log.live("run_1", {
      type: "tool.updated",
      item: "c1",
      title: "Edit a.ts",
      input: { path: "a.ts" },
      diffs: [{ path: "a.ts", oldText: "a", newText: "b" }],
    });
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "1 " });
    log.live("run_1", { type: "tool.output.delta", item: "c1", stream: "stderr", text: "2" });
    const open = {
      id: "c1",
      title: "Edit a.ts",
      kind: "edit",
      tool: "Edit",
      input: { path: "a.ts" },
      locations: [{ path: "a.ts", line: 3 }],
      diffs: [{ path: "a.ts", oldText: "a", newText: "b" }],
      startedAt: time(3),
    };
    assert.deepStrictEqual(tool(), { ...open, status: "running", outputStream: "1 2" });

    const content = [{ type: "image", data: "aGk=", mimeType: "image/png" }] as const;
    log.run("run_1", {
      type: "tool.completed",
      item: "c1",
      title: "Edited a.ts",
      kind: "edit",
      status: "completed",
      output: "1 2 3",
      content,
    });
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "late" });
    log.live("run_1", { type: "tool.updated", item: "c1", title: "late" });
    assert.deepStrictEqual(tool(), {
      ...open,
      title: "Edited a.ts",
      status: "completed",
      output: "1 2 3",
      content,
      completedAt: time(4),
    });
  });

  it("keeps what a tool printed when it ends without an output", () => {
    const { log, build } = running();
    log.live("run_1", { type: "tool.output.delta", item: "c1", text: "boom" });
    log.run("run_1", {
      type: "tool.completed",
      item: "c1",
      title: "make",
      kind: "execute",
      status: "failed",
    });
    assert.deepInclude(pick(only(build()).items, "tool").tool, {
      status: "failed",
      outputStream: "boom",
    });
  });

  it("nests a subagent's work, and that of a subagent it launched", () => {
    const { log, build } = running();
    const said = (agent: string, text: string) =>
      log.run("run_1", { type: "message.completed", item: "m", agent, text });
    log.run("run_1", { type: "tool.started", item: "c1", title: "Agent", kind: "think" });
    log.run("run_1", { type: "subagent.updated", agent: "a", launch: "c1", title: "Outer" });
    log.run("run_1", {
      type: "tool.started",
      item: "c2",
      agent: "a",
      title: "Agent",
      kind: "think",
    });
    log.run("run_1", { type: "subagent.updated", agent: "b", launch: "c2", title: "Inner" });
    said("a", "outer");
    said("b", "inner");
    log.run("run_1", { type: "message.completed", item: "m", text: "mine" });
    log.run("run_1", { type: "plan.updated", markdown: "# B", agent: "b" });
    log.run("run_1", { type: "subagent.updated", agent: "b", state: "idle", stopReason: "error" });

    const { items } = only(build());
    assert.deepStrictEqual(kinds(items), ["tool", "subagent", "message"]);
    const { subagent: outer } = pick(items, "subagent");
    assert.deepInclude(outer, { id: "a", launch: "c1", title: "Outer", state: "running" });
    assert.deepStrictEqual(kinds(outer.items), ["tool", "subagent", "message"]);
    assert.strictEqual(pick(outer.items, "message").message.text, "outer");
    const { subagent: inner } = pick(outer.items, "subagent");
    assert.deepInclude(inner, { title: "Inner", state: "idle", stopReason: "error" });
    assert.deepInclude(pick(inner.items, "message").message, { agent: "b", text: "inner" });
    assert.strictEqual(pick(inner.items, "plan").plan.markdown, "# B");

    log.run("run_1", { type: "subagent.updated", agent: "b", state: "running" });
    const again = pick(pick(only(build()).items, "subagent").subagent.items, "subagent").subagent;
    assert.strictEqual(again.state, "running");
    assert.notProperty(again, "stopReason");

    const without = only(build({ includeSubagentItems: false })).items;
    assert.deepStrictEqual(kinds(without), ["tool", "subagent", "subagent", "message"]);
    assert.isTrue(
      without.every((item) => item.kind !== "subagent" || item.subagent.items.length === 0),
    );
  });

  it("holds a subagent's work until it is told of it", () => {
    const { log, build } = running();
    log.run("run_1", { type: "message.completed", item: "m", agent: "a", text: "early" });
    log.run("run_1", { type: "subagent.updated", agent: "a", prompt: "Try." });
    const { subagent } = pick(only(build()).items, "subagent");
    assert.deepInclude(subagent, { id: "a", prompt: "Try.", state: "running" });
    assert.strictEqual(subagent.items.length, 1);
  });

  it("keeps one plan, where it was first given", () => {
    const { log, build } = running();
    const step = { text: "Read", status: "pending" } as const;
    log.run("run_1", { type: "plan.updated", steps: [step] });
    log.run("run_1", { type: "message.completed", item: "m", text: "ok" });
    log.run("run_1", { type: "plan.updated", steps: [{ ...step, status: "completed" }] });
    const { items } = only(build());
    assert.deepStrictEqual(kinds(items), ["plan", "message"]);
    assert.deepStrictEqual(pick(items, "plan").plan, {
      steps: [{ text: "Read", status: "completed" }],
      updatedAt: time(5),
    });
  });

  it("has compactions, checkpoints, steers, handoffs and problems", () => {
    const { log, build } = running();
    const handoff = {
      model: opus,
      session: "s1",
      scope: "thread",
      from: [{ provider: "pi", model: "x" }],
      runs: ["run_0"],
      omittedRuns: 0,
      omittedTurns: 0,
      shortened: 0,
      bytes: 12,
    } as const;
    const by = { kind: "user", id: "u1" } as const;
    log.thread({ type: "checkpoint.captured", checkpoint: "cp_1", run: "run_1", when: "before" });
    log.run("run_1", { type: "context.handoff", ...handoff });
    log.run("run_1", {
      type: "turn.steered",
      turn: "t1",
      steer: "str_1",
      input: { kind: "steer", text: "Faster", attachments: [{ url: "https://x.test/a" }] },
      by,
    });
    log.run("run_1", { type: "usage", contextUsed: 900, contextSize: 1000 });
    log.run("run_1", { type: "compaction.completed", beforeTokens: 900, afterTokens: 100 });
    log.run("run_1", { type: "problem.reported", problem: "No key", details: "X" });
    log.run("run_1", succeeded("ok"));
    // After the run: on the thread's stream.
    log.thread({
      type: "checkpoint.captured",
      checkpoint: "cp_2",
      run: "run_1",
      turn: 0,
      when: "after",
      commit: "abc",
    });
    const timeline = build();
    assert.deepStrictEqual(only(timeline).items, [
      { kind: "checkpoint", checkpoint: { checkpoint: "cp_1", phase: "before", at: time(3) } },
      { kind: "handoff", handoff: { ...handoff, at: time(4) } },
      {
        kind: "steer",
        steer: {
          steer: "str_1",
          text: "Faster",
          attachments: [{ url: "https://x.test/a" }],
          by,
          at: time(5),
        },
      },
      { kind: "compaction", compaction: { beforeTokens: 900, afterTokens: 100, at: time(7) } },
      { kind: "problem", problem: { problem: "No key", details: "X", at: time(8) } },
      {
        kind: "checkpoint",
        checkpoint: {
          checkpoint: "cp_2",
          turn: 0,
          phase: "after",
          commit: "abc",
          at: time(10),
        },
      },
    ]);
    assert.strictEqual(timeline.contextUsed, 100);
    assert.strictEqual(timeline.contextSize, 1000);
  });

  it("ends with a turn what the turn left open", () => {
    const { log, build } = running();
    log.run("run_1", { type: "tool.started", item: "c1", title: "ls", kind: "execute" });
    log.run("run_1", { type: "subagent.updated", agent: "a", state: "running" });
    log.run("run_1", {
      type: "attempt.failed",
      model: opus,
      error: { kind: "idle", reason: "idle", message: "" },
    });
    log.run("run_1", attempt({ provider: "pi", model: "x" }));
    const run = only(build());
    assert.deepInclude(run, { state: "running", model: { provider: "pi", model: "x" } });
    assert.deepInclude(pick(run.items, "tool").tool, { status: "failed", completedAt: time(5) });
    assert.deepInclude(pick(run.items, "subagent").subagent, {
      state: "idle",
      stopReason: "cancelled",
    });
  });
});

describe("requests", () => {
  const permission = {
    id: "perm_1",
    kind: "execute",
    title: "rm",
    toolCall: "c1",
    allowAlways: false,
  };
  const asked = { type: "permission.requested", request: permission };
  const opened = Events.encode({
    type: "request.opened",
    request: "req_1",
    kind: "approval",
    payload: permission,
  });

  for (const [order, events] of [
    ["asked, then opened", [asked, opened]],
    ["opened, then asked", [opened, asked]],
  ] as const) {
    it(`is one approval, answered by Nest's id: ${order}`, () => {
      const { log, build } = running();
      for (const event of events) {
        log.run("run_1", event);
      }
      const open: Timeline.TimelineRequest = {
        id: "req_1",
        kind: "approval",
        status: "open",
        payload: permission,
        openedAt: time(3),
      };
      assert.deepStrictEqual(pick(only(build()).items, "request").request, open);
      assert.strictEqual(build().status, "waiting_approval");

      const response = { outcome: "allow_once" } as const;
      log.run(
        "run_1",
        Events.encode({
          type: "request.resolved",
          request: "req_1",
          response,
          by: { kind: "user", id: "u1", label: "Ada" },
        }),
      );
      log.run("run_1", { type: "permission.resolved", request: "perm_1", decision: response });
      assert.deepStrictEqual(pick(only(build()).items, "request").request, {
        ...open,
        status: "resolved",
        response,
        resolvedBy: "Ada",
        resolvedAt: time(5),
      });
      assert.strictEqual(build().status, "running");
    });
  }

  it("does not keep the thread waiting for what the policy answers", () => {
    const { log, build } = running();
    log.run("run_1", asked);
    assert.strictEqual(build().status, "running");
    log.run("run_1", {
      type: "permission.resolved",
      request: "perm_1",
      decision: { outcome: "reject", reason: "read only" },
      by: "policy",
    });
    assert.deepInclude(pick(only(build()).items, "request").request, {
      status: "resolved",
      resolvedBy: "policy",
      response: { outcome: "reject", reason: "read only" },
    });
  });

  it("asks a question, and has its answer", () => {
    const { log, build } = running();
    const request = { id: "q_1", questions: [{ id: "db", prompt: "Which?" }] };
    log.run("run_1", { type: "question.requested", request });
    assert.strictEqual(build().status, "waiting_question");
    const answer = { answers: { db: "sqlite" } };
    log.run("run_1", { type: "question.resolved", request: "q_1", answer });
    const timeline = build();
    assert.strictEqual(timeline.status, "running");
    assert.deepStrictEqual(pick(only(timeline).items, "request").request, {
      id: "q_1",
      kind: "question",
      status: "resolved",
      payload: request,
      response: answer,
      openedAt: time(3),
      resolvedAt: time(4),
    });
  });

  it("is cancelled by its own event, its turn's end or its run's", () => {
    for (const event of [
      { type: "permission.cancelled", request: "perm_1" },
      { type: "turn.completed", turn: "t1", reply: { text: "" } },
      Events.encode({ type: "run.interrupted" }),
    ]) {
      const { log, build } = running();
      log.run("run_1", asked);
      log.run("run_1", event);
      const { request } = pick(only(build()).items, "request");
      assert.deepInclude(request, { status: "cancelled", resolvedAt: time(4) }, event.type);
    }
    // One in the store waits for the store to end it.
    const { log, build } = running();
    log.run("run_1", opened);
    log.run("run_1", { type: "turn.completed", turn: "t1", reply: { text: "" } });
    assert.strictEqual(pick(only(build()).items, "request").request.status, "open");
    log.run("run_1", Events.encode({ type: "request.cancelled", request: "req_1" }));
    assert.strictEqual(pick(only(build()).items, "request").request.status, "cancelled");
  });
});

describe("usage", () => {
  it("counts a turn's once, however often it is told, and adds the turns up", () => {
    const { log, build } = running();
    const usd = (amount: number) => ({ amount, currency: "USD" });
    log.run("run_1", turnStarted("t1"));
    log.live("run_1", { type: "usage", inputTokens: 5, contextUsed: 50 });
    log.live("run_1", { type: "usage", inputTokens: 10, outputTokens: 1, cost: usd(1) });
    log.run("run_1", { type: "usage", inputTokens: 10, outputTokens: 2, cost: usd(1) });
    log.run("run_1", turnStarted("t2"));
    log.live("run_1", { type: "usage", inputTokens: 1, cost: usd(0.5), contextUsed: 60 });
    log.live("run_1", { type: "usage", inputTokens: 7 });
    const timeline = build();
    assert.deepStrictEqual(only(timeline).usage, {
      inputTokens: 17,
      outputTokens: 2,
      cost: usd(1.5),
      contextUsed: 60,
    });
    assert.strictEqual(timeline.contextUsed, 60);

    log.run("run_1", Events.encode({ type: "run.failed", error: "x" }));
    const failed = only(build());
    assert.strictEqual(failed.usage?.inputTokens, 17);
    assert.notProperty(failed, "usageBefore");
  });

  it("leaves out what is told of a turn once the next has begun, or a compaction", () => {
    const { log, build } = running();
    log.run("run_1", turnStarted("t1"));
    log.run("run_1", { type: "usage", inputTokens: 10, contextUsed: 900 });
    const late = log.live("run_1", { type: "usage", inputTokens: 10, contextUsed: 900 });
    log.run("run_1", turnStarted("t2"));
    let timeline = build();
    // The feed gives it after the read: it is the first turn's, which `usage` has already.
    assert.deepStrictEqual(Timeline.applyEvent(timeline, late), timeline);
    assert.strictEqual(only(timeline).usage?.inputTokens, 10);
    log.run("run_1", { type: "compaction.completed", beforeTokens: 900, afterTokens: 100 });
    const before = log.live("run_1", { type: "usage", inputTokens: 5, contextUsed: 950 });
    timeline = build();
    assert.strictEqual(timeline.contextUsed, 950);
    const compacted = log.run("run_1", { type: "compaction.completed", afterTokens: 90 });
    timeline = Timeline.applyEvent(timeline, compacted);
    assert.deepStrictEqual(Timeline.applyEvent(timeline, before), timeline);
    assert.strictEqual(timeline.contextUsed, 90);
    // The run's own too, which a rollback of a later one goes back to.
    assert.strictEqual(only(timeline).usage?.contextUsed, 90);
  });

  it("adds no costs of two currencies together", () => {
    const { log, build } = running();
    log.run("run_1", turnStarted("t1"));
    log.run("run_1", { type: "usage", cost: { amount: 1, currency: "EUR" } });
    log.run("run_1", turnStarted("t2"));
    log.run("run_1", { type: "usage", cost: { amount: 2, currency: "USD" } });
    assert.deepStrictEqual(only(build()).usage?.cost, { amount: 1, currency: "EUR" });
  });

  it("is as the thread's row has it, after a run that failed, a compaction and a rollback", () =>
    Effect.gen(function* () {
      const store = Context.get(yield* Layer.build(Store.layer(memory())), Store.Store);
      const append = (stream: Events.StreamRef, ...events: Array<Events.Fields>) =>
        store.transaction((tx) => tx.append(stream, events));
      const own = Events.threadStream(THREAD);
      const contexts = Effect.gen(function* () {
        const kept = Option.getOrThrow(yield* store.threads.get(THREAD));
        const runs = yield* store.runs.list({ thread: THREAD });
        const events = [
          ...(yield* store.stream(own)),
          ...(yield* Effect.forEach(runs, ({ id }) => store.stream(Events.runStream(id)))).flat(),
        ];
        const timeline = Timeline.buildTimeline({ thread: kept, runs, events });
        return [kept.contextUsed, timeline.contextUsed];
      });
      yield* append(
        own,
        Events.encode({
          type: "thread.created",
          thread: THREAD,
          project: "p",
          title: "t",
          origin: { kind: "caller" },
        }),
      );
      const failing = (run: string, used: number) =>
        append(
          Events.runStream(run),
          started(run, run),
          attempt(),
          { type: "usage", contextUsed: used, contextSize: 1000 },
          Events.encode({ type: "run.failed", error: "x" }),
        );
      yield* failing("run_1", 900);
      assert.deepStrictEqual(yield* contexts, [900, 900]);
      yield* append(own, { type: "compaction.completed", afterTokens: 100 });
      assert.deepStrictEqual(yield* contexts, [100, 100]);
      yield* failing("run_2", 500);
      assert.deepStrictEqual(yield* contexts, [500, 500]);
      yield* append(own, { type: "thread.rolled_back", run: "run_1", runs: ["run_2"] });
      assert.deepStrictEqual(yield* contexts, [100, 100]);
      yield* append(own, { type: "thread.rolled_back", runs: ["run_1"] });
      assert.deepStrictEqual(yield* contexts, [undefined, undefined]);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe("pages", () => {
  const ids = ["run_1", "run_2", "run_3", "run_4", "run_5"];
  const log = feed();
  for (const [index, id] of ids.entries()) {
    const previousRun = ids[index - 1];
    log.run(id, started(id, id, previousRun === undefined ? {} : { previousRun }));
    log.run(id, attempt());
    log.run(id, { type: "usage", contextUsed: index + 1 });
    log.run(id, succeeded(id));
  }
  const runs = ids.map((id, index) => row(id, index * 4 + 1, { state: "succeeded" }));
  const page = (extra: Partial<Timeline.BuildInput>) =>
    Timeline.buildTimeline({ thread: thread(), runs, events: log.events, ...extra });
  const shown = (timeline: Timeline.ThreadTimeline) => timeline.runs.map(({ run }) => run);

  it("walks the thread from its newest runs back", () => {
    const seen: Array<ReadonlyArray<string>> = [];
    let beforeRun: string | undefined;
    do {
      const timeline = page({ limit: 2, beforeRun });
      seen.push(shown(timeline));
      assert.strictEqual(timeline.totalRuns, 5);
      assert.strictEqual(timeline.hasNewer, beforeRun !== undefined);
      assert.strictEqual(timeline.hasMore, timeline.nextCursor !== undefined);
      // The thread's own, on any page.
      assert.strictEqual(timeline.contextUsed, 5);
      beforeRun = timeline.nextCursor;
    } while (beforeRun !== undefined);
    assert.deepStrictEqual(seen, [["run_4", "run_5"], ["run_2", "run_3"], ["run_1"]]);
  });

  it("gives every run without a limit, one at least with any, and none for an unknown cursor", () => {
    assert.deepStrictEqual(shown(page({})), ids);
    assert.deepStrictEqual(shown(page({ limit: 0 })), ["run_5"]);
    assert.deepStrictEqual(shown(page({ beforeRun: "run_1" })), []);
    assert.deepInclude(page({ beforeRun: "run_9" }), { runs: [], hasMore: false });
  });

  it("has every run that has not ended on the newest page, whatever its limit", () => {
    const open = runs.map((run) =>
      run.id < "run_3" ? run : { ...run, state: run.id === "run_3" ? "running" : "queued" },
    ) satisfies ReadonlyArray<Store.Run>;
    const events = log.events.filter(({ event }) => event.type === "run.started");
    const newest = page({ runs: open, events, limit: 1 });
    assert.deepStrictEqual(shown(newest), ["run_3", "run_4", "run_5"]);
    assert.strictEqual(newest.nextCursor, "run_3");
    assert.deepStrictEqual(shown(page({ runs: open, events, limit: 1, beforeRun: "run_3" })), [
      "run_2",
    ]);
  });

  it("takes new runs on the newest page only", () => {
    const event: Events.FeedEvent = {
      gseq: 100,
      stream: Events.runStream("run_6"),
      seq: 0,
      at: time(100),
      project: "p",
      thread: THREAD,
      run: "run_6",
      event: started("run_6", "more", { previousRun: "run_5" }),
    };
    const newest = Timeline.applyEvent(page({ limit: 2 }), event);
    assert.deepStrictEqual(shown(newest), ["run_4", "run_5", "run_6"]);
    assert.deepInclude(newest, { totalRuns: 6, status: "queued" });
    const older = Timeline.applyEvent(page({ limit: 2, beforeRun: "run_4" }), event);
    assert.deepStrictEqual(shown(older), ["run_2", "run_3"]);
    assert.strictEqual(older.status, "idle");
  });

  it("leaves out the runs the thread took back, built and applied alike", () => {
    const back: Events.FeedEvent = {
      gseq: 50,
      stream: Events.threadStream(THREAD),
      seq: 0,
      at: time(50),
      project: "p",
      thread: THREAD,
      event: { type: "thread.rolled_back", run: "run_3", runs: ["run_4", "run_5"] },
    };
    const built = page({ events: [...log.events, back] });
    assert.deepStrictEqual(shown(built), ["run_1", "run_2", "run_3"]);
    assert.strictEqual(built.totalRuns, 3);
    const rolled = Timeline.applyEvent(page({}), back);
    assert.deepStrictEqual(shown(rolled), shown(built));
    assert.strictEqual(rolled.totalRuns, 3);
    // The context window is the last run's the thread still has, built and applied alike.
    assert.strictEqual(page({}).contextUsed, 5);
    assert.strictEqual(built.contextUsed, 3);
    assert.strictEqual(rolled.contextUsed, 3);
    assert.strictEqual(rolled.after, built.after);
    // A cursor read before it still works.
    const older = page({ events: [...log.events, back], beforeRun: "run_4", limit: 1 });
    assert.deepStrictEqual(shown(older), ["run_3"]);
    // The next run follows the one the thread went back to, whatever it names as the last.
    const event = started("run_6", "again", { previousRun: "run_5" });
    const next = { ...back, gseq: 51, stream: Events.runStream("run_6"), run: "run_6", event };
    assert.deepStrictEqual(shown(Timeline.applyEvent(rolled, next)), [...shown(built), "run_6"]);
  });
});

describe("applyEvent", () => {
  it("comes to what a build of the same events gives", () => {
    const log = feed();
    everything(log);
    const timeline = applied(log.events);
    const built = Timeline.buildTimeline({
      thread: thread({ status: "failed" }),
      runs: [
        row("run_1", 1, { state: "succeeded", input: { kind: "message", text: "first" } }),
        row("run_2", 13, { state: "failed", input: { kind: "message", text: "second" } }),
      ],
      events: log.events,
    });
    assert.deepStrictEqual(timeline, built);
    // And, once the turns are over, without the live events too: what a later read gives.
    const texts = (from: Timeline.ThreadTimeline) =>
      from.runs.map(({ items }) =>
        items.map((item) =>
          item.kind === "message"
            ? item.message.text
            : item.kind === "tool"
              ? { ...item.tool }
              : item.kind,
        ),
      );
    const later = applied(log.events.filter((event) => !Events.isLive(event)));
    assert.deepStrictEqual(texts(later), texts(timeline));
  });

  it("takes up the feed where a build left off, whatever is sent again", () => {
    const log = feed();
    everything(log);
    const whole = applied(log.events);
    const cut = 12;
    const head = applied(log.events.slice(0, cut));
    const stored = log.events.slice(0, cut).filter((event) => !Events.isLive(event));
    assert.strictEqual(applied(stored, head), head);
    assert.deepStrictEqual(applied(log.events.slice(cut), applied(stored, head)), whole);
  });

  it("follows the thread's status and title", () => {
    const log = feed();
    let timeline = empty();
    const steps: Array<string> = [];
    const step = (event: Events.FeedEvent) => {
      timeline = Timeline.applyEvent(timeline, event);
      steps.push(timeline.status);
    };
    step(log.run("run_1", started("run_1", "go")));
    step(log.run("run_1", attempt()));
    step(
      log.run(
        "run_1",
        Events.encode({ type: "run.waiting", wait: "w", mode: "all", targets: ["run_9"] }),
      ),
    );
    step(log.run("run_1", Events.encode({ type: "run.resumed", reason: "children" })));
    step(log.run("run_1", Events.encode({ type: "run.paused", reason: "usage_limit" })));
    step(log.run("run_2", started("run_2", "then", { previousRun: "run_1" })));
    step(log.run("run_1", Events.encode({ type: "run.resumed", reason: "limit_reset" })));
    step(log.run("run_1", Events.encode({ type: "run.interrupted" })));
    step(log.run("run_2", Events.encode({ type: "run.cancelled", reason: "supersede" })));
    assert.deepStrictEqual(steps, [
      "queued",
      "running",
      "waiting_children",
      "running",
      "paused",
      "paused",
      "running",
      "queued",
      "idle",
    ]);
    timeline = Timeline.applyEvent(
      timeline,
      log.thread(Events.encode({ type: "thread.titled", title: "Renamed" })),
    );
    assert.strictEqual(timeline.title, "Renamed");
  });

  it("says until when a paused run waits, while it does", () => {
    const until = time(500);
    const { log, build } = running();
    const paused = log.run(
      "run_1",
      Events.encode({ type: "run.paused", reason: "usage_limit", until }),
    );
    const timeline = build();
    assert.strictEqual(only(timeline).state, "paused");
    assert.strictEqual(only(timeline).pausedUntil, until);
    // A read whose events stop before it has it of the run's row.
    const early = build({
      runs: [row("run_1", 1, { state: "paused", pausedUntil: until })],
      events: log.events.filter((event) => event !== paused && event.event.type !== "run.started"),
    });
    assert.strictEqual(only(early).pausedUntil, until);
    const resumed = log.run("run_1", Events.encode({ type: "run.resumed", reason: "limit_reset" }));
    assert.notProperty(only(Timeline.applyEvent(timeline, resumed)), "pausedUntil");
    const cancelled = { ...resumed, event: Events.encode({ type: "run.cancelled" }) };
    assert.notProperty(only(Timeline.applyEvent(timeline, cancelled)), "pausedUntil");
  });

  it("has how each child ended, for a run that tells of them", () => {
    const log = feed();
    const settled = [
      { run: "run_9", thread: "thr_9", title: "Second look", state: "succeeded", text: "Fine." },
    ] as const;
    log.run(
      "run_1",
      started("run_1", "", {
        origin: { kind: "child", run: "run_9" },
        input: { kind: "children", wait: "notify", mode: "all", settled, running: [] },
      }),
    );
    const run = only(applied(log.events));
    assert.deepStrictEqual(run.children, { settled });
    assert.include(run.prompt, "Second look");
  });

  it("changes only what an event touches, and nothing in place", () => {
    const log = feed();
    everything(log);
    log.run("run_3", started("run_3", "third", { previousRun: "run_2" }));
    log.run("run_3", { type: "message.completed", item: "m1", text: "one" });
    const before = applied(log.events);
    const copy = structuredClone(before);
    const after = Timeline.applyEvent(
      before,
      log.live("run_3", { type: "message.delta", item: "m2", text: "two" }),
    );
    assert.deepStrictEqual(before, copy);
    assert.strictEqual(after.runs[0], before.runs[0]);
    assert.strictEqual(after.runs[2]?.items[0], before.runs[2]?.items[0]);
    assert.strictEqual(after.runs[2]?.items.length, 2);
  });

  it("passes over other threads, unknown and unreadable events, and what comes after the end", () => {
    const { log, build } = running();
    const timeline = build();
    const other = { ...log.run("run_1", succeeded("x")), thread: "thr_2" };
    assert.strictEqual(Timeline.applyEvent(timeline, other), timeline);
    for (const event of [
      { type: "tool.dreamt", item: "c1" },
      { type: "tool.started", item: 7 },
    ]) {
      const next = log.run("run_1", event);
      assert.deepStrictEqual(Timeline.applyEvent(timeline, next), {
        ...timeline,
        after: next.gseq,
      });
    }
    const ended = Timeline.applyEvent(timeline, log.run("run_1", succeeded("x")));
    const late = log.live("run_1", { type: "message.delta", item: "m9", text: "late" });
    assert.deepStrictEqual(Timeline.applyEvent(ended, late), ended);
  });

  it("takes a new run without subagents' work, though its start names its preset", () => {
    const log = feed();
    const options = { includeSubagentItems: false };
    let timeline = Timeline.buildTimeline({
      thread: thread(),
      runs: [],
      events: [],
      ...options,
    });
    timeline = Timeline.applyEvent(timeline, log.run("run_1", started("run_1", "go")), options);
    timeline = Timeline.applyEvent(timeline, log.run("run_1", attempt()), options);
    assert.deepInclude(only(timeline), { run: "run_1", preset: "coder", state: "running" });
    assert.strictEqual(timeline.totalRuns, 1);
    // A plan of a subagent's is its work; one of the session's is not.
    const plan = { type: "plan.updated", steps: [{ text: "Fix", status: "pending" }] };
    const subagent = Timeline.applyEvent(
      timeline,
      log.run("run_1", { ...plan, agent: "a" }),
      options,
    );
    assert.deepStrictEqual(only(subagent).items, []);
    const own = Timeline.applyEvent(subagent, log.run("run_1", plan), options);
    assert.deepStrictEqual(kinds(only(own).items), ["plan"]);
  });

  // Good test. Caught: a refactor kept the context of a run taken back.
  it("has a compaction asked for between runs, with the run before it", () => {
    const log = feed();
    log.run("run_1", started("run_1", "first"));
    log.run("run_1", attempt());
    log.run("run_1", { type: "usage", contextUsed: 900, contextSize: 1000 });
    log.run("run_1", succeeded("Done."));
    // On the thread's own stream, which names no run.
    log.thread({ type: "compaction.completed", beforeTokens: 900, afterTokens: 100 });
    const rows = [
      row("run_1", 1, { state: "succeeded", input: { kind: "message", text: "first" } }),
    ];
    const built = Timeline.buildTimeline({ thread: thread(), runs: rows, events: log.events });
    const timeline = applied(log.events);
    assert.deepStrictEqual(timeline, built);
    assert.deepStrictEqual(pick(only(built).items, "compaction").compaction, {
      beforeTokens: 900,
      afterTokens: 100,
      at: time(5),
    });
    assert.deepInclude(built, { contextUsed: 100, contextSize: 1000 });

    // A run after it, taken back: the window is again as the compaction left it.
    log.run("run_2", started("run_2", "second", { previousRun: "run_1" }));
    log.run("run_2", attempt());
    log.run("run_2", { type: "usage", contextUsed: 500, contextSize: 1000 });
    log.run("run_2", succeeded("Again."));
    const later = applied(log.events);
    assert.strictEqual(later.contextUsed, 500);
    assert.deepStrictEqual(kinds(later.runs[1]?.items ?? []), []);
    const back = log.thread({ type: "thread.rolled_back", run: "run_1", runs: ["run_2"] });
    const rolled = Timeline.applyEvent(later, back);
    const rebuilt = Timeline.buildTimeline({
      thread: thread(),
      runs: [...rows, row("run_2", 6, { state: "succeeded" })],
      events: log.events,
    });
    assert.deepInclude(rebuilt, { contextUsed: 100, contextSize: 1000 });
    assert.deepInclude(rolled, { contextUsed: 100, contextSize: 1000 });

    // Taken back to none: no window is known.
    const none = log.thread({ type: "thread.rolled_back", runs: ["run_1"] });
    const cleared = Timeline.applyEvent(rolled, none);
    assert.notProperty(cleared, "contextUsed");
    assert.notProperty(cleared, "contextSize");
    const rebuiltNone = Timeline.buildTimeline({
      thread: thread(),
      runs: [...rows, row("run_2", 6, { state: "succeeded" })],
      events: log.events,
    });
    assert.notProperty(rebuiltNone, "contextUsed");
  });
});
