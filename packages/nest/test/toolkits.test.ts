// A host's own toolkit, defined with the plain API (no Effect import here): its tools served to an
// agent that switches it on, each call checked against the live run; its client tools served
// over `nest/mcp`; its cleanup when the run ends. And the plain API's schedules.
import { assert, describe, it } from "vite-plus/test";
import { z } from "zod";

import { createNest, definePreset, defineToolkit } from "@nest/core";
import type { CallerScope } from "@nest/core";
import * as Mcp from "../src/mcp.ts";
import { scripted } from "../src/testing.ts";
import type { Outcome } from "../src/testing.ts";
import { until } from "./plain.ts";

/** Resolves with the error `promise` rejects with, which must match `pattern`. */
const rejects = async (promise: Promise<unknown>, pattern: RegExp) => {
  const error = await promise.then(
    () => undefined,
    (error_: unknown) => error_,
  );
  assert.instanceOf(error, Error);
  assert.match(error instanceof Error ? error.message : "", pattern);
};

const notes: Array<string> = [];
const released: Array<string> = [];
/** Resolves on the next release, which follows the run's end, in the worker. */
let onRelease = (): void => {};
const nextRelease = () =>
  new Promise<void>((resolve) => {
    onRelease = resolve;
  });
const scopes: Array<CallerScope["kind"]> = [];

const notesKit = defineToolkit<{ readonly prefix: string }>({
  name: "notes",
  description: "A notebook.",
  instructions: (scope, options) =>
    `You keep notes for run ${scope.run}, each after "${options.prefix}".`,
  check: (options) =>
    typeof options === "object" && options !== null && "prefix" in options
      ? undefined
      : "give it a prefix.",
  release: async (scope) => {
    released.push(scope.run);
    onRelease();
  },
  tools: [
    {
      name: "add_note",
      description: "Adds a note.",
      input: z.object({ text: z.string().min(1) }),
      audience: "agent",
      effect: "write",
      run: async ({ text }, { scope, options }) => {
        scopes.push(scope.kind);
        if (scope.kind !== "agent") {
          throw new Error("Only an agent takes notes.");
        }
        notes.push(`${scope.run}: ${options.prefix}${text}`);
        return `noted (${notes.length})`;
      },
    },
    {
      name: "count_notes",
      description: "How many notes there are.",
      input: z.object({}),
      output: z.object({ count: z.number() }),
      audience: "both",
      effect: "read",
      run: async () => ({ count: notes.length }),
    },
  ],
});

const noter = definePreset({
  name: "noter",
  instructions: "Take notes.",
  toolkits: { notes: { prefix: "> " }, schedules: true },
});

