// A host's toolkit as an Effect program makes one: its options decoded by an Effect Schema, its
// tools' services built from its layer.
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Nest from "@nest/core/Nest";
import * as Preset from "@nest/core/Preset";
import * as Tool from "@nest/core/Tool";
import * as Toolkit from "@nest/core/Toolkit";
import { layer, scriptedEffect } from "../src/testing.ts";

class Browser extends Context.Service<
  Browser,
  { readonly open: (url: string) => Effect.Effect<string> }
>()("test/Browser") {}

const browser = Toolkit.make({
  name: "browser",
  options: Schema.Struct({ since: Schema.DateFromString, url: Schema.String }),
  layer: Layer.succeed(Browser, { open: (url) => Effect.succeed(`opened ${url}`) }),
  tools: (tool) => [
    tool({
      name: "open_page",
      description: "Opens a page.",
      input: Schema.Struct({ path: Schema.String }),
      effect: "read",
      // The options as the schema has them: a `Date`, of the text a preset wrote.
      run: ({ path }, { options }) =>
        Effect.flatMap(Browser, (each) =>
          each.open(`${options.url}${path}?since=${options.since.getUTCFullYear()}`),
        ),
    }),
    Tool.make("where", {
      description: "Where the run works.",
      input: Schema.Struct({}),
      run: () => Effect.map(Tool.ToolContext, (context) => context.thread),
    }),
  ],
});

it.live("gives its tools their services and its options as its schema decodes them", () => {
  const harness = scriptedEffect((turn) =>
    Effect.gen(function* () {
      const opened = yield* turn.callTool("open_page", { path: "/a" });
      const where = yield* turn.callTool("where", {});
      return `${opened.text} ${where.text}`;
    }),
  );
  const reader = Preset.make({
    name: "reader",
    toolkits: browser.on({ url: "http://box", since: "2026-01-02T00:00:00.000Z" }),
  });
  return Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    const run = yield* nest.dispatch(reader, { message: "read" });
    const settled = yield* run.await;
    assert.strictEqual(settled.text, `opened http://box/a?since=2026 ${run.thread}`);
  }).pipe(
    Effect.provide(
      layer({
        presets: [reader],
        providers: { s: harness.harness },
        model: { provider: "s", model: "default" },
        toolkits: [browser],
      }),
    ),
  );
});
