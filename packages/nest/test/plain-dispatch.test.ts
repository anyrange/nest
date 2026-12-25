// A dispatch in the plain API that says itself what it runs with, and one with a preset Nest was not
// given: what each comes to, what its types say of it, and what the thread goes on with after.
import { afterEach, assert, describe, expectTypeOf, it } from "vite-plus/test";
import { z } from "zod";

import { accept, createNest, definePreset, defineTool, NestError, reject } from "@nest/core";
import type { ModelSelection, Nest, NestOptions, Settled } from "@nest/core";
import { scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";
import { lastLine } from "./plain.ts";

const Review = z.object({ approve: z.boolean(), notes: z.array(z.string()) });
type Review = z.infer<typeof Review>;

const DEEP: ModelSelection = { provider: "s", model: "deep", options: { effort: "high" } };

/** Answers with what it was given; `submit {...}` gives that as the result first. */
const telling = scripted(async (turn: Turn) => {
  const said = lastLine(turn.prompt);
  if (said.startsWith("submit ")) {
    const given = await turn.callTool("submit_result", JSON.parse(said.slice("submit ".length)));
    return given.isError ? `refused: ${given.text}` : "submitted";
  }
  const failure = /^- (.*)$/m.exec(turn.prompt)?.[1];
  if (failure !== undefined) {
    // What a check said of the result: another is given.
    await turn.callTool("submit_result", { approve: true, notes: [failure] });
    return "corrected";
  }
  return JSON.stringify({
    said,
    index: turn.index,
    model: turn.model,
    effort: turn.effort,
    told: turn.prompt.includes("<thread>"),
    history: turn.history.length,
    instructions: turn.instructions.includes("ROLE:reviewer"),
    tools: (await turn.tools()).map(({ name }) => name).filter((name) => name === "look_up"),
  });
});

const opened: Array<Nest> = [];
const open = async (options: NestOptions = {}) => {
  const nest = await createNest({
    providers: { s: telling.harness },
    model: { provider: "s", model: "default" },
    maxPause: 0,
    ...options,
  });
  opened.push(nest);
  return nest;
};
afterEach(async () => {
  await Promise.all(opened.splice(0).map((nest) => nest.close()));
});

const succeeded = <A>(settled: Settled<A>) => {
  assert(settled.status === "succeeded", JSON.stringify(settled));
  return settled;
};
const toldBy = (settled: Settled<unknown>) =>
  JSON.parse(succeeded(settled).text) as Record<string, unknown>;

const thrown = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => undefined,
    (error_: unknown) => error_,
  );
  assert(error instanceof NestError);
  return error;
};

const lookUp = defineTool({
  name: "look_up",
  description: "Looks a word up.",
  input: z.object({ word: z.string() }),
  run: async ({ word }) => word,
});

describe("a dispatch with no preset", () => {
  it("runs on its own model, result and check, and is typed by its result", async () => {
    const nest = await open();
    const checked: Array<{ value: Review; preset: string | undefined; final: boolean }> = [];
    const settled = succeeded(
      await nest.run({
        message: 'submit {"approve":false,"notes":[]}',
        model: DEEP,
        access: { level: "read", network: false },
        result: Review,
        check: (value, { preset, final }) => {
          expectTypeOf(value).toEqualTypeOf<Review>();
          checked.push({ value, preset, final });
          return value.notes.length === 0 ? reject("say why") : accept();
        },
      }),
    );
    expectTypeOf(settled.output).toEqualTypeOf<Review>();
    assert.deepStrictEqual(settled.output, { approve: true, notes: ["say why"] });
    assert.deepStrictEqual(settled.model, DEEP);
    assert.deepStrictEqual(checked, [
      { value: { approve: false, notes: [] }, preset: undefined, final: false },
      { value: { approve: true, notes: ["say why"] }, preset: undefined, final: true },
    ]);
    const [run] = await nest.runs.list();
    assert.isUndefined(run?.preset);
    assert.isUndefined(run?.job);
    assert.deepStrictEqual(run?.models, [DEEP]);
  });

  it("comes to its last message without a result, which is text", async () => {
    const nest = await open();
    const settled = succeeded(await nest.run({ message: "hi" }));
    expectTypeOf(settled.output).toEqualTypeOf<string>();
    assert.strictEqual(settled.output, settled.text);
    assert.deepInclude(toldBy(settled), { said: "hi", instructions: false });
  });

  it("takes a JSON Schema for its result, which holds the agent to it", async () => {
    const nest = await open();
    const result = {
      type: "object",
      properties: { count: { type: "integer" } },
      required: ["count"],
    } as const;
    const settled = succeeded(await nest.run({ message: 'submit {"count":3}', result }));
    expectTypeOf(settled.output).toEqualTypeOf<unknown>();
    assert.deepStrictEqual(settled.output, { count: 3 });

    const wrong = await nest.run({
      message: 'submit {"count":"three"}',
      result,
      resultRetries: 0,
    });
    assert(wrong.status === "failed");
    assert.strictEqual(wrong.reason, "no_result");
  });

  it("refuses a result that is no schema of an object, and an unknown provider", async () => {
    const nest = await open();
    // @ts-expect-error -- the type says so too.
    const list = await thrown(nest.dispatch({ message: "hi", result: { type: "array" } }));
    assert.deepStrictEqual([list.tag, list.reason], ["InvalidDispatch", "invalid_result"]);
    assert.include(list.message, "The dispatch's result");
    const nowhere = await thrown(
      nest.run({ message: "hi", model: { provider: "nowhere", model: "default" } }),
    );
    assert.strictEqual(nowhere.reason, "unknown_provider");
    assert.deepStrictEqual(await nest.runs.list(), []);
  });
});

