import { createServer } from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Http from "@nest/core/Http";
import * as McpServer from "../src/McpServer.ts";
import * as ToolHost from "@nest/core/ToolHost";
import { mcpClient, scriptedEffect } from "../src/testing.ts";
import { PROJECT, projectLayer, rpcAnswer } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const harness = scriptedEffect((turn) =>
  Effect.gen(function* () {
    const command = lastLine(turn.prompt);
    if (command === "wait") {
      return yield* Effect.never;
    }
    if (command === "edit") {
      const decision = yield* turn.ask({ kind: "edit", title: "Edit README.md" });
      return decision?.outcome ?? "released";
    }
    if (command === "problem") {
      yield* turn.callTool("report_problem", { problem: "README.md is missing." });
      return "Noted.";
    }
    if (command === "typed") {
      turn.emit({ type: "tool.started", item: "1", title: "lookup", kind: "other" });
      yield* turn.callTool("submit_result", { answer: "from mcp", count: 7 });
      return "Submitted.";
    }
    return command;
  }),
);

const nest = projectLayer({
  root: PROJECT,
  config: { harnesses: { s: harness.harness }, models: ["s"] },
});

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          resolve(typeof address === "object" && address !== null ? address.port : 0),
        );
      });
    }),
);

/** `/mcp` with the token `secret`, on a loopback port, for the test's scope. */
const serve = Effect.gen(function* () {
  const port = yield* freePort;
  yield* Layer.build(
    Http.serve(McpServer.route(Redacted.make("secret")), { port }).pipe(Layer.provide(nest)),
  );
  return `http://127.0.0.1:${port}/mcp`;
});

const post = (url: string, headers: Record<string, string>, params?: unknown) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params }),
    }),
  );

