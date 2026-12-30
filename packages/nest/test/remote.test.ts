// A Nest over HTTP as its caller sees it: the calls of a `Nest` come to the same in this process
// and through `connectNest` (every test of `calls` runs on both), and what only a connection has:
// one that drops, a token that is revoked, another server at the address. The plain API: no Effect
// import here.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";
import { z } from "zod";

import { accept, createNest, definePreset, defineTool } from "@nest/core";
import type { FeedEvent, Nest } from "@nest/core";
import { errorOf, pause, serve } from "./serving.ts";
import { connectNest } from "../src/remote.ts";
import type { RemoteNest } from "../src/remote.ts";
import { HarnessFailure, scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";
import { until } from "./plain.ts";

const TOKEN = "host-secret";

const Review = z.object({ verdict: z.enum(["approve", "reject"]), score: z.number().int() });
const review = definePreset({ name: "review", instructions: "Review it.", result: Review });
const asking = definePreset({
  name: "asking",
  instructions: "Ask before you edit.",
  permissions: "ask",
});

/** Lets the turns that were told `hold` answer. */
let release = () => {};
let held: Promise<void> = Promise.resolve();
const hold = () => {
  held = new Promise((resolve) => {
    release = resolve;
  });
};

const script = async (turn: Turn) => {
  const command = turn.prompt.split("\n").at(-1) ?? "";
  if (command === "wait") {
    return new Promise<never>((_, reject) => {
      turn.signal.addEventListener("abort", () => reject(new HarnessFailure("cancelled")), {
        once: true,
      });
    });
  }
  if (command === "hold") {
    turn.say("held ");
    await held;
    turn.say("on");
    return "held on";
  }
  if (command === "steered") {
    return (await turn.steered()).text;
  }
  if (command === "usage") {
    turn.emit({ type: "usage", inputTokens: 5 });
    return "used";
  }
  if (command === "limit") {
    throw new HarnessFailure("usage_limit");
  }
  if (command === "edit") {
    return (await turn.ask({ kind: "edit", title: "Edit README.md" }))?.outcome ?? "released";
  }
  if (command === "review") {
    await turn.callTool("submit_result", { verdict: "approve", score: 3 });
    return "Looks good.";
  }
  return command;
};

const isDelta = (feed: FeedEvent) => feed.event.type.endsWith(".delta");

let nest: Nest;
let server: Awaited<ReturnType<typeof serve>>;
let box: RemoteNest;
const harness = scripted(script);

beforeAll(async () => {
  nest = await createNest({
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
    presets: [review, asking],
    maxPause: 0,
    http: { token: TOKEN },
  });
  server = await serve(async (request) => {
    const { pathname } = new URL(request.url);
    // The app's own route, beside Nest's, let in by the same tokens.
    if (pathname === "/api/projects") {
      const bearer = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const client = await nest.tokens.verify(bearer);
      return client === undefined
        ? new Response("no", { status: 401 })
        : Response.json({ for: client.label });
    }
    return nest.fetch(request);
  });
  const { token } = await nest.tokens.create({ label: "laptop" });
  box = await connectNest({ url: server.url, token });
});

afterAll(async () => {
  release();
  await box.close();
  await server.stop();
  await nest.close();
});

describe.each(["in this process", "over HTTP"])("the calls of a Nest %s", (where) => {
  // Typed as the calls they share: a remote is used where a Nest is.
  type Shared = Omit<RemoteNest, "environment" | "fetch" | "machines" | "providers"> & {
    readonly machines: Omit<RemoteNest["machines"], "kinds">;
    readonly providers: Omit<RemoteNest["providers"], "kinds">;
  };
  const the = (): Shared => (where === "over HTTP" ? box : nest);
  const project = () => `p-${randomUUID()}`;

  it("say what it is and has", async () => {
    assert.strictEqual(await the().role(), "worker");
    assert.includeMembers([...the().presets], ["review", "asking"]);
    assert.strictEqual(the().project, "default");
    assert.include(await the().harnesses.names(), "s");
    const catalog = await the().catalog();
    assert.isTrue(catalog.find(({ name }) => name === "s")?.available);
  });

  it("run a message, and tell what it came to", async () => {
    const run = await the().dispatch({ message: "hello", project: "greetings" });
    assert.deepStrictEqual([run.preset, run.project], [undefined, "greetings"]);
    assert.include(await run.wait(), { status: "succeeded", output: "hello", text: "hello" });
    assert.strictEqual((await run.status()).state, "succeeded");
    const again = await the().runs.handle(run.id);
    assert.strictEqual(again?.thread, run.thread);
    assert.isUndefined(await the().runs.handle("run_none"));
    assert.isUndefined(await the().runs.read("run_none"));

    const typed = await (await the().dispatch(review, { message: "review" })).wait();
    assert.isTrue(typed.status === "succeeded" && typed.output.verdict === "approve");

    const failed = await (await the().dispatch({ message: "limit" })).wait();
    assert.isTrue(failed.status === "failed");
    if (failed.status === "failed") {
      assert.strictEqual(failed.reason, "models_exhausted");
      assert.strictEqual(failed.error.tag, "ModelsExhausted");
      assert.deepStrictEqual(
        failed.attempts.map(({ model, kind }) => [model, kind]),
        [[{ provider: "s", model: "default" }, "usage_limit"]],
      );
    }
  });

  it("give a result by the dispatch's own schema, decoded with it", async () => {
    // Its transform is the caller's code: the agent is told of what goes into it.
    const Loud = z.object({
      verdict: z
        .enum(["approve", "reject"])
        .transform((verdict) => verdict.toUpperCase())
        .pipe(z.string()),
      score: z.number(),
    });
    const wanted = { verdict: "APPROVE", score: 3 };
    const run = await the().dispatch({ message: "review", result: Loud });
    const settled = await run.wait();
    assert.isTrue(settled.status === "succeeded");
    if (settled.status === "succeeded") {
      assert.deepStrictEqual(settled.output, wanted);
      const loud: string = settled.output.verdict;
      assert.strictEqual(loud, "APPROVE");
      assert.strictEqual(settled.text, "Looks good.");
    }
    // In place of its preset's, by the preset or its name.
    const options = { message: "review", result: Loud };
    for (const over of [await the().run(review, options), await the().run("review", options)]) {
      assert.deepStrictEqual(over.status === "succeeded" ? over.output : over, wanted);
    }
    // A JSON Schema types nothing, and is held to all the same.
    const { $schema: _, ...plain } = z.toJSONSchema(Review);
    const untyped = await the().run({ message: "review", result: plain });
    assert.deepInclude(untyped, { status: "succeeded", output: { verdict: "approve", score: 3 } });
    const list = z.array(z.string());
    assert.deepStrictEqual(
      (await errorOf(the().dispatch({ message: "review", result: list }))).slice(0, 2),
      ["InvalidDispatch", "invalid_result"],
    );
  });

  it("dispatch and wait in one call, and send a thread its next message", async () => {
    const first = await the().run({ message: "hello", key: randomUUID() });
    assert.include(first, { status: "succeeded", output: "hello" });
    const typed = await the().run(review, { message: "review" });
    assert.isTrue(typed.status === "succeeded" && typed.output.score === 3);
    assert.include(await the().run({ message: "limit" }), { status: "failed" });

    const begun = await the().dispatch(asking, { message: "one" });
    await begun.wait();
    const next = await the().threads.send(begun.thread, { message: "edit" });
    assert.strictEqual(next.thread, begun.thread);
    // It goes on as the thread's last run did: with its preset, which asks.
    assert.strictEqual(next.preset, "asking");
    await until(async () => (await next.requests.pending()).length === 1);
    await next.cancel();
    assert.strictEqual(
      (await errorOf(the().threads.send("thr_none", { message: "x" })))[0],
      "ThreadError",
    );
  });

  it("cancel, interrupt and steer a run, by whom they say", async () => {
    const run = await the().dispatch({ message: "wait" });
    await run.cancel({ actor: { kind: "user", id: "ann" }, reason: "enough" });
    const cancelled = await run.wait();
    assert.deepStrictEqual(cancelled, {
      run: run.id,
      thread: run.thread,
      status: "cancelled",
      by: { kind: "user", id: "ann" },
      reason: "enough",
      supersededBy: undefined,
    });
    assert.isFalse(await run.interrupt());

    const steered = await the().dispatch({ message: "steered" });
    await until(async () => (await steered.status()).state === "running");
    let outcome = await steered.steer("go left", { queue: false });
    // The turn may not have begun to listen yet.
    for (; outcome.outcome === "not_taken";) {
      outcome = await steered.steer("go left", { queue: false });
    }
    assert.strictEqual(outcome.outcome, "accepted");
    assert.include(await steered.wait(), { output: "go left" });
    assert.strictEqual((await the().steers.read(outcome.steer))?.status, "accepted");
    assert.include(
      (await the().steers.list({ thread: steered.thread })).map(({ id }) => id),
      outcome.steer,
    );
    const late = await steered.steer("hello");
    assert.strictEqual(late.outcome, "queued");
    if (late.outcome === "queued") {
      assert.include(await late.run.wait(), { output: "hello" });
      assert.strictEqual(late.run.thread, steered.thread);
    }
  });

  it("answer what a run asks", async () => {
    const run = await the().dispatch(asking, { message: "edit" });
    await until(async () => (await run.requests.pending()).length === 1);
    const [request] = await the().requests.list({ thread: run.thread });
    assert.isDefined(request);
    const id = request?.id ?? "";
    assert.deepStrictEqual(
      (await errorOf(the().requests.answer(id, { answers: {} })))[0],
      "InvalidAnswer",
    );
    await the().requests.answer(
      id,
      { outcome: "allow_once" },
      { actor: { kind: "user", id: "bo" } },
    );
    assert.include(await run.wait(), { output: "allow_once" });
    const events = await the().runs.events(run.id);
    const resolved = events.find(({ event }) => event.type === "request.resolved");
    assert.deepInclude(resolved?.event, { by: { kind: "user", id: "bo" } });
    assert.strictEqual(
      (await errorOf(run.requests.answer(id, { outcome: "allow_once" })))[0],
      "UnknownRequest",
    );
  });

  it("follow a run, live, to its end, and read its events again", async () => {
    hold();
    const run = await the().dispatch({ message: "hold", project: project() });
    const seen: Array<FeedEvent> = [];
    for await (const feed of run.events()) {
      seen.push(feed);
      if (seen.length === 1) {
        // The live deltas come once the feed has given what is stored.
        setTimeout(release, 100);
      }
    }
    assert.isTrue(seen.some(isDelta));
    assert.strictEqual(seen.at(-1)?.event.type, "run.succeeded");
    const stored = seen.filter((feed) => "gseq" in feed);
    assert.deepStrictEqual(stored, [...(await the().runs.events(run.id))]);
    const after = stored[1]?.gseq ?? 0;
    const rest: Array<FeedEvent> = [];
    for await (const feed of the().runs.follow(run.id, { after })) {
      rest.push(feed);
    }
    assert.deepStrictEqual(rest, stored.slice(2));
    assert.deepStrictEqual([...(await the().export({ run: run.id }))], stored);
    const thread = await the().export({ thread: run.thread });
    assert.isAbove(thread.length, stored.length);
    assert.deepStrictEqual(
      [...(await the().readEvents({ thread: run.thread, limit: 3 }))],
      thread.slice(0, 3),
    );
    assert.deepStrictEqual([...(await the().runs.events("run_none"))], []);
  });

  it("give every event, from the one asked for", async () => {
    const mine = project();
    const stop = new AbortController();
    const head = await the().eventsHead();
    const types: Array<string> = [];
    const reading = (async () => {
      const feed = the().events({
        after: "now",
        project: mine,
        types: ["run.started", "run.succeeded"],
        live: false,
        signal: stop.signal,
      });
      for await (const { event } of feed) {
        types.push(event.type);
      }
    })();
    // The feed starts at the head there is when it is open.
    await pause(200);
    await (await the().dispatch({ message: "hello", project: mine })).wait();
    await until(() => types.length === 2);
    stop.abort(new Error("seen enough"));
    let thrown: unknown;
    await reading.catch((error: unknown) => {
      thrown = error;
    });
    assert.strictEqual(String(thrown), "Error: seen enough");
    assert.deepStrictEqual(types, ["run.started", "run.succeeded"]);
    assert.isAbove(await the().eventsHead(), head);
  });

  it("read and change threads and their runs", async () => {
    const mine = project();
    const first = await the().dispatch({ message: "one", project: mine, title: "First" });
    await first.wait();
    const second = await the().dispatch({ message: "two", thread: first.thread });
    await second.wait();
    const runs = await the().runs.list({ project: mine, states: ["succeeded"], limit: 5 });
    assert.deepStrictEqual(
      runs.map(({ id }) => id),
      [second.id, first.id],
    );
    assert.deepStrictEqual([...(await the().runs.children(first.id))], []);

    const read = await the().threads.read(first.thread);
    assert.deepStrictEqual(
      read?.transcript.map(({ text }) => text),
      ["one", "two"],
    );
    assert.isUndefined(await the().threads.read("thr_none"));
    const timeline = await the().threads.timeline(first.thread, { limit: 1 });
    assert.deepStrictEqual(
      timeline.runs.map(({ run }) => run),
      [second.id],
    );

    await the().threads.rename(first.thread, "Renamed", { actor: { kind: "user", id: "ann" } });
    await the().threads.archive(first.thread);
    assert.deepStrictEqual([...(await the().threads.list({ project: mine }))], []);
    const [archived] = await the().threads.list({ project: mine, archived: true });
    assert.strictEqual(archived?.title, "Renamed");
    await the().threads.unarchive(first.thread);

    const fork = await the().threads.fork(first.thread, { fromRun: first.id, title: "Copy" });
    assert.deepInclude(fork, { title: "Copy", project: mine });
    const back = await the().threads.rollback(first.thread, { toRun: first.id });
    assert.deepStrictEqual([...back.runs], [second.id]);

    await the().threads.remove(fork.id, { actor: { kind: "user", id: "ann" } });
    const removed = await the().export({ thread: fork.id });
    assert.deepInclude(removed.at(-1)?.event, {
      type: "thread.deleted",
      by: { kind: "user", id: "ann" },
    });
  });

  it("keep schedules, attachments and the default model", async () => {
    const mine = project();
    const at = new Date(Date.now() + 3_600_000);
    const made = await the().schedules.create({ message: "later", at, project: mine });
    assert.strictEqual(made.nextRunAt, at.getTime());
    assert.strictEqual((await the().schedules.update(made.id, { name: "Later" })).name, "Later");
    assert.isFalse((await the().schedules.pause(made.id)).enabled);
    assert.lengthOf(await the().schedules.list({ project: mine, enabled: true }), 0);
    assert.lengthOf(await the().schedules.list({ project: mine, enabled: false }), 1);
    assert.isTrue((await the().schedules.resume(made.id)).enabled);
    await the().schedules.trigger(made.id, { actor: { kind: "user", id: "ann" } });
    assert.lengthOf(await the().schedules.history(made.id, { limit: 5 }), 1);
    await the().schedules.remove(made.id);
    assert.isUndefined(await the().schedules.read(made.id));

    const bytes = new Uint8Array([0, 255, 10, 13, 128]);
    const kept = await the().attachments.put({ bytes, name: "a.bin" });
    const found = await the().attachments.get(kept.id);
    assert.deepStrictEqual([...(found?.bytes ?? [])], [...bytes]);
    assert.deepStrictEqual(found?.meta, kept);
    const text = await the().attachments.put({ bytes: '{"é":1}', name: "a.json" });
    assert.deepStrictEqual(await the().attachments.meta(text.id), text);
    assert.isAtLeast((await the().attachments.list()).length, 2);
    assert.isTrue(await the().attachments.remove(kept.id));
    assert.isFalse(await the().attachments.remove(kept.id));
    assert.isUndefined(await the().attachments.get(kept.id));

    const model = { provider: "s", model: "default" };
    assert.deepStrictEqual(await the().defaultModel.set(model), model);
    assert.deepStrictEqual(await the().defaultModel.get(), model);
    await the().defaultModel.clear();
    assert.isUndefined(await the().defaultModel.get());
    assert.deepStrictEqual([...(await the().workspaces.list())], []);
    assert.deepStrictEqual(await the().workspaces.clean({ idle: 1000, merged: true }), {
      cleaned: [],
      kept: [],
    });
  });

  it("throw the same errors", async () => {
    assert.deepStrictEqual(
      (await errorOf(the().dispatch("nobody", { message: "hi" })))[0],
      "UnknownPreset",
    );
    assert.deepStrictEqual(await errorOf(the().dispatch({ message: "hi", thread: "thr_none" })), [
      "ThreadError",
      "not_found",
      "Thread thr_none does not exist.",
    ]);
    assert.deepStrictEqual(
      (await errorOf(the().dispatch({ message: "hi", thread: "a", key: "b" }))).slice(0, 2),
      ["InvalidDispatch", "thread_and_key"],
    );
    assert.deepStrictEqual((await errorOf(the().schedules.pause("sch_none"))).slice(0, 2), [
      "ScheduleError",
      "not_found",
    ]);
    assert.strictEqual((await errorOf(the().planUsage("nothing")))[0], "UnknownProvider");
    const follow = async () => {
      for await (const _ of the().runs.follow("run_none")) {
        // There is nothing to follow.
      }
    };
    assert.strictEqual((await errorOf(follow()))[0], "UnknownRun");
  });

  it("save models, tell usage and prices, and end cooldowns", async () => {
    const name = `list-${where === "over HTTP" ? "there" : "here"}`;
    assert.isUndefined(await the().models.get(name));
    const models = [{ provider: "s", model: "default" }];
    assert.deepStrictEqual(await the().models.set(name, models), models);
    assert.deepStrictEqual(await the().models.get(name), models);
    assert.property(await the().models.list(), name);
    const run = await the().dispatch({ message: "usage", model: { list: name } });
    assert.include(await run.wait(), { status: "succeeded" });
    await the().models.remove(name);
    assert.notProperty(await the().models.list(), name);
    assert.deepStrictEqual(await the().models.setFavorites(models), models);
    assert.deepStrictEqual(await the().models.favorites(), models);

    const priced = { provider: "s", model: "m" };
    await the().usage.setPrice(priced, { input: 1, output: 2 });
    assert.deepInclude(await the().usage.prices(), { ...priced, input: 1, output: 2 });
    await the().usage.clearPrice(priced);
    assert.isEmpty(await the().usage.prices());
    const { total } = await the().usage.totals({ since: 60_000, thread: run.thread });
    assert.include(total, { runs: 1, inputTokens: 5 });
    assert.strictEqual((await the().usage.totals({ thread: "thr_none" })).total.runs, 0);
    // Since ever, and since before any date there is.
    for (const since of [Infinity, 1e30]) {
      assert.include((await the().usage.totals({ since, thread: run.thread })).total, { runs: 1 });
    }
    assert.isNotEmpty(await the().usage.limits());
    // What the test of a usage limit left.
    const waiting = await the().cooldowns.list();
    assert.strictEqual(await the().cooldowns.clear(), waiting.length);
    assert.isEmpty(await the().cooldowns.list());
  });

  it("tell what changes", async () => {
    const stop = new AbortController();
    const kinds: Array<string> = [];
    const reading = (async () => {
      for await (const { kind } of the().changes({ signal: stop.signal })) {
        kinds.push(kind);
      }
    })().catch(() => undefined);
    await until(async () => {
      await the().models.set("changing", [{ provider: "s", model: "default" }]);
      await pause(100);
      await the().models.remove("changing");
      return kinds.includes("models");
    });
    stop.abort();
    await reading;
  });

  it("follow runs and signals, and tell a thread", async () => {
    const at = project();
    const { thread } = await the().dispatch({ message: "hello", project: at });
    const follow = await the().follows.create({ thread, signals: ["merged"], timeout: "1 hour" });
    assert.deepStrictEqual(await the().follows.read(follow.id), follow);
    assert.deepStrictEqual(await the().follows.list({ thread }), [follow]);
    assert.isEmpty(await the().follows.list({ thread, states: [] }));
    const sent = await the().signal("merged", { project: at, id: "one", payload: { pr: 1 } });
    assert.deepInclude(sent, { name: "merged", payload: { pr: 1 } });
    await until(async () => (await the().follows.read(follow.id))?.state === "told");
    const other = await the().follows.create({ thread, signals: ["never"] });
    const ended = await the().follows.cancel(other.id, { reason: "no need" });
    assert.strictEqual(ended.state, "cancelled");
    assert.include(JSON.stringify(ended), "no need");
    assert.isUndefined(await the().follows.read("fol_none"));
    assert.strictEqual((await errorOf(the().follows.cancel("fol_none")))[0], "FollowError");
  });

  it("find nothing for a filter that lets nothing through", async () => {
    await (await the().dispatch({ message: "hello" })).wait();
    assert.isNotEmpty(await the().readEvents({}));
    assert.isEmpty(await the().readEvents({ types: [] }));
    assert.isEmpty(await the().runs.list({ states: [] }));
  });
});

describe("a connection", () => {
  it("goes on after it drops, with no event lost or given twice", async () => {
    hold();
    const run = await box.dispatch({ message: "hold" });
    const seen: Array<FeedEvent> = [];
    const settled = run.wait();
    const reading = (async () => {
      for await (const feed of run.events()) {
        seen.push(feed);
      }
    })();
    await until(() => seen.length > 0);
    server.cut();
    // Down for longer than its first tries take, while the run goes on to its end.
    await server.stop();
    release();
    await until(async () => (await nest.runs.read(run.id))?.state === "succeeded");
    await pause(600);
    await server.start();
    await reading;
    assert.include(await settled, { status: "succeeded", output: "held on" });
    assert.deepStrictEqual(
      seen.filter((feed) => "gseq" in feed),
      [...(await nest.runs.events(run.id))],
    );
  });

  it("goes on at once when another call finds the server back", async () => {
    const stop = new AbortController();
    const seen: Array<string> = [];
    const after = await box.eventsHead();
    const reading = (async () => {
      for await (const feed of box.events({ after, signal: stop.signal })) {
        seen.push(feed.event.type);
      }
    })().catch(() => undefined);
    await (await box.dispatch({ message: "one" })).wait();
    await until(() => seen.includes("run.succeeded"));
    seen.length = 0;
    await server.stop();
    // By now the feed waits four seconds between its tries, and has only begun to.
    await pause(4500);
    await server.start();
    const back = Date.now();
    await box.dispatch({ message: "two" });
    await until(() => seen.includes("run.succeeded"));
    assert.isBelow(Date.now() - back, 1000);
    stop.abort();
    await reading;
  });

  it("asks for a diff with every option it has", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "nest-remote-"));
    const git = (...args: Array<string>) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const there = await createNest({
      cwd,
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      http: { token: TOKEN },
    });
    const at = await serve(there.fetch);
    const remote = await connectNest({ url: at.url, token: TOKEN });
    const run = await remote.dispatch({ message: "hello" });
    await run.wait();
    await Promise.all(["a", "b", "c, d"].map((name) => writeFile(join(cwd, name), "new\n")));
    for (const [excludePaths, left] of [
      [[], ["a", "b", "c, d"]],
      [["b"], ["a", "c, d"]],
      [["a", "c, d"], ["b"]],
    ]) {
      const { files } = await remote.runs.diff(run.id, { fromRef: "HEAD", excludePaths });
      assert.deepStrictEqual(
        files.map(({ path }) => path),
        left,
      );
    }
    await remote.close();
    await at.stop();
    await there.close();
    await rm(cwd, { recursive: true });
  });

  it("sends what changes something once, and says when it is not known to be done", async () => {
    let asked = 0;
    const breaking = await serve(async (request) => {
      if (request.method === "POST") {
        asked++;
        throw new Error("The connection breaks.");
      }
      return nest.fetch(request);
    });
    const remote = await connectNest({ url: breaking.url, token: TOKEN });
    assert.deepStrictEqual((await errorOf(remote.dispatch({ message: "hello" }))).slice(0, 2), [
      "RemoteError",
      "unreachable",
    ]);
    assert.strictEqual(asked, 1);
    await breaking.stop();
    assert.deepStrictEqual((await errorOf(remote.threads.list())).slice(0, 2), [
      "RemoteError",
      "unreachable",
    ]);
    await remote.close();
  });

  it("is refused without a token that is good, and ends when its token is revoked", async () => {
    for (const given of [{}, { token: "nope" }]) {
      assert.deepStrictEqual(
        (await errorOf(connectNest({ url: server.url, ...given }))).slice(0, 2),
        ["RemoteError", "unauthorized"],
      );
    }
    const phone = await nest.tokens.create({ label: "phone" });
    const remote = await connectNest({ url: server.url, token: phone.token });
    const listed = await nest.tokens.list();
    assert.deepInclude(listed, { id: phone.id, label: "phone", createdAt: phone.createdAt });
    assert.notInclude(JSON.stringify(listed), phone.token);

    let ended: unknown;
    const reading = (async () => {
      for await (const _ of remote.events({ after: "now" })) {
        // It waits for the next.
      }
    })().catch((error: unknown) => {
      ended = error;
    });
    await until(() => server.seen.some(({ path }) => path.startsWith("/events?")));
    assert.isTrue(await nest.tokens.revoke(phone.id));
    assert.isFalse(await nest.tokens.revoke(phone.id));
    assert.deepStrictEqual((await errorOf(remote.threads.list())).slice(0, 2), [
      "RemoteError",
      "unauthorized",
    ]);
    await reading;
    assert.deepInclude(ended, { tag: "RemoteError", reason: "unauthorized" });
    // The others go on.
    assert.isArray(await box.threads.list());
  });

  it("knows the Nest it was made to, and sends another none of its token", async () => {
    const { id } = await nest.environment();
    assert.strictEqual(box.environment.id, id);
    const again = await connectNest({ url: server.url, token: TOKEN, environment: id });
    assert.strictEqual(again.environment.id, id);

    const other = await createNest({ providers: { s: harness.harness }, http: { token: TOKEN } });
    const there = await serve((request) => other.fetch(request));
    assert.deepStrictEqual(
      (await errorOf(connectNest({ url: there.url, token: TOKEN, environment: id }))).slice(0, 2),
      ["RemoteError", "wrong_environment"],
    );
    assert.isTrue(there.seen.every(({ headers }) => headers.authorization === undefined));
    await there.stop();
    await other.close();
  });

  it("tells a proxy before the server its headers, and only a known server its token", async () => {
    const lacking: Array<string> = [];
    const asked: Array<string | null> = [];
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      environment: box.environment.id,
      headers: { "x-gate": "open" },
      fetch: async (input, init) => {
        const { headers, url } = new Request(input, init);
        if (headers.get("x-gate") !== "open") {
          lacking.push(url);
          return new Response("no", { status: 403 });
        }
        asked.push(headers.get("authorization"));
        return fetch(input, init);
      },
    });
    assert.deepStrictEqual(asked, [null, `Bearer ${TOKEN}`]);
    const run = await remote.dispatch({ message: "hello" });
    assert.include(await run.wait(), { status: "succeeded", output: "hello" });
    assert.isEmpty(lacking);
    await remote.close();
  });

  it("says so where no Nest it can speak to answers", async () => {
    const page = await serve(async () => new Response("<html>hi</html>"));
    const newer = await serve(async () =>
      Response.json({
        id: "env_x",
        protocol: 99,
        project: "default",
        presets: [],
        role: "worker",
        head: 0,
      }),
    );
    for (const { url } of [page, newer]) {
      assert.deepStrictEqual((await errorOf(connectNest({ url }))).slice(0, 2), [
        "RemoteError",
        "incompatible",
      ]);
    }
    await page.stop();
    await newer.stop();
    assert.strictEqual((await errorOf(connectNest({ url: "box:3000" })))[1], "unreachable");
    assert.strictEqual((await errorOf(connectNest({ url: page.url })))[1], "unreachable");
  });

  it("says when the events it had are gone", async () => {
    const head = await nest.eventsHead();
    const read = async () => {
      for await (const _ of box.events({ after: head + 1000 })) {
        // Nothing comes.
      }
    };
    assert.deepStrictEqual((await errorOf(read())).slice(0, 2), ["RemoteError", "history_lost"]);
  });

  it("reaches the app's own routes with its token, and no other server's", async () => {
    const response = await box.fetch("/api/projects");
    assert.deepStrictEqual(await response.json(), { for: "laptop" });
    let refused: unknown;
    await box.fetch("https://evil.example/").catch((error: unknown) => {
      refused = error;
    });
    assert.instanceOf(refused, TypeError);
    // Where they are under a path of their own, its last slash may be left out.
    const under = await connectNest({ url: server.url, token: TOKEN, app: `${server.url}/api` });
    assert.strictEqual((await under.fetch("/projects")).status, 401);
    await under.close();
  });

  it("refuses to send what only code beside the run can be given", async () => {
    const options = { message: "hi", workspace: { kind: "worktree", directory: "/tmp" } } as const;
    assert.deepStrictEqual((await errorOf(box.dispatch(options))).slice(0, 2), [
      "InvalidDispatch",
      "invalid_workspace",
    ]);
    const add = defineTool({
      name: "add",
      description: "Adds.",
      input: z.object({ a: z.number() }),
      run: async ({ a }) => String(a + 1),
    });
    const before = server.seen.length;
    // Its types take neither, but they come through a variable.
    for (const [name, code] of [
      ["tools", { tools: [add] }],
      ["check", { check: () => accept() }],
    ] as const) {
      const given = { message: "hi", result: Review, ...code };
      for (const refused of [
        box.dispatch(given),
        box.run(given),
        box.threads.send("thr_any", given),
      ]) {
        const [tag, reason, message] = await errorOf(refused);
        assert.deepStrictEqual([tag, reason], ["InvalidDispatch", "tools_need_worker"]);
        assert.include(message, name);
      }
    }
    const unnamed = definePreset({ instructions: "Be brief." });
    assert.deepStrictEqual((await errorOf(box.dispatch(unnamed, { message: "hi" }))).slice(0, 2), [
      "InvalidDispatch",
      "invalid_preset",
    ]);
    assert.strictEqual(server.seen.length, before);
  });

  it("is held to a preset's access, and to read without one, unless the server lets it raise", async () => {
    const there = await createNest({
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      presets: [review, asking],
      http: { token: TOKEN, raiseAccess: true },
    });
    const at = await serve(there.fetch);
    const trusted = await connectNest({ url: at.url, token: TOKEN });
    const above = (remote: RemoteNest) => [
      remote.dispatch({ message: "hello", access: "workspace" }),
      remote.dispatch(review, { message: "review", access: "full" }),
      remote.dispatch(asking, { message: "hello", permissions: "auto" }),
    ];
    for (const refused of above(box)) {
      assert.deepStrictEqual((await errorOf(refused)).slice(0, 2), [
        "InvalidDispatch",
        "access_raised",
      ]);
    }
    for (const raised of above(trusted)) {
      assert.include(await (await raised).wait(), { status: "succeeded" });
    }
    const lower = await box.dispatch({ message: "hello", access: "none" });
    assert.strictEqual((await lower.status()).access?.level, "none");
    assert.include(await lower.wait(), { status: "succeeded" });
    await trusted.close();
    await at.stop();
    await there.close();
  });

  it("says when a result is not what its schema here takes", async () => {
    // More than its JSON Schema says: the other machine cannot know of it.
    const result = z.object({ score: z.number().refine((score) => score > 5, "Too low.") });
    const settled = await box.run({ message: "review", result });
    assert.isTrue(settled.status === "failed");
    if (settled.status === "failed") {
      assert.strictEqual(settled.error.tag, "NoResult");
      assert.match(settled.error.message, /does not match its schema here: Too low\./);
    }
  });

  it("is ended by close, and by a signal, while the run goes on", async () => {
    hold();
    const remote = await connectNest({ url: server.url, token: TOKEN });
    const run = await remote.dispatch({ message: "hold" });
    const stop = new AbortController();
    const waiting = run.wait({ signal: stop.signal }).catch((error: unknown) => error);
    stop.abort(new Error("no longer"));
    assert.strictEqual(String(await waiting), "Error: no longer");
    const still = errorOf(run.wait());
    await remote.close();
    assert.strictEqual((await still)[0], "Interrupted");
    release();
    assert.include(await (await box.runs.handle(run.id))?.wait(), { output: "held on" });
  });
});