describe("a preset given by its value", () => {
  it("without a name is only its options, under the dispatch's own", async () => {
    const nest = await open();
    const reviewer = definePreset({
      instructions: "ROLE:reviewer",
      model: DEEP,
      tools: [lookUp],
    });
    const run = await nest.dispatch(reviewer, { message: "hi" });
    const settled = await run.wait();
    assert.deepInclude(toldBy(settled), {
      model: "deep",
      effort: "high",
      instructions: true,
      tools: ["look_up"],
    });
    assert.isUndefined(run.preset);
    assert.isUndefined((await run.status()).preset);
    const over = await nest.run(reviewer, {
      message: "hi",
      model: { provider: "s", model: "fast" },
    });
    assert.deepInclude(toldBy(over), { model: "fast", instructions: true });
    assert.deepStrictEqual([...nest.presets], []);
  });

  it("types a run by the preset's result, or by the dispatch's over it", async () => {
    const nest = await open();
    const seen: Array<string> = [];
    const reviewer = definePreset({
      result: Review,
      check: () => {
        seen.push("preset");
        return accept();
      },
    });
    const own = succeeded(
      await nest.run(reviewer, { message: 'submit {"approve":true,"notes":["a"]}' }),
    );
    expectTypeOf(own.output).toEqualTypeOf<Review>();
    assert.deepStrictEqual(own.output, { approve: true, notes: ["a"] });

    const Count = z.object({ count: z.number() });
    const other = succeeded(
      await nest.run(reviewer, {
        message: 'submit {"count":2}',
        result: Count,
        check: (value) => {
          expectTypeOf(value).toEqualTypeOf<{ count: number }>();
          seen.push("dispatch");
          return accept({ count: value.count + 1 });
        },
      }),
    );
    expectTypeOf(other.output).toEqualTypeOf<{ count: number }>();
    assert.deepStrictEqual(other.output, { count: 3 });
    // The preset's check is of its own result, not of another.
    assert.deepStrictEqual(seen, ["preset", "dispatch"]);
  });

  it("with a name Nest was not given is known by it from then on", async () => {
    const nest = await open();
    const late = definePreset({ name: "late", instructions: "ROLE:reviewer" });
    assert.strictEqual((await thrown(nest.run("late", { message: "hi" }))).tag, "UnknownPreset");
    const run = await nest.dispatch(late, { message: "hi" });
    assert.strictEqual(run.preset, "late");
    await run.wait();
    assert.deepStrictEqual([...nest.presets], ["late"]);
    const named = await nest.run("late", { message: "again" });
    expectTypeOf(succeeded(named).output).toEqualTypeOf<unknown>();
    assert.deepInclude(toldBy(named), { instructions: true });
    // Another of its name is not taken for it.
    const other = await thrown(nest.run(definePreset({ name: "late" }), { message: "hi" }));
    assert.strictEqual(other.reason, "invalid_preset");
    assert.include(other.message, "late");
  });

  it("asks for the data its schemas do", async () => {
    const nest = await open();
    const preset = definePreset({ data: z.object({ repo: z.string() }), tools: [lookUp] });
    // @ts-expect-error -- `repo` is a string.
    const wrong = await thrown(nest.run(preset, { message: "hi", data: { repo: 1 } }));
    assert.strictEqual(wrong.reason, "invalid_data");
    assert.deepInclude(toldBy(await nest.run(preset, { message: "hi", data: { repo: "a/b" } })), {
      tools: ["look_up"],
    });
  });
});

