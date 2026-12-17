// Reviews a change in a git repository between two commits, and prints the review.
//
//   node review.ts <repository> <base> <head> [--model <harness/model>]
//   node review.ts --thread <id> --reply "<message about a finding>"
//
// The repository is a path or a clone URL. One thread is one change, found by a key of the
// repository and the base: a later review of it (a new head) supersedes the one still running and
// lists the earlier findings it may resolve; a reply goes on the same thread, by its id.
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

import { createNest } from "nest";
import type { Nest, Settled } from "nest";
import { loadProject } from "nest/project";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import reviewer, { Review } from "./agents/review/agent.ts";
import { findingId } from "./agents/review/grounding.ts";

const ROOT = new URL(".", import.meta.url).pathname;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    thread: { type: "string" },
    model: { type: "string", multiple: true },
    reply: { type: "string" },
    json: { type: "boolean" },
  },
});

const decodeReview = Schema.decodeUnknownOption(Review);

/** The earlier findings of a thread, with their IDs, for the next review to resolve. */
const earlier = async (nest: Nest, thread: string | undefined) => {
  const detail = thread === undefined ? undefined : await nest.threads.read(thread);
  const last = detail?.runs.findLast((run) => run.state === "succeeded" && run.output);
  const findings = Option.match(decodeReview(last?.output), {
    onNone: () => [],
    onSome: (earlierReview) => earlierReview.findings,
  });
  return findings.map(({ path, line, quote, title }) => ({
    id: findingId(path, quote),
    path,
    line,
    title,
  }));
};

const reviewMessage = async (
  nest: Nest,
  thread: string | undefined,
  base: string,
  head: string,
) => {
  const before = await earlier(nest, thread);
  return [
    `Review the change from ${base} to ${head}. The commit under review is checked out in your working directory; the change started from ${base}.`,
    ...(before.length === 0
      ? []
      : [
          "",
          "Earlier findings on this change, by ID:",
          ...before.map((f) => `- ${f.id}: ${f.path}:${f.line} ${f.title}`),
        ]),
  ].join("\n");
};

const print = (settled: Settled<Review>) => {
  if (settled.status !== "succeeded") {
    console.error(
      settled.status === "failed"
        ? `[review] failed: ${settled.message}`
        : settled.status === "cancelled" && settled.supersededBy !== undefined
          ? `[review] superseded by ${settled.supersededBy}`
          : `[review] ${settled.status}`,
    );
    process.exitCode = 1;
    return;
  }
  if (values.json) {
    console.log(JSON.stringify(settled.output, null, 2));
    return;
  }
  const review = settled.output;
  console.log(`\n${review.summary}\n`);
  for (const finding of review.findings) {
    console.log(`${finding.severity} ${finding.path}:${finding.line}  ${finding.title}`);
    console.log(`    ${finding.quote.trim()}`);
    console.log(`  ${finding.body}\n`);
  }
  if (review.resolved.length > 0) {
    console.log(`Resolved: ${review.resolved.join(", ")}`);
  }
  const usage = settled.usage;
  console.error(
    `[review] ${settled.model}${usage?.totalTokens === undefined ? "" : `, ${usage.totalTokens} tokens`}${usage?.cost === undefined ? "" : `, ${usage.cost.amount.toFixed(4)} ${usage.cost.currency}`}`,
  );
};

const main = async () => {
  const nest = await createNest(await loadProject(ROOT));
  try {
    const models = values.model === undefined ? {} : { models: values.model };
    let run;
    if (values.reply !== undefined) {
      if (values.thread === undefined) {
        throw new Error("--reply needs the review's --thread.");
      }
      // A reply is the next turn of the same thread: no supersede key, so it waits its turn.
      run = await nest.dispatch(reviewer, {
        thread: values.thread,
        message: values.reply,
        ...models,
      });
    } else {
      const [repository, base, head] = positionals;
      if (repository === undefined || base === undefined || head === undefined) {
        throw new Error("Usage: node review.ts <repository> <base> <head>");
      }
      const key = `review:${createHash("sha256").update(`${repository}\n${base}`).digest("hex").slice(0, 12)}`;
      const known = (await nest.threads.list({ agent: "review", archived: true })).find(
        (thread) => thread.key === key,
      );
      run = await nest.dispatch(reviewer, {
        key,
        message: await reviewMessage(nest, known?.id, base, head),
        data: { repository },
        // The worktree is put at the head; a newer head's review cancels this one.
        ref: head,
        supersede: "head",
        ...models,
      });
      console.error(`[review] thread ${run.thread}`);
    }
    console.error(`[review] run ${run.id}`);
    for await (const { event } of run.events()) {
      if (event.type === "tool.started") {
        console.error(`[tool] ${String(event["title"])}`);
      }
      if (event.type === "result.rejected") {
        const failures = Array.isArray(event["failures"]) ? event["failures"].join(" ") : "";
        console.error(`[review] answer ${String(event["attempt"])} sent back: ${failures}`);
      }
      if (event.type === "problem.reported") {
        console.error(`[review] problem: ${String(event["problem"])}`);
      }
      if (event.type === "run.paused") {
        console.error(`[review] paused until ${String(event["until"])}`);
      }
    }
    print(await run.wait());
  } finally {
    await nest.close();
  }
};

await main();
