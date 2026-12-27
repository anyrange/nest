// A run as the AI SDK's UI message stream, read by the AI SDK itself.
import { assert, describe, it } from "@effect/vitest";
import { createUIMessageStreamResponse, readUIMessageStream, uiMessageChunkSchema } from "ai";
import type { UIMessage, UIMessageChunk } from "ai";

import { toUIMessageStream } from "../src/ai-sdk.ts";
import type { NestUIMessageChunk, UIMessageStreamOptions } from "../src/ai-sdk.ts";
import { createNest } from "../src/index.ts";
import type { Nest, Run } from "../src/index.ts";
import { HarnessFailure, scripted } from "../src/testing.ts";
import type { AsyncScript } from "../src/testing.ts";
import { until } from "./plain.ts";

const nestOf = (script: AsyncScript) =>
  createNest({
    providers: { claude: scripted(script).harness, codex: false, antigravity: false, pi: false },
  });

const chunksOf = async (stream: ReadableStream<NestUIMessageChunk>) => {
  const { validate } = uiMessageChunkSchema();
  const chunks: Array<NestUIMessageChunk> = [];
  for await (const chunk of stream) {
    // As a client's transport checks each.
    const checked = await validate?.(chunk);
    assert.isTrue(checked?.success, JSON.stringify(chunk));
    chunks.push(chunk);
  }
  return chunks;
};

/** The message as `useChat` has it at the end. */
const messageOf = async (chunks: ReadonlyArray<NestUIMessageChunk>) => {
  let last: UIMessage | undefined;
  const errors: Array<unknown> = [];
  const stream = new ReadableStream<UIMessageChunk>({
    start: (controller) => {
      for (const chunk of chunks) {
        // A copy: the AI SDK changes a data part in place.
        controller.enqueue(structuredClone(chunk));
      }
      controller.close();
    },
  });
  for await (const message of readUIMessageStream({
    stream,
    onError: (error) => errors.push(error),
  })) {
    last = message;
  }
  return { message: last, errors };
};

const read = async (nest: Nest, run: Run, options?: UIMessageStreamOptions) => {
  const chunks = await chunksOf(toUIMessageStream(run, options));
  return { chunks, ...(await messageOf(chunks)) };
};

