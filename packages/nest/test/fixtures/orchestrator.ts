// A worker process for a test to kill, with the delegation test's presets: `lead` starts one
// `worker` child and waits for it, and the child's turn never ends. It works on the SQLite file it
// is given, with a short lease, and prints both runs' ids once the parent waits and the child runs.
import { createNest, definePreset } from "../../src/index.ts";
import { sqlite } from "../../src/storage/sqlite.ts";
import { scripted } from "../../src/testing.ts";

const [database = "", lease = "1000", phase] = process.argv.slice(2);
let armed = false;

const harness = scripted(async (turn) => {
  if (!turn.instructions.includes("ROLE:lead")) {
    return new Promise<never>(() => {});
  }
  const result = await turn.callTool("delegate", { task: "slow", mode: "wait" });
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
  providers: { s: harness.harness },
  model: { provider: "s", model: "default" },
  presets: [
    definePreset({ name: "worker", instructions: "ROLE:worker" }),
    definePreset({
      name: "lead",
      instructions: "ROLE:lead",
      toolkits: { delegation: { preset: "worker" } },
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
