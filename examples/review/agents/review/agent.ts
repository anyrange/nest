import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Agent, Tool, Workspace } from "nest/effect";

import { groundedLine, normalize, numbered, searchWord } from "./grounding.ts";

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

export const Finding = Schema.Struct({
  path: text(500).annotate({ description: "The file, from the repository's root" }),
  line: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
    description: "The line in the file at the reviewed commit",
  }),
  quote: text(300).annotate({ description: "That line's text, copied exactly and whole" }),
  severity: Schema.Literals(["P1", "P2", "P3"]),
  title: text(120),
  body: text(1200),
});
export type Finding = typeof Finding.Type;

export const Review = Schema.Struct({
  summary: text(1500),
  findings: Schema.Array(Finding).check(Schema.isMaxLength(15)),
  resolved: Schema.Array(text(60))
    .check(Schema.isMaxLength(30))
    .annotate({ description: "IDs of earlier findings this change fixes" }),
});
export type Review = typeof Review.Type;

/** A thread is one change under review, in one repository: a path or a clone URL. */
export const Change = Schema.Struct({ repository: Schema.String });

const GREP = `git cat-file -e "HEAD:$NEST_PATH" 2>/dev/null || exit 3
git show "HEAD:$NEST_PATH" | grep -n -F -e "$NEST_WORD"
exit 0`;

/** A commit, branch or tag; never an option (`-`), so git cannot take it for one. */
const Revision = Schema.String.check(Schema.isPattern(/^[^-\s]\S{0,199}$/)).annotate({
  description: "A commit, branch or tag",
});

/** What a git command may print back: a big diff is cut, and says so. */
const MAX_OUTPUT = 200_000;

/**
 * git, in place of a shell: the agent has none (`shell: false`), so it cannot read outside the
 * worktree or run what a change under review tells it to. The host runs these commands, in the
 * run's worktree, with the values passed as variables rather than spliced into the command.
 */
export const gitTool = Tool.make("git", {
  description:
    "Reads the repository: diff (the change from base to the commit under review; with path, one file of it), show (a file as it is at base; needs path) or log (the commits from base to the commit under review).",
  input: Schema.Struct({
    command: Schema.Literals(["diff", "show", "log"]),
    base: Revision,
    path: Schema.optional(text(500)),
  }),
  run: ({ command, base, path }) =>
    Effect.gen(function* () {
      if (command === "show" && path === undefined) {
        return "show needs a path.";
      }
      const { workspace } = yield* Tool.ToolContext;
      const script =
        command === "diff"
          ? `git diff "$NEST_BASE" HEAD${path === undefined ? "" : ' -- "$NEST_PATH"'}`
          : command === "show"
            ? 'git show "$NEST_BASE:$NEST_PATH"'
            : 'git log --oneline "$NEST_BASE..HEAD"';
      const shown = yield* workspace.exec(script, {
        env: { NEST_BASE: base, NEST_PATH: (path ?? "").replace(/^\.?\//, "") },
      });
      if (shown.exitCode !== 0) {
        return `git ${command} failed (exit ${shown.exitCode}): ${shown.output.slice(0, 2000)}`;
      }
      return shown.output.length > MAX_OUTPUT
        ? `${shown.output.slice(0, MAX_OUTPUT)}\n[cut at ${MAX_OUTPUT} characters: ask for one path at a time]`
        : shown.output;
    }),
});

/**
 * Keeps a finding whose quote is on a line of its file at the reviewed commit, moved to the
 * nearest such line, and sends the rest back once; on the last answer they are dropped.
 */
const groundFindings: Agent.Check<Review, typeof Change.Type> = (review, context) =>
  Effect.gen(function* () {
    const workspace = context.workspace;
    const kept: Array<Finding> = [];
    const failures: Array<string> = [];
    const seen = new Set<string>();
    for (const finding of review.findings) {
      const key = `${finding.path}\n${normalize(finding.quote)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      // The file at the reviewed commit, not as the agent may have left it: the lines with the
      // quote's longest word, which keeps the output small for a big file.
      const shown = yield* workspace.exec(GREP, {
        env: {
          NEST_PATH: finding.path.replace(/^\.?\//, ""),
          NEST_WORD: searchWord(finding.quote),
        },
      });
      const line =
        shown.exitCode === 0
          ? groundedLine(numbered(shown.output), finding.quote, finding.line)
          : undefined;
      if (line !== undefined) {
        kept.push({ ...finding, line });
      } else {
        failures.push(
          shown.exitCode === 0
            ? `"${finding.title}": the quote is on no line of ${finding.path} at the reviewed commit. Copy the line from the file, or drop the finding.`
            : `"${finding.title}": ${finding.path} is not a file at the reviewed commit.`,
        );
      }
    }
    if (failures.length > 0 && !context.final) {
      return Agent.reject(failures);
    }
    return Agent.accept({ ...review, findings: kept });
  });

export default Agent.make({
  description: "Reviews a change between two commits for defects, read-only",
  data: Change,
  result: Review,
  check: groundFindings,
  // As the Claude and Codex adapters name them: Opus, then GPT-6.1 Sol.
  models: ["claude/claude-opus-5-5", "codex/gpt-6.1-sol"],
  skills: ["unslop"],
  tools: [gitTool],
  // It reads the code with its harness's file tools and the git tool, and has no shell: a change
  // under review cannot get it to read outside the worktree, or to run what the change adds.
  access: "read",
  shell: false,
  // A worktree of the thread's repository at each run's ref, removed when the run ends.
  workspace: (change) => Workspace.worktree({ repository: change.repository, retain: "run" }),
});
