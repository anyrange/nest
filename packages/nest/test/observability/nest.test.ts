// Telemetry as a Nest has it (`nest/observability`): what its runs were, kept with no more than the
// option, what a client may send and read by its token's access, and what an agent finds with it.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { createNest, definePreset } from "../../src/index.ts";
import type { NestOptions } from "../../src/index.ts";
import { observability } from "../../src/observability/index.ts";
import { connectTelemetry, NestError } from "../../src/observability/remote.ts";
import type { TelemetrySchemas } from "../../src/observability/remote.ts";
import { sqlite } from "../../src/storage/sqlite.ts";
import { scripted } from "../../src/testing.ts";

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((nest) => nest.close()));
});

const { harness: agent } = scripted(async (turn) => {
  if (turn.prompt.includes("break")) {
    throw new Error("the disk is full");
  }
  if (turn.prompt.includes("stumble")) {
    const item = { item: "t1", title: "make test", kind: "execute" } as const;
    turn.emit({ type: "tool.started", ...item, tool: "Bash" });
    turn.emit({ type: "tool.completed", ...item, status: "failed" });
    return "it fails";
  }
  if (turn.prompt.includes("look")) {
    return JSON.stringify(await turn.callTool("issues_list", {}));
  }
  if (turn.prompt.includes("edit")) {
    const decision = await turn.ask({ kind: "edit", title: "edit a.ts" });
    return decision?.outcome ?? "none";
  }
  if (turn.prompt.includes("lead")) {
    await turn.callTool("delegate", { task: "paint it", mode: "wait" });
    return "handed out";
  }
  turn.emit({
    type: "usage",
    inputTokens: 100,
    outputTokens: 20,
    cost: { amount: 0.5, currency: "USD" },
  });
  return "done";
});

const make = async (options: NestOptions = {}) => {
  const nest = await createNest({
    providers: { agent, claude: false, codex: false, antigravity: false, pi: false },
    presets: [definePreset({ name: "worker" })],
    observability: observability(),
    http: { token: "host-token" },
    ...options,
  });
  open.push(nest);
  /** A client, over the Nest's own routes. */
  const reading = (token = "host-token") =>
    connectTelemetry({
      url: "http://localhost",
      token,
      fetch: (input, init) => nest.fetch(new Request(input, init)),
    });
  return { nest, reading, telemetry: reading() };
};

/** Asks until it is as it should be: what was told waits a moment to be written. */
const eventually = async <A>(ask: () => Promise<A>, is: (value: A) => boolean): Promise<A> => {
  for (let tries = 0; tries < 60; tries += 1) {
    const value = await ask();
    if (is(value)) {
      return value;
    }
    await delay(50);
  }
  return ask();
};

const errorOf = async (
  promise: Promise<unknown>,
): Promise<readonly [string, string | undefined]> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NestError) {
      return [error.tag, error.reason];
    }
    throw error;
  }
  return ["none", undefined];
};

const otlpSpan = {
  resourceSpans: [
    {
      resource: { attributes: [{ key: "service.name", value: { stringValue: "shop" } }] },
      scopeSpans: [
        {
          spans: [
            {
              traceId: "5b8efff798038103d269b633813fc60c",
              spanId: "eee19b7ec3c1b174",
              name: "GET /pay",
              kind: 2,
              startTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
              endTimeUnixNano: String(BigInt(Date.now() + 5) * 1_000_000n),
            },
          ],
        },
      ],
    },
  ],
};

const sending = (token: string) =>
  new Request("http://localhost/otlp/v1/traces", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(otlpSpan),
  });

