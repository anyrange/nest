// A harness with no model, from `nest/testing`, so Perch runs with no login and no network, and
// every part of its window can be seen working. Its turns act out what a coding agent does: it
// thinks, reads, runs commands with output, keeps a plan, asks leave before it edits, asks
// questions, takes steers, writes files in its workspace and delegates to child threads through
// Nest's delegation toolkit. Words in the message choose what it does:
//
//   /edit         edits PERCH.md in its workspace (asks leave first under Ask)
//   /plan         works through a plan of four steps
//   /run          runs a command that prints as it goes
//   /ask          asks a question with options, and answers by it
//   /children N   starts N child threads and waits for them (at most 6)
//   /thread       starts a thread on another model, and hears when it is done
//   /workflow     launches a workflow of agents in two phases, and answers it
//   /slow         streams for long enough to stop, steer or quit Perch
//   /fail         fails as a provider would
//   /limit        is at its usage limit for 26 minutes, on the model Swift
import { readFile, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";

import { HarnessFailure, scripted } from "nest/testing";
import type { ModelSelection } from "nest";
import type { Turn } from "nest/testing";

/** What Nest has it as. */
export const DEMO = "demo";

const discovery = {
  installed: true,
  version: "1.0.0",
  auth: "signed_in" as const,
  models: [
    {
      id: "swift",
      label: "Swift",
      description: "Streams at once",
      options: [
        {
          id: "effort",
          label: "Effort",
          values: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
          default: "medium",
        },
        {
          id: "mode",
          label: "Mode",
          role: "mode" as const,
          values: [
            { id: "default", label: "Default" },
            { id: "plan", label: "Plan" },
          ],
          default: "default",
        },
      ],
    },
    { id: "steady", label: "Steady", description: "Thinks first", options: [] },
  ],
  defaultModel: "swift",
  source: "listing" as const,
};

/** The message itself: the prompt without Nest's quoted history and the lines before it. */
const messageOf = (prompt: string): string => {
  const own = prompt
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n");
  const paragraphs = own.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== "");
  return paragraphs.at(-1)?.trim() ?? "";
};

const directivesOf = (prompt: string) => {
  const own = messageOf(prompt);
  const children = /\/children\s+(\d+)/.exec(own);
  const flag = (name: string) => new RegExp(`(^|\\s)/${name}\\b`).test(own);
  return {
    slow: flag("slow"),
    edit: flag("edit"),
    fail: flag("fail"),
    limit: flag("limit"),
    plan: flag("plan"),
    run: flag("run"),
    ask: flag("ask"),
    workflow: flag("workflow"),
    thread: flag("thread"),
    children: children === null ? 0 : Math.min(6, Number(children[1])),
    resumedWithChildren: /What you (?:waited for that|started) has ended:/.test(prompt),
    cutOff: prompt.includes("was cut off"),
  };
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

let counter = 0;
const itemId = (kind: string) =>
  `demo-${kind}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

/** Says `text` a few characters at a time, taking steers between words. */
const stream = async (turn: Turn, text: string, delay: number): Promise<string> => {
  const words = text.split(/(?<=\s)/);
  let said = "";
  const steers: Array<string> = [];
  const listen = () =>
    void turn.steered().then(
      (input) => {
        steers.push(input.text);
        listen();
      },
      () => {},
    );
  listen();
  for (const word of words) {
    if (turn.signal.aborted) {
      throw new HarnessFailure("cancelled");
    }
    for (const steer of steers.splice(0)) {
      const noted = `\n\n> Noted: “${steer}”. Taking that into account.\n\n`;
      turn.say(noted);
      said += noted;
    }
    turn.say(word);
    said += word;
    await sleep(delay, turn.signal);
  }
  return said;
};

const tool = async (
  turn: Turn,
  call: {
    readonly title: string;
    readonly kind: string;
    readonly tool?: string;
    readonly input: unknown;
    readonly locations?: ReadonlyArray<{ readonly path: string; readonly line?: number }>;
  },
  run: (item: string) => Promise<{
    readonly status: "completed" | "failed";
    readonly output: unknown;
    readonly diffs?: ReadonlyArray<{
      readonly path: string;
      readonly oldText?: string;
      readonly newText?: string;
    }>;
  }>,
) => {
  const item = itemId("tool");
  turn.emit({ type: "tool.started", item, ...call });
  const done = await run(item);
  turn.emit({ type: "tool.completed", item, ...call, ...done });
  return done;
};

const EDIT_FILE = "PERCH.md";

const edit = async (turn: Turn, message: string): Promise<string> => {
  const file = NodePath.join(turn.cwd, EDIT_FILE);
  const decision = await turn.ask({
    kind: "edit",
    title: `Edit ${EDIT_FILE}`,
    tool: "Edit",
    input: { file_path: file },
  });
  const call = {
    title: `Edit ${EDIT_FILE}`,
    kind: "edit",
    tool: "Edit",
    input: { file_path: file },
    locations: [{ path: file }],
  };
  if (decision?.outcome === "reject") {
    await tool(turn, call, async () => ({
      status: "failed",
      output: decision.reason ?? "Not allowed.",
    }));
    return `I was not allowed to edit \`${EDIT_FILE}\`, so I left it as it was.`;
  }
  const before = await readFile(file, "utf8").catch(() => undefined);
  const line = `- ${new Date().toISOString().slice(0, 16).replace("T", " ")} · ${message.replaceAll(/\s+/g, " ").slice(0, 80)}\n`;
  const after = before === undefined ? `# Perch notes\n\n${line}` : `${before}${line}`;
  await tool(turn, call, async () => {
    await writeFile(file, after);
    return {
      status: "completed",
      output: "Appended one line.",
      diffs: [{ path: file, ...(before === undefined ? {} : { oldText: before }), newText: after }],
    };
  });
  return `I added a line to \`${EDIT_FILE}\`.`;
};

