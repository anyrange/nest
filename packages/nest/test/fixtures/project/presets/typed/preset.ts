import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Preset, Tool } from "../../../../../src/effect.ts";

const lookup = Tool.make("lookup", {
  description: "Looks a word up",
  input: Schema.Struct({ word: Schema.String }),
  run: ({ word }) =>
    Effect.gen(function* () {
      const { thread } = yield* Tool.ToolContext;
      return { word, length: word.length, thread };
    }),
});

export default Preset.make({
  description: "Answers with a typed result",
  tools: [lookup],
  result: Schema.Struct({ answer: Schema.String, count: Schema.Int }),
});
