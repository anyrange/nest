// The plain API, as a user of `nest` sees it: no Effect import here.
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";
import { z } from "zod";

import {
  accept,
  createNest,
  defineAgent,
  defineTool,
  image,
  NestError,
  reject,
  resource,
  result,
  text,
} from "@nest/core";
import type { FeedEvent, Nest, StandardSchemaV1 } from "@nest/core";
import { claude } from "@nest/provider-acp";
import * as GitHub from "@nest/channel-github";
import * as Mcp from "../src/mcp.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { HarnessFailure, scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";

const FAKE_ACP = fileURLToPath(new URL("fixtures/fake-acp-agent.ts", import.meta.url));

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

/** The text of a run's or a steer's input. */
const textOf = (input: unknown) =>
  typeof input === "object" && input !== null && "text" in input ? input.text : undefined;

/** Settles when `signal` aborts: a turn that waits until it is cancelled. */
const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new HarnessFailure("cancelled")), {
      once: true,
    });
  });

const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean): Promise<A> => {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read();
    if (done(value)) {
      return value;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("Timed out waiting.");
};

const lookUp = defineTool({
  name: "look_up",
  description: "Looks a word up.",
  input: z.object({ word: z.string().min(1) }),
  run: async ({ word }, context) => `${word} is in ${context.agent}'s dictionary`,
});

const Review = z.object({
  verdict: z.enum(["approve", "reject"]),
  score: z.number().int(),
});

const review = defineAgent({
  name: "review",
  instructions: "Review the change.",
  result: Review,
  data: z.object({ repo: z.string() }),
  tools: (data) => (data.repo === "acme/app" ? [lookUp] : []),
});

const echo = defineAgent({ name: "echo", instructions: "Echo what you are told." });

const asking = defineAgent({
  name: "asking",
  instructions: "Ask before you edit.",
  permissions: "ask",
});

/** What a review turn waits for before it speaks: a reader of its live deltas, where a test has one. */
let speak: Promise<void> = Promise.resolve();

const script = async (turn: Turn) => {
  const command = lastLine(turn.prompt);
  if (command === "wait") {
    return aborted(turn.signal);
  }
  if (command === "limit") {
    throw new HarnessFailure("usage_limit");
  }
  if (command === "edit") {
    return (await turn.ask({ kind: "edit", title: "Edit README.md" }))?.outcome ?? "released";
  }
  if (command === "review") {
    const names = (await turn.tools()).map(({ name }) => name);
    const found = await turn.callTool("look_up", { word: "nest" });
    await speak;
    turn.say("Looks ");
    turn.say("good.");
    await turn.callTool("submit_result", {
      verdict: "approve",
      score: 3,
      names,
      found: found.text,
    });
    return "Looks good.";
  }
  if (command === "bad input") {
    const refused = await turn.callTool("look_up", { word: "" });
    await turn.callTool("submit_result", { verdict: "reject", score: refused.isError ? 1 : 0 });
    return refused.text;
  }
  return command;
};

let nest: Nest;
const harness = scripted(script);

beforeAll(async () => {
  nest = await createNest({
    harnesses: { s: harness.harness },
    models: ["s"],
    agents: [echo, review, asking],
    // A usage limit fails the run here, rather than pausing it until the model's reset.
    maxPause: 0,
    http: { token: "plain-secret", allowedHosts: ["nest"] },
  });
});

afterAll(() => nest.close());

const thread = () => `t-${randomUUID()}`;

describe("the plain API", () => {
  it("answers with a typed result, from a Zod schema, and tools with Zod input", async () => {
    const run = await nest.dispatch(review, {
      key: thread(),
      message: "review",
      data: { repo: "acme/app" },
    });
    const settled = await run.wait();
    assert.strictEqual(settled.status, "succeeded");
    if (settled.status !== "succeeded") {
      return;
    }
    // Zod strips what its schema does not name.
    assert.deepStrictEqual(settled.output, { verdict: "approve", score: 3 });
    assert.strictEqual(settled.text, "Looks good.");
    assert.strictEqual(settled.model, "s");
  });

  it("gives a tool's Zod issues back to the agent, which can correct its call", async () => {
    const run = await nest.dispatch(review, {
      key: thread(),
      message: "bad input",
      data: { repo: "acme/app" },
    });
    const settled = await run.wait();
    assert.strictEqual(settled.status, "succeeded");
    if (settled.status !== "succeeded") {
      return;
    }
    assert.deepStrictEqual(settled.output, { verdict: "reject", score: 1 });
    assert.match(settled.text, /word/);
  });

  it("fails with a reason, not a throw: every model out, or no result", async () => {
    const limited = await (await nest.dispatch(echo, { key: thread(), message: "limit" })).wait();
    assert.strictEqual(limited.status, "failed");
    if (limited.status === "failed") {
      assert.strictEqual(limited.reason, "models_exhausted");
      assert.deepStrictEqual(
        limited.attempts.map(({ model, kind }) => ({ model, kind })),
        [{ model: "s", kind: "usage_limit" }],
      );
      assert.instanceOf(limited.error, NestError);
    }
    const silent = await (
      await nest.dispatch(review, { key: thread(), message: "hello", data: { repo: "x/y" } })
    ).wait();
    assert.strictEqual(silent.status, "failed");
    if (silent.status === "failed") {
      assert.strictEqual(silent.reason, "no_result");
    }
  });

  it("throws a NestError for misuse: an unknown agent, invalid creation data", async () => {
    const unknown = await nest
      .dispatch("nobody", { key: thread(), message: "hi" })
      .catch((error: unknown) => error);
    assert.instanceOf(unknown, NestError);
    assert.strictEqual(unknown.tag, "UnknownAgent");
    const invalid = await nest
      .dispatch(review, { key: thread(), message: "hi", data: { repo: 42 as never } })
      .catch((error: unknown) => error);
    assert.instanceOf(invalid, NestError);
    assert.strictEqual(invalid.tag, "InvalidDispatch");
  });

  it("streams a run's events as an AsyncIterable, deltas included", async () => {
    let listening = () => {};
    speak = new Promise((resolve) => {
      listening = resolve;
    });
    const run = await nest.dispatch(review, {
      key: thread(),
      message: "review",
      data: { repo: "acme/app" },
    });
    const types: Array<string> = [];
    const deltas: Array<string> = [];
    for await (const { event } of run.events()) {
      // Deltas are live, never stored: the turn speaks once this reader is there to hear it.
      listening();
      types.push(event.type);
      if (event.type === "message.delta") {
        deltas.push(String(event["text"]));
      }
    }
    assert.strictEqual(types[0], "run.started");
    assert.include(types, "message.delta");
    assert.strictEqual(types.at(-1), "run.succeeded");
    assert.deepStrictEqual(deltas, ["Looks ", "good."]);
    speak = Promise.resolve();
    // A later reader starts from the first event too, and has what the store keeps: no deltas.
    const again: Array<string> = [];
    for await (const { event } of run.events()) {
      again.push(event.type);
    }
    assert.deepStrictEqual(
      again,
      types.filter((type) => type !== "message.delta" && type !== "message.started"),
    );
  });

  it("cancels a run when the dispatch's AbortSignal aborts", async () => {
    const controller = new AbortController();
    const run = await nest.dispatch(echo, {
      key: thread(),
      message: "wait",
      signal: controller.signal,
    });
    await until(
      () => run.status(),
      (status) => status.state === "running",
    );
    controller.abort();
    const settled = await run.wait();
    assert.strictEqual(settled.status, "cancelled");
    if (settled.status === "cancelled") {
      assert.deepStrictEqual(settled.by, { kind: "system", id: "nest" });
    }
  });

  it("stops waiting, not the run, when wait's own signal aborts", async () => {
    const run = await nest.dispatch(echo, { key: thread(), message: "wait" });
    const stop = AbortSignal.timeout(20);
    const waited = await run.wait({ signal: stop }).catch((error: unknown) => error);
    assert.instanceOf(waited, DOMException);
    assert.strictEqual((await run.status()).state, "running");
    await run.cancel();
    assert.strictEqual((await run.wait()).status, "cancelled");
  });

  it("waits for approvals, and answers them by the run or by the Nest", async () => {
    const run = await nest.dispatch(asking, { key: thread(), message: "edit" });
    const [request] = await until(
      () => run.requests.pending(),
      (pending) => pending.length === 1,
    );
    assert.deepInclude(request?.payload, { title: "Edit README.md" });
    const all = await nest.requests.list();
    assert.isTrue(all.some((pending) => pending.id === request?.id));
    await run.requests.answer(request?.id ?? "", { outcome: "allow_once" });
    const settled = await run.wait();
    assert.deepInclude(settled, { status: "succeeded", output: "allow_once" });
  });

  it("supersedes a thread's unfinished run with a later dispatch's key", async () => {
    const id = thread();
    const first = await nest.dispatch(echo, { key: id, message: "wait", supersede: "draft" });
    await until(
      () => first.status(),
      (status) => status.state === "running",
    );
    const second = await nest.dispatch(echo, { key: id, message: "fresh", supersede: "draft" });
    assert.deepStrictEqual(await first.wait(), {
      status: "cancelled",
      by: { kind: "system", id: "nest" },
      reason: "superseded",
      supersededBy: second.id,
    });
    assert.deepInclude(await second.wait(), { status: "succeeded", output: "fresh" });
  });

  it("lists, reads, archives and removes threads", async () => {
    const key = thread();
    const first = await nest.dispatch(echo, { key, message: "one", title: "Notes" });
    await first.wait();
    await (await nest.dispatch(echo, { key, message: "two" })).wait();
    const id = first.thread;
    const listed = (await nest.threads.list({ agent: "echo" })).find((t) => t.id === id);
    assert.deepInclude(listed, { title: "Notes", key, runs: 2, archived: false });
    const detail = await nest.threads.read(id);
    assert.deepStrictEqual(
      detail?.transcript.map(({ message, text }) => [message, text]),
      [
        ["one", "one"],
        ["two", "two"],
      ],
    );
    await nest.threads.archive(id);
    assert.isUndefined((await nest.threads.list()).find((t) => t.id === id));
    assert.isDefined((await nest.threads.list({ archived: true })).find((t) => t.id === id));
    await nest.threads.unarchive(id);
    await nest.threads.remove(id);
    assert.isUndefined(await nest.threads.read(id));
    // Its key is free again: the next dispatch with it starts a new thread.
    const again = await nest.dispatch(echo, { key, message: "three" });
    assert.notStrictEqual(again.thread, id);
    await again.wait();
  });

  it("finds a run by its ID", async () => {
    const run = await nest.dispatch(echo, { key: thread(), message: "found" });
    await run.wait();
    const found = await nest.run(run.id);
    assert.deepInclude(await found?.wait(), { status: "succeeded", output: "found" });
    assert.isUndefined(await nest.run("run_nope"));
  });

  it("reads and follows a run's events without taking it up", async () => {
    const run = await nest.dispatch(asking, { key: thread(), message: "edit" });
    const followed: Array<string> = [];
    let answered = false;
    for await (const item of nest.runs.follow(run.id)) {
      const { event } = item;
      // Live events (deltas, a message's start) come too; the store keeps the rest.
      if (!("live" in item)) {
        followed.push(event.type);
      }
      // Answered once the follower has seen the request: the rest comes as it is written.
      if (event.type === "request.opened" && !answered) {
        answered = true;
        const [request] = await run.requests.pending();
        await run.requests.answer(request?.id ?? "", { outcome: "allow_once" });
      }
    }
    const stored = await nest.runs.events(run.id);
    assert.deepStrictEqual(
      followed,
      stored.map(({ event }) => event.type),
    );
    assert.strictEqual(followed.at(-1), "run.succeeded");
    assert.deepInclude(await nest.runs.read(run.id), { state: "succeeded", text: "allow_once" });
    assert.isUndefined(await nest.runs.read("run_nope"));
    // A run read back by its ID streams its log's events, to the end.
    const events: Array<string> = [];
    for await (const { event } of (await nest.run(run.id))?.events() ?? []) {
      events.push(event.type);
    }
    assert.deepStrictEqual(events, followed);
    // A follow of no run throws; an aborted one stops.
    const missing = await (async () => {
      for await (const _ of nest.runs.follow("run_nope")) {
        // nothing
      }
    })().catch((error: unknown) => error);
    assert.instanceOf(missing, NestError);
    assert.strictEqual(missing.tag, "UnknownRun");
    const waiting = await nest.dispatch(echo, { key: thread(), message: "wait" });
    const stop = new AbortController();
    const stopped = (async () => {
      for await (const { event } of nest.runs.follow(waiting.id, { signal: stop.signal })) {
        if (event.type === "attempt.started") {
          stop.abort();
        }
      }
    })().catch((error: unknown) => error);
    assert.instanceOf(await stopped, DOMException);
    await waiting.cancel();
  });

  it("serves its HTTP routes as a Web handler, behind its token", async () => {
    const response = await nest.fetch(
      new Request("http://nest/agents/echo/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer plain-secret" },
        body: JSON.stringify({ message: "over http", key: thread() }),
      }),
    );
    assert.strictEqual(response.status, 200);
    const body = (await response.json()) as { run: string; thread: string; output: unknown };
    assert.strictEqual(body.output, "over http");
    assert.match(body.thread, /^thr_/);
    const read = await nest.fetch(
      new Request(`http://nest/runs/${body.run}`, {
        headers: { authorization: "Bearer plain-secret" },
      }),
    );
    assert.strictEqual(read.status, 200);
    assert.strictEqual((await nest.fetch(new Request(`http://nest/runs/${body.run}`))).status, 401);
  });
});

