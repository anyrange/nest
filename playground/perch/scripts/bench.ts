// What Perch's window costs, with no model: `pnpm --filter perch build`, then `pnpm --filter perch
// bench`. A backend of its own is given a few hundred threads, one of them long, and the built
// page is driven in a hidden window: opened, taken from thread to thread, watched while a turn
// streams and while others work. `busy` is how long the page's main thread worked. The numbers
// are for comparing two builds on one quiet machine: no test holds them.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

import * as Schema from "effect/Schema";

import { PRESET } from "../shared/api.ts";

const THREADS = 250;
const LONG = 45;
const TOOLS = 24;
const WORDS = 1200;
const OTHERS = 12;

const Metrics = Schema.Struct({
  metrics: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Number })),
});
const decodeMetrics = Schema.decodeUnknownSync(Metrics);
const decodeNumber = Schema.decodeUnknownSync(Schema.Number);

/** What `work` gives, or an error once it has taken `ms`: an unbuilt page never draws a thread. */
const within = async <T>(ms: number, work: Promise<T>): Promise<T> => {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      sleep(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Nothing came of it in ${ms / 1000}s. Is the page built?`);
      }),
    ]);
  } finally {
    timer.abort();
  }
};

// --- the backend, in a process of its own --------------------------------------------------------

const TEXT = [
  "The **fold** keeps each run's items, and a client applies one event more to it.\n\n",
  "- `applyEvent` leaves what an event does not touch as it was\n- a page has the newest runs\n\n",
  "```ts\nexport const next = applyEvent(timeline, event);\nconst same = next.runs[0] === timeline.runs[0];\n```\n\n",
  "| part | cost |\n| --- | --- |\n| store | low |\n| window | lower |\n\n",
].join("");

const backend = async (dataDir: string) => {
  const { scripted } = await import("nest/testing");
  const { openPerch } = await import("../server/app.ts");
  const bench = scripted(
    async (turn) => {
      const long = turn.prompt.includes("/long") || turn.prompt.includes("/stream");
      const work = turn.prompt.includes("/work");
      for (let index = 0; index < (long || work ? TOOLS : 1); index++) {
        const call = {
          item: `${turn.session}-${turn.index}-${index}`,
          title: "Edit a file",
          kind: index % 3 === 0 ? "edit" : "read",
          tool: "Edit",
          input: { file_path: `/repo/src/file-${index}.ts` },
        };
        const oldText = `export const line = ${index};\n`.repeat(40);
        turn.emit({ type: "tool.started", ...call });
        if (work) {
          await sleep(100);
        }
        turn.emit({
          type: "tool.completed",
          ...call,
          status: "completed",
          output: oldText,
          ...(call.kind === "edit"
            ? { diffs: [{ path: call.input.file_path, oldText, newText: `${oldText}// more\n` }] }
            : {}),
        });
        if (long && index % 6 === 5) {
          turn.say(`${TEXT}\n`);
        }
      }
      if (turn.prompt.includes("/stream")) {
        const words = TEXT.split(/(?<=\s)/);
        for (let index = 0; index < WORDS; index++) {
          turn.say(words[index % words.length] ?? "");
          await sleep(4);
        }
      }
      return TEXT;
    },
    {
      label: "Bench",
      discovery: {
        installed: true,
        auth: "signed_in",
        models: [{ id: "bench", label: "Bench", options: [] }],
        defaultModel: "bench",
        source: "listing",
      },
    },
  );
  const perch = await openPerch({
    dataDir,
    demo: false,
    providers: {
      bench: bench.harness,
      claude: false,
      codex: false,
      antigravity: false,
      pi: false,
    },
  });
  const { serveStatic } = await import("../server/static.ts");
  const server = createServer((request, response) => {
    void perch
      .handle(request, response)
      .then((handled) => (handled ? undefined : serveStatic(request, response)));
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    console.log(`READY http://127.0.0.1:${port} ${perch.token}`);
  });
};

// --- the window ----------------------------------------------------------------------------------

const line = (name: string, ms: number, busy: number) =>
  console.log(
    `${name.padEnd(44)}${ms.toFixed(0).padStart(8)} ms  busy ${busy.toFixed(0).padStart(6)} ms`,
  );

/** Opens the thread of a row, and keeps what was drawn before it. */
const click = (index: number) =>
  `[...document.querySelectorAll(".thread-row")][${index}].click(); const was = document.querySelector('[data-slot="run"]')`;

const drive = async () => {
  const { app } = await import("electron");
  // Else Electron quits as the window goes, before what is made here is taken away.
  app.on("window-all-closed", () => {});
  const dir = await mkdtemp(NodePath.join(tmpdir(), "perch-bench-"));
  const child = spawn(process.execPath, [import.meta.filename, NodePath.join(dir, "data")], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const ready = new Promise<Array<string>>((resolve, reject) => {
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (line.startsWith("READY ")) {
          resolve(line.split(" ").slice(1));
        }
      });
      child.once("exit", (code) => reject(new Error(`The backend ended with ${code}.`)));
    });
    const [base = "", token = ""] = await ready;
    await measure(base, token, NodePath.join(dir, "project"));
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  app.quit();
};

