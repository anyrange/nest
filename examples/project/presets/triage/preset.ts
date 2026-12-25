import { fileURLToPath } from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { Preset, Tool } from "nest/effect";
import * as GitHub from "nest/github";

import { commentOnIssue } from "../../tools/comment.ts";

const Issue = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  labels: Schema.Array(Schema.String),
  body: Schema.String,
});

const issues = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(
    fileURLToPath(new URL("../../issues.json", import.meta.url)),
  );
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Issue)))(text);
});

const searchIssues = Tool.make("search_issues", {
  description:
    "Searches the issue tracker. Returns issues whose title, body or labels contain any word of the query.",
  input: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Words to look for",
    }),
    state: Schema.optional(Schema.Literals(["open", "closed", "all"])),
  }),
  run: ({ query, state = "all" }) =>
    Effect.map(issues, (all) => {
      const words = query
        .toLowerCase()
        .split(/\W+/)
        .filter((word) => word.length > 2);
      return all.filter(
        (issue) =>
          (state === "all" || issue.state === state) &&
          words.some((word) =>
            `${issue.title} ${issue.body} ${issue.labels.join(" ")}`.toLowerCase().includes(word),
          ),
      );
    }),
});

export default Preset.make({
  description: "Labels an issue report and finds its duplicate",
  // A thread a GitHub delivery started is about one issue; one from the CLI is not.
  data: Schema.UndefinedOr(GitHub.IssueRef),
  // The issue is bound from the creation data: the model writes the comment, never where it goes.
  tools: (issue) => (issue === undefined ? [searchIssues] : [searchIssues, commentOnIssue(issue)]),
  result: Schema.Struct({
    summary: Schema.String.annotate({ description: "One sentence" }),
    labels: Schema.Array(
      Schema.Literals(["bug", "feature", "docs", "question", "cli", "harness", "http"]),
    ).check(Schema.isMinLength(1)),
    priority: Schema.Literals(["low", "medium", "high"]),
    duplicateOf: Schema.NullOr(Schema.Int).annotate({
      description: "The ID of the issue this duplicates, or null",
    }),
  }),
});
