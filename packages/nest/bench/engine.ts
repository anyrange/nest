// What Nest itself costs, with no model: `pnpm bench`. Each line is a path a product feels (a
// dispatch, a turn's events, a delta, opening a thread, the thread list), on a SQLite store that has
// a few hundred threads in it already. Compare two builds on one quiet machine; the numbers are not
// limits, and no test holds them.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { createNest, definePreset } from "../src/index.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";

const THREADS = 300;
const BURST = 60;
const RUNS = 39;
const TOOLS = 25;
const DELTAS = 5000;

const work = async (turn: Turn): Promise<string> => {
  if (turn.prompt.includes("stream")) {
    for (let index = 0; index < DELTAS; index++) {
      turn.say(`word${index} `);
      // Several arrive in one read of a harness's pipe.
      if (index % 8 === 0) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    return "streamed";
  }
  if (turn.prompt.includes("tools")) {
    for (let index = 0; index < TOOLS; index++) {
      const call = {
        item: `${turn.session}-${turn.index}-${index}`,
        title: "Read a file",
        kind: "read",
        tool: "Read",
        input: { file_path: `/repo/src/file-${index}.ts`, offset: 1, limit: 200 },
      };
      turn.emit({ type: "tool.started", ...call });
      turn.emit({
        type: "tool.completed",
        ...call,
        status: "completed",
        output: "export const line = 1;\n".repeat(60),
      });
    }
  }
  return "Done, with a short answer.";
};

const dir = await mkdtemp(join(tmpdir(), "nest-bench-"));
const agent = definePreset({ name: "coder", instructions: "Work." });
const started = performance.now();
const startedCpu = process.cpuUsage();
const nest = await createNest({
  storage: sqlite(join(dir, "nest.db")),
  presets: [agent],
  providers: {
    claude: false,
    codex: false,
    antigravity: false,
    pi: false,
    bench: scripted(work).harness,
  },
  model: { provider: "bench", model: "default" },
  http: { token: false },
  cwd: dir,
});
interface Line {
  readonly name: string;
  readonly millis: number;
  /** The processor's time, which a busy machine does not stretch. */
  readonly cpu: number;
}
const lines: Array<Line> = [];
const cpuOf = (since?: NodeJS.CpuUsage) => {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
};
lines.push({ name: "start", millis: performance.now() - started, cpu: cpuOf(startedCpu) });

const median = (values: ReadonlyArray<number>) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;
/** Only the lines whose name has this, when it is given: `pnpm bench timeline`. */
const only = process.argv[2] ?? "";
const measure = async (
  name: string,
  times: number,
  body: () => PromiseLike<object | string | void>,
) => {
  if (!name.includes(only)) {
    return;
  }
  const took: Array<number> = [];
  const since = process.cpuUsage();
  for (let index = 0; index < times; index++) {
    const from = performance.now();
    await body();
    took.push(performance.now() - from);
  }
  lines.push({ name, millis: median(took), cpu: cpuOf(since) / times });
};

const get = async (path: string) => {
  const answer = await nest.fetch(new Request(`http://localhost${path}`));
  const text = await answer.text();
  if (!answer.ok) {
    throw new Error(`${path}: ${answer.status} ${text}`);
  }
  return text;
};

const start = async (name: string, from: number, count: number, lanes: number) => {
  let next = from;
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < from + count) {
        const run = await nest.dispatch("coder", { key: `${name}-${next++}`, message: "hello" });
        await run.wait();
      }
    }),
  );
};
await start("seed", 0, THREADS, 8);
const first = await nest.dispatch("coder", { key: "long", message: "hello" });
await first.wait();
const { thread } = first;
const say = async (message: string) => (await nest.dispatch("coder", { thread, message })).wait();

await measure("a turn that only answers", 40, () => say("hello"));
let burst = 0;
await measure(`${BURST} threads at once`, 3, () => start(`burst${burst++}`, 0, BURST, BURST));
await measure(`a turn of ${TOOLS} tool calls`, RUNS, () => say("tools"));
await measure(`a turn of ${DELTAS} deltas, nobody watching`, 5, () => say("stream"));

const stop = new AbortController();
let deltas = 0;
const feed = await nest.fetch(
  new Request("http://localhost/events?after=now&coalesceMs=40", { signal: stop.signal }),
);
const follow = async () => {
  const reader = feed.body?.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (let read = await reader?.read(); read?.done === false; read = await reader?.read()) {
      deltas += read.value.split("\n\n").length - 1;
    }
  } catch {
    // Stopped, below.
  }
};
// oxlint-disable-next-line unicorn/prefer-top-level-await -- it reads while the turns below run
const reading = follow();
await measure(`a turn of ${DELTAS} deltas, over HTTP`, 5, () => say("stream"));
stop.abort();
await reading;

await measure("GET a thread's timeline (40 runs)", 15, () =>
  get(`/threads/${thread}/timeline?limit=40`),
);
await measure("GET the threads", 15, () => get("/threads?limit=500"));
await measure("GET a thread's runs", 15, () => get(`/runs?thread=${thread}&limit=200`));

await nest.close();
await rm(dir, { recursive: true, force: true });

console.log(`${"".padEnd(46)} ${"median ms".padStart(10)} ${"mean cpu ms".padStart(12)}`);
for (const { name, millis, cpu } of lines) {
  console.log(
    `${name.padEnd(46)} ${millis.toFixed(2).padStart(10)} ${cpu.toFixed(2).padStart(12)}`,
  );
}
console.log(`(${deltas} events reached the HTTP feed)`);
