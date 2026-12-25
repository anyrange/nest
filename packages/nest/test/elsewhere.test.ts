// Child runs on other machines: an agent of the main Nest hands work to a preset of a box, waits
// for it, answers it, steers it and cancels it, while connections drop and processes stop. Both Nests are
// served on ports of this machine. The plain API: no Effect import here.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { createNest, definePreset } from "@nest/core";
import type { Nest, NestOptions, DelegationOptions, Run } from "@nest/core";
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
    if (said === "choose") {
      const answer = await turn.question({
        questions: [{ id: "colour", prompt: "Which colour?" }],
      });
      return `painted ${answer?.answers.colour}`;
    }
    if (said === "break") {
      throw new HarnessFailure("provider", "no disk left");
    }
    turn.emit({ type: "usage", inputTokens: 100, outputTokens: 20, totalTokens: 120 });
    return `box: ${said}`;
  });
  const nest = await createNest({
    providers: { far: script.harness },
    model: { provider: "far", model: "m" },
    maxPause: 0,
    http: { token: BOX },
    presets: [definePreset({ name: "worker", access: "full" })],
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
  delegation: DelegationOptions = {},
) => {
  const { harness } = scripted((turn) => script(turn, callOf(turn)));
  const nest = await createNest({
    providers: { near: harness },
    model: { provider: "near", model: "m" },
    maxPause: 0,
    lease: 1000,
    presets: [
      definePreset({
        name: "lead",
        access: "workspace",
        onInterrupted: "resume",
        toolkits: { delegation: { preset: "worker", machines: ["box"], ...delegation } },
      }),
      definePreset({ name: "worker" }),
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

/** Hands `task` to the box and ends its turn; the next turn gives the outcomes it was told. */
const handing =
  (task: string, mode: "async" | "wait" = "wait"): Script =>
  async (turn, call) => {
    if (lastLine(turn) === "hand it over") {
      await call("delegate", { machine: "box", task, mode });
      return "waiting";
    }
    return turn.prompt;
  };

const textOf = async (run: Run) => {
  const settled = await run.wait();
  assert.strictEqual(settled.status, "succeeded", JSON.stringify(settled));
  return settled.status === "succeeded" ? settled.text : "";
};

/** The one run of a preset, or of the job that stands for one elsewhere. */
const theOnly = async (
  nest: Nest,
  which: { readonly preset: string } | { readonly job: string },
) => {
  const runs = await nest.runs.list(which);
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

    const here = await theOnly(nest, { job: "worker@box" });
    assert.strictEqual(here.parentRun, lead.id);
    assert.strictEqual(here.state, "succeeded");
    assert.strictEqual(here.text, "box: build it");
    assert.strictEqual(here.usage?.totalTokens, 120);
    const { rows } = await nest.usage.totals({ rootRun: lead.id });
    assert.strictEqual(
      rows.find(({ provider, model }) => provider === "far" && model === "m")?.totalTokens,
      120,
    );

    // It may do there what its parent may here, though the preset there may do more.
    const there = await theOnly(box.nest, { preset: "worker" });
    assert.strictEqual(there.ceiling?.level, "workspace");
    assert.strictEqual(box.script.opened[0]?.access.level, "workspace");
    assert.strictEqual(there.origin.kind === "caller" ? there.origin.actor?.id : "", here.id);
  });

  it("ends or asks as any child does: its parent's thread is told, and answers", async () => {
    const box = await boxed();
    const nest = await mainOf(async (turn, call) => {
      if (turn.prompt.includes("What you started asks")) {
        const { questions } = await call("pending_request", {});
        await call("pending_request", {
          request: questions[0].request,
          answers: { colour: "blue" },
        });
        return "answered";
      }
      return handing("choose", "async")(turn, call);
    });
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over", permissions: "ask" });
    assert.strictEqual(await textOf(lead), "waiting");
    const runs = await until(
      () => nest.runs.list({ thread: lead.thread }),
      (all) => all.length === 3 && all.every(({ state }) => state === "succeeded"),
    );
    assert.strictEqual(runs[1]?.text, "answered");
    assert.include(runs[0]?.text ?? "", "painted blue");
  });

  it("goes on in its thread there with the next message", async () => {
    const box = await boxed();
    let thread = "";
    const nest = await mainOf(async (turn, call) => {
      if (turn.prompt.includes("box: second")) {
        const { transcript } = await call("thread_read", { thread });
        return `${transcript.length} of them`;
      }
      if (turn.prompt.includes("box: first")) {
        await call("thread_send", { thread, message: "second", reply: "wait" });
        return "waiting";
      }
      ({ thread } = await call("delegate", { machine: "box", task: "first", mode: "wait" }));
      return "waiting";
    });
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.strictEqual(await textOf(lead), "2 of them");
    assert.strictEqual((await box.nest.threads.list()).length, 1);
    assert.strictEqual((await box.nest.runs.list({ preset: "worker" })).length, 2);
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
    assert.strictEqual((await theOnly(nest, { job: "worker@box" })).state, "running");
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
    const nest = await mainOf(async (turn, call) => {
      if (lastLine(turn) !== "go") {
        return /heard [^]*/.exec(turn.prompt)?.[0] ?? "";
      }
      const { thread } = await call("delegate", { machine: "box", task: "listen", mode: "wait" });
      const input = { thread, message: "left, not right", mode: "steer" };
      await until(async () => {
        const { structured } = await turn.callTool("thread_send", input);
        return (structured as { readonly outcome?: string } | undefined)?.outcome === "accepted";
      });
      return "waiting";
    });
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "go" });
    assert.match(await textOf(lead), /^heard [^]*left, not right/);
  });

  it("fails here as it failed there", async () => {
    const box = await boxed();
    const nest = await mainOf(handing("break"));
    await adding(nest, box.server.url);
    const lead = await nest.dispatch("lead", { message: "hand it over" });
    assert.match(await textOf(lead), /On box: Run run_\S+ failed/);
    assert.strictEqual((await theOnly(nest, { job: "worker@box" })).state, "failed");
  });

  it("chooses its model and a worktree there, and has what the host's function gives", async () => {
    const seen: Array<unknown> = [];
    // A repository of its own: the worktree would be one of Nest's else.
    const repo = await mkdtemp(join(tmpdir(), "nest-box-"));
    ending.push(() => rm(repo, { recursive: true, force: true }));
    const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, ...identity, "commit", "-q", "--allow-empty", "-m", "one"]);
    const box = await boxed({ cwd: repo });
    const nest = await mainOf(
      async (turn, call) => {
        if (lastLine(turn) !== "go") {
          return "heard";
        }
        await call("delegate", {
          machine: "box",
          task: "build",
          mode: "wait",
          target: { provider: "far", model: "m" },
          access: "none",
          isolation: "worktree",
        });
        return "waiting";
      },
      {},
      {
        data: (_parent, at) => {
          seen.push(at);
          return undefined;
        },
      },
    );
    await adding(nest, box.server.url);
    await textOf(await nest.dispatch("lead", { message: "go" }));
    const there = await theOnly(box.nest, { preset: "worker" });
    assert.deepStrictEqual(there.models, [{ provider: "far", model: "m" }]);
    assert.strictEqual(there.access?.level, "none");
    assert.strictEqual(there.workspace, "worktree");
    assert.deepStrictEqual(seen, [{ machine: "box" }]);
  });

  it("is listed with what each machine has, and refused where the host does not let it", async () => {
    const box = await boxed();
    const other = await boxed();
    const gone = await boxed();
    const nest = await mainOf(
      async (turn, call) => {
        assert.include(turn.instructions, "With `machine` it works on another machine");
        const can = await call("capabilities", {});
        const refusals: Array<string> = [];
        for (const input of [
          { machine: "other" },
          { machine: "nowhere" },
          { machine: "box", base: "main" },
          { machine: "box", target: { provider: "far", model: "m" } },
          { machine: "box", isolation: "worktree" },
        ]) {
          const { isError, text } = await turn.callTool("delegate", { ...input, task: "x" });
          assert.isTrue(isError, JSON.stringify(input));
          refusals.push(text);
        }
        return JSON.stringify({ can, refusals });
      },
      {},
      { models: [{ provider: "near", model: "m" }], worktrees: false, machines: ["box", "gone"] },
    );
    await adding(nest, box.server.url);
    await adding(nest, other.server.url, "other");
    await adding(nest, gone.server.url, "gone");
    await gone.server.stop();
    const lead = await nest.dispatch("lead", { message: "go" });
    const { can, refusals } = JSON.parse(await textOf(lead));
    // It may choose none of the box's own.
    assert.deepStrictEqual(can.machines[0], { machine: "box", models: [] });
    assert.strictEqual(can.machines[1].machine, "gone");
    assert.isString(can.machines[1].problem);
    assert.strictEqual(can.machines.length, 2);
    assert.match(refusals[0], /may not start anything on other. You may on: box, gone/);
    assert.match(refusals[1], /may not start anything on nowhere/);
    assert.match(refusals[2], /`base`/);
    assert.match(refusals[3], /may not choose far\/m/);
    assert.match(refusals[4], /may not give what you start a worktree/);
    assert.strictEqual((await box.nest.runs.list({})).length, 0);

    // It is no preset of this Nest: a client starts nothing on a machine by its name.
    assert.strictEqual(
      (await errorOf(nest.dispatch("worker@box", { message: "x" })))[0],
      "UnknownPreset",
    );
    assert.notInclude(nest.presets, "worker@box");
  });
});
