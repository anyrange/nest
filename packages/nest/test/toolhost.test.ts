import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { ContentBlock } from "@nest/core/Harness";
import * as Schemas from "@nest/core/Schemas";
import { mcpClient } from "../src/testing.ts";
import * as Tool from "@nest/core/Tool";
import * as ToolHost from "@nest/core/ToolHost";
import { rpcAnswer } from "./helpers.ts";

const add = Tool.make("add", {
  description: "Adds two numbers",
  input: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  run: ({ a, b }) => Effect.succeed(a + b),
});

const failing = Tool.make("fail", {
  description: "Fails",
  input: Schema.Struct({}),
  run: () => Effect.fail(new Error("it broke")),
});

const echo = Tool.make("echo", {
  description: "Says the text back",
  input: Schema.Struct({ text: Schema.String }),
  run: ({ text }) => Effect.succeed(text),
});

const slow = Tool.make("slow", {
  description: "Takes its time",
  input: Schema.Struct({}),
  run: () => Effect.as(Effect.sleep("500 millis"), "done"),
});

/** One pixel of PNG, in base64. */
const pixel = "iVBORw0KGodAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const shot = Tool.make("shot", {
  description: "Shows the page, with its text and its log",
  input: Schema.Struct({}),
  run: () =>
    Effect.succeed(
      Tool.result(
        [
          Tool.text("Before:"),
          Tool.image(pixel, "image/png"),
          Tool.resource({ uri: "file:///log.txt", mimeType: "text/plain", text: "ok" }),
        ],
        { structured: { width: 1 } },
      ),
    ),
});

const both = Tool.make("both", {
  description: "Answers in two text blocks, or as an error",
  input: Schema.Struct({ fail: Schema.Boolean }),
  run: ({ fail }) =>
    Effect.succeed(
      fail
        ? Tool.result([Tool.text("No page.")], { isError: true })
        : Tool.content(Tool.text("one "), Tool.text("two")),
    ),
});

// The tools here use none of a tool's services.
const adder = ToolHost.toolSet(
  [add, failing, echo, slow],
  <A, E>(effect: Effect.Effect<A, E, unknown>) => effect as Effect.Effect<A, E>,
);