describe("a Nest's own telemetry", () => {
  it("keeps a tree of runs as one trace, its usage once", async () => {
    const { nest, telemetry } = await make();
    const settled = await nest.run({
      message: "lead",
      model: { provider: "agent", model: "m1" },
      toolkits: { delegation: { preset: "worker" } },
    });
    assert.strictEqual(settled.status, "succeeded");
    const { items } = await eventually(
      () => telemetry.spans({ name: "nest.run" }),
      (page) => page.items.length >= 2,
    );
    assert.strictEqual(new Set(items.map(({ traceId }) => traceId)).size, 1);
    const trace = await telemetry.trace(items[0]!.traceId);
    const names = new Set(trace?.spans.map(({ name }) => name.split(" ")[0]));
    assert.includeMembers([...names], ["nest.run", "nest.attempt", "nest.delegate", "chat"]);
    const [model] = (await telemetry.ai()).models;
    assert.deepInclude(model, { provider: "agent", model: "m1" });
    // The turns of the lead's last stretch and of the worker, and nothing twice: a run that has
    // another's under it, and an attempt, repeat none of it.
    assert.deepInclude(model, { inputTokens: 200, outputTokens: 40, cost: 1 });
    // What was said is not kept unless the Nest is told to.
    assert.notInclude(JSON.stringify(trace), "paint it");
  });

  it("has the wait for an approval in the turn that asked, whatever runtime the harness is in", async () => {
    const { nest, telemetry } = await make();
    const run = await nest.dispatch({
      message: "edit",
      model: { provider: "agent", model: "m1" },
      permissions: "ask",
    });
    for await (const { event } of run.events()) {
      if (event.type === "request.opened") {
        await run.requests.answer(String(event["request"]), { outcome: "allow_once" });
      }
    }
    const { items } = await eventually(
      () => telemetry.spans({ name: "nest.request.wait" }),
      (page) => page.items.length > 0,
    );
    const trace = await telemetry.trace(items[0]!.traceId);
    const chat = trace?.spans.find(({ name }) => name.startsWith("chat"));
    assert.strictEqual(items[0]?.parentSpanId, chat?.spanId);
  });

  it("counts what broke a run once, though it went through each of its spans", async () => {
    const { nest, telemetry } = await make();
    const settled = await nest.run({
      message: "break",
      model: { provider: "agent", model: "m1" },
    });
    assert.strictEqual(settled.status, "failed");
    await eventually(
      () => telemetry.spans({ name: "nest.run" }),
      (page) => page.items.length > 0,
    );
    const { items } = await telemetry.issues();
    assert.deepStrictEqual(
      items.map(({ count, runs }) => [count, runs]),
      [[1, 1]],
      JSON.stringify(items),
    );
    assert.include(items[0]?.message, "the disk is full");
    const issue = await telemetry.resolve(items[0]!.id);
    assert.strictEqual(issue.status, "resolved");
  });

  it("puts a tool's failures together by the tool, with none of Nest's own code for a cause", async () => {
    const { nest, telemetry } = await make();
    await nest.run({ message: "stumble", model: { provider: "agent", model: "m1" } });
    await nest.run({ message: "stumble", model: { provider: "agent", model: "m1" } });
    const { items } = await eventually(
      () => telemetry.issues(),
      (page) => page.items[0]?.count === 2,
    );
    assert.deepStrictEqual(
      items.map(({ type, message, culprit }) => [type, message, culprit]),
      [["tool_error", "Bash failed", undefined]],
    );
    assert.isUndefined((await telemetry.issue(items[0]!.id))?.stack);
  });

  it("lets an agent find what went wrong, with the toolkit it is given", async () => {
    const { nest } = await make();
    const model = { provider: "agent", model: "m1" };
    await nest.run({ message: "break", model });
    const looked = await nest.run({ message: "look", model, toolkits: { observability: {} } });
    assert.strictEqual(looked.status, "succeeded");
    assert.include(JSON.stringify(looked), "the disk is full");
  });

  it("is in a file beside the store's, and there after a restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nest-telemetry-"));
    const storage = sqlite(join(directory, "nest.db"));
    const first = await make({ storage });
    await first.nest.run({ message: "x", model: { provider: "agent", model: "m1" } });
    await first.nest.close();
    assert.isTrue(existsSync(join(directory, "telemetry.db")));
    const again = await make({ storage });
    const { items } = await again.telemetry.spans({ name: "nest.run" });
    assert.strictEqual(items.length, 1);
  });

  it("has no route in a Nest without it", async () => {
    const nest = await createNest({
      providers: { agent, claude: false, codex: false, antigravity: false, pi: false },
      http: { token: "host-token" },
    });
    open.push(nest);
    assert.strictEqual((await nest.fetch(sending("host-token"))).status, 404);
  });

  it("refuses options that are not its own, or mean nothing", async () => {
    // @ts-expect-error -- a misspelt option
    assert.throws(() => observability({ retention: 3 }), /no option retention/);
    for (const options of [{ sample: 2 }, { retentionDays: 0 }, { maxQueue: 0 }]) {
      const [tag, reason] = await errorOf(make({ observability: observability(options) }));
      assert.deepStrictEqual([tag, reason], ["InvalidOptions", "bad_observability"]);
    }
  });
});

