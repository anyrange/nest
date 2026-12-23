// Jobs in the plain API, as a user of `nest` writes them: no Effect import here.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

import { assert, describe, it } from "vite-plus/test";
import { z } from "zod";

import { createNest, defineAgent, defineJob, NestError } from "@nest/core";
import type { Nest, NestOptions } from "@nest/core";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import { nestOf, produce as produceIn } from "./fixtures/job.ts";

const writer = defineAgent({
  name: "writer",
  instructions: "Write a script.",
  result: z.object({ lines: z.array(z.string()) }),
});

const scripts = scripted(async (turn) => {
  await turn.callTool("submit_result", { lines: [turn.prompt.split("\n").at(-1) ?? ""] });
  return "Written.";
});

const VERDICT = {
  questions: [
    {
      id: "verdict",
      prompt: "Publish it?",
      options: [
        { id: "yes", label: "Publish" },
        { id: "no", label: "Do it again" },
      ],
    },
  ],
};

const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean): Promise<A> => {
  for (let tries = 0; tries < 500; tries++) {
    const value = await read();
    if (done(value)) {
      return value;
    }
    await sleep(10);
  }
  throw new Error("Timed out waiting.");
};

/** Does `work` on a Nest with these agents, and closes it. */
const withNest = async <A>(
  agents: NestOptions["agents"],
  work: (nest: Nest) => Promise<A>,
  options: Partial<NestOptions> = {},
): Promise<A> => {
  const nest = await createNest({
    harnesses: { s: scripts.harness },
    models: ["s"],
    agents: [writer, ...(agents ?? [])],
    ...options,
  });
  try {
    return await work(nest);
  } finally {
    await nest.close();
  }
};

const waits = (nest: Nest, run: string) =>
  until(
    () => nest.runs.read(run),
    (info) => info?.state === "waiting",
  );

