// A dispatch in the Effect API that says itself what it runs with: with no preset, with one that has
// no name, with one Nest was not given. And a thread whose messages each say something else, where
// the session open on it goes on only as far as it is what the message asks for.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, expectTypeOf, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Nest from "@nest/core/Nest";
import * as Preset from "@nest/core/Preset";
import * as Tool from "@nest/core/Tool";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { ScriptedOptions } from "../src/testing.ts";
import { lastLine, open, withNest } from "./helpers.ts";

const Count = Schema.Struct({ count: Schema.Int });
type Count = typeof Count.Type;

/** Submits a number it is told, as its result; to anything else it answers how it was opened. */
const telling = (options: ScriptedOptions = {}) =>
  scriptedEffect(
    (turn) =>
      Effect.gen(function* () {
        const said = lastLine(turn.prompt);
        const count = Number(said);
        if (turn.output !== undefined) {
          return { text: "counted", output: { count } };
        }
        if ((yield* turn.tools).some(({ name }) => name === "submit_result")) {
          yield* turn.callTool("submit_result", { count });
          return "counted";
        }
        return JSON.stringify({
          said,
          resumed: turn.resumed,
          index: turn.index,
          history: turn.history.length,
        });
      }),
    options,
  );

describe("a dispatch that says itself what it runs with", () => {
  it.live("is typed by its result, and checked by its check, with no preset", () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const result = yield* Nest.run({
        message: "4",
        model: { provider: "s", model: "deep" },
        result: Count,
        check: (value, { preset, workspace }) => {
          expectTypeOf(value).toEqualTypeOf<Count>();
          seen.push(preset, workspace.kind);
          return Effect.succeed(Preset.accept({ count: value.count * 2 }));
        },
      });
      expectTypeOf(result.output).toEqualTypeOf<Count>();
      assert.deepStrictEqual(result.output, { count: 8 });
      assert.deepStrictEqual(result.model, { provider: "s", model: "deep" });
      assert.deepStrictEqual(seen, [undefined, "current"]);
      const text = yield* Nest.run({ message: "hi" });
      expectTypeOf(text.output).toEqualTypeOf<string>();
      assert.strictEqual(text.output, text.text);
    }).pipe(withNest(telling())),
  );

  it.live("takes a preset by its value, named or not, and types its run by it", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const counting = Preset.make({ result: Count });
      const unnamed = yield* nest.dispatch(counting, { message: "1" });
      expectTypeOf((yield* unnamed.await).output).toEqualTypeOf<Count>();
      assert.isUndefined(unnamed.preset);

      const late = Preset.make({ name: "late", result: Count });
      const named = yield* nest.dispatch(late, { message: "2" });
      assert.strictEqual(named.preset, "late");
      assert.deepStrictEqual((yield* named.await).output, { count: 2 });
      assert.isTrue(nest.presets.has("late"));
      const byName = yield* nest.run("late", { message: "3" });
      expectTypeOf(byName.output).toEqualTypeOf<unknown>();
      assert.deepStrictEqual(byName.output, { count: 3 });
      const over = yield* nest.run(late, {
        message: "4",
        result: Schema.Struct({ count: Schema.Number, more: Schema.optional(Schema.String) }),
      });
      expectTypeOf(over.output.more).toEqualTypeOf<string | undefined>();
    }).pipe(withNest(telling())),
  );

  it.live("is read back by its id, whatever process has the schema", () =>
    Effect.gen(function* () {
      const storage = sqlite(join(mkdtempSync(join(tmpdir(), "nest-dispatch-")), "nest.db"));
      const options = {
        providers: { s: telling().harness },
        model: { provider: "s", model: "default" },
      };
      const worker = yield* open(layer({ ...options, storage }));
      const run = yield* worker.dispatch({ message: "5", result: Count });
      yield* run.await;
      const client = yield* open(layer({ ...options, storage, role: "client" }));
      const handle = Option.getOrThrow(yield* client.runs.handle(run.id));
      assert.deepStrictEqual((yield* handle.await).output, { count: 5 });
      assert.isTrue(Option.isNone(yield* client.runs.handle("run_nope")));
      // A result is its schema's JSON, which any process may ask for; a check is this one's code.
      const asked = yield* client.run({ message: "6", result: Count });
      assert.deepStrictEqual(asked.output, { count: 6 });
      const refused = yield* Effect.flip(
        client.run({
          message: "6",
          result: Count,
          check: () => Effect.succeed(Preset.accept()),
        }),
      );
      assert.strictEqual(
        refused._tag === "InvalidDispatch" ? refused.reason : refused._tag,
        "tools_need_worker",
      );
    }).pipe(Effect.scoped),
  );
});

