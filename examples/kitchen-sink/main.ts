// Most of what Nest does, from the plain API, behind one small CLI. Every command is a function
// below that takes the Nest, so that a test can run it on a scripted harness.
//
//   node main.ts models                          the providers here, their models and efforts
//   node main.ts ask "Does Lantern sync?"        a tool, a typed result, the reply as it streams
//   node main.ts ask --key k1 "And how often?"   the same thread again, by a key of yours
//   node main.ts research "What is Lantern?"     a lead that starts researchers and waits for them
//   node main.ts brief "Does Lantern sync?"      a job: research, ask you, then write a file
//   node main.ts edit "Add a CHANGELOG entry"    a worktree of its own, each edit asked of you
//   node main.ts threads                         the threads in the store, from any process
//   node main.ts serve 4317                      Nest's HTTP API, on Node's own server
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createInterface } from "node:readline/promises";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { createNest } from "nest";
import type { Nest, NestOptions, RequestAnswer, RequestInfo, Run, Settled } from "nest";
import { sqlite } from "nest/storage/sqlite";
import { z } from "zod";

import { briefIn, editor, lead, researcher } from "./presets.ts";

const STORE = fileURLToPath(new URL(".nest/", import.meta.url));

const brief = briefIn(`${STORE}briefs`);

/** The Nest: three presets and a job, a SQLite store, and an order to try the providers in. */
export const start = (options: NestOptions = {}) => {
  mkdirSync(STORE, { recursive: true });
  return createNest({
    presets: [researcher, lead, editor],
    jobs: [brief],
    storage: sqlite(`${STORE}nest.db`),
    // When Claude Code is out of quota, signed out or missing, the run goes on in Codex, then
    // Antigravity, then Pi.
    model: ["claude", "codex", "antigravity", "pi"].map((provider) => ({
      provider,
      model: "default",
    })),
    ...options,
  });
};

/** `NEST_MODEL`, as `provider/model`: the model to run on instead. */
const [, provider, model] = /^([^/]+)\/(.+)$/.exec(process.env["NEST_MODEL"] ?? "") ?? [];
const chosen = provider === undefined || model === undefined ? {} : { model: { provider, model } };

/** Where a command writes: the terminal, or a test's buffer. */
export interface Io {
  readonly out: (text: string) => void;
  readonly note: (text: string) => void;
  /** Answers what an agent asks leave to do, or asks the person. */
  readonly answer: (request: RequestInfo) => Promise<RequestAnswer>;
}

/** Follows a run to its end: its reply as it streams, its tool calls, and its requests. */
const follow = async <A>(run: Run<A>, io: Io): Promise<Settled<A>> => {
  for await (const { event } of run.events()) {
    switch (event.type) {
      case "message.delta":
        io.out(String(event["text"]));
        break;
      case "run.resumed":
        // A run that waited for its children goes on in a new turn.
        io.out("\n");
        break;
      case "tool.started":
        io.note(`… ${String(event["title"])}`);
        break;
      case "request.opened":
        for (const request of await run.requests.pending()) {
          await run.requests.answer(request.id, await io.answer(request));
        }
        break;
    }
  }
  io.out("\n");
  return run.wait();
};

/** `models`: what a model picker would list, from the catalog. */
export const models = async (nest: Nest, io: Io) => {
  for (const entry of await nest.catalog()) {
    if (!entry.available) {
      io.note(`  ${entry.name}: not available here`);
      continue;
    }
    for (const option of entry.models) {
      const efforts = option.options.find(({ id }) => id === "effort")?.values ?? [];
      const mark = option.id === entry.defaultModel ? "*" : " ";
      const list = efforts.length === 0 ? "" : `  [${efforts.map(({ id }) => id).join(" ")}]`;
      io.out(`${mark} ${entry.name}/${option.id}  ${option.label}${list}\n`);
    }
  }
};

/** `ask`: the researcher, on the key's thread (a new one without a key). */
export const ask = async (nest: Nest, io: Io, question: string, key?: string) => {
  const run = await nest.dispatch(researcher, {
    message: question,
    ...(key === undefined ? {} : { key }),
    ...chosen,
  });
  const settled = await follow(run, io);
  if (settled.status === "succeeded") {
    // Typed from the Zod schema: { answer: string; sources: string[] }.
    io.out(`${settled.output.answer} [${settled.output.sources.join(", ")}]\n`);
  }
  io.note(`thread ${run.thread}`);
  return settled;
};

/** `research`: the lead, and the researcher runs it started. */
export const research = async (nest: Nest, io: Io, question: string) => {
  const run = await nest.dispatch(lead, { message: question, ...chosen });
  const settled = await follow(run, io);
  for (const child of await nest.runs.children(run.id)) {
    io.note(`  child ${child.id} (${child.preset ?? "default"}): ${child.state}`);
  }
  if (settled.status === "succeeded") {
    io.out(`${settled.output.summary}\n`);
  }
  return settled;
};

/** `brief`: the job, whose one question is yours to answer. */
export const writeBrief = async (nest: Nest, io: Io, question: string) => {
  const run = await nest.dispatch(brief, { message: question });
  const settled = await follow(run, io);
  if (settled.status === "succeeded") {
    io.out(`${settled.output.file ?? "Not kept."}\n`);
  }
  return settled;
};