describe("defineJob", () => {
  it("runs agents and steps, waits for a person across a restart, and gives a typed output", async () => {
    let renders = 0;
    let caught = 0;
    const published: Array<string> = [];
    const produce = defineJob({
      name: "produce",
      runData: z.object({ piece: z.string() }),
      run: async (job) => {
        const script = await job.agent("write", writer, { message: job.runData.piece });
        const video = await job.step("render", async ({ progress }) => {
          progress("half way");
          renders += 1;
          return { file: `${script.output.lines.join(" ")}.mp4` };
        });
        // Let go of while it waits: neither its `catch` nor its `finally` is run by that.
        const review = await job.ask("review", VERDICT).catch((error: unknown) => {
          caught += 1;
          throw error;
        });
        if (review.status === "answered" && review.answers["verdict"] === "yes") {
          await job.step("publish", () => void published.push(video.file), {
            onInterrupted: "report",
          });
        }
        return { ...video, review: review.status };
      },
    });
    const storage = sqlite(join(mkdtempSync(join(tmpdir(), "nest-plain-jobs-")), "nest.db"));
    const id = await withNest(
      [produce],
      async (nest) => {
        const said: Array<string> = [];
        const run = await nest.dispatch(produce, {
          message: "The one on cats",
          runData: { piece: "cats" },
        });
        const watch = (async () => {
          for await (const { event } of run.events()) {
            if (event.type === "step.progress") {
              said.push(String(event["message"]));
            }
            if (event.type === "run.waiting" && Array.isArray(event["requests"])) {
              return;
            }
          }
        })();
        await waits(nest, run.id);
        await watch;
        assert.deepStrictEqual(said, ["half way"]);
        return run.id;
      },
      { storage },
    );
    await withNest(
      [produce],
      async (nest) => {
        const [request] = await nest.requests.list({ run: id });
        assert(request !== undefined);
        await nest.requests.answer(request.id, { answers: { verdict: "yes" } });
        const settled = await (await nest.run(id))?.wait();
        assert(settled?.status === "succeeded");
        assert.deepStrictEqual(settled.output, { file: "cats.mp4", review: "answered" });
      },
      { storage },
    );
    assert.deepStrictEqual([renders, caught, published], [1, 0, ["cats.mp4"]]);
  });

  it("goes on in another process after its own was killed, doing again only the step cut off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nest-plain-jobs-"));
    const [database, log] = [join(dir, "nest.db"), join(dir, "log")];
    const worker = spawn(
      process.execPath,
      [join(import.meta.dirname, "fixtures", "job.ts"), database, log],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [run] = (await once(createInterface({ input: worker.stdout }), "line")) as [string];
    worker.kill("SIGKILL");
    await once(worker, "exit");
    // Its lease holds a while yet: this process takes over once it runs out.
    const nest = await nestOf(database, produceIn(log), log);
    try {
      const settled = await (await nest.run(run))?.wait();
      assert.deepInclude(settled, { status: "succeeded", output: "script.wav rendered" });
      assert.deepStrictEqual(readFileSync(log, "utf8").trim().split("\n"), [
        "write",
        "voice",
        "render 1",
        "render 2",
      ]);
    } finally {
      await nest.close();
    }
  });

  it("rejects with a NestError where a step fails, and fails the run where nothing catches it", async () => {
    const seen: Array<unknown> = [];
    const flaky = defineJob({
      name: "flaky",
      run: async (job) => {
        const fail = () => {
          throw new Error("no disk");
        };
        await job.step("one", fail).catch((error: unknown) => seen.push(error));
        await job.step("two", fail);
      },
    });
    await withNest([flaky], async (nest) => {
      const settled = await (await nest.dispatch(flaky, { message: "go" })).wait();
      assert(settled.status === "failed");
      assert.strictEqual(settled.reason, "job");
      assert.include(settled.message, 'Step "two" failed: no disk');
    });
    const [error] = seen;
    assert(error instanceof NestError);
    assert.deepStrictEqual([error.tag, error.reason], ["JobError", "failed"]);
  });

  it("aborts a step's signal on a cancel, and what is left of its code does nothing more", async () => {
    const aborted: Array<string> = [];
    let after = 0;
    const long = defineJob({
      name: "long",
      run: async (job) => {
        await job
          .step("work", async ({ signal }) => {
            await sleep(60_000, undefined, { signal }).catch((error: unknown) => {
              aborted.push("work");
              throw error;
            });
          })
          .finally(() => {
            after += 1;
          });
      },
    });
    await withNest([long], async (nest) => {
      const run = await nest.dispatch(long, { message: "go" });
      await until(run.status, ({ state }) => state === "running");
      await until(
        () => nest.threads.timeline(run.thread),
        ({ runs }) => runs[0]?.items.length === 1,
      );
      await run.cancel();
      assert.strictEqual((await run.wait()).status, "cancelled");
      await sleep(30);
    });
    assert.deepStrictEqual([aborted, after], [["work"], 0]);
  });

  it("begins nothing from code that was let go of while the run waits", async () => {
    let strays = 0;
    let begun = 0;
    const stray = defineJob({
      name: "stray",
      run: async (job) => {
        begun += 1;
        const first = begun === 1;
        // Not in a step, so the run does not know of it, and waits for the answer alone.
        const beside = sleep(first ? 100 : 0).then(() =>
          job.step("beside", () => {
            strays += 1;
            return first ? "stray" : "again";
          }),
        );
        const [answer, said] = await Promise.all([job.ask("review", VERDICT), beside]);
        return `${answer.status} ${said}`;
      },
    });
    await withNest([stray], async (nest) => {
      const run = await nest.dispatch(stray, { message: "go" });
      await waits(nest, run.id);
      await sleep(200);
      assert.strictEqual(strays, 0);
      const [request] = await run.requests.pending();
      await run.requests.answer(request?.id ?? "", { answers: { verdict: "no" } });
      const settled = await run.wait();
      assert.strictEqual(settled.status === "succeeded" && settled.output, "answered again");
    });
    assert.strictEqual(strays, 1);
  });
});