/** A network that `through` stands in: it answers for the server, or lets a request go on. */
const network =
  (through: (path: string, method: string) => Response | Promise<Response> | undefined) =>
  async (...[input, init]: Parameters<typeof fetch>) => {
    const { pathname } = new URL(typeof input === "object" && "url" in input ? input.url : input);
    return (await through(pathname, init?.method ?? "GET")) ?? fetch(input, init);
  };

/** An answer that breaks off in its body. */
const broken = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"run":'));
        controller.error(new Error("The connection broke."));
      },
    }),
    { headers: { "content-type": "application/json" } },
  );

describe("a network in between", () => {
  it("may break an answer off: what reads goes on, what changes something is not known", async () => {
    let bad = 0;
    let to = "";
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      fetch: network((path) => (bad > 0 && path.endsWith(to) && bad-- > 0 ? broken() : undefined)),
    });
    const run = await remote.dispatch({ message: "hello" });
    [bad, to] = [2, "/record"];
    assert.include(await run.wait(), { status: "succeeded", output: "hello" });
    [bad, to] = [1, "/environment"];
    const seen: Array<FeedEvent> = [];
    for await (const feed of remote.runs.follow((await remote.dispatch({ message: "two" })).id)) {
      seen.push(feed);
    }
    assert.isNotEmpty(seen);
    [bad, to] = [1, "/runs"];
    assert.deepStrictEqual((await errorOf(remote.dispatch({ message: "hello" }))).slice(0, 2), [
      "RemoteError",
      "unreachable",
    ]);
    await remote.close();
  });

  it("may be down as a run's events are asked for", async () => {
    let down = false;
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      fetch: network(() => (down ? Promise.reject(new TypeError("fetch failed")) : undefined)),
    });
    const run = await remote.dispatch({ message: "hello" });
    down = true;
    const types: Array<string> = [];
    const reading = (async () => {
      for await (const feed of run.events()) {
        types.push(feed.event.type);
      }
    })();
    await pause(100);
    down = false;
    await reading;
    assert.include(types, "run.succeeded");
    await remote.close();
  });

  it("may lead to another Nest that takes the same token, which does nothing for this one", async () => {
    const other = await createNest({
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      http: { token: TOKEN },
    });
    let swapped = false;
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      fetch: async (input, init) =>
        swapped ? other.fetch(new Request(input, init)) : fetch(input, init),
    });
    swapped = true;
    assert.deepStrictEqual((await errorOf(remote.dispatch({ message: "hello" }))).slice(0, 2), [
      "RemoteError",
      "wrong_environment",
    ]);
    assert.isEmpty(await other.runs.list());
    await remote.close();
    await other.close();
  });

  it("is not asked again and again by feeds the server cannot serve", async () => {
    for (const answer of [
      () => new Response("no", { status: 500 }),
      () => new Response("event: error\ndata: {}\n\n"),
    ]) {
      let tries = 0;
      const remote = await connectNest({
        url: server.url,
        token: TOKEN,
        fetch: network((path) => {
          if (path !== "/events") {
            return undefined;
          }
          tries++;
          return answer();
        }),
      });
      const feeds = [1, 2, 3, 4].map(() => errorOf(remote.events().next()));
      await pause(2000);
      // Each tries at once, and after a quarter, a half and one second.
      assert.isAtLeast(tries, 8);
      assert.isAtMost(tries, 16);
      await remote.close();
      await Promise.all(feeds);
    }
  });

  it("says no with a proxy's answers, and is not followed to another address", async () => {
    let answer: Response | undefined;
    const redirects: Array<string | undefined> = [];
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      fetch: async (input, init) => {
        redirects.push(init?.redirect);
        return answer ?? fetch(input, init);
      },
    });
    for (const [status, reason] of [
      [502, "unreachable"],
      [418, "refused"],
      [302, "refused"],
    ] as const) {
      answer = new Response("<html>", { status, headers: { location: "https://login.example" } });
      assert.deepStrictEqual((await errorOf(remote.threads.list())).slice(0, 2), [
        "RemoteError",
        reason,
      ]);
    }
    await remote.fetch("/api/projects");
    assert.deepStrictEqual([...new Set(redirects)], ["manual"]);
    await remote.close();
  });

  it("may be down as a dispatch's signal ends: the run is cancelled when it is back", async () => {
    let down = false;
    const remote = await connectNest({
      url: server.url,
      token: TOKEN,
      fetch: network(() => (down ? Promise.reject(new TypeError("fetch failed")) : undefined)),
    });
    const stop = new AbortController();
    const run = await remote.dispatch({ message: "wait", signal: stop.signal });
    down = true;
    stop.abort();
    await pause(100);
    down = false;
    await until(async () => (await nest.runs.read(run.id))?.state === "cancelled");
    await remote.close();
  });
});