describe("a plain Nest closing", () => {
  it("leaves its unfinished runs in the store, for the next worker to resume or report", async () => {
    const database = join(mkdtempSync(join(tmpdir(), "nest-plain-")), "nest.db");
    const reporting = defineAgent({
      name: "reporting",
      instructions: "Echo.",
      onInterrupted: "report",
    });
    const options = (turn: (turn: Turn) => Promise<string>) => ({
      harnesses: { s: scripted(turn).harness },
      models: ["s"],
      agents: [echo, reporting],
      storage: sqlite(database),
    });
    const first = await createNest(options(script));
    const resumed = await first.dispatch(echo, { key: thread(), message: "wait" });
    const reported = await first.dispatch(reporting, { key: thread(), message: "wait" });
    for (const run of [resumed, reported]) {
      await until(
        () => run.status(),
        (status) => status.state === "running",
      );
    }
    await first.close();
    // The next worker on the store takes them up: echo resumes, reporting reports.
    const next = await createNest(options(async () => "resumed"));
    try {
      assert.deepInclude(await (await next.run(resumed.id))?.wait(), {
        status: "succeeded",
        output: "resumed",
      });
      assert.deepStrictEqual(await (await next.run(reported.id))?.wait(), {
        status: "interrupted",
      });
    } finally {
      await next.close();
    }
  });
});