const rich = ToolHost.toolSet(
  [shot, both],
  <A, E>(effect: Effect.Effect<A, E, unknown>) => effect as Effect.Effect<A, E>,
);

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("tools", () => {
  it.effect("decodes input with every issue and its path", () =>
    Effect.gen(function* () {
      const schema = Schema.Struct({
        title: Schema.String.check(Schema.isMinLength(1)),
        labels: Schema.Array(Schema.Literals(["bug", "docs"])),
      });
      const codec = Schemas.codecOf(schema, "input");
      assert.deepStrictEqual((yield* codec.decode({ title: "x", labels: ["bug"] })).value, {
        title: "x",
        labels: ["bug"],
      });
      const issues = yield* Effect.flip(codec.decode({ title: "", labels: ["nope"] }));
      assert.match(issues, /at \["title"\][\s\S]*at \["labels"\]\[0\]/);
    }),
  );

  it("refuses names that are not snake_case, twice used, or submit_result", () => {
    assert.isUndefined(Tool.problemOf([add, failing]));
    assert.match(Tool.problemOf([{ ...add, name: "Add" }]) ?? "", /snake_case/);
    assert.match(Tool.problemOf([add, add]) ?? "", /Two tools are named add/);
    assert.match(Tool.problemOf([{ ...add, name: "submit_result" }]) ?? "", /takes results with/);
  });

  it.layer(Layer.mergeAll(ToolHost.layer, NodeServices.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("the MCP endpoint serves initialize, tools/list and tools/call", () =>
        Effect.gen(function* () {
          const host = yield* ToolHost.ToolHost;
          const scope = yield* Scope.make();
          const endpoint = yield* host.mount(adder).pipe(Scope.provide(scope));
          const client = yield* mcpClient(endpoint);
          // The session's token is a header, not part of the address.
          assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
          assert.match(endpoint.headers["authorization"] ?? "", /^Bearer [\w-]{32}$/);
          const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
          assert.strictEqual((yield* post(endpoint.url, ping)).status, 404);
          assert.strictEqual(
            (yield* post(endpoint.url, ping, { authorization: "Bearer wrong" })).status,
            404,
          );
          const tools = yield* client.tools;
          assert.deepStrictEqual(
            tools.map(({ name }) => name),
            ["add", "fail", "echo", "slow"],
          );
          assert.deepStrictEqual(tools[0]?.inputSchema["required"], ["a", "b"]);
          assert.deepStrictEqual(yield* client.callTool("add", { a: 2, b: 3 }), {
            text: "5",
            isError: false,
          });
          const invalid = yield* client.callTool("add", { a: "2" });
          assert.isTrue(invalid.isError);
          assert.match(invalid.text, /does not match the tool's schema[\s\S]*\["a"\]/);
          assert.deepStrictEqual(yield* client.callTool("fail", {}), {
            text: "it broke",
            isError: true,
          });
          assert.deepStrictEqual(yield* client.callTool("sub", {}), {
            text: "There is no tool named sub.",
            isError: true,
          });

          // Notifications are accepted without an answer.
          const notified = yield* post(
            endpoint.url,
            { jsonrpc: "2.0", method: "notifications/initialized" },
            endpoint.headers,
          );
          assert.strictEqual(notified.status, 202);
          // Batches are answered as batches.
          const batched = yield* post(
            endpoint.url,
            [
              { jsonrpc: "2.0", id: 1, method: "ping" },
              { jsonrpc: "2.0", id: 2, method: "nope" },
            ],
            endpoint.headers,
          );
          const batch: any = yield* Effect.promise(() => batched.json());
          assert.deepStrictEqual(batch[0], { jsonrpc: "2.0", id: 1, result: {} });
          assert.strictEqual(batch[1].error.code, -32_601);
          // No streams.
          assert.strictEqual(
            (yield* Effect.promise(() => fetch(endpoint.url, { headers: endpoint.headers })))
              .status,
            405,
          );
          // Garbage is a parse error.
          assert.strictEqual((yield* post(endpoint.url, "{", endpoint.headers)).status, 400);
          // Once its scope closes, the address is gone.
          yield* Scope.close(scope, Exit.void);
          const gone = yield* post(endpoint.url, ping, endpoint.headers);
          assert.strictEqual(gone.status, 404);
        }),
      );

      it.effect("a rich result keeps its blocks, in process and over MCP", () =>
        Effect.gen(function* () {
          const blocks: ReadonlyArray<ContentBlock> = [
            { type: "text", text: "Before:" },
            { type: "image", data: pixel, mimeType: "image/png" },
            {
              type: "resource",
              resource: { uri: "file:///log.txt", mimeType: "text/plain", text: "ok" },
            },
          ];
          // In process, the outcome is the blocks, their text, and the structured answer.
          const called = yield* rich.call("shot", {});
          assert.deepStrictEqual(called.content, blocks);
          assert.deepStrictEqual(called.structured, { width: 1 });
          assert.isFalse(called.isError);
          assert.include(called.text, "Before:");
          // Over MCP, the same blocks reach the client, with the structured answer beside them.
          const host = yield* ToolHost.ToolHost;
          const client = yield* mcpClient(yield* host.mount(rich));
          const served = yield* client.callTool("shot", {});
          assert.deepStrictEqual(served.content, blocks);
          assert.deepStrictEqual(served.structured, { width: 1 });
          assert.strictEqual(served.text, called.text);
          // Text alone is text, from several blocks; an error made rich is still an error.
          assert.deepStrictEqual(yield* client.callTool("both", { fail: false }), {
            text: "one two",
            isError: false,
          });
          assert.deepStrictEqual(yield* client.callTool("both", { fail: true }), {
            text: "No page.",
            isError: true,
          });
          const inProcess = yield* rich.call("both", { fail: false });
          assert.deepStrictEqual(inProcess.content, [
            { type: "text", text: "one " },
            { type: "text", text: "two" },
          ]);
        }),
      );

      it.effect("an output that is no object is told as text alone, as MCP has it", () =>
        Effect.gen(function* () {
          const tools = ToolHost.toolSet(
            [
              Tool.make("names", {
                description: "Names",
                input: Schema.Struct({}),
                output: Schema.Array(Schema.String),
                run: () => Effect.succeed(["a", "b"]),
              }),
              Tool.make("count", {
                description: "Counts",
                input: Schema.Struct({}),
                output: Schema.Struct({ count: Schema.Int }).annotate({ identifier: "Count" }),
                run: () => Effect.succeed({ count: 2 }),
              }),
            ],
            <A, E>(effect: Effect.Effect<A, E, unknown>) => effect as Effect.Effect<A, E>,
          );
          const host = yield* ToolHost.ToolHost;
          const client = yield* mcpClient(yield* host.mount(tools));
          const [names, count] = yield* client.tools;
          assert.notProperty(names, "outputSchema");
          assert.strictEqual(count?.outputSchema?.["type"], "object");
          const answer = yield* client.callTool("names", {});
          assert.deepStrictEqual(JSON.parse(answer.text), ["a", "b"]);
          assert.notProperty(answer, "structured");
          assert.deepStrictEqual((yield* client.callTool("count", {})).structured, { count: 2 });
        }),
      );

      it.effect("a call over its tool's timeout is stopped, and the agent is told", () =>
        Effect.gen(function* () {
          let stopped = false;
          const tools = ToolHost.toolSet(
            [
              Tool.make("stuck", {
                description: "Never ends",
                input: Schema.Struct({}),
                timeout: "50 millis",
                run: () =>
                  Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        stopped = true;
                      }),
                    ),
                  ),
              }),
            ],
            <A, E>(effect: Effect.Effect<A, E, unknown>) => effect as Effect.Effect<A, E>,
          );
          const host = yield* ToolHost.ToolHost;
          const client = yield* mcpClient(yield* host.mount(tools));
          assert.deepStrictEqual(yield* client.callTool("stuck", {}), {
            text: "stuck was stopped: it took longer than its timeout (0.05 seconds).",
            isError: true,
          });
          assert.isTrue(stopped);
        }),
      );

      it.effect("reads quoted keys once, and leaves those that would become one", () =>
        Effect.gen(function* () {
          const seen: Array<unknown> = [];
          const { call } = ToolHost.unquoted({
            list: [],
            call: (_name, input) => {
              seen.push(input);
              return Effect.succeed({ text: "", isError: false });
            },
          });
          yield* call("any", {
            model: { options: { '"effort"': '"high"', plain: 1 } },
            list: [{ '"a\\"b"': 1 }],
            twice: { '"\\"x\\""': 1 },
            both: { a: 1, '"a"': 2 },
            odd: { '"': 1, '"no': 2, '"a"b"': 3 },
          });
          assert.deepStrictEqual(seen, [
            {
              model: { options: { effort: '"high"', plain: 1 } },
              list: [{ 'a"b': 1 }],
              twice: { '"x"': 1 },
              both: { a: 1, '"a"': 2 },
              odd: { '"': 1, '"no': 2, '"a"b"': 3 },
            },
          ]);
        }),
      );

      it.effect("the stdio bridge carries MCP to the HTTP endpoint, its calls side by side", () =>
        Effect.gen(function* () {
          const host = yield* ToolHost.ToolHost;
          const endpoint = yield* host.mount(adder);
          const answers = yield* Effect.promise(async () => {
            const bridge = spawn(
              process.execPath,
              [fileURLToPath(new URL("../../provider-acp/src/mcp-bridge.js", import.meta.url))],
              {
                stdio: ["pipe", "pipe", "inherit"],
                env: {
                  ...process.env,
                  NEST_MCP_URL: endpoint.url,
                  NEST_MCP_HEADERS: JSON.stringify(endpoint.headers),
                },
              },
            );
            // Read on LF only: readline would split the answer at its U+2028 too.
            const lines = (async function* () {
              let buffer = "";
              for await (const chunk of bridge.stdout.setEncoding("utf8")) {
                buffer += chunk;
                let newline = buffer.indexOf("\n");
                while (newline !== -1) {
                  yield buffer.slice(0, newline);
                  buffer = buffer.slice(newline + 1);
                  newline = buffer.indexOf("\n");
                }
              }
            })();
            const send = (message: unknown) => bridge.stdin.write(`${JSON.stringify(message)}\n`);
            send({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2025-06-18" },
            });
            const first = rpcAnswer((await lines.next()).value);
            send({ jsonrpc: "2.0", method: "notifications/initialized" });
            send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "slow" } });
            send({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "add", arguments: { a: 1, b: 1 } },
            });
            const second = rpcAnswer((await lines.next()).value);
            // U+2028 is valid inside a JSON string; the bridge must not split the line on it.
            send({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "echo", arguments: { text: "a\u2028b" } },
            });
            const third = rpcAnswer((await lines.next()).value);
            const last = rpcAnswer((await lines.next()).value);
            bridge.kill();
            return [first, second, third, last] as const;
          });
          assert.strictEqual(answers[0].result.protocolVersion, "2025-06-18");
          assert.deepStrictEqual(answers[1].result.content, [{ type: "text", text: "2" }]);
          assert.deepStrictEqual(answers[2].result.content, [{ type: "text", text: "a\u2028b" }]);
          // Asked first, and answered last: it held up neither.
          assert.deepStrictEqual(answers[3].result.content, [{ type: "text", text: "done" }]);
        }).pipe(Effect.scoped),
      );
    },
  );
});
