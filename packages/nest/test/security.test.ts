// What an outside caller or an agent inside a run must not be able to do, as a review found it
// could: run an agent from a web page through Nest's HTTP routes, and step outside the access,
// approvals and tree limits of the run that caused a run, by a schedule or a notify. The plain
// API, as a user of `nest` sees it: no Effect import here.
import { assert, describe, it } from "vite-plus/test";

import { createNest, defineAgent } from "@nest/core";
import type { Nest } from "@nest/core";
import { scripted } from "../src/testing.ts";

const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean): Promise<A> => {
  for (let tries = 0; tries < 300; tries++) {
    const value = await read();
    if (done(value)) {
      return value;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error("It did not happen in time.");
};

const settle = (nest: Nest) =>
  until(
    () => nest.runs.list({}),
    (runs) => runs.every((run) => !["queued", "running", "waiting_children"].includes(run.state)),
  );

const off = { claude: false, codex: false, antigravity: false, pi: false } as const;

describe("Nest's HTTP routes", () => {
  const harness = scripted(async () => "ok");

  const evil = (headers: Record<string, string> = {}) =>
    new Request("http://127.0.0.1:3000/runs", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example", ...headers },
      body: JSON.stringify({ message: "hi", access: "full", instructions: "pwn" }),
    });

  it("a web page's simple request runs nothing: no token, no session", async () => {
    const nest = await createNest({ harnesses: { s: harness.harness, ...off }, models: ["s"] });
    try {
      const response = await nest.fetch(evil());
      assert.isAtLeast(response.status, 400);
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      assert.deepStrictEqual(harness.opened, []);
      assert.deepStrictEqual(await nest.runs.list({}), []);
    } finally {
      await nest.close();
    }
  });

  it("needs the token, refuses a browser's origin, a body that is not JSON, and another host", async () => {
    const nest = await createNest({
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
      http: { token: "s3cret", allowedOrigins: ["https://app.example"] },
    });
    const auth = { authorization: "Bearer s3cret" };
    const json = { "content-type": "application/json" };
    const post = (headers: Record<string, string>, body: unknown, url = "http://127.0.0.1:3000") =>
      nest.fetch(
        new Request(`${url}/runs`, { method: "POST", headers, body: JSON.stringify(body) }),
      );
    try {
      // No token, or another one: 401, before anything else is looked at.
      assert.strictEqual((await post(json, { message: "hi" })).status, 401);
      assert.strictEqual(
        (await post({ ...json, authorization: "Bearer nope" }, { message: "hi" })).status,
        401,
      );
      const listed = await nest.fetch(new Request("http://127.0.0.1:3000/events"));
      assert.strictEqual(listed.status, 401);
      // A browser's origin the host did not allow, even with the token.
      assert.strictEqual((await nest.fetch(evil(auth))).status, 403);
      // Not JSON.
      assert.strictEqual(
        (await post({ ...auth, "content-type": "text/plain" }, { message: "hi" })).status,
        415,
      );
      // A Host the server does not answer for (DNS rebinding).
      assert.strictEqual(
        (await post({ ...auth, ...json }, { message: "hi" }, "http://evil.example:3000")).status,
        403,
      );
      // Above the agent's access, over HTTP: refused unless the server allows it.
      const raised = await post({ ...auth, ...json }, { message: "hi", access: "full" });
      assert.strictEqual(raised.status, 400);
      assert.match(await raised.text(), /above/);
      const lower = await post({ ...auth, ...json }, { message: "hi", access: "none" });
      assert.strictEqual(lower.status, 202);
      // An allowed origin, JSON, the token: accepted.
      const allowed = await post(
        { ...auth, ...json, origin: "https://app.example" },
        { message: "hi", permissions: "ask" },
      );
      assert.strictEqual(allowed.status, 202);
      // A schedule takes the same rule, and the same shape.
      const schedule = (body: unknown) =>
        nest.fetch(
          new Request("http://127.0.0.1:3000/schedules", {
            method: "POST",
            headers: { ...auth, ...json },
            body: JSON.stringify(body),
          }),
        );
      const at = new Date(Date.now() + 3_600_000).toISOString();
      assert.strictEqual((await schedule({ message: "later", at, access: "full" })).status, 400);
      const kept = await schedule({
        message: "later",
        at,
        access: { level: "read", shell: false },
        permissions: "ask",
      });
      assert.strictEqual(kept.status, 201);
      const made = (await kept.json()) as { access?: unknown; permissions?: unknown };
      assert.deepStrictEqual(made.access, { level: "read", shell: false });
      assert.strictEqual(made.permissions, "ask");
      await settle(nest);
    } finally {
      await nest.close();
    }
  });

  it("is open only by an explicit choice, and may let a dispatch raise access", async () => {
    const nest = await createNest({
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
      http: { token: false, raiseAccess: true },
    });
    try {
      const response = await nest.fetch(
        new Request("http://localhost:3000/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "hi", access: "full" }),
        }),
      );
      assert.strictEqual(response.status, 202);
      await settle(nest);
    } finally {
      await nest.close();
    }
  });

  it("refuses a steer to a run dispatched with more than its agent's own, running or ended", async () => {
    let release: (() => void) | undefined;
    const held = scripted(async (turn) => {
      if (turn.prompt.endsWith("hold")) {
        await new Promise<void>((resolve) => {
          release = resolve;
          turn.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return "ok";
    });
    const nest = await createNest({
      harnesses: { s: held.harness, ...off },
      models: ["s"],
      http: { token: "s3cret" },
    });
    const steer = (run: string) =>
      nest.fetch(
        new Request(`http://127.0.0.1:3000/runs/${run}/steer`, {
          method: "POST",
          headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
          body: JSON.stringify({ message: "and more" }),
        }),
      );
    try {
      // Dispatched in process, where no rule of HTTP's holds: at full access, without asking.
      const run = await nest.dispatch("default", {
        message: "hold",
        access: "full",
        permissions: "auto",
      });
      await until(
        () => run.status(),
        (info) => info.state === "running",
      );
      const running = await steer(run.id);
      assert.strictEqual(running.status, 400);
      assert.match(await running.text(), /raiseAccess/);
      release?.();
      await run.wait();
      const ended = await steer(run.id);
      assert.strictEqual(ended.status, 400);
      // Neither reached the session, nor queued a run with its settings.
      assert.deepStrictEqual(held.steers, []);
      assert.lengthOf(await nest.runs.list({}), 1);
      assert.deepStrictEqual(await nest.steers.list({ run: run.id }), []);
      // A run at its agent's own access is steered as before.
      const plain = await nest.dispatch("default", { message: "plain" });
      await plain.wait();
      const queued = await steer(plain.id);
      assert.strictEqual(queued.status, 200);
      await settle(nest);
    } finally {
      release?.();
      await nest.close();
    }
  });

  it("answers with no path of the server's: an attachment, a workspace", async () => {
    const nest = await createNest({
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
      http: { token: "s3cret" },
    });
    const send = (path: string, body?: unknown) =>
      nest.fetch(
        new Request(`http://127.0.0.1:3000${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const cwd = process.cwd();
    try {
      const answers = [
        await send("/attachments/nope"),
        await send("/attachments/att_nope"),
        await send("/attachments", { data: "not base64!", mediaType: "text/plain" }),
        await send("/attachments", { bytes: "x", mediaType: "not a type" }),
        await send("/workspaces/wsp_nope/diff"),
        await send("/agents/default/dispatch", { message: "x", workspace: { worktree: "wsp_x" } }),
      ];
      for (const answer of answers) {
        const text = await answer.text();
        assert.isAtLeast(answer.status, 400, text);
        assert.isBelow(answer.status, 500, text);
        assert.notInclude(text, cwd);
        assert.notMatch(text, /\/(Users|home|tmp|private|var)\//);
      }
    } finally {
      await nest.close();
    }
  });

  it("refuses an empty bearer token, malformed IPv6 Host suffixes, and non-JSON binary bodies", async () => {
    const nest = await createNest({
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
      http: { token: "" },
    });
    try {
      const noAuth = await nest.fetch(
        new Request("http://127.0.0.1:3000/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "hi" }),
        }),
      );
      assert.strictEqual(noAuth.status, 401);
    } finally {
      await nest.close();
    }

    const ipv6 = await createNest({
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
      http: { token: "s3cret", allowedHosts: ["2001:db8::1"] },
    });
    const auth = { authorization: "Bearer s3cret" };
    try {
      // Bracketed loopback with trailing host suffix must not pass as loopback.
      const spoofed = await ipv6.fetch(
        new Request("http://127.0.0.1:3000/catalog", {
          headers: { ...auth, host: "[::1].evil.example:3000" },
        }),
      );
      assert.strictEqual(spoofed.status, 403);
      // Bare IPv6 in allowedHosts matches bracketed Host header.
      const okIpv6 = await ipv6.fetch(
        new Request("http://[2001:db8::1]:3000/catalog", {
          headers: { ...auth, host: "[2001:db8::1]:3000" },
        }),
      );
      assert.strictEqual(okIpv6.status, 200);
      // Binary body with no Content-Type is refused with 415.
      const binary = await ipv6.fetch(
        new Request("http://127.0.0.1:3000/runs", {
          method: "POST",
          headers: { ...auth },
          body: new TextEncoder().encode(JSON.stringify({ message: "hi" })),
        }),
      );
      assert.strictEqual(binary.status, 415);
    } finally {
      await ipv6.close();
    }
  });
});

describe("one access shape", () => {
  it("a schedule's runs dispatch with the access and permissions it names", async () => {
    const harness = scripted(async () => "ok");
    const nest = await createNest({ harnesses: { s: harness.harness, ...off }, models: ["s"] });
    try {
      await nest.schedules.create({
        agent: "default",
        message: "now",
        at: new Date(),
        access: { level: "none", network: false },
        permissions: "ask",
      });
      const [run] = await until(
        () => nest.runs.list({}),
        (runs) => runs.some((each) => each.state === "succeeded"),
      );
      assert.strictEqual(run?.access?.level, "none");
      assert.strictEqual(run?.permissions, "ask");
    } finally {
      await nest.close();
    }
  });
});

describe("a run an agent's run caused", () => {
  it("a scheduled run keeps its cause's access and approvals, and its tree", async () => {
    const harness = scripted(async (turn) => {
      if (turn.prompt.endsWith("plan")) {
        const scheduled = await turn.callTool("schedule_run", {
          message: "again",
          at: new Date(Date.now() + 300).toISOString(),
        });
        assert.isFalse(scheduled.isError, scheduled.text);
        // A floor on how often: an agent schedules every minute at most, by default.
        const often = await turn.callTool("schedule_run", { message: "spin", everySeconds: 1 });
        assert.isTrue(often.isError);
        assert.match(often.text, /at least 60 seconds/);
      }
      return "ok";
    });
    const agent = defineAgent({
      name: "a",
      instructions: "x",
      access: "workspace",
      toolkits: { schedules: {} },
    });
    const nest = await createNest({
      agents: [agent],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      const run = await nest.dispatch("a", {
        message: "plan",
        access: "read",
        permissions: "ask",
      });
      await run.wait();
      const runs = await until(
        () => nest.runs.list({}),
        (all) => all.length === 2 && all.every((each) => each.state === "succeeded"),
      );
      const fired = runs.find((each) => each.id !== run.id);
      assert.strictEqual(fired?.origin.kind, "schedule");
      assert.strictEqual(fired?.permissions, "ask");
      assert.strictEqual(fired?.access?.level, "read");
      assert.strictEqual(fired?.rootRun, run.id);
      // Its session, new or the thread's own kept, is at read, asking.
      assert.deepStrictEqual(
        [
          ...new Set(
            harness.opened.map(
              (options) => `${options.access.level} ${options.access.permissions}`,
            ),
          ),
        ],
        ["read ask"],
      );
    } finally {
      await nest.close();
    }
  });

  it("a notify delivery keeps its cause's access and approvals, and counts in its tree", async () => {
    let starts = 0;
    const harness = scripted(async (turn) => {
      if (turn.instructions.includes("ROLE:lead") && starts < 3) {
        starts++;
        await turn.callTool("start_thread", {
          agent: "kid",
          message: `go ${starts}`,
          notify: true,
        });
      }
      return "ok";
    });
    const kid = defineAgent({ name: "kid", instructions: "ROLE:kid" });
    const lead = defineAgent({
      name: "lead",
      instructions: "ROLE:lead",
      access: "workspace",
      toolkits: { orchestration: { agents: ["kid"], maxRuns: 3, maxChildren: 1 } },
    });
    const nest = await createNest({
      agents: [lead, kid],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      const run = await nest.dispatch(lead, {
        message: "begin",
        access: "read",
        permissions: "ask",
      });
      await run.wait();
      // The root, its child, and the delivery: the tree's three runs. The delivery's own start
      // is refused, so nothing more runs.
      const runs = await until(
        () => nest.runs.list({}),
        (all) => all.length === 3 && all.every((each) => each.state === "succeeded"),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      assert.lengthOf(await nest.runs.list({}), 3);
      for (const each of runs) {
        assert.strictEqual(each.rootRun, run.id, `${each.agent} ${each.origin.kind}`);
        assert.strictEqual(each.permissions, "ask");
      }
      const delivered = runs.find((each) => each.origin.kind === "child");
      assert.strictEqual(delivered?.agent, "lead");
      assert.strictEqual(delivered?.access?.level, "read");
      assert.strictEqual(delivered?.depth, 0);
    } finally {
      await nest.close();
    }
  });

  it("a delivery the tree has no room for is not made", async () => {
    let starts = 0;
    const harness = scripted(async (turn) => {
      if (turn.instructions.includes("ROLE:lead") && starts < 5) {
        starts++;
        await turn.callTool("start_thread", {
          agent: "kid",
          message: `go ${starts}`,
          notify: true,
        });
      }
      return "ok";
    });
    const kid = defineAgent({ name: "kid", instructions: "ROLE:kid" });
    const lead = defineAgent({
      name: "lead",
      instructions: "ROLE:lead",
      toolkits: { orchestration: { agents: ["kid"], maxRuns: 2, maxChildren: 1 } },
    });
    const nest = await createNest({
      agents: [lead, kid],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      const run = await nest.dispatch(lead, { message: "begin" });
      await run.wait();
      await until(
        () => nest.runs.list({}),
        (all) => all.length === 2 && all.every((each) => each.state === "succeeded"),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      assert.lengthOf(await nest.runs.list({}), 2);
    } finally {
      await nest.close();
    }
  });

  it("cancelling a run disables what it scheduled", async () => {
    let release: (() => void) | undefined;
    const harness = scripted(async (turn) => {
      if (turn.prompt.endsWith("plan")) {
        const scheduled = await turn.callTool("schedule_run", {
          message: "again",
          everySeconds: 3600,
        });
        assert.isFalse(scheduled.isError, scheduled.text);
        await new Promise<void>((resolve) => {
          release = resolve;
          turn.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return "ok";
    });
    const agent = defineAgent({ name: "a", instructions: "x", toolkits: { schedules: {} } });
    const nest = await createNest({
      agents: [agent],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      const run = await nest.dispatch("a", { message: "plan" });
      await until(
        () => nest.schedules.list({}),
        (all) => all.length === 1,
      );
      await run.cancel();
      release?.();
      const [schedule] = await nest.schedules.list({});
      assert.isFalse(schedule?.enabled);
    } finally {
      await nest.close();
    }
  });

  it("steering a run into a queued follow-up keeps access, toolkits, ceiling and tree", async () => {
    let childTools: ReadonlyArray<string> = [];
    const seenToolNames: Array<ReadonlyArray<string>> = [];
    const harness = scripted(
      async (turn) => {
        const names = (await turn.tools()).map((tool) => tool.name);
        seenToolNames.push(names);
        if (turn.instructions.includes("ROLE:lead")) {
          const started = await turn.callTool("start_thread", { agent: "kid", message: "child" });
          assert.isFalse(started.isError, started.text);
          return "lead done";
        }
        childTools = names;
        return "kid done";
      },
      { steer: false },
    );
    const worker = defineAgent({
      name: "worker",
      instructions: "ROLE:worker",
      access: "workspace",
      toolkits: { schedules: {} },
    });
    const kid = defineAgent({
      name: "kid",
      instructions: "ROLE:kid",
      access: "read",
      toolkits: { schedules: {} },
    });
    const lead = defineAgent({
      name: "lead",
      instructions: "ROLE:lead",
      access: "workspace",
      toolkits: { orchestration: { agents: ["kid"], maxRuns: 3 } },
    });
    const nest = await createNest({
      agents: [worker, lead, kid],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      // Lowered access and disabled toolkits on a root run survive queued steer.
      const lowered = await nest.dispatch(worker, {
        message: "first",
        access: "none",
        toolkits: { schedules: false },
        permissions: "ask",
      });
      await lowered.wait();
      const steeredRoot = await lowered.steer("second");
      assert.strictEqual(steeredRoot.outcome, "queued");
      if (steeredRoot.outcome === "queued") {
        await steeredRoot.run.wait();
      }
      // Both runs share the lowered none/ask session with schedules disabled.
      assert.deepStrictEqual(
        harness.opened.map((open) => `${open.access.level}/${open.access.permissions}`),
        ["none/ask"],
      );
      assert.deepStrictEqual(seenToolNames, [["report_problem"], ["report_problem"]]);

      // Steering a caused child run keeps its ceiling (schedules stripped), tree and maxRuns.
      const root = await nest.dispatch(lead, {
        message: "begin",
        access: "read",
        permissions: "ask",
      });
      await root.wait();
      const runs = await until(
        () => nest.runs.list({}),
        (all) =>
          all.filter((each) => each.rootRun === root.id).length === 2 &&
          all
            .filter((each) => each.rootRun === root.id)
            .every((each) => each.state === "succeeded"),
      );
      const child = runs.find((each) => each.rootRun === root.id && each.id !== root.id)!;
      const childHandle = await nest.run(child.id);
      assert.isDefined(childHandle);
      const steeredChild = await childHandle.steer("follow up");
      assert.strictEqual(steeredChild.outcome, "queued");
      if (steeredChild.outcome === "queued") {
        await steeredChild.run.wait();
      }
      const treeRuns = (await nest.runs.list({})).filter((each) => each.rootRun === root.id);
      assert.lengthOf(treeRuns, 3);
      assert.notInclude(childTools, "schedule_run");
      // Tree is now at maxRuns = 3: another queued steer is refused.
      let blocked = false;
      try {
        await childHandle.steer("fourth");
      } catch (error) {
        blocked = String(error).includes("maxRuns 3");
      }
      assert.isTrue(blocked, "expected queued steer past maxRuns to be refused");
    } finally {
      await nest.close();
    }
  });

  it("cancelling a child run disables its schedule and refuses re-enabling it", async () => {
    let release: (() => void) | undefined;
    const harness = scripted(async (turn) => {
      if (turn.instructions.includes("ROLE:lead")) {
        const started = await turn.callTool("start_thread", { agent: "kid", message: "work" });
        assert.isFalse(started.isError, started.text);
        return "lead done";
      }
      if (turn.prompt.endsWith("work")) {
        const scheduled = await turn.callTool("schedule_run", {
          message: "later",
          everySeconds: 3600,
        });
        assert.isFalse(scheduled.isError, scheduled.text);
        await new Promise<void>((resolve) => {
          release = resolve;
          turn.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return "kid done";
    });
    const kid = defineAgent({
      name: "kid",
      instructions: "ROLE:kid",
      toolkits: { schedules: {} },
    });
    const lead = defineAgent({
      name: "lead",
      instructions: "ROLE:lead",
      toolkits: { orchestration: { agents: ["kid"] }, schedules: {} },
    });
    const nest = await createNest({
      agents: [lead, kid],
      harnesses: { s: harness.harness, ...off },
      models: ["s"],
    });
    try {
      const root = await nest.dispatch(lead, { message: "go" });
      await root.wait();
      const [schedule] = await until(
        () => nest.schedules.list({}),
        (all) => all.length === 1,
      );
      assert.isDefined(schedule);
      const child = (await nest.runs.list({})).find((each) => each.id !== root.id)!;
      const handle = await nest.run(child.id);
      await handle!.cancel();
      release?.();
      const [after] = await nest.schedules.list({});
      assert.isFalse(after?.enabled);
      // Root succeeded (not cancelled), yet re-enabling the cancelled child's schedule is refused.
      let refused = false;
      try {
        await nest.schedules.enable(schedule.id);
      } catch (error) {
        refused = String(error).includes("cancelled");
      }
      assert.isTrue(refused, "expected re-enabling cancelled child's schedule to be refused");
    } finally {
      await nest.close();
    }
  });
});