describe("a thread whose messages ask for something else", () => {
  it.live("goes on in its session with no more said, and begins another with freshContext", () => {
    const harness = telling();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch({ message: "one" });
      yield* first.await;
      const said = (message: string, options: { readonly freshContext?: boolean } = {}) =>
        Effect.gen(function* () {
          const run = yield* nest.threads.send(first.thread, { message, ...options });
          return JSON.parse((yield* run.await).text) as unknown;
        });
      assert.deepStrictEqual(yield* said("two"), {
        said: "two",
        resumed: false,
        index: 1,
        history: 1,
      });
      assert.deepStrictEqual(yield* said("three", { freshContext: true }), {
        said: "three",
        resumed: false,
        index: 0,
        history: 0,
      });
      assert.notInclude(harness.prompts.at(-1), "one");
      assert.deepInclude(yield* said("four"), { index: 1, history: 1 });
    }).pipe(withNest(harness));
  });

  for (const structuredOutput of [false, true]) {
    it.live(
      `owes a result only where it asks for one, ${structuredOutput ? "of the harness's own" : "by submit_result"}`,
      () => {
        const harness = telling({ structuredOutput });
        return Effect.gen(function* () {
          const nest = yield* Nest.Nest;
          const first = yield* nest.dispatch({ message: "one" });
          yield* first.await;
          const counted = yield* nest.threads.send(first.thread, { message: "7", result: Count });
          const { output } = yield* counted.await;
          expectTypeOf(output).toEqualTypeOf<Count>();
          assert.deepStrictEqual(output, { count: 7 });
          const after = yield* nest.threads.send(first.thread, { message: "and?" });
          // The provider's own session goes on, opened again with what the message asks for.
          assert.deepStrictEqual(JSON.parse((yield* after.await).text), {
            said: "and?",
            resumed: true,
            index: 0,
            history: 2,
          });
          assert.strictEqual(harness.opened.length, 3);
        }).pipe(withNest(harness));
      },
    );
  }

  it.live("has the skills and the subagents its message brings", () => {
    const skill = join(mkdtempSync(join(tmpdir(), "nest-skill-")), "unslop");
    mkdirSync(skill);
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: unslop\ndescription: Plain words.\n---\nWrite plainly.\n",
    );
    const harness = telling();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch({ message: "one" });
      yield* first.await;
      const send = (options: Omit<Nest.DispatchOptions, "message" | "check" | "result">) =>
        Effect.flatMap(
          nest.threads.send(first.thread, { message: "next", ...options }),
          (run) => run.await,
        );
      yield* send({ skills: [skill] });
      assert.deepStrictEqual(
        harness.opened.map(({ skills }) => skills.map(({ name }) => name)),
        [[], ["unslop"]],
      );
      assert.include(harness.opened[1]?.instructions, "unslop");
      yield* send({ access: { subagents: true } });
      assert.deepStrictEqual(harness.opened[2]?.subagents, { tools: [] });
      assert.deepStrictEqual(
        harness.opened.slice(1).map(({ resume }) => resume),
        ["scripted-1", "scripted-1"],
      );
      // Neither is asked for again: the thread goes on with them, in the same session.
      yield* send({});
      assert.strictEqual(harness.opened.length, 3);
    }).pipe(withNest(harness));
  });

  it.live("keeps the code of its last message to that message", () => {
    const harness = scriptedEffect((turn) =>
      Effect.map(turn.tools, (tools) =>
        tools.some(({ name }) => name === "whoami") ? "has it" : "has it not",
      ),
    );
    const whoami = Tool.make("whoami", {
      description: "Says who answers.",
      input: Schema.Struct({}),
      run: () => Effect.succeed("me"),
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch({ message: "one", tools: [whoami] });
      assert.strictEqual((yield* first.await).output, "has it");
      const second = yield* nest.threads.send(first.thread, { message: "two" });
      assert.strictEqual((yield* second.await).output, "has it not");
    }).pipe(withNest(harness));
  });
});
