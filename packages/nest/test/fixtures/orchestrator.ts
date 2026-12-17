// A worker process for a test to kill, with the orchestration test's agents: `lead` starts one
// `worker` child and waits for it, and the child's turn never ends. It works on the SQLite file it
// is given, with a short lease, and prints both runs' ids once the parent waits and the child runs.
import { createNest, defineAgent } from "../../src/index.ts";
import { sqlite } from "../../src/storage/sqlite.ts";
import { scripted } from "../../src/testing.ts";

const [database = "", lease = "1000", phase] = process.argv.slice(2);
let armed = false;

const harness = scripted(async (turn) => {
  if (!turn.instructions.includes("ROLE:lead")) {
    return new Promise<never>(() => {});
  }
  const started = await turn.callTool("start_thread", { agent: "worker", message: "slow" });
  const { run } = started.structured as { run: string };
  const result = await turn.callTool("wait_children", { runs: [run] });
  if (result.isError) {
    throw new Error(result.text);
  }
  armed = true;
  if (phase === "armed") {
    return new Promise<never>(() => {});
  }
  return "Waiting for my children.";
});

const nest = await createNest({
  harnesses: { s: harness.harness },
  models: ["s"],
  agents: [
    defineAgent({ name: "worker", instructions: "ROLE:worker" }),
    defineAgent({
      name: "lead",
      instructions: "ROLE:lead",
      toolkits: { orchestration: { agents: ["worker"] } },
    }),
  ],
  storage: sqlite(database),
  role: "worker",
  lease: Number(lease),
});

const sleep = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 10);
  });

const parent = await nest.dispatch("lead", { message: "fan out" });
while (phase === "armed" ? !armed : (await parent.status()).state !== "waiting_children") {
  await sleep();
}
const [child] = await nest.runs.children(parent.id);
while (
  child !== undefined &&
  !(await nest.runs.events(child.id)).some(({ event }) => event.type === "turn.started")
) {
  await sleep();
}
process.stdout.write(`${JSON.stringify({ parent: parent.id, child: child?.id })}\n`);
await new Promise<never>(() => {});