describe("a host's toolkit, plainly", () => {
  it("is served to an agent whose preset switches it on, and its client tools over nest/mcp", async () => {
    const seen: Array<{ instructions: string; names: Array<string>; added: Outcome }> = [];
    const harness = scripted(async (turn) => {
      const names = (await turn.tools()).map((tool) => tool.name);
      const added = await turn.callTool("add_note", { text: "remember" });
      seen.push({ instructions: turn.instructions, names, added });
      return "Noted.";
    });
    const nest = await createNest({
      presets: [noter],
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      toolkits: [notesKit],
    });
    try {
      const releasing = nextRelease();
      const run = await nest.dispatch(noter, { message: "note it" });
      const settled = await run.wait();
      await releasing;
      assert.strictEqual(settled.status, "succeeded");
      const [turn] = seen;
      assert.match(turn?.instructions ?? "", /You keep notes for run run_\S+, each after "> "/);
      assert.includeMembers(turn?.names ?? [], ["add_note", "count_notes", "schedule_run"]);
      assert.strictEqual(turn?.added.text, "noted (1)");
      assert.deepStrictEqual(notes, [`${run.id}: > remember`]);
      assert.deepStrictEqual(scopes, ["agent"]);
      assert.deepStrictEqual(released, [run.id]);

      // A client is offered the client tools: count_notes, not add_note.
      const mcp = Mcp.handler(nest, { token: "secret", allowedHosts: ["nest"] });
      const listed = await mcp(
        new Request("http://nest/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer secret",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      const body = await listed.text();
      assert.include(body, "count_notes");
      assert.notInclude(body, "add_note");

      // A dispatch's options for a toolkit are checked: here, its own toolkit's.
      await rejects(
        nest.dispatch(noter, { message: "x", toolkits: { notes: { wrong: true } } }),
        /toolkit|prefix/,
      );
      await rejects(
        nest.dispatch(noter, { message: "x", toolkits: { canvas: true } }),
        /there is no toolkit canvas/,
      );
    } finally {
      await nest.close();
    }
  });

  it("is released after a run cancelled mid-turn too", async () => {
    let started = (): void => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const harness = scripted(
      (turn) =>
        new Promise((_, reject) => {
          started();
          turn.signal.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
        }),
    );
    const nest = await createNest({
      presets: [noter],
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
      toolkits: [notesKit],
    });
    try {
      const releasing = nextRelease();
      const run = await nest.dispatch(noter, { message: "wait" });
      await running;
      await run.cancel({ reason: "enough" });
      assert.strictEqual((await run.wait()).status, "cancelled");
      await releasing;
      assert.strictEqual(released.at(-1), run.id);
    } finally {
      await nest.close();
    }
  });

  it("a release that fails is run again, and does not keep another toolkit's from running", async () => {
    let tries = 0;
    const ran = Promise.withResolvers<void>();
    const again = Promise.withResolvers<void>();
    const flaky = defineToolkit({
      name: "flaky",
      tools: [],
      release: async () => {
        tries += 1;
        if (tries === 1) {
          throw new Error("the network is down");
        }
        again.resolve();
      },
    });
    const steady = defineToolkit({ name: "steady", tools: [], release: async () => ran.resolve() });
    const nest = await createNest({
      presets: [
        definePreset({
          name: "both",
          instructions: "Go.",
          toolkits: { flaky: true, steady: true },
        }),
      ],
      providers: { s: scripted(async () => "Done.").harness },
      model: { provider: "s", model: "default" },
      toolkits: [flaky, steady],
    });
    try {
      await (await nest.dispatch("both", { message: "go" })).wait();
      await ran.promise;
      await again.promise;
      assert.strictEqual(tries, 2);
    } finally {
      await nest.close();
    }
  });

  it("refuses to start with a toolkit whose name is taken, or a preset's options it refuses", async () => {
    const harness = scripted(async () => "never");
    await rejects(
      createNest({
        presets: [noter],
        providers: { s: harness.harness },
        model: { provider: "s", model: "default" },
        toolkits: [defineToolkit({ name: "delegation", tools: [] })],
      }),
      /another toolkit has its name/,
    );
    await rejects(
      createNest({
        presets: [definePreset({ name: "bad", instructions: "x", toolkits: { notes: {} } })],
        providers: { s: harness.harness },
        model: { provider: "s", model: "default" },
        toolkits: [notesKit],
      }),
      /give it a prefix/,
    );
  });
});

describe("schedules, plainly", () => {
  it("creates, lists and removes schedules", async () => {
    const harness = scripted(async (turn) => turn.prompt.split("\n").at(-1) ?? "");
    const nest = await createNest({
      presets: [definePreset({ name: "echo", instructions: "Echo." })],
      providers: { s: harness.harness },
      model: { provider: "s", model: "default" },
    });
    try {
      const schedule = await nest.schedules.create({
        preset: "echo",
        message: "ping",
        at: new Date(Date.now() + 50),
      });
      const runs = await until(
        () => nest.runs.list({ preset: "echo" }),
        (found) => found.some((run) => run.state === "succeeded"),
      );
      assert.deepInclude(runs[0]?.origin, { kind: "schedule", schedule: schedule.id });
      const every = await nest.schedules.create({
        preset: "echo",
        message: "beat",
        every: "1 hour",
      });
      assert.strictEqual(every.every, 3_600_000);
      assert.strictEqual((await nest.schedules.pause(every.id)).enabled, false);
      await nest.schedules.remove(every.id);
      assert.deepStrictEqual(
        (await nest.schedules.list()).map((each) => each.id),
        [schedule.id],
      );
      await rejects(
        nest.schedules.create({ preset: "echo", message: "x", every: "often" }),
        /at least a second/,
      );
    } finally {
      await nest.close();
    }
  });
});
