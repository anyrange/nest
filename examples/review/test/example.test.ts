// The review example on a scripted harness: a repository with a planted defect, a review at its
// head, quote grounding, the worktree removed after the run, and a reply.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Nest from "nest/effect";
import { projectLayer, scriptedEffect } from "nest/testing";
import type { ScriptedTurn } from "nest/testing";

import review from "../agents/review/agent.ts";
import { findingId, groundedLine, numbered } from "../agents/review/grounding.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A repository whose second commit divides by a count that can be zero. */
const repository = () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "review-repo-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "nest@example.com");
  git(repo, "config", "user.name", "Nest");
  writeFileSync(
    join(repo, "stats.ts"),
    "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n",
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "total");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(
    join(repo, "stats.ts"),
    [
      "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);",
      "",
      "export const mean = (xs: number[]) => {",
      "  return total(xs) / xs.length;",
      "};",
      "",
    ].join("\n"),
  );
  git(repo, "commit", "-q", "-am", "mean");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
};

const finding = (quote: string, line: number) => ({
  path: "stats.ts",
  line,
  quote,
  severity: "P2",
  title: "mean of no numbers is NaN",
  body: "An empty list divides 0 by 0, so mean returns NaN. Return 0 or throw for an empty list.",
});

describe("review example", () => {
  it("grounds a quote on the nearest line that has it", () => {
    const lines = numbered("3:  return x;\n9:  return x;\nnot a line");
    assert.strictEqual(groundedLine(lines, "return x;", 8), 9);
    assert.strictEqual(groundedLine(lines, "return y;", 8), undefined);
    assert.strictEqual(groundedLine(lines, "}", 3), undefined);
    assert.strictEqual(findingId("a.ts", "  return  x; "), findingId("a.ts", "return x;"));
  });

  it.live("reviews the head in a worktree, grounds its findings, and removes the worktree", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "review-home-")));
    process.env["NEST_HOME"] = home;
    const { repo, base, head } = repository();
    const seen: Array<{ cwd: string; head: string }> = [];
    const harness = scriptedEffect((turn: ScriptedTurn) =>
      Effect.gen(function* () {
        seen.push({ cwd: turn.cwd, head: git(turn.cwd, "rev-parse", "HEAD") });
        assert.strictEqual(turn.model, "claude-opus-5-5");
        if (turn.prompt.includes("\n\nWhy is an empty list possible?")) {
          yield* turn.callTool("submit_result", {
            summary: "An empty list reaches mean from any caller; the finding holds.",
            findings: [finding("return total(xs) / xs.length;", 4)],
            resolved: [],
          });
          return "Answered.";
        }
        if (turn.prompt.includes("Earlier findings")) {
          // The second review: the defect is still there, nothing new is resolved.
          assert.match(
            turn.prompt,
            new RegExp(findingId("stats.ts", "return total(xs) / xs.length;")),
          );
        }
        if (turn.prompt.includes("is on no line of stats.ts")) {
          // Sent back: the made-up quote goes, the real one stays.
          yield* turn.callTool("submit_result", {
            summary: "Adds mean, which returns NaN for an empty list.",
            findings: [finding("return total(xs) / xs.length;", 40)],
            resolved: [],
          });
          return "Fixed the quote.";
        }
        const tools = (yield* turn.tools).map(({ name }) => name);
        assert.includeMembers(tools, ["report_problem", "submit_result", "git"]);
        // The skills are listed, by folder.
        assert.match(turn.instructions, /- unslop: How to word text/);
        assert.match(turn.instructions, /- trace-a-claim: How to settle a question/);
        // No shell: the change comes from the git tool, run by the host in the worktree.
        const diff = yield* turn.callTool("git", { command: "diff", base });
        assert.match(diff.text, /\+\+\+ b\/stats.ts/);
        const option = yield* turn.callTool("git", { command: "log", base: "--output=/tmp/x" });
        assert.isTrue(option.isError);
        // One real quote on the wrong line, one made up.
        yield* turn.callTool("submit_result", {
          summary: "Adds mean.",
          findings: [
            finding("return total(xs) / xs.length;", 40),
            { ...finding("return xs.length === 0 ? 0 : 1;", 2), title: "made up" },
          ],
          resolved: [],
        });
        return "Reviewed.";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* Nest.dispatch(review, {
        key: `review:${randomUUID()}`,
        message: `Review the change from ${base} to ${head}.`,
        data: { repository: repo },
        ref: head,
        supersede: "head",
      });
      const result = yield* run.await;
      const events = (yield* nest.export({ run: run.id })).map(({ event }) => event);
      // The quote grounds the finding, which moves to its line.
      assert.deepStrictEqual(
        result.output.findings.map(({ title, line }) => `${title}@${line}`),
        ["mean of no numbers is NaN@4"],
      );
      assert.deepStrictEqual(
        events.flatMap((event) => (event.type === "result.rejected" ? [event["by"]] : [])),
        ["check"],
      );
      assert.strictEqual(seen[0]?.head, head);
      assert.isFalse(existsSync(seen[0]?.cwd ?? ""), "the worktree is removed when the run ends");
      assert.deepStrictEqual(
        readdirSync(join(home, "worktrees", repo.split("/").at(-1) ?? "")),
        [],
      );
      // The repository has no branch or worktree left behind.
      assert.strictEqual(git(repo, "worktree", "list").split("\n").length, 1);

      // A reply about the finding is a later turn of the thread, at the same head.
      const reply = yield* Nest.run(review, {
        thread: run.thread,
        message: "Why is an empty list possible?",
      });
      assert.match(reply.output.summary, /finding holds/);
      assert.strictEqual(seen.at(-1)?.head, head);
    }).pipe(
      // The agent's models are Claude's and Codex's: here both harnesses are the script.
      Effect.provide(
        projectLayer(ROOT, {
          config: { harnesses: { claude: harness.harness, codex: harness.harness } },
        }),
      ),
    );
  });
});
