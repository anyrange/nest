// A harness with no model, from `nest/testing`, so the workbench runs with no login and no network,
// and its scenarios can be measured against Nest alone. Its turns are a script that acts out what a
// coding agent does: it streams text, reports tool calls, asks leave before it edits, takes steers,
// writes a file in its workspace, and delegates to child threads through Nest's orchestration
// toolkit. What it does is chosen by words in the message:
//
//   /slow          streams for about eight seconds, long enough to interrupt, steer or restart
//   /edit          asks leave to edit, then appends a line to WORKBENCH.md in its workspace
//   /children N    starts N child threads of its own agent, and waits for them (at most 6)
//   /fail          fails as a provider would
import { appendFile } from "node:fs/promises";
import * as NodePath from "node:path";

import { HarnessFailure, scripted } from "nest/testing";
import type { Turn } from "nest/testing";

/** What the catalog says of it: two models, one with efforts, as a model picker reads them. */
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
      ],
    },
    { id: "steady", label: "Steady", description: "Thinks first", options: [] },
  ],
  defaultModel: "swift",
  source: "listing" as const,
};

/** The prompt's own message: what came after Nest's own lines, without quoted history. */
export const messageOf = (prompt: string): string => {
  const own = prompt
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n");
  const paragraphs = own.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== "");
  return paragraphs.at(-1)?.trim() ?? "";
};

/** The directives a message gives. */
export const directivesOf = (prompt: string) => {
  const own = prompt
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n");
  const children = /\/children\s+(\d+)/.exec(own);
  return {
    slow: /(^|\s)\/slow\b/.test(own),
    edit: /(^|\s)\/edit\b/.test(own),
    fail: /(^|\s)\/fail\b/.test(own),
    children: children === null ? 0 : Math.min(6, Number(children[1])),
    resumedWithChildren: prompt.includes("The runs you waited for"),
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

let items = 0;
const itemId = (kind: string) =>
  `fake-${kind}-${Date.now().toString(36)}-${(items++).toString(36)}`;

/** Says `text` a word at a time, taking steers between words; returns what it said. */
const stream = async (turn: Turn, text: string, delay: number): Promise<string> => {
  const words = text.split(/(?<=\s)/);
  let said = "";
  let steer: string | undefined;
  // A steer arrives between words, as a real harness reads one between its steps.
  void turn.steered().then(
    (input) => {
      steer = input.text;
    },
    () => {},
  );
  for (const word of words) {
    if (turn.signal.aborted) {
      throw new HarnessFailure("cancelled");
    }
    if (steer !== undefined) {
      const noted = `\n\nNoted: "${steer}". Taking that into account.\n\n`;
      steer = undefined;
      turn.say(noted);
      said += noted;
    }
    turn.say(word);
    said += word;
    await sleep(delay, turn.signal);
  }
  return said;
};

/** A tool call as a harness reports one: started, then completed. */
const tool = async (
  turn: Turn,
  call: { readonly title: string; readonly kind: string; readonly input: unknown },
  run: () => Promise<{ readonly status: "completed" | "failed"; readonly output: unknown }>,
) => {
  const item = itemId("tool");
  turn.emit({ type: "tool.started", item, title: call.title, kind: call.kind, input: call.input });
  const done = await run();
  turn.emit({
    type: "tool.completed",
    item,
    title: call.title,
    kind: call.kind,
    status: done.status,
    output: done.output,
  });
  return done;
};

const editFile = async (turn: Turn, message: string): Promise<string> => {
  const file = NodePath.join(turn.cwd, "WORKBENCH.md");
  const decision = await turn.ask({
    kind: "edit",
    title: "Edit WORKBENCH.md",
    tool: "Edit",
    input: { file_path: file },
  });
  if (decision === undefined || decision.outcome === "reject") {
    await tool(
      turn,
      { title: "Edit WORKBENCH.md", kind: "edit", input: { file_path: file } },
      async () => ({ status: "failed", output: decision?.reason ?? "Not allowed." }),
    );
    return "I was not allowed to edit WORKBENCH.md, so I left it as it was.";
  }
  await tool(
    turn,
    { title: "Edit WORKBENCH.md", kind: "edit", input: { file_path: file } },
    async () => {
      await appendFile(file, `- ${new Date().toISOString()} ${message.replaceAll(/\s+/g, " ")}\n`);
      return { status: "completed", output: "Appended one line." };
    },
  );
  return "I added a line to WORKBENCH.md.";
};

/** Starts `count` child threads with Nest's orchestration tools and waits for them. */
const delegate = async (turn: Turn, count: number, message: string): Promise<string> => {
  const runs: Array<string> = [];
  for (let index = 1; index <= count; index++) {
    const started = await turn.callTool("start_thread", {
      agent: "coder",
      title: `Part ${index} of ${count}`,
      message: `Part ${index} of ${count}: ${message.replace(/\/children\s+\d+/, "").trim() || "look around"}`,
    });
    if (started.isError) {
      return `I could not start part ${index}: ${started.text}`;
    }
    const structured = started.structured;
    const run =
      typeof structured === "object" && structured !== null && "run" in structured
        ? structured.run
        : undefined;
    if (typeof run === "string") {
      runs.push(run);
    }
  }
  const waited = await turn.callTool("wait_children", { runs });
  if (waited.isError) {
    return `I could not wait for them: ${waited.text}`;
  }
  return `I split it into ${count} parts and will merge what they find.`;
};

const answerOf = (model: string | undefined, effort: string | undefined, message: string) =>
  [
    `You asked: "${message.slice(0, 160)}".`,
    `This is the workbench's scripted harness (${model ?? "swift"}${effort === undefined ? "" : `, ${effort} effort`}),`,
    "so no model ran. It read the workspace, thought it over, and is answering a word at a time,",
    "the way a real harness streams its reply through Nest's live feed.",
  ].join(" ");

/** The script: one turn of the fake agent. */
export const fakeScript = async (turn: Turn): Promise<string> => {
  const directives = directivesOf(turn.prompt);
  const message = messageOf(turn.prompt);
  const delay = directives.slow ? 160 : turn.model === "steady" ? 45 : 25;
  if (directives.fail) {
    throw new HarnessFailure("provider", "The scripted harness was told to fail (/fail).");
  }
  if (directives.resumedWithChildren) {
    const ok = (turn.prompt.match(/\) succeeded/g) ?? []).length;
    const failed = (turn.prompt.match(/\) failed/g) ?? []).length;
    return stream(
      turn,
      `All parts are back: ${ok} succeeded${failed === 0 ? "" : `, ${failed} failed`}. Merged their findings.`,
      delay,
    );
  }
  turn.say("Looking at the workspace before answering.", "reasoning");
  await tool(
    turn,
    { title: "List files", kind: "search", input: { path: turn.cwd } },
    async () => ({ status: "completed", output: "README.md, src/" }),
  );
  if (directives.children > 0 && !directives.cutOff) {
    return stream(turn, await delegate(turn, directives.children, message), delay);
  }
  const edited = directives.edit ? ` ${await editFile(turn, message)}` : "";
  const words = directives.slow
    ? `${answerOf(turn.model, turn.effort, message)} ${"It keeps going so there is time to interrupt, steer or restart the server. ".repeat(3)}`
    : answerOf(turn.model, turn.effort, message);
  const said = await stream(turn, `${words}${edited}`, delay);
  turn.emit({ type: "usage", inputTokens: message.length * 2, outputTokens: said.length });
  return said;
};

/** The fake harness, as `createNest({ harnesses: { fake } })` takes it. */
export const fakeHarness = () => scripted(fakeScript, { discovery });