const PLAN = ["Read the code around it", "Write the change", "Run the tests", "Summarize"];

const plan = async (turn: Turn, delay: number) => {
  for (let done = 0; done <= PLAN.length; done++) {
    turn.emit({
      type: "plan.updated",
      steps: PLAN.map((text, index) => ({
        text,
        status: index < done ? "completed" : index === done ? "in_progress" : "pending",
      })),
    });
    await sleep(delay * 14, turn.signal);
  }
};

const command = async (turn: Turn, delay: number) =>
  tool(
    turn,
    { title: "pnpm test", kind: "execute", tool: "Bash", input: { command: "pnpm test" } },
    async (item) => {
      const lines = [
        "> vp test\n",
        "\n",
        " ✓ test/projects.test.ts (4 tests) 12ms\n",
        " ✓ test/threads.test.ts (9 tests) 48ms\n",
        " ✓ test/diff.test.ts (6 tests) 7ms\n",
        "\n",
        " Test Files  3 passed (3)\n",
        "      Tests  19 passed (19)\n",
      ];
      let offset = 0;
      for (const text of lines) {
        turn.emit({ type: "tool.output.delta", item, text, offset });
        offset += text.length;
        await sleep(delay * 6, turn.signal);
      }
      return { status: "completed", output: lines.join("") };
    },
  );

const question = async (turn: Turn): Promise<string> => {
  const answer = await turn.question({
    title: "Before I start",
    questions: [
      {
        id: "scope",
        header: "Scope",
        prompt: "How far should this change go?",
        options: [
          { id: "small", label: "Just this file", description: "The smallest change that works" },
          { id: "module", label: "The whole module", description: "Tidy what is around it too" },
        ],
        allowFreeText: true,
      },
    ],
  });
  if (answer === undefined || answer.cancelled === true) {
    return "You did not choose, so I kept to the smallest change.";
  }
  const scope = answer.answers["scope"];
  return `Going with **${Array.isArray(scope) ? scope.join(", ") : String(scope)}**.`;
};

/** Hands a part of the message to a thread of its own: its id, or the words of a refusal. */
const delegate = async (
  turn: Turn,
  title: string,
  message: string,
  how: { readonly mode: "async" | "wait"; readonly target?: ModelSelection },
): Promise<{ readonly id: string } | { readonly refused: string }> => {
  const task = message.replace(/\/(?:children\s+\d+|thread)/, "").trim() || "look around";
  const input = { title, task: `${title}: ${task}`, ...how };
  const call = { title: "mcp__nest__delegate", kind: "other", tool: "mcp__nest__delegate", input };
  let refused: string | undefined;
  let id: string | undefined;
  await tool(turn, call, async () => {
    const started = await turn.callTool("delegate", input);
    refused = started.isError ? started.text : undefined;
    id = /thr_[\w-]+/.exec(started.text)?.[0];
    return { status: started.isError ? "failed" : "completed", output: started.text };
  });
  return refused === undefined ? { id: id ?? "" } : { refused };
};

const split = async (turn: Turn, count: number, message: string): Promise<string> => {
  for (let index = 1; index <= count; index++) {
    const part = await delegate(turn, `Part ${index} of ${count}`, message, { mode: "wait" });
    if ("refused" in part) {
      return `I could not start part ${index}: ${part.refused}`;
    }
  }
  return `I split it into ${count} parts and will merge what they find.`;
};

const startThread = async (turn: Turn, message: string): Promise<string> => {
  const started = await delegate(turn, "A second look", message, {
    mode: "async",
    target: { provider: DEMO, model: "steady" },
  });
  return "refused" in started
    ? `I could not start it: ${started.refused}`
    : `[A second look](#${started.id}) is on it, and I will hear when it is done.`;
};