describe("plain options", () => {
  it("are checked when Nest starts, with a NestError naming the fix", async () => {
    const nameless = await createNest({
      harnesses: {},
      agents: [echo, echo],
    }).catch((error: unknown) => error);
    assert.instanceOf(nameless, NestError);
    assert.strictEqual(nameless.tag, "InvalidOptions");
    assert.match(nameless.message, /echo/);
  });

  it("refuse a Standard Schema without JSON Schema, naming the libraries that have it", () => {
    const handmade: StandardSchemaV1<string> = {
      "~standard": {
        version: 1,
        vendor: "handmade",
        validate: (value) =>
          typeof value === "string" ? { value } : { issues: [{ message: "Not a string" }] },
      },
    };
    assert.throws(
      () => defineAgent({ name: "lost", instructions: "Hi.", result: handmade }),
      /handmade schema gives no JSON Schema[\s\S]*Zod 4\.2[\s\S]*toStandardJsonSchema/,
    );
    assert.throws(
      () =>
        defineTool({
          name: "lost",
          description: "Lost.",
          input: handmade,
          run: async () => "never",
        }),
      /no JSON Schema/,
    );
  });
});

describe("nest/github's plain handler", () => {
  const secret = "It's a Secret to Everybody";
  const deliver = (body: string, options: { event?: string; secret?: string } = {}) =>
    new Request("http://nest/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": options.event ?? "issues",
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": `sha256=${createHmac("sha256", options.secret ?? secret)
          .update(body)
          .digest("hex")}`,
      },
      body,
    });

  it("verifies a delivery, and dispatches from it with an async handle", async () => {
    const github = GitHub.handler({
      secret,
      handle: async (delivery) => {
        const issue = GitHub.issueOf(delivery);
        if (delivery.event !== "issues" || issue === undefined) {
          return { ignored: delivery.event };
        }
        const run = await nest.dispatch(echo, {
          key: GitHub.key(issue),
          message: delivery.payload.issue.title,
          idempotencyKey: delivery.delivery,
        });
        return { run: run.id };
      },
    });
    const body = JSON.stringify({
      action: "opened",
      issue: { number: 7, title: "from github" },
      repository: { name: "app", owner: { login: "acme" } },
    });
    const response = await github(deliver(body));
    assert.strictEqual(response.status, 200);
    const { run } = (await response.json()) as { run: string };
    assert.deepInclude(await (await nest.run(run))?.wait(), { output: "from github" });
    assert.strictEqual((await github(deliver(body, { secret: "wrong" }))).status, 401);
    assert.strictEqual((await github(new Request("http://nest/github"))).status, 405);
    const ping = await github(
      deliver(JSON.stringify({ zen: "Keep it simple." }), { event: "ping" }),
    );
    assert.strictEqual(ping.status, 200);
  });

  it("answers 500, with nothing of the error, when handle throws", async () => {
    const github = GitHub.handler({
      secret,
      handle: async () => {
        throw new Error("secret detail");
      },
    });
    const response = await github(deliver(JSON.stringify({ action: "opened" })));
    assert.strictEqual(response.status, 500);
    assert.notInclude(await response.text(), "secret detail");
  });
});

describe("nest/mcp's plain handler", () => {
  it("serves Nest's MCP tools to a bearer of the token", async () => {
    const mcp = Mcp.handler(nest, { token: "secret", allowedHosts: ["nest"] });
    const call = (authorization?: string) =>
      mcp(
        new Request("http://nest/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    assert.strictEqual((await call()).status, 401);
    assert.strictEqual((await call("Bearer wrong")).status, 401);
    const listed = await call("Bearer secret");
    assert.strictEqual(listed.status, 200);
    assert.include(await listed.text(), "list_agents");
  });
});

describe("what a review agent needs, plainly", () => {
  const Finding = z.object({ path: z.string(), line: z.number().int() });

  it("a check rejects through the agent, corrects, and runs commands in the workspace", async () => {
    const contexts: Array<{ attempt: number; final: boolean; repo: string; out: string }> = [];
    const grounded = defineAgent({
      name: "grounded",
      instructions: "Find one thing.",
      result: Finding,
      data: z.object({ repo: z.string() }),
      check: async (finding, context) => {
        const ran = await context.workspace.exec("echo $GREETING", { env: { GREETING: "hi" } });
        contexts.push({
          attempt: context.attempt,
          final: context.final,
          repo: context.data.repo,
          out: ran.output.trim(),
        });
        if (finding.line < 1) {
          return reject(`line ${finding.line} is not a line`);
        }
        return accept({ ...finding, path: finding.path.toLowerCase() });
      },
    });
    const reporting = defineAgent({
      name: "reporting",
      instructions: "Work.",
      models: [{ model: "s/deep", effort: "high" }],
    });
    const harness = scripted(async (turn) => {
      if (turn.prompt.includes("is not a line")) {
        await turn.callTool("submit_result", { path: "SRC/App.ts", line: 3 });
        return "Fixed.";
      }
      if (lastLine(turn.prompt) === "find") {
        await turn.callTool("submit_result", { path: "SRC/App.ts", line: 0 });
        return "Found.";
      }
      await turn.callTool("report_problem", { problem: "No README." });
      turn.emit({ type: "usage", totalTokens: 7 });
      return `effort ${turn.effort}`;
    });
    const plain = await createNest({
      harnesses: { s: harness.harness },
      models: ["s"],
      agents: [grounded, reporting],
      maxPause: 0,
    });
    try {
      const run = await plain.dispatch(grounded, {
        key: thread(),
        message: "find",
        data: { repo: "acme/app" },
      });
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      if (settled.status === "succeeded") {
        assert.deepStrictEqual(settled.output, { path: "src/app.ts", line: 3 });
      }
      assert.deepStrictEqual(contexts, [
        { attempt: 1, final: false, repo: "acme/app", out: "hi" },
        { attempt: 2, final: true, repo: "acme/app", out: "hi" },
      ]);
      const events: Array<FeedEvent> = [];
      for await (const event of run.events()) {
        events.push(event);
      }
      assert.isTrue(events.some(({ event }) => event.type === "result.rejected"));

      const reported = await plain.dispatch(reporting, { key: thread(), message: "work" });
      const done = await reported.wait();
      assert.strictEqual(done.status === "succeeded" && done.text, "effort high");
      assert.strictEqual(done.status === "succeeded" && done.usage?.totalTokens, 7);
      const status = await reported.status();
      assert.deepStrictEqual(
        status.problems.map(({ problem }) => problem),
        ["No README."],
      );
    } finally {
      await plain.close();
    }
  });

  it("gives each run's tools and check the data of its own dispatch", async () => {
    const seen: Array<unknown> = [];
    const prompts: Array<string> = [];
    const note = defineTool({
      name: "note",
      description: "Notes it.",
      input: z.object({}),
      run: async (_input, context) => {
        seen.push(["tool", context.data, context.runData]);
        return "Noted.";
      },
    });
    const batched = defineAgent({
      name: "batched",
      instructions: "Report.",
      data: z.object({ repo: z.string() }),
      runData: z.object({ batch: z.string(), late: z.boolean().default(false) }),
      result: z.object({ ok: z.boolean() }),
      tools: [note],
      check: (_value, context) => {
        const given: { batch: string; late: boolean } | undefined = context.runData;
        seen.push(["check", context.data.repo, given?.batch]);
        return accept();
      },
    });
    const bare = defineAgent({ name: "bare", instructions: "Work." });
    const harness = scripted(async (turn) => {
      prompts.push(turn.prompt);
      await turn.callTool("note", {});
      await turn.callTool("submit_result", { ok: true });
      return "Done.";
    });
    const plain = await createNest({
      harnesses: { s: harness.harness },
      models: ["s"],
      agents: [batched, bare],
    });
    try {
      const key = thread();
      const data = { repo: "acme/app" };
      const first = await plain.dispatch(batched, {
        key,
        message: "one",
        data,
        runData: { batch: "b-41" },
      });
      // Queued behind it: neither reads the other's.
      const second = await plain.dispatch(batched, {
        key,
        message: "two",
        runData: { batch: "b-42" },
      });
      const third = await plain.dispatch(batched, { key, message: "three" });
      for (const run of [first, second, third]) {
        assert.strictEqual((await run.wait()).status, "succeeded");
      }
      assert.deepStrictEqual(seen, [
        ["tool", data, { batch: "b-41", late: false }],
        ["check", "acme/app", "b-41"],
        ["tool", data, { batch: "b-42", late: false }],
        ["check", "acme/app", "b-42"],
        ["tool", data, undefined],
        ["check", "acme/app", undefined],
      ]);
      // Recorded as it was given, and never told to the model.
      assert.deepStrictEqual((await second.status()).runData, { batch: "b-42" });
      assert.isFalse(prompts.some((prompt) => prompt.includes("b-42")));

      const reasonOf = (dispatched: Promise<unknown>) =>
        dispatched.then(
          () => "none",
          (error: unknown) => (error instanceof NestError ? error.reason : "other"),
        );
      assert.strictEqual(
        await reasonOf(plain.dispatch("batched", { key, message: "x", runData: { batch: 1 } })),
        "invalid_run_data",
      );
      assert.strictEqual(
        await reasonOf(plain.dispatch("bare", { message: "x", runData: { batch: "1" } })),
        "no_run_data_schema",
      );
      // A `limit` is a count, whatever number it is.
      const count = async (limit: number) => (await plain.runs.list({ limit })).length;
      assert.deepStrictEqual(
        [await count(2), await count(1.5), await count(0), await count(-1), await count(Infinity)],
        [2, 1, 0, 0, 3],
      );
    } finally {
      await plain.close();
    }
  });

  it("a tool runs commands in the run's workspace, with the model's values in its env", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "nest-workspace-")));
    const readBack = defineTool({
      name: "read_back",
      description: "Says a value back from the workspace.",
      input: z.object({ value: z.string() }),
      run: async ({ value }, context) => {
        const ran = await context.workspace.exec('printf "%s in %s" "$VALUE" "$(pwd)"', {
          env: { VALUE: value },
        });
        return `${ran.output} (${context.workspace.path})`;
      },
    });
    const inDirectory = defineAgent({
      name: "boxed",
      instructions: "Read back.",
      workspace: { path: directory },
      tools: [readBack],
    });
    const outside = defineAgent({ name: "unboxed", instructions: "Read back.", tools: [readBack] });
    const harness = scripted(
      async (turn) => (await turn.callTool("read_back", { value: "$(touch pwned); `x`" })).text,
    );
    const plain = await createNest({
      harnesses: { s: harness.harness },
      models: ["s"],
      agents: [inDirectory, outside],
      maxPause: 0,
    });
    try {
      const boxed = await (
        await plain.dispatch(inDirectory, { key: thread(), message: "x" })
      ).wait();
      assert.strictEqual(boxed.status, "succeeded");
      const text = boxed.status === "succeeded" ? (boxed.text ?? "") : "";
      const [said = "", workspace = ""] = /^(.*) in .* \((.*)\)$/.exec(text)?.slice(1) ?? [];
      // The value is the command's data, never its code.
      assert.strictEqual(said, "$(touch pwned); `x`");
      assert.strictEqual(workspace, directory);
      assert.isTrue(text.includes(` in ${directory} (`));
      assert.isFalse(existsSync(join(directory, "pwned")));
      // An agent that names no workspace works in the current directory.
      const unboxed = await (await plain.dispatch(outside, { key: thread(), message: "x" })).wait();
      const current = unboxed.status === "succeeded" ? unboxed.text : "";
      assert.isTrue(current.endsWith(`(${process.cwd()})`), current);
    } finally {
      await plain.close();
    }
  });

  it("a run of the Claude preset says the model and effort it ran on, as the agent names them", async () => {
    const plain = await createNest({
      harnesses: { claude: claude({ command: process.execPath, args: [FAKE_ACP] }) },
      models: [{ model: "claude/opus", effort: "high" }],
      agents: [echo],
      maxPause: 0,
    });
    try {
      const run = await plain.dispatch(echo, { key: thread(), message: "hello" });
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      const said = settled.status === "succeeded" ? JSON.parse(settled.text) : {};
      assert.strictEqual(said.model, "opus");
      assert.strictEqual(said.effort, "high");
      const status = await run.status();
      assert.strictEqual(status.model, "claude/opus");
      assert.deepStrictEqual(status.settings, {
        model: "opus",
        modelName: "Opus",
        effort: "high",
        effortName: "High",
      });
      const events: Array<FeedEvent["event"]> = [];
      for await (const { event } of run.events()) {
        events.push(event);
      }
      assert.deepInclude(events, {
        type: "session.updated",
        model: "opus",
        modelName: "Opus",
        effort: "high",
        effortName: "High",
      });
    } finally {
      await plain.close();
    }
  });
});

describe("steering and attachments, plainly", () => {
  /** A turn that waits for a steer, and one that tells its input. */
  const steerable = async (turn: Turn) => {
    const command = lastLine(turn.prompt);
    if (command === "await-steer") {
      return `steered: ${(await turn.steered()).text}`;
    }
    return JSON.stringify({ prompt: turn.prompt, attachments: turn.attachments });
  };

  /** The run's first `turn.started`, once the run is in its turn. */
  const turnStarted = async (run: { events(): AsyncIterableIterator<FeedEvent> }) => {
    for await (const { event } of run.events()) {
      if (event.type === "turn.started") {
        return event["turn"];
      }
    }
    throw new Error("The run ended before its turn started.");
  };

  it("adds a steer to the turn in progress, and logs it on that turn", async () => {
    const plain = await createNest({
      harnesses: { s: scripted(steerable).harness },
      models: ["s"],
      agents: [echo],
    });
    try {
      const run = await plain.dispatch(echo, { key: thread(), message: "await-steer" });
      const turn = await turnStarted(run);
      const steered = await run.steer("go left", { idempotencyKey: "left" });
      assert.strictEqual(steered.outcome, "accepted");
      // Asked again, it is the same steer, and the store tells of it.
      assert.deepStrictEqual(await run.steer("go left", { idempotencyKey: "left" }), steered);
      const kept = await plain.steers.read(steered.steer);
      assert.deepStrictEqual([kept?.status, kept?.turn], ["accepted", turn]);
      assert.deepStrictEqual(
        (await plain.steers.list({ run: run.id })).map((each) => each.id),
        [steered.steer],
      );
      assert.isUndefined(await plain.steers.read("str_none"));
      const settled = await run.wait();
      assert.strictEqual(settled.status === "succeeded" && settled.text, "steered: go left");
      const stored = await plain.runs.events(run.id);
      assert.deepInclude(
        stored.map(({ event }) => ({
          type: event.type,
          turn: event["turn"],
          text: textOf(event["input"]),
        })),
        { type: "turn.steered", turn, text: "go left" },
      );
    } finally {
      await plain.close();
    }
  });

  it("gives attachments to a harness that takes them, and lists them for one that does not", async () => {
    const attachments = [
      { path: "docs/plan.md", mediaType: "text/markdown" },
      { url: "https://example.com/shot.png", name: "Screenshot" },
    ];
    const taking = await createNest({
      harnesses: { s: scripted(steerable).harness },
      models: ["s"],
      agents: [echo],
    });
    const listing = await createNest({
      harnesses: { s: scripted(steerable, { attachments: false }).harness },
      models: ["s"],
      agents: [echo],
    });
    try {
      const run = await taking.dispatch(echo, { key: thread(), message: "look", attachments });
      const settled = await run.wait();
      const told = (settled.status === "succeeded" ? JSON.parse(settled.text) : {}) as {
        prompt: string;
        attachments: unknown;
      };
      assert.deepStrictEqual(told.attachments, attachments);
      assert.notInclude(told.prompt, "Attached:");
      // The run's log keeps them.
      assert.deepInclude((await run.status()).input, { attachments });

      const listed = await listing.dispatch(echo, {
        key: thread(),
        message: "look",
        attachments,
      });
      const answered = await listed.wait();
      const heard = (answered.status === "succeeded" ? JSON.parse(answered.text) : {}) as {
        prompt: string;
        attachments: unknown;
      };
      assert.deepStrictEqual(heard.attachments, []);
      assert.isTrue(
        heard.prompt.endsWith(
          "look\n\nAttached:\n- plan.md (text/markdown): docs/plan.md\n- Screenshot: https://example.com/shot.png",
        ),
      );

      // Attachments are checked, as creation data is.
      const refused = await taking
        .dispatch(echo, {
          key: thread(),
          message: "look",
          attachments: [{ file: "x" } as never],
        })
        .catch((error: unknown) => error);
      assert.instanceOf(refused, NestError);
      assert.match(String(refused.message), /attachments are not valid/);
    } finally {
      await taking.close();
      await listing.close();
    }
  });
});

describe("rich tool results and kept attachments, plainly", () => {
  const pixel = Buffer.from("png bytes").toString("base64");

  const screenshot = defineTool({
    name: "screenshot",
    description: "Shows the page.",
    input: z.object({ page: z.string() }),
    run: async ({ page }) =>
      result(
        [
          text(`The ${page} page:`),
          image(pixel, "image/png"),
          resource({ uri: `file:///${page}.log`, mimeType: "text/plain", text: "ok" }),
        ],
        { structured: { page } },
      ),
  });

  const looking = defineAgent({
    name: "looking",
    instructions: "Look at the page.",
    tools: [screenshot],
  });

  /** Calls the tool, and tells what it was given: the outcome, and the attachments. */
  const telling = async (turn: Turn) => {
    const outcome = await turn.callTool("screenshot", { page: "home" });
    return JSON.stringify({ outcome, attachments: turn.attachments });
  };

  it("gives a tool's blocks to the harness, and kept bytes by their id", async () => {
    const plain = await createNest({
      harnesses: { s: scripted(telling).harness },
      models: ["s"],
      agents: [looking],
    });
    try {
      const kept = await plain.attachments.put({ bytes: "Some notes.", name: "notes.md" });
      assert.deepInclude(await plain.attachments.meta(kept.id), {
        name: "notes.md",
        mediaType: "text/markdown",
      });
      assert.strictEqual(
        Buffer.from((await plain.attachments.get(kept.id))?.bytes ?? []).toString(),
        "Some notes.",
      );
      assert.deepStrictEqual(
        (await plain.attachments.list()).map(({ id }) => id),
        [kept.id],
      );
      const run = await plain.dispatch(looking, {
        key: thread(),
        message: "look",
        attachments: [{ id: kept.id }, { data: pixel, mediaType: "image/png" }],
      });
      const settled = await run.wait();
      assert.strictEqual(settled.status, "succeeded");
      const told = JSON.parse(settled.status === "succeeded" ? settled.text : "{}");
      assert.deepStrictEqual(told.outcome.content, [
        { type: "text", text: "The home page:" },
        { type: "image", data: pixel, mimeType: "image/png" },
        {
          type: "resource",
          resource: { uri: "file:///home.log", mimeType: "text/plain", text: "ok" },
        },
      ]);
      assert.deepStrictEqual(told.outcome.structured, { page: "home" });
      assert.isFalse(told.outcome.isError);
      assert.include(told.outcome.text, "The home page:");
      assert.deepStrictEqual(told.attachments, [
        {
          data: Buffer.from("Some notes.").toString("base64"),
          mediaType: "text/markdown",
          name: "notes.md",
        },
        { data: pixel, mediaType: "image/png" },
      ]);
      assert.isTrue(await plain.attachments.remove(kept.id));
      assert.isUndefined(await plain.attachments.get(kept.id));
      await plain
        .dispatch(looking, { key: thread(), message: "look", attachments: [{ id: kept.id }] })
        .then(
          () => assert.fail("A dispatch naming a removed attachment was taken."),
          (error: unknown) => {
            assert.instanceOf(error, NestError);
            assert.match(String(error), /attachment/);
          },
        );
    } finally {
      await plain.close();
    }
  });
});