/** Fills the backend at `base` with threads, and times the window over them. */
const measure = async (base: string, token: string, project: string) => {
  const { BrowserWindow } = await import("electron");
  await mkdir(project);
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the answers of Perch's own backend, in a script
    return { status: response.status, json: (await response.json()) as Record<string, string> };
  };
  const { json: added } = await call("/api/projects", { path: project });
  const send = async (message: string, thread?: string) => {
    const { json } = await call("/nest/runs", {
      preset: PRESET,
      access: "full",
      message,
      project: added["id"],
      ...(thread === undefined
        ? { data: { project: added["id"], root: project, workspace: "local" } }
        : { thread }),
    });
    return { run: json["run"] ?? "", thread: json["thread"] ?? "" };
  };
  const settled = async (run: string) => {
    while ((await call(`/nest/runs/${run}`)).status === 202) {
      await sleep(20);
    }
  };

  const long = await send("/long 0");
  await settled(long.run);
  const seeding = (async () => {
    for (let index = 1; index < LONG; index++) {
      const { run } = await send(`/long ${index}`, long.thread);
      await settled(run);
    }
  })();
  let left = THREADS;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (left-- > 0) {
        const { run } = await send(`thread ${left}`);
        await settled(run);
      }
    }),
  );
  await seeding;
  const other = await send("/long and another");
  await settled(other.run);

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  const { debugger: devtools } = window.webContents;
  const metrics = async () => {
    const { metrics: list } = decodeMetrics(await devtools.sendCommand("Performance.getMetrics"));
    return (list.find(({ name }) => name === "TaskDuration")?.value ?? 0) * 1000;
  };
  const page = async (js: string): Promise<number> =>
    decodeNumber(await within(60_000, window.webContents.executeJavaScript(js, true)));
  /** Runs in the page until `condition` holds and two frames after it were drawn. */
  const until = (condition: string, before = "") =>
    page(`new Promise((resolve) => {
      const from = performance.now();
      ${before};
      const look = () => (${condition})
        ? requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - from)))
        : setTimeout(look, 2);
      look();
    })`);
  const measured = async (name: string, work: () => Promise<number>) => {
    const from = await metrics();
    const ms = await work();
    line(name, ms, (await metrics()) - from);
  };

  await window.loadURL(`${base}/#token=${token}`);
  devtools.attach("1.3");
  await devtools.sendCommand("Performance.enable");
  await until(`document.querySelectorAll(".thread-row").length > 5`);
  await sleep(1500);

  for (const round of [1, 2]) {
    await window.loadURL(`${base}/?round=${round}`);
    line(
      `window opened (${round})`,
      await page(`new Promise((resolve) => { const look = () =>
        document.querySelectorAll(".thread-row").length > 5
          ? requestAnimationFrame(() => resolve(performance.now()))
          : setTimeout(look, 2); look(); })`),
      await metrics(),
    );
    await sleep(1500);
  }
  const shown = `document.querySelector('[data-slot="run"]') !== null && document.querySelector('[data-slot="run"]') !== was`;
  // Bring the long thread to the top of the list, over `other`.
  await settled((await send("/long last", long.thread)).run);
  await sleep(1500);
  await measured("a thread of 46 runs opened", () => until(shown, click(0)));
  await sleep(1000);
  await measured("a thread of one run opened", () => until(shown, click(1)));
  await sleep(1000);
  await measured("the long one again", () => until(shown, click(0)));
  await sleep(1000);

  await measured(`${WORDS} words streamed into it`, async () => {
    const from = performance.now();
    await settled((await send("/stream", long.thread)).run);
    await sleep(500);
    return performance.now() - from;
  });
  await sleep(1000);
  await measured(`${OTHERS} other threads at work`, async () => {
    const from = performance.now();
    const runs = await Promise.all(Array.from({ length: OTHERS }, () => send("/work")));
    await Promise.all(runs.map(({ run }) => settled(run)));
    await sleep(500);
    return performance.now() - from;
  });
  window.destroy();
};

const data = process.argv.find((argument) => argument.endsWith(`${NodePath.sep}data`));
if (process.env["ELECTRON_RUN_AS_NODE"] === "1" && data !== undefined) {
  await backend(data);
} else {
  const { app } = await import("electron");
  // Not a top-level await: Electron holds `ready` until the main module has finished loading.
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- see above
  void app
    .whenReady()
    .then(drive)
    .catch((error: unknown) => {
      console.error(error);
      app.exit(1);
    });
}