describe("a schedule's caller", () => {
  it("is recorded, and may hold itself to the preset's own access", async () => {
    const there = await createNest({
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      presets: [asking],
      http: { token: TOKEN, raiseAccess: true },
    });
    const at = await serve(there.fetch);
    const remote = await connectNest({ url: at.url, token: TOKEN });
    const sam = { kind: "user", id: "sam" } as const;
    const raised = { message: "hello", every: "1 hour", permissions: "auto" } as const;
    const { id, createdBy } = await remote.schedules.create({
      message: "hello",
      every: "1 hour",
      preset: "asking",
      actor: sam,
    });
    assert.deepStrictEqual(createdBy, sam);
    for (const refused of [
      remote.schedules.create({ ...raised, preset: "asking", raiseAccess: false }),
      remote.schedules.update(id, { permissions: "auto" }, { raiseAccess: false }),
    ]) {
      assert.deepStrictEqual((await errorOf(refused)).slice(0, 2), [
        "InvalidDispatch",
        "access_raised",
      ]);
    }
    await remote.schedules.update(id, { permissions: "auto" });
    await remote.close();
    await at.stop();
    await there.close();
  });
});

describe("providers", () => {
  it("are set up and signed in from here only where the server allows it", async () => {
    assert.deepStrictEqual((await errorOf(box.providers.list())).slice(0, 2), [
      "RemoteError",
      "refused",
    ]);
    const there = await createNest({
      providers: { s: harness.harness },
      providerKinds: {
        fake: { label: "Fake", fields: ["home"], make: () => scripted(script).harness },
        acp: {
          label: "ACP",
          fields: ["command", "args", "env"],
          make: () => scripted(script).harness,
        },
      },
      providerRegistry: {
        list: async () => [{ id: "listed", name: "Listed", by: "npx" }],
        resolve: async () => ({
          agent: { id: "listed", name: "Listed", by: "npx" },
          command: "listed",
          args: [],
          env: {},
        }),
      },
      http: { token: TOKEN, manage: true },
    });
    const at = await serve(there.fetch);
    const remote = await connectNest({ url: at.url, token: TOKEN });
    assert.deepStrictEqual(await remote.providers.kinds(), there.providers.kinds());
    const added = await remote.providers.add("work", { kind: "fake", home: "/work" });
    assert.deepInclude(added, { id: "work", home: "/work", enabled: true });
    assert.deepStrictEqual(await remote.providers.list(), await there.providers.list());
    assert.include(await remote.providers.disable("work"), { enabled: false });
    assert.isUndefined(await remote.providers.check("work"));
    assert.include(await remote.providers.enable("work"), { enabled: true });
    assert.include(await remote.providers.check("work"), { name: "work", available: true });
    assert.notProperty(await remote.providers.update("work", { home: null }), "home");
    const shown = { color: "#d97757", modelOrder: ["b", "a"] };
    assert.deepInclude(await remote.providers.update("work", shown), shown);
    assert.deepInclude(await there.providers.list().then((all) => all.at(-1)), shown);
    await remote.providers.reorder(["work", "s"]);
    assert.strictEqual((await remote.providers.list())[0]?.id, "work");
    assert.deepStrictEqual(await remote.providers.page(), await there.providers.page());
    const page = await remote.providers.save({
      type: "favorites",
      models: [{ provider: "s", model: "default" }],
    });
    assert.deepStrictEqual(page, await there.providers.page());

    assert.deepStrictEqual(await remote.providers.registry(), await there.providers.registry());
    const listed = await remote.providers.addFromRegistry("listed");
    assert.include(listed, { id: "listed", label: "Listed" });
    assert.include(await remote.providers.install("listed"), { id: "listed" });

    const states: Array<unknown> = [];
    const watching = (async () => {
      for await (const state of remote.auth.watch("work")) {
        states.push(state);
      }
    })();
    await until(() => states.length > 0);
    assert.deepStrictEqual(states[0], await remote.auth.state("work"));
    assert.deepStrictEqual(states[0], await there.auth.state("work"));
    // It ends with its provider, as in the same process.
    await remote.providers.remove("work");
    await watching;
    assert.strictEqual((await errorOf(remote.providers.remove("work")))[0], "ProviderError");
    await remote.close();
    await at.stop();
    await there.close();
  });
});