describe("runs.handle", () => {
  it("gives a run back by its id, with its result as its schema was recorded", async () => {
    const nest = await open();
    const run = await nest.dispatch({
      message: 'submit {"approve":true,"notes":[]}',
      result: Review,
    });
    await run.wait();
    const handle = await nest.runs.handle(run.id);
    assert(handle !== undefined);
    assert.deepStrictEqual([handle.id, handle.thread], [run.id, run.thread]);
    const settled = succeeded(await handle.wait());
    expectTypeOf(settled.output).toEqualTypeOf<unknown>();
    assert.deepStrictEqual(settled.output, { approve: true, notes: [] });
    assert.isUndefined(await nest.runs.handle("run_nope"));
  });
});

describe("threads.send", () => {
  it("goes on as the thread last did, but for what was one message's alone", async () => {
    const nest = await open();
    const first = await nest.dispatch({
      message: 'submit {"approve":true,"notes":[]}',
      instructions: "ROLE:reviewer",
      model: DEEP,
      result: Review,
    });
    await first.wait();
    const second = await nest.threads.send(first.thread, { message: "and now?" });
    assert.strictEqual(second.thread, first.thread);
    const settled = succeeded(await second.wait());
    // The same session, with its model and instructions; no result is owed.
    assert.deepInclude(toldBy(settled), {
      said: "and now?",
      history: 1,
      model: "deep",
      effort: "high",
      instructions: true,
    });
    const third = await nest.threads.send(first.thread, {
      message: 'submit {"count":1}',
      result: z.object({ count: z.number() }),
      model: { provider: "s", model: "fast" },
    });
    const counted = succeeded(await third.wait());
    expectTypeOf(counted.output).toEqualTypeOf<{ count: number }>();
    assert.deepStrictEqual(counted.output, { count: 1 });
    // What a message gave is the thread's from then on.
    const fourth = await nest.threads.send(first.thread, { message: "still?" });
    assert.deepInclude(toldBy(await fourth.wait()), { model: "fast", instructions: true });
  });

  it("goes on with the thread's preset, until another is named", async () => {
    const reviewer = definePreset({
      name: "reviewer",
      instructions: "ROLE:reviewer",
      tools: [lookUp],
    });
    const plain = definePreset({ name: "plain" });
    const nest = await open({ presets: [reviewer, plain] });
    const first = await nest.dispatch(reviewer, { message: "one" });
    await first.wait();
    const second = await nest.threads.send(first.thread, { message: "two" });
    assert.strictEqual(second.preset, "reviewer");
    assert.deepInclude(toldBy(await second.wait()), { instructions: true, tools: ["look_up"] });
    const third = await nest.dispatch(plain, { thread: first.thread, message: "three" });
    assert.deepInclude(toldBy(await third.wait()), { instructions: false, tools: [] });
    const fourth = await nest.threads.send(first.thread, { message: "four" });
    assert.strictEqual(fourth.preset, "plain");
    await fourth.wait();
  });

  it("owes the result of the thread's preset, whose type is not known here", async () => {
    const nest = await open();
    const first = await nest.dispatch(definePreset({ name: "reviewer", result: Review }), {
      message: 'submit {"approve":true,"notes":[]}',
    });
    await first.wait();
    const next = await nest.threads.send(first.thread, {
      message: 'submit {"approve":false,"notes":[]}',
    });
    const settled = succeeded(await next.wait());
    expectTypeOf(settled.output).toEqualTypeOf<unknown>();
    assert.deepStrictEqual(settled.output, { approve: false, notes: [] });
  });

  it("throws for a thread there is not", async () => {
    const nest = await open();
    const missing = await thrown(nest.threads.send("thr_nope", { message: "hi" }));
    assert.strictEqual(missing.tag, "ThreadError");
  });
});

describe("freshContext", () => {
  it("begins a new session, told nothing of before; the next message goes on in it", async () => {
    const other = scripted(async () => "other");
    const nest = await open({ providers: { s: telling.harness, other: other.harness } });
    const first = await nest.dispatch({ message: "one", instructions: "ROLE:reviewer" });
    await first.wait();
    const fresh = await nest.threads.send(first.thread, { message: "two", freshContext: true });
    // As it was set up, with nothing of what was said.
    assert.deepInclude(toldBy(await fresh.wait()), {
      said: "two",
      index: 0,
      history: 0,
      told: false,
      instructions: true,
    });
    const next = await nest.threads.send(first.thread, { message: "three" });
    assert.deepInclude(toldBy(await next.wait()), { index: 1, history: 1, told: false });
    // On another provider's session it is told what came since, and no more.
    const last = telling.prompts.length;
    const elsewhere = await nest.threads.send(first.thread, {
      message: "four",
      freshContext: true,
    });
    await elsewhere.wait();
    assert.notInclude(telling.prompts.slice(last).join(), "one");
    assert.strictEqual((await nest.threads.read(first.thread))?.runs.length, 4);
  });
});
