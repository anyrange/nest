// A worker process for a test to kill: it works two runs that never end, on the SQLite file it is
// given, with a short lease, and prints their ids once both are running. Its agents are named and
// held like the test project's: `echo` (resumed when its worker dies) and `writer` (reported).
import { createNest, defineAgent } from "../../src/index.ts";
import { sqlite } from "../../src/storage/sqlite.ts";
import { scripted } from "../../src/testing.ts";

const [database = "", lease = "1000"] = process.argv.slice(2);

const nest = await createNest({
  harnesses: { s: scripted(() => new Promise<never>(() => {})).harness },
  models: ["s"],
  agents: [
    defineAgent({ name: "echo", instructions: "Echo." }),
    defineAgent({ name: "writer", instructions: "Write.", access: "workspace" }),
  ],
  storage: sqlite(database),
  role: "worker",
  lease: Number(lease),
});

const echo = await nest.dispatch("echo", { message: "wait" });
const writer = await nest.dispatch("writer", { message: "wait" });
for (const run of [echo, writer]) {
  while ((await run.status()).state !== "running") {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}
process.stdout.write(`${JSON.stringify({ echo: echo.id, writer: writer.id })}\n`);
await new Promise<never>(() => {});
