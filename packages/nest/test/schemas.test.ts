// Schemas from either library, through either entry: an Effect Schema given to the plain API as a
// Standard Schema, and a Zod schema given to the Effect API.
import { randomUUID } from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { z } from "zod";

import { dispatch, Preset, Tool } from "@nest/core/effect";
import * as Schemas from "@nest/core/Schemas";
import { createNest, definePreset, defineTool } from "@nest/core";
import { layer, scripted, scriptedEffect } from "../src/testing.ts";
import { lastLine } from "./plain.ts";

describe("the JSON Schema an agent is shown", () => {
  const shown = (schema: Schemas.Any) => Schemas.objectSchemaOf(Schemas.inputCodecOf(schema, "it"));

  it("has the fields of a class, a named struct and a union of objects", () => {
    class Label extends Schema.Class<Label>("Label")({ name: Schema.String }) {}
    const Named = Schema.Struct({ name: Schema.String }).annotate({ identifier: "Named" });
    for (const schema of [Label, Named]) {
      const { type, properties, required } = shown(schema);
      assert.deepStrictEqual(
        { type, properties, required },
        { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      );
    }
    const union = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("fix"), patch: z.string() }),
      z.object({ kind: z.literal("skip"), why: z.string() }),
    ]);
    for (const schema of [union, Schema.Union([Label, Named, Schema.Struct({ n: Schema.Int })])]) {
      const merged = shown(schema);
      assert.strictEqual(merged["type"], "object");
      // Claude's API refuses a tool's input with one of these at its top.
      for (const key of ["anyOf", "oneOf", "allOf", "$ref"]) {
        assert.notProperty(merged, key);
      }
    }
    const merged = shown(union);
    assert.hasAllKeys(merged["properties"], ["kind", "patch", "why"]);
    assert.deepStrictEqual(merged["required"], ["kind"]);
    assert.match(String(merged["description"]), /^One of these: .*"skip"/);
  });

  it("takes a schema of anything as any object, and refuses one that is for no object", () => {
    assert.strictEqual(shown(Schema.Struct({}))["type"], "object");
    assert.strictEqual(shown(z.unknown())["type"], "object");
    const refused = /Tool list's input: an agent writes it as an object/;
    const run = () => Effect.succeed("");
    for (const input of [
      Schema.Array(Schema.String),
      Schema.Union([Schema.String, Schema.Struct({ a: Schema.String })]),
    ]) {
      assert.throws(() => Tool.make("list", { description: "L.", input, run }), refused);
    }
    assert.throws(
      () => definePreset({ name: "lister", instructions: "L.", result: z.array(z.string()) }),
      /result: an agent writes it as an object/,
    );
  });
});

describe("schemas across the entries", () => {
  it.live("the plain API takes an Effect Schema as a Standard Schema, encoded as JSON", () =>
    Effect.promise(async () => {
      const Count = Schema.toStandardSchemaV1(
        Schema.Struct({ at: Schema.Date, count: Schema.Int }),
      );
      const counter = definePreset({
        name: "counter",
        instructions: "Count.",
        result: Count,
        tools: [
          defineTool({
            name: "double",
            description: "Doubles a number.",
            input: Schema.toStandardSchemaV1(Schema.Struct({ n: Schema.Number })),
            run: async ({ n }) => String(n * 2),
          }),
        ],
      });
      const harness = scripted(async (turn) => {
        const tools = await turn.tools();
        const double = tools.find(({ name }) => name === "double");
        assert.deepInclude(double?.inputSchema, { type: "object", required: ["n"] });
        const doubled = await turn.callTool("double", { n: 21 });
        await turn.callTool("submit_result", {
          at: "2026-01-02T03:04:05.000Z",
          count: Number(doubled.text),
        });
        return "Counted.";
      });
      const nest = await createNest({
        providers: { s: harness.harness },
        model: { provider: "s", model: "default" },
        presets: [counter],
      });
      try {
        const settled = await (
          await nest.dispatch(counter, { key: randomUUID(), message: "count" })
        ).wait();
        assert.strictEqual(settled.status, "succeeded");
        if (settled.status !== "succeeded") {
          return;
        }
        // Decoded by the Effect Schema: the date is a Date.
        assert.instanceOf(settled.output.at, Date);
        assert.strictEqual(settled.output.count, 42);
      } finally {
        await nest.close();
      }
    }),
  );

  it.live("the Effect API takes a Zod schema for a result, creation data and a tool", () => {
    const Labels = z.object({ labels: z.array(z.enum(["bug", "docs"])) });
    const tag = Tool.make("tag", {
      description: "Tags it.",
      input: z.object({ tag: z.string() }),
      run: ({ tag }) => Effect.succeed(`tagged ${tag}`),
    });
    const labeler = Preset.make({
      name: "labeler",
      instructions: "Label it.",
      result: Labels,
      data: z.object({ repo: z.string() }),
      tools: ({ repo }) => (repo === "acme/app" ? [tag] : []),
    });
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const tagged = yield* turn.callTool("tag", { tag: lastLine(turn.prompt) });
        assert.strictEqual(tagged.text, "tagged it");
        yield* turn.callTool("submit_result", { labels: ["bug"] });
        return "Labelled.";
      }),
    );
    return Effect.gen(function* () {
      const run = yield* dispatch(labeler, {
        key: randomUUID(),
        message: "it",
        data: { repo: "acme/app" },
      });
      const { output } = yield* run.await;
      assert.deepStrictEqual(output, { labels: ["bug"] });
    }).pipe(
      Effect.provide(
        layer({
          providers: { s: harness.harness },
          model: { provider: "s", model: "default" },
          presets: [labeler],
        }),
      ),
    );
  });
});