describe("Nest's MCP server", () => {
  it.live("steer_run retries return the same steer and queued run", () =>
    Effect.gen(function* () {
      const client = yield* mcpClient({
        name: "nest",
        url: yield* serve,
        headers: { authorization: "Bearer secret" },
      });
      const started = yield* client.callTool("start_thread", { agent: "echo", message: "first" });
      const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(
        started.structured,
      );
      yield* client.callTool("wait_run", { run, timeoutSeconds: 10 });
      const input = { run, message: "second", idempotencyKey: crypto.randomUUID() };
      const first = yield* client.callTool("steer_run", input);
      const queued = Schema.decodeUnknownSync(
        Schema.Struct({
          outcome: Schema.Literal("queued"),
          steer: Schema.String,
          run: Schema.String,
        }),
      )(first.structured);
      assert.match(queued.steer, /^str_/);
      assert.notStrictEqual(queued.run, run);
      assert.deepStrictEqual((yield* client.callTool("steer_run", input)).structured, queued);
    }).pipe(Effect.scoped),
  );

  it.live("over HTTP: list agents, start, wait, read, send and cancel", () =>
    Effect.gen(function* () {
      const url = yield* serve;
      const client = yield* mcpClient({
        name: "nest",
        url,
        headers: { authorization: "Bearer secret" },
      });

      const tools = yield* client.tools;
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        [
          "list_agents",
          "list_harnesses",
          "start_thread",
          "send_message",
          "steer_run",
          "wait_run",
          "read_run",
          "answer_request",
          "cancel_run",
          "list_threads",
          "read_thread",
          "list_events",
          "notify_when",
          "cancel_notify",
          "send_signal",
          "schedule_run",
          "list_schedules",
          "cancel_schedule",
          "update_schedule",
          "pause_schedule",
          "resume_schedule",
          "trigger_schedule",
          "schedule_history",
        ],
      );
      assert.strictEqual(tools[5]?.outputSchema?.["type"], "object");
      // Clients refuse a tool whose input schema is not an object, even one without inputs.
      assert.deepStrictEqual(tools[0]?.inputSchema, { type: "object", properties: {} });

      const agents = (yield* client.callTool("list_agents", {})).structured as {
        agents: Array<{ name: string; result: Record<string, unknown> | null }>;
      };
      assert.deepStrictEqual(
        agents.agents.map((agent) => agent.name),
        ["echo", "issue", "typed", "writer", "default"],
      );
      assert.strictEqual(agents.agents[2]?.result?.["type"], "object");

      // Start returns at once; a second start with the idempotency key is the same run.
      const key = crypto.randomUUID();
      const start = { agent: "typed", message: "typed", idempotencyKey: crypto.randomUUID() };
      const started = (yield* client.callTool("start_thread", { ...start, key, title: "Typed" }))
        .structured as {
        run: string;
        thread: string;
        state: string;
      };
      assert.match(started.run, /^run_/);
      assert.match(started.thread, /^thr_/);
      assert.strictEqual(
        ((yield* client.callTool("start_thread", start)).structured as { run: string }).run,
        started.run,
      );
      // A key is the agent's own: another agent's thread with it is another thread.
      const other = (yield* client.callTool("start_thread", { agent: "echo", message: "x", key }))
        .structured as { thread: string };
      assert.notStrictEqual(other.thread, started.thread);

      const waited = yield* client.callTool("wait_run", { run: started.run, timeoutSeconds: 10 });
      assert.isFalse(waited.isError);
      assert.deepInclude(waited.structured as object, {
        run: started.run,
        agent: "typed",
        state: "succeeded",
        done: true,
        model: "s",
        output: { answer: "from mcp", count: 7 },
      });

      const read = (yield* client.callTool("read_run", { run: started.run })).structured as {
        events: Array<{ seq: number; event: { type: string } }>;
      };
      assert.deepStrictEqual(
        read.events.map(({ event }) => event.type),
        [
          "run.started",
          "attempt.started",
          "turn.started",
          "tool.started",
          "message.completed",
          "turn.completed",
          "run.succeeded",
        ],
      );

      // The harnesses, and a thread of Nest's own agent, on a model and effort named.
      const harnesses = (yield* client.callTool("list_harnesses", {})).structured as {
        harnesses: Array<{ name: string; available: boolean }>;
      };
      assert.deepStrictEqual(
        harnesses.harnesses.map(({ name, available }) => [name, available]),
        [["s", true]],
      );
      const own = (yield* client.callTool("start_thread", {
        message: "own",
        model: "s",
        instructions: "Be brief.",
      })).structured as { run: string };
      const ownRun = (yield* client.callTool("wait_run", { run: own.run, timeoutSeconds: 10 }))
        .structured as { agent: string; state: string };
      assert.deepInclude(ownRun, { agent: "default", state: "succeeded" });

      // A problem the agent reported is in the run's status.
      const reported = (yield* client.callTool("start_thread", {
        agent: "echo",
        message: "problem",
      })).structured as { run: string };
      const problems = (yield* client.callTool("wait_run", {
        run: reported.run,
        timeoutSeconds: 10,
      })).structured as { state: string; problems?: Array<{ problem: string }> };
      assert.strictEqual(problems.state, "succeeded");
      assert.deepStrictEqual(problems.problems, [{ problem: "README.md is missing." }]);

      // A message to the same thread; and to one that does not exist.
      const sent = yield* client.callTool("send_message", {
        thread: started.thread,
        message: "typed",
      });
      assert.isFalse(sent.isError);
      yield* client.callTool("wait_run", {
        run: (sent.structured as { run: string }).run,
        timeoutSeconds: 10,
      });

      // Threads: listed, and read with their runs and transcript.
      const listed = (yield* client.callTool("list_threads", { agent: "typed" })).structured as {
        threads: Array<{ id: string; key?: string; title: string; status: string; runs: number }>;
      };
      assert.deepInclude(listed.threads[0], {
        id: started.thread,
        key,
        title: "Typed",
        status: "idle",
        runs: 2,
      });
      const detail = (yield* client.callTool("read_thread", {
        thread: started.thread,
      })).structured as {
        runs: Array<{ run: string; state: string }>;
        transcript: Array<{ message: string; output: unknown }>;
      };
      assert.deepStrictEqual(
        detail.runs.map(({ state }) => state),
        ["succeeded", "succeeded"],
      );
      assert.deepStrictEqual(detail.transcript[0], {
        ...detail.transcript[0],
        message: "typed",
        output: { answer: "from mcp", count: 7 },
      });
      assert.isTrue((yield* client.callTool("read_thread", { thread: "thr_nope" })).isError);
      const missing = yield* client.callTool("send_message", {
        thread: "thr_nope",
        message: "x",
      });
      assert.isTrue(missing.isError);
      assert.match(missing.text, /no thread thr_nope/);

      // The events of every run, paged by gseq.
      const listedEvents = (yield* client.callTool("list_events", {
        thread: started.thread,
        types: ["run.succeeded"],
      })).structured as { events: Array<{ gseq: number; run?: string }> };
      assert.strictEqual(listedEvents.events.length, 2);
      const paged = (yield* client.callTool("list_events", {
        thread: started.thread,
        types: ["run.succeeded"],
        after: listedEvents.events[0]?.gseq,
      })).structured as { events: Array<{ gseq: number }> };
      assert.deepStrictEqual(paged.events, listedEvents.events.slice(1));

      // A run still going comes back not done; cancelling it stops it.
      const waiting = (yield* client.callTool("start_thread", { agent: "echo", message: "wait" }))
        .structured as { run: string };
      const notYet = yield* client.callTool("wait_run", { run: waiting.run, timeoutSeconds: 0.1 });
      assert.deepInclude(notYet.structured as object, { state: "running", done: false });
      const cancelled = yield* client.callTool("cancel_run", { run: waiting.run });
      assert.deepInclude(cancelled.structured as object, { state: "cancelled", done: true });

      // Errors are told back as tool errors.
      const unknown = yield* client.callTool("start_thread", { agent: "nobody", message: "x" });
      assert.isTrue(unknown.isError);
      assert.match(unknown.text, /no agent "nobody"/);
      assert.isTrue((yield* client.callTool("wait_run", { run: "run_nope" })).isError);
      assert.match((yield* client.callTool("wait_run", { run: 1 })).text, /does not match/);
    }).pipe(Effect.scoped),
  );

  it.live("a run in ask mode: wait_run returns with the request, answer_request answers it", () =>
    Effect.gen(function* () {
      const client = yield* mcpClient({
        name: "nest",
        url: yield* serve,
        headers: { authorization: "Bearer secret" },
      });
      const started = (yield* client.callTool("start_thread", {
        agent: "echo",
        message: "edit",
        permissions: "ask",
      })).structured as { run: string };
      const waited = (yield* client.callTool("wait_run", { run: started.run, timeoutSeconds: 10 }))
        .structured as {
        done: boolean;
        pending: Array<{ id: string; payload: { title: string } }>;
      };
      assert.isFalse(waited.done);
      assert.strictEqual(waited.pending[0]?.payload.title, "Edit README.md");
      const read = (yield* client.callTool("read_run", { run: started.run })).structured as {
        pending: Array<{ id: string }>;
        events: Array<{ event: { type: string } }>;
      };
      assert.strictEqual(read.pending[0]?.id, waited.pending[0]?.id);
      assert.include(
        read.events.map(({ event }) => event.type),
        "request.opened",
      );

      const answered = yield* client.callTool("answer_request", {
        request: waited.pending[0]!.id,
        outcome: "allow_always",
      });
      assert.isFalse(answered.isError);
      const done = (yield* client.callTool("wait_run", { run: started.run, timeoutSeconds: 10 }))
        .structured as Record<string, unknown>;
      assert.deepInclude(done, { state: "succeeded", text: "allow_always" });
      assert.notProperty(done, "pending");

      const again = yield* client.callTool("answer_request", {
        request: waited.pending[0]!.id,
        outcome: "reject",
      });
      assert.isTrue(again.isError);
      assert.match(again.text, /No request req_\S+ is waiting/);
    }).pipe(Effect.scoped),
  );

  it.live("answers 401 without the bearer token", () =>
    Effect.gen(function* () {
      const url = yield* serve;
      const none = yield* post(url, {});
      assert.strictEqual(none.status, 401);
      assert.strictEqual(none.headers.get("www-authenticate"), 'Bearer realm="nest"');
      assert.strictEqual((yield* post(url, { authorization: "Bearer wrong" })).status, 401);
      assert.strictEqual((yield* post(url, { authorization: "Basic secret" })).status, 401);
      assert.strictEqual((yield* post(url, { authorization: "Bearer secret" })).status, 200);
      // A browser's request is refused, token or not: a page cannot drive Nest.
      assert.strictEqual(
        (yield* post(url, { authorization: "Bearer secret", origin: "https://evil.example" }))
          .status,
        403,
      );
      // A body past the limit is refused.
      const large = { padding: "x".repeat(Number(ToolHost.MAX_BODY)) };
      assert.strictEqual((yield* post(url, { authorization: "Bearer secret" }, large)).status, 413);
    }).pipe(Effect.scoped),
  );

  it.live("is off when no token is configured", () =>
    Effect.gen(function* () {
      const port = yield* freePort;
      yield* Layer.build(
        Http.serve(
          Layer.mergeAll(
            Http.routes({ token: false }),
            // A token that is not set.
            McpServer.routes(Config.Redacted("NEST_TEST_TOKEN_THAT_IS_NOT_SET")),
          ),
          { port },
        ).pipe(Layer.provide(nest)),
      );
      const response = yield* post(`http://127.0.0.1:${port}/mcp`, {
        authorization: "Bearer anything",
      });
      assert.strictEqual(response.status, 404);
    }).pipe(Effect.scoped),
  );

  it.live("over stdio: a message per line, answered as it comes", () =>
    Effect.gen(function* () {
      const lines = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_agents", arguments: {} },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "start_thread", arguments: { agent: "echo", message: "hello" } },
        },
      ];
      const written: Array<string> = [];
      yield* McpServer.stdio.pipe(
        Effect.provide(nest),
        Effect.provide(
          Stdio.layerTest({
            stdin: Stream.make(
              new TextEncoder().encode(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`),
            ),
            stdout: () =>
              Sink.forEach((chunk: string | Uint8Array) =>
                Effect.sync(() => {
                  written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
                }),
              ),
          }),
        ),
      );
      const answers = written
        .join("")
        .trim()
        .split("\n")
        .map((line) => rpcAnswer(line))
        .sort((a, b) => a.id - b.id);
      assert.deepStrictEqual(
        answers.map((answer) => answer.id),
        [1, 2, 3],
      );
      assert.strictEqual(answers[0]?.result.serverInfo.name, "nest");
      assert.strictEqual(answers[1]?.result.structuredContent.agents.length, 5);
      assert.match(answers[2]?.result.structuredContent.run, /^run_/);
    }),
  );
});