describe("who may send and read it", () => {
  it("lets a token do what its access says, and no more", async () => {
    const { nest, reading, telemetry } = await make();
    const tokens = Object.fromEntries(
      await Promise.all(
        (["ingest", "read", "use"] as const).map(async (access) => {
          const { token } = await nest.tokens.create({ label: access, access });
          return [access, token] as const;
        }),
      ),
    ) as Record<"ingest" | "read" | "use", string>;

    assert.strictEqual((await nest.fetch(sending("no-token"))).status, 401);
    assert.strictEqual((await nest.fetch(sending(tokens.read))).status, 403);
    assert.strictEqual((await nest.fetch(sending(tokens.ingest))).status, 200);
    const { items } = await eventually(
      () => reading(tokens.read).spans({ service: "shop" }),
      (page) => page.items.length === 1,
    );
    assert.strictEqual(items[0]?.name, "GET /pay");

    // Who may only send is told nothing: neither what was sent, nor anything of Nest's.
    const unauthorized = ["TelemetryRemoteError", "unauthorized"] as const;
    assert.deepEqual(await errorOf(reading(tokens.ingest).spans()), unauthorized);
    const threads = await nest.fetch(
      new Request("http://localhost/threads", {
        headers: { authorization: `Bearer ${tokens.ingest}` },
      }),
    );
    assert.strictEqual(threads.status, 403);
    // Nor by a route of the app's own, which lets in whoever is not said to only read.
    const asking = new Request("http://localhost/mine", {
      headers: { authorization: `Bearer ${tokens.ingest}` },
    });
    assert.isUndefined(await nest.tokens.caller(asking));

    const score = { traceId: items[0]!.traceId, name: "good", value: 1 };
    assert.deepEqual(await errorOf(reading(tokens.read).score(score)), unauthorized);
    await reading(tokens.use).score(score);
    assert.strictEqual((await telemetry.scores()).items.length, 1);
  });

  it("ends the live tail of a token that is revoked", { timeout: 15_000 }, async () => {
    const { nest, reading } = await make();
    const { token, id } = await nest.tokens.create({ label: "tail", access: "read" });
    const seen: Array<TelemetrySchemas.LiveEvent> = [];
    const tail = (async () => {
      for await (const event of reading(token).live({ service: "shop" })) {
        seen.push(event);
      }
    })();
    const ended = errorOf(tail);
    await eventually(
      async () => {
        // Each its own span: one that is known is not told of again.
        otlpSpan.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.spanId = Math.random()
          .toString(16)
          .slice(2, 18)
          .padEnd(16, "1");
        await nest.fetch(sending("host-token"));
        return seen.length;
      },
      (count) => count > 0,
    );
    assert.strictEqual(seen[0]?.type, "span");
    await nest.tokens.revoke(id);
    assert.deepStrictEqual(await ended, ["TelemetryRemoteError", "unauthorized"]);
  });
});