/** `edit`: the editor in its worktree; what it changed is a diff of the run. */
export const edit = async (
  nest: Nest,
  io: Io,
  task: string,
  options: { readonly key?: string; readonly cwd?: string } = {},
) => {
  const run = await nest.dispatch(editor, {
    message: task,
    key: options.key ?? `edit-${randomUUID().slice(0, 8)}`,
    // A test points it at a directory of its own instead of a new worktree.
    ...(options.cwd === undefined ? {} : { workspace: { path: options.cwd } }),
    ...chosen,
  });
  const settled = await follow(run, io);
  const diff = await nest.runs.diff(run.id);
  for (const file of diff.files) {
    io.note(`  ${file.status} ${file.path} +${file.additions} -${file.deletions}`);
  }
  if (settled.status === "succeeded" && settled.worktree !== undefined) {
    io.note(`worktree ${settled.worktree.worktree} on ${settled.worktree.branch ?? "no branch"}`);
  }
  return settled;
};

/** `threads`: the store's threads, most recently changed first. */
export const threads = async (nest: Nest, io: Io) => {
  for (const thread of await nest.threads.list({ limit: 20 })) {
    io.out(`${thread.id}  ${thread.status.padEnd(10)}  ${thread.title}\n`);
  }
};

/** Answers one request of Node's server with `nest.fetch`, a Web `(Request) => Response` handler. */
const handle = async (nest: Nest, incoming: IncomingMessage, outgoing: ServerResponse) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      headers.append(name, one);
    }
  }
  const body = await buffer(incoming);
  const response = await nest.fetch(
    new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`, {
      method: incoming.method ?? "GET",
      headers,
      ...(body.length === 0 ? {} : { body }),
    }),
  );
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) {
    outgoing.end();
    return;
  }
  try {
    // The event feed streams: each chunk is written as it comes, until the client goes.
    await pipeline(Readable.fromWeb(response.body), outgoing);
  } catch (error) {
    const isGone =
      error instanceof Error && "code" in error && error.code === "ERR_STREAM_PREMATURE_CLOSE";
    if (!isGone) {
      throw error;
    }
  }
};

/** `serve`: Nest's routes (dispatch, runs, threads, requests, the event feed) on Node's server. */
export const serve = (nest: Nest, port: number) =>
  createServer((incoming, outgoing) => {
    handle(nest, incoming, outgoing).catch((error: unknown) => {
      console.error(error);
      outgoing.destroy();
    });
  }).listen(port, "127.0.0.1");

/** What a question's request holds, of what is shown here. */
const asked = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      prompt: z.string(),
      options: z.array(z.object({ id: z.string(), label: z.string() })).default([]),
      multiSelect: z.boolean().default(false),
      allowFreeText: z.boolean().optional(),
    }),
  ),
});
type Question = z.infer<typeof asked>["questions"][number];

/** The answer a line typed under a question comes to; `undefined` for one it does not take. */
export const answerOf = (
  { options, multiSelect, allowFreeText = options.length === 0 }: Question,
  typed: string,
): string | Array<string> | undefined => {
  const words = multiSelect ? typed.split(",") : [typed];
  const answers = words.flatMap((word) => {
    const said = word.trim();
    const option = options[Number(said) - 1] ?? options.find(({ id }) => id === said);
    return option !== undefined ? [option.id] : said !== "" && allowFreeText ? [said] : [];
  });
  return answers.length < words.length ? undefined : multiSelect ? answers : answers[0];
};

/** Asks in the terminal. */
const prompted = async (question: string): Promise<string> => {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const reply = await prompt.question(question);
  prompt.close();
  return reply;
};

/** Asks a question, with what there is to choose from by number, until it has an answer. */
const askedInTerminal = async (question: Question) => {
  console.error(question.prompt);
  for (const [index, { label }] of question.options.entries()) {
    console.error(`  ${index + 1}. ${label}`);
  }
  for (;;) {
    const answer = answerOf(question, await prompted(question.multiSelect ? "(1,2) > " : "> "));
    if (answer !== undefined) {
      return answer;
    }
  }
};

/** A leave to do something: y allows once, a always, anything else rejects. */
const terminal = (): Io => ({
  out: (text) => process.stdout.write(text),
  note: (text) => console.error(text),
  answer: async (request) => {
    if (request.kind === "question") {
      const answers: Record<string, string | Array<string>> = {};
      for (const question of asked.parse(request.payload).questions) {
        answers[question.id] = await askedInTerminal(question);
      }
      return { answers };
    }
    const payload = request.payload;
    const title =
      typeof payload === "object" && payload !== null && "title" in payload
        ? String(payload.title)
        : "do something";
    const reply = await prompted(`The editor wants to ${title}. Allow? [y/a/N] `);
    const outcome = reply === "y" ? "allow_once" : reply === "a" ? "allow_always" : "reject";
    return { outcome };
  },
});

if (import.meta.filename === process.argv[1]) {
  const [command = "models", ...rest] = process.argv.slice(2);
  const key = rest[0] === "--key" ? rest[1] : undefined;
  const text = (key === undefined ? rest : rest.slice(2)).join(" ");
  if (command === "serve") {
    const token = process.env["NEST_TOKEN"] ?? randomUUID();
    const nest = await start({ http: { token } });
    const port = Number(rest[0] ?? 4317);
    serve(nest, port);
    console.error(`http://127.0.0.1:${port}  (Authorization: Bearer ${token})`);
  } else {
    const nest = await start();
    const io = terminal();
    try {
      const settled =
        command === "ask"
          ? await ask(nest, io, text, key)
          : command === "research"
            ? await research(nest, io, text)
            : command === "brief"
              ? await writeBrief(nest, io, text)
              : command === "edit"
                ? await edit(nest, io, text, key === undefined ? {} : { key })
                : command === "threads"
                  ? await threads(nest, io)
                  : await models(nest, io);
      if (settled !== undefined && settled.status !== "succeeded") {
        console.error(
          settled.status === "failed" ? settled.message : `The run was ${settled.status}.`,
        );
        process.exitCode = 1;
      }
    } finally {
      await nest.close();
    }
  }
}
