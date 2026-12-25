// Child runs on other machines: an agent of the main Nest hands work to an agent of a box, waits
// for it, steers it and cancels it, while connections drop and processes stop. Both Nests are
// served on ports of this machine. The plain API: no Effect import here.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { createNest, defineAgent } from "@nest/core";
import type { Nest, NestOptions, OrchestrationOptions, Run } from "@nest/core";
import { sqlite } from "@nest/core/storage/sqlite";
import { HarnessFailure, scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";
import { until } from "./plain.ts";
import { errorOf, serve } from "./serving.ts";

const BOX = "box-secret";

const ending: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const end of ending.splice(0).toReversed()) {
    await end();
  }
});

const lastLine = (turn: Turn) => turn.prompt.split("\n").at(-1) ?? "";

/** A box whose worker does as its message says. */
const boxed = async (options: NestOptions = {}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const script = scripted(async (turn) => {
    const said = lastLine(turn);
    if (said === "hold") {
      turn.say("half way");
      await held;
      return "held on";
    }
    if (said === "wait") {
      return new Promise<never>((_, reject) => {
        turn.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (said === "listen") {
      return `heard ${(await turn.steered()).text}`;
    }
    if (said === "ask") {
      const decision = await turn.ask({ kind: "execute", title: "rm -r build" });
      return `it was ${decision?.outcome}`;
    }
    if (said === "break") {
      throw new HarnessFailure("provider", "no disk left");
    }
    turn.emit({ type: "usage", inputTokens: 100, outputTokens: 20, totalTokens: 120 });
    return `box: ${said}`;
  });
  const nest = await createNest({
    harnesses: { far: script.harness },
    models: ["far/m"],
    maxPause: 0,
    http: { token: BOX },
    agents: [
      defineAgent({ name: "worker", access: "full" }),
      defineAgent({ name: "secret-worker" }),
    ],
    ...options,
  });
  const server = await serve(nest.fetch);
  ending.push(async () => {
    release();
    await nest.close();
    await server.stop();
  });
  return { nest, server, script, release: () => release() };
};

type Script = (turn: Turn, call: Call) => Promise<string>;
/** Calls a tool that must not fail, and gives what it answered. */
type Call = (name: string, input: unknown) => Promise<Record<string, any>>;

const callOf =
  (turn: Turn): Call =>
  async (name, input) => {
    const { isError, text, structured } = await turn.callTool(name, input);
    assert.isFalse(isError, text);
    return structured as Record<string, any>;
  };

/** A main Nest whose lead runs `script`. */
const mainOf = async (
  script: Script,
  options: NestOptions = {},
  orchestration: OrchestrationOptions = {},
) => {
  const { harness } = scripted((turn) => script(turn, callOf(turn)));
  const nest = await createNest({
    harnesses: { near: harness },
    models: ["near/m"],
    maxPause: 0,
    lease: 1000,
    agents: [
      defineAgent({
        name: "lead",
        access: "workspace",
        onInterrupted: "resume",
        toolkits: { orchestration: { agents: ["worker"], machines: ["box"], ...orchestration } },
      }),
      defineAgent({ name: "worker" }),
    ],
    ...options,
  });
  const close = () => nest.close();
  ending.push(close);
  return nest;
};

const adding = (nest: Nest, url: string, name = "box") =>
  nest.machines.add(name, { settings: { url }, token: { secret: "env:NEST_TEST_BOX" } });
process.env["NEST_TEST_BOX"] = BOX;

/** Starts `message` on the box and ends its turn; the next turn gives the outcomes it was told. */
const handing =
  (message: string): Script =>
  async (turn, call) => {
    if (lastLine(turn) === "hand it over") {
      const { run } = await call("start_thread", { agent: "worker", machine: "box", message });
      await call("wait_children", { runs: [run] });
      return "waiting";
    }
    return turn.prompt;
  };

const textOf = async (run: Run) => {
  const settled = await run.wait();
  assert.strictEqual(settled.status, "succeeded", JSON.stringify(settled));
  return settled.status === "succeeded" ? settled.text : "";
};

const theOnly = async (nest: Nest, agent: string) => {
  const runs = await nest.runs.list({ agent });
  assert.strictEqual(runs.length, 1);
  const [run] = runs;
  assert.isDefined(run);
  return run;
};

const temporary = async () => {
  const dir = await mkdtemp(join(tmpdir(), "nest-elsewhere-"));
  ending.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "nest.db");
};

describe("a child on another machine", { timeout: 30_000 }, () => {
  it("is started there, waited for, and counted here", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("build it"));
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    const text = await textOf(lead);
    assert.include(text, "box: build it");

    const here = await theOnly(nest, "worker@box");
    assert.strictEqual(here.parentRun, lead.id);
    assert.strictEqual(here.state, "succeeded");
    assert.strictEqual(here.text, "box: build it");
    assert.strictEqual(here.usage?.totalTokens, 120);
    const { rows } = await nest.usage.totals({ rootRun: lead.id });
    assert.strictEqual(rows.find(({ key }) => key === "far/m")?.totalTokens, 120);

    // It may do there what its parent may here, though the agent there may do more.
    const there = await theOnly(box.nest, "worker");
    assert.strictEqual(there.ceiling?.level, "workspace");
    assert.strictEqual(box.script.opened[0]?.access.level, "workspace");
    assert.strictEqual(there.origin.kind === "caller" ? there.origin.actor?.id : "", here.id);
  });

  it("goes on in its thread there with the next message", async () => {
    const box = await boxed();
    const nest = await mainOf(async (turn, call) => {
      if (turn.prompt.includes("hand it over")) {
        const { run, thread } = await call("start_thread", {
          agent: "worker",
          machine: "box",
          message: "first",
        });
        await call("wait_children", { runs: [run], inlineSeconds: 20 });
        const next = await call("send_message", { thread, message: "second" });
        const waited = await call("wait_children", { runs: [next.run], inlineSeconds: 20 });
        const read = await call("read_thread", { thread });
        assert.strictEqual(read.runs.length, 2);
        return String(waited.settled[0].text);
      }
      return "?";
    });
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.strictEqual(await textOf(lead), "box: second");
    const threads = await box.nest.threads.list({ agent: "worker" });
    assert.strictEqual(threads.length, 1);
    assert.strictEqual((await box.nest.runs.list({ agent: "worker" })).length, 2);
  });

  it("is waited for through a restart of this Nest, and begun there once", async () => {
    const box = await boxed();
    const file = await temporary();
    const first = await mainOf(handing("hold"), { storage: sqlite(file) });
    await adding(first, box.server.url);
    const { id } = await first.dispatch("lead", { message: "hand it over" });
    await until(async () => (await box.nest.runs.list({ states: ["running"] })).length === 1);
    await until(async () => (await first.runs.read(id))?.waiting !== undefined);
    await first.close();
    box.release();
    await until(async () => (await box.nest.runs.list({ states: ["succeeded"] })).length === 1);

    const second = await mainOf(handing("hold"), { storage: sqlite(file) });
    await until(async () => (await second.runs.read(id))?.state === "succeeded");
    assert.include((await second.runs.read(id))?.text ?? "", "held on");
    assert.strictEqual((await box.nest.runs.list({})).length, 1);
  });

  it("is begun there once, though the answer to its dispatch was lost", async () => {
    const box = await boxed();
    let lost = 0;
    const flaky = await serve(async (request) => {
      const response = await box.nest.fetch(request);
      if (request.method === "POST" && request.url.endsWith("/runs") && lost++ === 0) {
        throw new Error("the connection dropped");
      }
      return response;
    });
    ending.push(flaky.stop);
    const nest = await mainOf(handing("work"));
    await adding(nest, flaky.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.include(await textOf(lead), "box: work");
    assert.strictEqual(lost, 2);
    assert.strictEqual((await box.nest.runs.list({})).length, 1);
  });

  it("goes on when the machine drops right after it took the dispatch", async () => {
    const box = await boxed();
    let begun = false;
    let dropped = 0;
    const flaky = await serve(async (request) => {
      if (begun && dropped === 0) {
        dropped++;
        throw new Error("the connection dropped");
      }
      const response = await box.nest.fetch(request);
      begun ||= request.method === "POST" && request.url.endsWith("/runs");
      return response;
    });
    ending.push(flaky.stop);
    const nest = await mainOf(handing("work"));
    await adding(nest, flaky.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.include(await textOf(lead), "box: work");
    assert.strictEqual(dropped, 1);
  });

  // Good test. Caught: main's CI: a child failed when its machine dropped right after the dispatch.
  it("is waited for while the machine is away", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("hold"));
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    await until(async () => (await box.nest.runs.list({ states: ["running"] })).length === 1);
    await box.server.stop();
    box.release();
    await until(async () => (await box.nest.runs.list({ states: ["succeeded"] })).length === 1);
    assert.strictEqual((await theOnly(nest, "worker@box")).state, "running");
    await box.server.start();
    assert.include(await textOf(lead), "held on");
  });

  it("is cancelled there with its parent, once the machine hears of it", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("wait"));
    await adding(nest, box.server.url);
    const working = () => box.nest.runs.list({ states: ["running"] });

    const one = await nest.dispatch("lead", { message: "hand it over" });
    await until(async () => (await working()).length === 1);
    await one.cancel({ reason: "enough" });
    await until(async () => (await working()).length === 0);
    const [cancelled] = await box.nest.runs.list({});
    assert.strictEqual(cancelled?.state, "cancelled");

    const two = await nest.dispatch("lead", { message: "hand it over" });
    await until(async () => (await working()).length === 1);
    await box.server.stop();
    await two.cancel();
    assert.strictEqual((await working()).length, 1);
    await box.server.start();
    await until(async () => (await working()).length === 0);
  });

  it("asks here what it asks there", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("ask"));
    await adding(nest, box.server.url);
    const start = async () => {
      const lead = await nest.dispatch("lead", { message: "hand it over", permissions: "ask" });
      await until(async () => (await nest.requests.list()).length === 1);
      const [request] = await nest.requests.list();
      assert.isDefined(request);
      return { lead, request };
    };

    const one = await start();
    assert.strictEqual(one.request.kind, "question");
    assert.include(JSON.stringify(one.request.payload), "rm -r build");
    await nest.requests.answer(one.request.id, { answers: { decision: "allow_once" } });
    assert.include(await textOf(one.lead), "it was allow_once");

    // Answered on the box, it is asked here no more.
    const two = await start();
    const [there] = await box.nest.requests.list();
    await box.nest.requests.answer(there?.id ?? "", { outcome: "reject" });
    assert.include(await textOf(two.lead), "it was reject");
    assert.strictEqual((await nest.requests.list()).length, 0);
  });

  it("is steered there", async () => {
    const box = await boxed();
    const nest = await mainOf(async (_turn, call) => {
      const { run } = await call("start_thread", {
        agent: "worker",
        machine: "box",
        message: "listen",
      });
      await until(async () => {
        const steered = await call("steer_run", { run, message: "left, not right" });
        return steered.outcome === "accepted";
      });
      const waited = await call("wait_children", { runs: [run], inlineSeconds: 20 });
      return String(waited.settled[0].text);
    });
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "go" });
    assert.match(await textOf(lead), /^heard [^]*left, not right$/);
  });

  it("fails here as it failed there", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("break"));
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.match(await textOf(lead), /On box: Run run_\S+ failed/);
    assert.strictEqual((await theOnly(nest, "worker@box")).state, "failed");
  });

  it("is listed with what each machine has, and refused where the host does not let it", async () => {
    const box = await boxed();
    const other = await boxed();
    const gone = await boxed();
    const nest = await mainOf(
      async (turn, call) => {
        const listed = await call("list_agents", {});
        const refusals: Array<string> = [];
        for (const input of [
          { agent: "worker", machine: "other" },
          { agent: "worker", machine: "nowhere" },
          { agent: "secret-worker", machine: "box" },
          { agent: "worker", machine: "box", worktree: true },
          { agent: "worker", machine: "box", model: "far/m" },
          { agent: "only-there" },
        ]) {
          const { isError, text } = await turn.callTool("start_thread", { ...input, message: "x" });
          assert.isTrue(isError, JSON.stringify(input));
          refusals.push(text);
        }
        return JSON.stringify({ listed, refusals });
      },
      {},
      { agents: ["worker", "only-there"], machines: ["box", "gone"] },
    );
    await adding(nest, box.server.url);
    await adding(nest, other.server.url, "other");
    await adding(nest, gone.server.url, "gone");
    await gone.server.stop();
    const lead = await nest.dispatch("lead", { message: "go" });
    const { listed, refusals } = JSON.parse(await textOf(lead));
    assert.deepStrictEqual(listed.machines[0], { machine: "box", agents: ["worker"] });
    assert.strictEqual(listed.machines[1].machine, "gone");
    assert.isString(listed.machines[1].problem);
    assert.strictEqual(listed.machines.length, 2);
    assert.match(refusals[0], /may not start anything on other. You may on: box, gone/);
    assert.match(refusals[1], /may not start anything on nowhere/);
    assert.match(refusals[2], /may not start secret-worker/);
    assert.match(refusals[3], /worktree/);
    assert.match(refusals[4], /may not choose the model/);
    assert.match(refusals[5], /no agent only-there on this machine/);
    assert.strictEqual((await box.nest.runs.list({})).length, 0);

    // It is no agent of this Nest: a client starts nothing on a machine by its name.
    assert.strictEqual(
      (await errorOf(nest.dispatch("worker@box", { message: "x" })))[0],
      "UnknownAgent",
    );
    assert.notInclude(nest.agents, "worker@box");
  });
});
