import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Preset, Tool } from "../../../../../src/effect.ts";

export const Issue = Schema.Struct({ repo: Schema.String, number: Schema.Int });

/** Where comments went, by the test. */
export const comments: Array<{
  readonly repo: string;
  readonly number: number;
  readonly body: string;
}> = [];

/** The destination is bound from the creation data: the model only writes the body. */
const commentOn = (issue: typeof Issue.Type) =>
  Tool.make("comment", {
    description: "Comments on the issue",
    input: Schema.Struct({ body: Schema.String }),
    run: ({ body }) =>
      Effect.gen(function* () {
        const { data } = yield* Tool.ToolContext;
        comments.push({ ...issue, body });
        return `Commented on ${(data as typeof Issue.Type).repo}#${issue.number}.`;
      }),
  });

export default Preset.make({
  data: Issue,
  tools: (issue) => [commentOn(issue)],
});