describe("toUIMessageStream", () => {
  it("gives a run's reasoning, tool calls, plan and answer, live and read again", async () => {
    await using nest = await nestOf(async (turn) => {
      turn.say("Let me ", "reasoning");
      turn.say("look.", "reasoning");
      turn.emit({
        type: "tool.started",
        item: "t1",
        title: "Read a.txt",
        kind: "read",
        tool: "Read",
        input: { path: "a.txt" },
      });
      turn.emit({
        type: "tool.completed",
        item: "t1",
        title: "Read a.txt",
        kind: "read",
        status: "completed",
        output: "text",
      });
      turn.emit({ type: "tool.started", item: "t2", title: "ls", kind: "execute" });
      turn.emit({
        type: "tool.completed",
        item: "t2",
        title: "ls",
        kind: "execute",
        status: "failed",
        output: "no such file",
      });
      turn.emit({ type: "plan.updated", steps: [{ text: "one", status: "completed" }] });
      turn.emit({ type: "message.completed", item: "sub", agent: "helper", text: "a subagent's" });
      turn.say("It says ");
      turn.say("text.");
      return "It says text.";
    });
    const run = await nest.dispatch({ message: "hi" });
    const live = await read(nest, run);
    assert.deepStrictEqual(live.errors, []);
    const parts = live.message?.parts.map((part) => ({ ...part }));
    assert.deepStrictEqual(
      parts?.map(({ type }) => type),
      ["step-start", "reasoning", "dynamic-tool", "dynamic-tool", "data-plan", "text"],
    );
    assert.deepInclude(parts?.[1], { text: "Let me look.", state: "done" });
    assert.deepInclude(parts?.[2], {
      toolName: "Read",
      title: "Read a.txt",
      state: "output-available",
      input: { path: "a.txt" },
      output: "text",
    });
    assert.deepInclude(parts?.[3], { state: "output-error", errorText: "no such file" });
    assert.deepInclude(parts?.[5], { text: "It says text.", state: "done" });
    assert.strictEqual(live.message?.id, run.id);
    assert.deepInclude(live.message?.metadata, { run: run.id, thread: run.thread });
    assert.isAbove(live.chunks.filter(({ type }) => type === "text-delta").length, 0);
    // A run that has ended has no deltas left, and is the same message.
    const again = await read(nest, run);
    assert.deepStrictEqual(again.message, live.message);
    const quiet = await read(nest, run, { sendReasoning: false });
    assert.notInclude(JSON.stringify(quiet.chunks), "reasoning");
  });

  it("is what createUIMessageStreamResponse sends", async () => {
    await using nest = await nestOf(async () => "hello");
    const run = await nest.dispatch({ message: "hi" });
    const response = createUIMessageStreamResponse({ stream: toUIMessageStream(run) });
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const body = await response.text();
    assert.include(body, `"type":"finish"`);
    assert.include(body, "data: [DONE]");
  });

  it("shows a request open, then answered", async () => {
    await using nest = await nestOf(async (turn) => {
      const decision = await turn.ask({ title: "rm -rf build", kind: "execute" });
      return decision?.outcome ?? "none";
    });
    const run = await nest.dispatch({ message: "hi", permissions: "ask" });
    const reading = read(nest, run);
    const [request] = await until(
      () => run.requests.pending(),
      (pending) => pending.length > 0,
    );
    await run.requests.answer(request?.id ?? "", { outcome: "allow_once" });
    const { chunks, message } = await reading;
    const states = chunks.flatMap((chunk) =>
      chunk.type === "data-request" ? [chunk.data.status] : [],
    );
    assert.deepStrictEqual(states, ["open", "answered"]);
    // One part, as both have its id.
    const [part, ...rest] = message?.parts.filter(({ type }) => type === "data-request") ?? [];
    assert.lengthOf(rest, 0);
    assert.deepInclude(part, { id: request?.id ?? "" });
  });

  it("ends with an error for a run that failed, in the host's words where it has some", async () => {
    await using nest = await nestOf(async (turn) => {
      turn.emit({ type: "tool.started", item: "t1", title: "ls", kind: "execute" });
      throw new HarnessFailure("provider");
    });
    const run = await nest.dispatch({ message: "hi" });
    const { chunks } = await read(nest, run, { onError: () => "Something went wrong." });
    assert.deepStrictEqual(
      chunks.slice(-4).map(({ type }) => type),
      ["tool-output-error", "finish-step", "error", "finish"],
    );
    assert.deepInclude(chunks.at(-2), { errorText: "Something went wrong." });
    const own = await read(nest, run);
    assert.deepInclude(own.chunks.at(-2), {
      errorText: await run.wait().then((done) => ("message" in done ? done.message : "")),
    });
  });

  it("ends with an abort for a run that was cancelled, and leaves one its reader left", async () => {
    let go: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    await using nest = await nestOf(async (turn) => {
      turn.say("working");
      await Promise.race([
        gate,
        new Promise((_resolve, reject) => {
          turn.signal.addEventListener("abort", () => reject(new Error("stopped")));
        }),
      ]);
      return "done";
    });
    const cancelled = await nest.dispatch({ message: "one" });
    const reading = read(nest, cancelled);
    await until(async () => (await cancelled.status()).state === "running");
    await cancelled.cancel({ reason: "enough" });
    assert.deepInclude((await reading).chunks.at(-1), { type: "abort" });

    const left = await nest.dispatch({ message: "two" });
    const reader = toUIMessageStream(left).getReader();
    await reader.read();
    await reader.cancel();
    go();
    assert.strictEqual((await left.wait()).status, "succeeded");
  });
});
