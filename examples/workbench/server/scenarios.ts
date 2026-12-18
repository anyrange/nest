// Scripted scenarios that put Nest's orchestration through what a product does to it, and measure
// it: many threads at once, a parent with child runs, an interrupt, a steer, an approval, and a
// restart in the middle of a turn. Each runs on a Nest of its own, on a SQLite file and a git
// repository in a temporary directory, never on the workbench's store or a real project. They run
// on the scripted harness unless given a real model.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { createNest } from "nest";
import type { HarnessDefinition, Nest, Run } from "nest";
import { sqlite } from "nest/storage/sqlite";

import type { Measurement, ScenarioId, ScenarioResult, Settings } from "../shared/api.ts";
import { AGENT, coder, dispatchOptionsOf } from "./agent.ts";
import { fakeHarness } from "./fake.ts";
import { openRecorder } from "./recorder.ts";
import type { Recorder } from "./recorder.ts";

const exec = promisify(execFile);

export const SCENARIOS: ReadonlyArray<{
  readonly id: ScenarioId;
  readonly label: string;
  readonly description: string;
}> = [
  {
    id: "concurrent",
    label: "Concurrent threads",
    description: "Six threads at once (three on a real model): first event, first token, duration.",
  },
  {
    id: "delegate",
    label: "Parent with children",
    description: "A run starts three child threads and waits; how fast it resumes once they end.",
  },
  {
    id: "interrupt",
    label: "Interrupt mid-turn",
    description: "Cancel a streaming turn after its first token: how long until it is cancelled.",
  },
  {
    id: "steer",
    label: "Steer mid-turn",
    description: "Steer a streaming turn: whether the turn took it, and how long that took.",
  },
  {
    id: "approval",
    label: "Approval round trip",
    description: "An edit under ask: the request opens, is allowed, and the turn goes on.",
  },
  {
    id: "restart",
    label: "Restart mid-turn",
    description: "Close the worker mid-turn, open a new one on the same store: the takeover.",
  },
];

export interface ScenarioOptions {
  /** A real model (`claude/claude-haiku-5-5`); the scripted harness when left out. */
  readonly model?: string | undefined;
  /** Harnesses for a real model, as the workbench has them; default the built-ins. */
  readonly harnesses?: Readonly<Record<string, HarnessDefinition | false>>;
}

const FAKE_MODEL = "fake/swift";

/** A Nest of the scenario's own on `dir`, with the feed followed into a recorder. */
const open = async (dir: string, options: ScenarioOptions) => {
  const fake = fakeHarness();
  const nest = await createNest({
    storage: sqlite(NodePath.join(dir, "nest.db")),
    agents: [coder(dir)],
    harnesses:
      options.model === undefined
        ? { fake: fake.harness, claude: false, codex: false, pi: false }
        : { fake: fake.harness, ...options.harnesses },
    lease: 2000,
    cwd: dir,
  });
  return nest;
};

const follow = (nest: Nest, recorder: Recorder) => {
  const controller = new AbortController();
  const done = (async () => {
    try {
      for await (const item of nest.events({ signal: controller.signal })) {
        recorder.observe(item);
      }
    } catch {
      // stopped
    }
  })();
  return {
    stop: async () => {
      controller.abort();
      await done;
    },
  };
};

/** A small git repository for the scenario's threads to work in. */
const repository = async (dir: string) => {
  const root = NodePath.join(dir, "repo");
  await exec("git", ["init", "-q", root]);
  await writeFile(NodePath.join(root, "README.md"), "# Scenario\n\nA repository to work in.\n");
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", [
    "-C",
    root,
    "-c",
    "user.name=Workbench",
    "-c",
    "user.email=workbench@localhost",
    "commit",
    "-qm",
    "Start",
  ]);
  return root;
};

const until = async <A>(
  what: string,
  check: () => Promise<A | undefined> | A | undefined,
  timeout = 60_000,
): Promise<A> => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await sleep(10);
  }
};

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
const max = (values: ReadonlyArray<number>) => (values.length === 0 ? 0 : Math.max(...values));
const ms = (label: string, value: number): Measurement => ({
  label,
  value: Math.round(value),
  unit: "ms",
});
const count = (label: string, value: number): Measurement => ({ label, value, unit: "count" });

interface Context {
  readonly dir: string;
  readonly root: string;
  readonly model: string;
  readonly real: boolean;
  readonly options: ScenarioOptions;
  readonly measurements: Array<Measurement>;
  readonly notes: Array<string>;
}

const settings = (context: Context, extra: Partial<Settings> = {}): Settings => ({
  model: context.model,
  mode: "auto",
  delegate: false,
  ...extra,
});

const dispatch = (
  nest: Nest,
  context: Context,
  message: string,
  extra: Partial<Settings> = {},
): Promise<Run> =>
  nest.dispatch(AGENT, {
    message,
    data: { root: context.root, workspace: "local" },
    ...dispatchOptionsOf(settings(context, extra)),
  });

