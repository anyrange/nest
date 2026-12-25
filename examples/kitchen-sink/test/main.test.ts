// The kitchen sink on a scripted harness: the commands that start agents, and `threads`, with no
// login, no network and no Effect.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "vite-plus/test";

import type { RequestInfo } from "nest";
import { memory } from "nest/storage/memory";
import { scripted } from "nest/testing";
import type { Turn } from "nest/testing";

import { answerOf, ask, edit, research, start, threads, writeBrief } from "../main.ts";
import type { Io } from "../main.ts";

/** One script for every agent, by what its instructions say. */
const script = async (turn: Turn) => {
  if (turn.instructions.includes("team's notes")) {
    const found = await turn.callTool("search_notes", { query: "sync workspaces" });
    const ids = (JSON.parse(found.text) as Array<{ id: string }>).map(({ id }) => id);
    turn.say("It syncs.");
    await turn.callTool("submit_result", { answer: "Every five minutes.", sources: ids });
    return "It syncs.";
  }
  if (turn.instructions.includes("researcher thread")) {
    if (turn.prompt.includes("What is Lantern?")) {
      const runs: Array<string> = [];
      for (const part of ["How does it store data?", "How does it sync?"]) {
        const started = await turn.callTool("start_thread", { agent: "researcher", message: part });
        runs.push((JSON.parse(started.text) as { run: string }).run);
      }
      await turn.callTool("wait_children", { runs });
      return "Waiting for the researchers.";
    }
    // The run resumes with its children's outcomes as the next turn's message.
    await turn.callTool("submit_result", { summary: "A synced SQLite store.", parts: 2 });
    return "Merged.";
  }
  const decision = await turn.ask({ kind: "edit", title: "edit CHANGELOG.md" });
  if (decision?.outcome === "allow_once") {
    writeFileSync(join(turn.cwd, "CHANGELOG.md"), "## 2.1\n\n- Sync every minute.\n");
    return "Added the entry.";
  }
  return "Left it.";
};

const nestOf = (harness = scripted(script)) =>
  start({ storage: memory(), harnesses: { s: harness.harness }, models: ["s"] });

const recorder = (answer: Io["answer"] = async () => ({ outcome: "reject" })) => {
  const io = { out: "", notes: [] as Array<string> };
  const sink: Io = {
    out: (text) => {
      io.out += text;
    },
    note: (text) => {
      io.notes.push(text);
    },
    answer,
  };
  return { io, sink };
};

describe("kitchen sink", () => {
  it("asks the researcher, streams its reply, and goes on with the key's thread", async () => {
    const nest = await nestOf();
    try {
      const { io, sink } = recorder();
      const first = await ask(nest, sink, "Does Lantern sync?", "k1");
      assert.deepInclude(first, {
        status: "succeeded",
        output: { answer: "Every five minutes.", sources: ["n3", "n5"] },
      });
      assert.include(io.out, "It syncs.");
      await ask(nest, sink, "And how often?", "k1");
      const listed = recorder();
      await threads(nest, listed.sink);
      // One thread for the key, with both runs.
      assert.strictEqual(listed.io.out.trim().split("\n").length, 1);
    } finally {
      await nest.close();
    }
  });

  it("has the lead start researchers, wait for them, and merge", async () => {
    const nest = await nestOf();
    try {
      const { io, sink } = recorder();
      const settled = await research(nest, sink, "What is Lantern?");
      assert.deepInclude(settled, {
        status: "succeeded",
        output: { summary: "A synced SQLite store.", parts: 2 },
      });
      assert.strictEqual(
        io.notes.filter((note) => note.includes("(researcher): succeeded")).length,
        2,
      );
    } finally {
      await nest.close();
    }
  });

  it("does the job's steps in order, and writes the file only when told to keep it", async () => {
    const nest = await nestOf();
    try {
      const dropped = recorder(async () => ({ answers: { keep: "no" } }));
      const settled = await writeBrief(nest, dropped.sink, "Does Lantern sync?");
      assert.deepInclude(settled, {
        status: "succeeded",
        output: { answer: "Every five minutes." },
      });
      const kept = recorder(async () => ({ answers: { keep: "yes" } }));
      await writeBrief(nest, kept.sink, "Does Lantern sync?");
      const file = kept.io.out.trim();
      assert.strictEqual(
        readFileSync(file, "utf8"),
        "# Does Lantern sync?\n\nEvery five minutes.\n",
      );
      rmSync(file);
    } finally {
      await nest.close();
    }
  });

  it("asks before the editor edits, and reports what it changed", async () => {
    const repo = mkdtempSync(join(tmpdir(), "kitchen-sink-"));
    const git = (...args: Array<string>) => execFileSync("git", args, { cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, "README.md"), "# Lantern\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const nest = await nestOf();
    try {
      const asked: Array<RequestInfo> = [];
      const { io, sink } = recorder(async (request) => {
        asked.push(request);
        return { outcome: "allow_once" };
      });
      const settled = await edit(nest, sink, "Add a CHANGELOG entry", { cwd: repo });
      assert.deepInclude(settled, { status: "succeeded", output: "Added the entry." });
      assert.deepInclude(asked[0]?.payload, { title: "edit CHANGELOG.md" });
      assert.include(io.notes.join("\n"), "CHANGELOG.md +3 -0");
    } finally {
      await nest.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reads an option by its number, and words of one's own where they are taken", () => {
    const options = [
      { id: "a.ts", label: "The first file" },
      { id: "b.ts", label: "The second file" },
    ];
    const question = { id: "q", prompt: "Which?", options, multiSelect: false };
    assert.strictEqual(answerOf(question, "2"), "b.ts");
    assert.strictEqual(answerOf(question, "a.ts"), "a.ts");
    assert.isUndefined(answerOf(question, "neither"));
    assert.strictEqual(answerOf({ ...question, allowFreeText: true }, "neither"), "neither");
    assert.deepStrictEqual(answerOf({ ...question, multiSelect: true }, "1, 2"), ["a.ts", "b.ts"]);
    assert.strictEqual(answerOf({ ...question, options: [] }, "a line"), "a line");
  });
});
