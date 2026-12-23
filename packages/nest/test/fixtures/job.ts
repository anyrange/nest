// A job for a test to kill in the middle of its second step. Run by itself, it is the worker that
// is killed: it dispatches the job on the SQLite file it is given, with a short lease, and prints
// the run's id once the step has begun. The test then runs the same job in its own process.
import { appendFileSync } from "node:fs";

import { createNest, defineAgent, defineJob } from "../../src/index.ts";
import { sqlite } from "../../src/storage/sqlite.ts";
import { scripted } from "../../src/testing.ts";

/** Each thing it does outside Nest is a line of `log`, which outlives the process. */
export const produce = (log: string, begun: (run: string) => void = () => {}) => {
  const did = (what: string) => {
    appendFileSync(log, `${what}\n`);
  };
  return defineJob({
    name: "produce",
    run: async (job) => {
      const { text } = await job.agent("write", writer, { message: job.message });
      const voice = await job.step("voice", () => {
        did("voice");
        return `${text}.wav`;
      });
      return job.step("render", ({ attempt }) => {
        did(`render ${attempt}`);
        if (attempt === 1) {
          begun(job.run);
          return new Promise<string>(() => {});
        }
        return `${voice} rendered`;
      });
    },
  });
};

export const writer = defineAgent({ name: "writer", instructions: "Write." });

/** Nest with the job on a SQLite file: what both processes run. */
export const nestOf = (database: string, job: ReturnType<typeof produce>, log: string) =>
  createNest({
    harnesses: {
      s: scripted(async () => {
        appendFileSync(log, "write\n");
        return "script";
      }).harness,
    },
    models: ["s"],
    agents: [writer, job],
    storage: sqlite(database),
    lease: 1000,
  });

if (import.meta.filename === process.argv[1]) {
  const [database = "", log = ""] = process.argv.slice(2);
  const job = produce(log, (run) => process.stdout.write(`${run}\n`));
  const nest = await nestOf(database, job, log);
  await nest.dispatch(job, { message: "cats" });
  await new Promise<never>(() => {});
}