/** Waits for the run's first token, as the recorder saw it. */
const firstToken = (recorder: Recorder, run: string) =>
  until("the first token", () =>
    recorder.metric(run)?.firstTokenMs === undefined ? undefined : true,
  );

const runConcurrent = async (nest: Nest, recorder: Recorder, context: Context) => {
  const n = context.real ? 3 : 6;
  const started = Date.now();
  const runs = await Promise.all(
    Array.from({ length: n }, (_, index) =>
      dispatch(
        nest,
        context,
        context.real
          ? `Reply with one short sentence: what is ${index + 2} times 3?`
          : `Thread ${index + 1}: say hello.`,
      ),
    ),
  );
  const settled = await Promise.all(runs.map((run) => run.wait()));
  const wall = Date.now() - started;
  await until("the feed to catch up", () =>
    runs.every((run) => recorder.metric(run.id)?.endedAt !== undefined) ? true : undefined,
  );
  const metrics = runs.flatMap((run) => recorder.metric(run.id) ?? []);
  context.measurements.push(
    count("threads", n),
    count("succeeded", settled.filter((s) => s.status === "succeeded").length),
    ms("wall time, all", wall),
    ms("first event, mean", mean(metrics.flatMap((m) => m.firstEventMs ?? []))),
    ms("first token, mean", mean(metrics.flatMap((m) => m.firstTokenMs ?? []))),
    ms("first token, worst", max(metrics.flatMap((m) => m.firstTokenMs ?? []))),
    ms("duration, mean", mean(metrics.flatMap((m) => m.durationMs ?? []))),
    count("events stored, mean", Math.round(mean(metrics.map((m) => m.storedEvents)))),
    count("live events, mean", Math.round(mean(metrics.map((m) => m.liveEvents)))),
  );
  return settled.every((s) => s.status === "succeeded");
};

const runDelegate = async (nest: Nest, recorder: Recorder, context: Context) => {
  const started = Date.now();
  const parent = await dispatch(
    nest,
    context,
    context.real
      ? "Use the start_thread tool to start 2 threads of the coder agent, one asking for the word 'alpha' and one for 'beta', then call wait_children on both runs and end your turn. When they are back, say which words came back."
      : "/children 3 Look at the README.",
    { delegate: true },
  );
  const settled = await parent.wait();
  const tree = await nest.runs.list({ rootRun: parent.id });
  const children = tree.filter((run) => run.parentRun === parent.id);
  const lastChildEnd = max(
    children.flatMap((run) => (run.endedAt ? [Date.parse(run.endedAt)] : [])),
  );
  const events = await nest.runs.events(parent.id, { limit: 1000 });
  const resumed = events.find(
    (item) => item.event.type === "run.resumed" && item.event["reason"] === "children",
  );
  const childMetrics = children.flatMap((run) => recorder.metric(run.id) ?? []);
  context.measurements.push(
    count("children", children.length),
    count("children succeeded", children.filter((run) => run.state === "succeeded").length),
    ms("total", Date.now() - started),
    ms("child first token, mean", mean(childMetrics.flatMap((m) => m.firstTokenMs ?? []))),
    ms("child duration, mean", mean(childMetrics.flatMap((m) => m.durationMs ?? []))),
    ...(resumed === undefined || lastChildEnd === 0
      ? []
      : [ms("parent resumed after last child", Date.parse(resumed.at) - lastChildEnd)]),
  );
  if (resumed === undefined) {
    context.notes.push("The parent never resumed with its children's outcomes.");
  }
  return settled.status === "succeeded" && children.length > 0;
};

const runInterrupt = async (nest: Nest, recorder: Recorder, context: Context) => {
  const run = await dispatch(
    nest,
    context,
    context.real ? "Count from 1 to 200, one number per line, slowly." : "/slow Tell me a story.",
  );
  await firstToken(recorder, run.id);
  const asked = Date.now();
  await run.cancel({ reason: "scenario" });
  const cancelReturned = Date.now() - asked;
  const settled = await run.wait();
  const settledAfter = Date.now() - asked;
  context.measurements.push(
    ms("first token", recorder.metric(run.id)?.firstTokenMs ?? 0),
    ms("cancel() returned", cancelReturned),
    ms("settled after cancel", settledAfter),
  );
  return settled.status === "cancelled";
};

const runSteer = async (nest: Nest, recorder: Recorder, context: Context) => {
  const run = await dispatch(
    nest,
    context,
    context.real ? "Count from 1 to 60, one number per line." : "/slow Explain the workspace.",
  );
  await firstToken(recorder, run.id);
  const asked = Date.now();
  const steered = await run.steer("Also mention the README.", { idempotencyKey: "scenario" });
  const steerMs = Date.now() - asked;
  const settled = await run.wait();
  context.measurements.push(
    ms("steer answered", steerMs),
    count("accepted", steered.outcome === "accepted" ? 1 : 0),
  );
  context.notes.push(`Steer outcome: ${steered.outcome}.`);
  if (steered.outcome === "queued") {
    await steered.run.wait();
  }
  return settled.status === "succeeded" && steered.outcome !== "cancelled";
};