/** What Claude Code's `Workflow` tool leads to, as its harness reports it. */
const workflow = async (turn: Turn, delay: number): Promise<string> => {
  const id = "wf_demo";
  const agents = [
    { index: 1, label: "read:core", phase: 1, result: "Two timers disagree on when a turn ends." },
    { index: 2, label: "read:store", phase: 1, result: "Nothing found." },
    { index: 3, label: "read:http", phase: 1, error: "It could not read Http.ts." },
    { index: 4, label: "defend:timers", phase: 2, result: "Confirmed, with a test that fails." },
  ];
  turn.emit({
    type: "workflow.updated",
    workflow: id,
    title: "audit",
    description: "Read each module, and have a second agent defend every finding",
    phases: [
      { index: 1, title: "Read" },
      { index: 2, title: "Defend" },
    ],
    agents: agents.flatMap(({ index, label, phase }) =>
      phase === 1 ? [{ index, label, phase, state: "queued" as const }] : [],
    ),
    state: "running",
  });
  for (const { result, error, ...agent } of agents) {
    const startedAt = Date.now();
    const known = { ...agent, model: "claude-haiku-5-5", prompt: `Look at ${agent.label}.` };
    turn.emit({
      type: "workflow.updated",
      workflow: id,
      agents: [{ ...known, state: "running", latest: "Read: src/index.ts", startedAt }],
    });
    await sleep(delay * 40, turn.signal);
    turn.emit({
      type: "workflow.updated",
      workflow: id,
      agents: [
        {
          ...known,
          state: error === undefined ? "completed" : "failed",
          ...(error === undefined ? { result } : { error }),
          tokens: 12_400 * agent.index,
          toolCalls: 3,
          startedAt,
          durationMs: Date.now() - startedAt,
        },
      ],
      tokens: 12_400 * agent.index,
      toolCalls: 3 * agent.index,
    });
  }
  turn.emit({ type: "workflow.updated", workflow: id, state: "completed" });
  return "The workflow found one bug, and a second agent confirmed it.";
};

const answerOf = (turn: Turn, message: string) =>
  [
    `You asked: *“${message.slice(0, 160)}”*.\n\n`,
    `This is Perch's **demo provider** (\`${turn.model ?? "swift"}\`${turn.effort === undefined ? "" : `, ${turn.effort} effort`}), so no model ran. `,
    "It read the workspace and is answering a word at a time, the way a real one streams through Nest's live feed.\n\n",
    "Try `/edit`, `/plan`, `/run`, `/ask`, `/children 2`, `/thread`, `/workflow`, `/limit` or `/slow` in a message.",
  ].join("");

const demoScript = async (turn: Turn): Promise<string> => {
  const directives = directivesOf(turn.prompt);
  const message = messageOf(turn.prompt);
  const delay = directives.slow ? 140 : turn.model === "steady" ? 40 : 18;
  if (directives.fail) {
    throw new HarnessFailure("provider", "The demo provider was told to fail (/fail).");
  }
  if (directives.limit && turn.model !== "steady") {
    await stream(turn, "I got as far as reading the code before the limit. ", delay);
    throw new HarnessFailure("usage_limit", "Swift is at its limit (/limit).", {
      resetsAt: new Date(Date.now() + 26 * 60_000),
    });
  }
  if (directives.resumedWithChildren) {
    const ok = (turn.prompt.match(/\) succeeded/g) ?? []).length;
    const failed = (turn.prompt.match(/\) failed/g) ?? []).length;
    return stream(
      turn,
      `All parts are back: ${ok} succeeded${failed === 0 ? "" : `, ${failed} failed`}. I merged what they found.`,
      delay,
    );
  }
  turn.say("Reading the workspace before answering. ", "reasoning");
  await sleep(delay * 10, turn.signal);
  turn.say("The question is small enough to answer directly.", "reasoning");
  await tool(
    turn,
    {
      title: "Read README.md",
      kind: "read",
      tool: "Read",
      input: { file_path: NodePath.join(turn.cwd, "README.md") },
      locations: [{ path: NodePath.join(turn.cwd, "README.md"), line: 1 }],
    },
    async () => {
      await sleep(delay * 8, turn.signal);
      return { status: "completed", output: "(read)" };
    },
  );
  if (directives.children > 0 && !directives.cutOff) {
    return stream(turn, await split(turn, directives.children, message), delay);
  }
  if (directives.thread && !directives.cutOff) {
    return stream(turn, await startThread(turn, message), delay);
  }
  const parts: Array<string> = [];
  if (directives.ask) {
    parts.push(await question(turn));
  }
  if (directives.plan) {
    await plan(turn, delay);
  }
  if (directives.run) {
    await command(turn, delay);
    parts.push("The tests pass.");
  }
  if (directives.workflow) {
    parts.push(await workflow(turn, delay));
  }
  if (directives.edit) {
    parts.push(await edit(turn, message));
  }
  const body = directives.slow
    ? `${answerOf(turn, message)}\n\n${"It keeps going so there is time to stop it, steer it or quit Perch. ".repeat(4)}`
    : answerOf(turn, message);
  const said = await stream(turn, [body, ...parts].join("\n\n"), delay);
  turn.emit({
    type: "usage",
    inputTokens: 1200 + message.length * 2,
    outputTokens: said.length,
    contextUsed: 4000 + said.length * 3,
    contextSize: 200_000,
  });
  return said;
};

export const demoHarness = () =>
  scripted(demoScript, {
    label: "Demo",
    discovery,
    fork: true,
    compaction: true,
    modes: ["plan"],
  });