const runApproval = async (nest: Nest, _recorder: Recorder, context: Context) => {
  const started = Date.now();
  const run = await dispatch(
    nest,
    context,
    context.real
      ? "Create a file named WORKBENCH.md that contains the single line: hello"
      : "/edit Note that the scenario ran.",
    { mode: "ask" },
  );
  const [request] = await until("a request", async () => {
    const open = await run.requests.pending();
    return open.length > 0 ? open : undefined;
  });
  const opened = Date.now() - started;
  const answered = Date.now();
  if (request !== undefined) {
    await run.requests.answer(request.id, { outcome: "allow_once" });
  }
  // Any later request of the same run (a real agent may ask twice) is allowed too.
  const allowRest = setInterval(() => {
    void run.requests.pending().then(async (open) => {
      for (const next of open) {
        await run.requests.answer(next.id, { outcome: "allow_once" }).catch(() => {});
      }
    });
  }, 100);
  const settled = await run.wait().finally(() => clearInterval(allowRest));
  const written = await readFile(NodePath.join(context.root, "WORKBENCH.md"), "utf8").catch(
    () => "",
  );
  context.measurements.push(
    ms("request opened after dispatch", opened),
    ms("run ended after answer", Date.now() - answered),
    count("file written", written === "" ? 0 : 1),
  );
  return settled.status === "succeeded" && written !== "";
};

const runRestart = async (context: Context) => {
  // This one opens and closes Nests of its own on one file.
  const first = await open(context.dir, context.options);
  const firstRecorder = await openRecorder();
  const firstFeed = follow(first, firstRecorder);
  const run = await dispatch(
    first,
    context,
    context.real ? "Count from 1 to 80, one number per line." : "/slow Keep talking.",
  );
  await firstToken(firstRecorder, run.id);
  const closing = Date.now();
  await firstFeed.stop();
  await first.close();
  const closeMs = Date.now() - closing;
  const opening = Date.now();
  const second = await open(context.dir, context.options);
  const openMs = Date.now() - opening;
  const recorder = await openRecorder();
  const feed = follow(second, recorder);
  try {
    const again = await second.run(run.id);
    if (again === undefined) {
      throw new Error("The new Nest does not know the run.");
    }
    const settled = await again.wait();
    await until("the feed to catch up", () =>
      recorder.metric(run.id)?.endedAt === undefined ? undefined : true,
    );
    const events = await second.runs.events(run.id, { limit: 1000 });
    const resumed = events.find(
      (item) => item.event.type === "run.resumed" && item.event["reason"] === "recovery",
    );
    context.measurements.push(
      ms("close() took", closeMs),
      ms("new Nest opened in", openMs),
      ...(resumed === undefined
        ? []
        : [ms("recovered after open", Date.parse(resumed.at) - opening)]),
      ms("run ended after open", Date.now() - opening),
      count("attempts", recorder.metric(run.id)?.attempts ?? 0),
    );
    if (resumed === undefined) {
      context.notes.push("No run.resumed (recovery) was stored.");
    }
    context.notes.push(`The run came to ${settled.status}.`);
    return settled.status === "succeeded" && resumed !== undefined;
  } finally {
    await feed.stop();
    await second.close();
  }
};

const RUNNERS: Record<
  Exclude<ScenarioId, "restart">,
  (nest: Nest, recorder: Recorder, context: Context) => Promise<boolean>
> = {
  concurrent: runConcurrent,
  delegate: runDelegate,
  interrupt: runInterrupt,
  steer: runSteer,
  approval: runApproval,
};

/** Runs one scenario on a Nest of its own, and says what it measured. */
export const runScenario = async (
  scenario: ScenarioId,
  options: ScenarioOptions = {},
): Promise<ScenarioResult> => {
  const dir = await mkdtemp(NodePath.join(tmpdir(), `workbench-${scenario}-`));
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const context: Context = {
    dir,
    root: await repository(dir),
    model: options.model ?? FAKE_MODEL,
    real: options.model !== undefined,
    options,
    measurements: [],
    notes: [],
  };
  const base = {
    id: `${scenario}-${started.toString(36)}`,
    scenario,
    model: context.model,
    startedAt,
  };
  try {
    let ok: boolean;
    if (scenario === "restart") {
      ok = await runRestart(context);
    } else {
      const nest = await open(dir, options);
      const recorder = await openRecorder();
      const feed = follow(nest, recorder);
      try {
        ok = await RUNNERS[scenario](nest, recorder, context);
      } finally {
        await feed.stop();
        await nest.close();
      }
    }
    return {
      ...base,
      durationMs: Date.now() - started,
      ok,
      measurements: context.measurements,
      notes: context.notes,
    };
  } catch (error) {
    return {
      ...base,
      durationMs: Date.now() - started,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      measurements: context.measurements,
      notes: context.notes,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};
