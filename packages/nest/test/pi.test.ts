import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { build } from "@nest/core/Harness";
import type { HarnessError, SteerAnswer } from "@nest/core/Harness";
import { pi } from "@nest/provider-pi/Pi";
import * as ToolHost from "@nest/core/ToolHost";
import { access, FAKE_PI, mcpTools, reply, sessionOptions, shapeOf, turnOf } from "./helpers.ts";

const directory = mkdtempSync(join(tmpdir(), "nest-pi-"));

const fake = () =>
  build(pi({ command: process.execPath, args: [FAKE_PI], env: { FAKE_PI_DIR: directory } }));

const json = (text: string) => JSON.parse(text) as Record<string, any>;

const kindOf = <A, R>(effect: Effect.Effect<A, HarnessError, R>) =>
  effect.pipe(
    Effect.as("none"),
    Effect.catch((error) => Effect.succeed(error.kind)),
  );

describe("pi harness", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, ToolHost.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("runs a turn with the instructions, the model and read-only tools", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(
            sessionOptions({ model: "anthropic/claude-haiku" }),
          );
          const { reply: said, events } = yield* turnOf(session, "hello");
          const answer = json(said.text);
          assert.strictEqual(session.model, "anthropic/claude-haiku");
          assert.strictEqual(answer["systemPrompt"], "Be brief.");
          assert.strictEqual(answer["model"], "anthropic/claude-haiku");
          assert.strictEqual(answer["tools"], "read,grep,find,ls");
          // Below full: nothing a checkout brings, and no MCP server but Nest's.
          assert.deepStrictEqual(answer["off"], ["extensions", "context-files", "approve", "mcp"]);
          assert.isFalse(answer["extension"]);
          assert.deepStrictEqual(answer["prompts"], ["hello"]);
          assert.deepStrictEqual(shapeOf(events).slice(0, 6), [
            "turn.started",
            "message.started",
            "message.delta thinking...",
            "message.completed thinking...",
            "tool.started t0 read read",
            "tool.completed t0 read read",
          ]);
        }).pipe(Effect.scoped),
      );

      it.effect("discovers Pi's models as provider/id, with their thinking levels", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const found = yield* harness.discover!;
          assert.deepStrictEqual(found, {
            installed: true,
            version: "1.8.0",
            auth: "signed_in",
            models: [
              {
                id: "anthropic/claude-haiku",
                label: "Claude Haiku",
                options: [
                  {
                    id: "effort",
                    label: "Thinking",
                    values: [
                      { id: "off", label: "Off" },
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra high" },
                    ],
                  },
                ],
              },
              { id: "openrouter/z-ai/glm-5", label: "z-ai/glm-5", options: [] },
            ],
            source: "listing",
          });
          const missing = yield* build(pi({ command: "nest-no-such-pi" }));
          assert.strictEqual((yield* missing.discover!).unavailable?.reason, "not_installed");
        }).pipe(Effect.scoped),
      );

      it.effect("maps each access onto Pi's tool list", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const at = (level: "none" | "read" | "workspace" | "full") =>
            Effect.gen(function* () {
              const session = yield* harness.open(sessionOptions({ access: access(level) }));
              const answer = json((yield* reply(session, "hello")).text);
              const tools: unknown = answer["tools"];
              const off: unknown = answer["off"];
              return [tools, off];
            });
          assert.deepStrictEqual(yield* at("none"), [
            null,
            ["tools", "extensions", "context-files", "approve", "mcp"],
          ]);
          assert.deepStrictEqual(yield* at("workspace"), [
            "read,grep,find,ls,edit,write",
            ["extensions", "context-files", "approve", "mcp"],
          ]);
          assert.deepStrictEqual(yield* at("full"), [null, []]);
          assert.deepInclude(harness.access?.(access("read")), { held: true, by: "tools" });
          assert.isFalse(harness.access?.(access("workspace")).held);
          assert.isFalse(harness.access?.(access("full", "ask")).held);
        }).pipe(Effect.scoped),
      );

      it.effect("passes the effort as a thinking level, and the skills as Pi's own", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          assert.isTrue(harness.capabilities.nativeSkills);
          const skill = { name: "unslop", description: "Plain words.", path: "/skills/unslop" };
          const session = yield* harness.open(sessionOptions({ effort: "high", skills: [skill] }));
          const { reply: said, events } = yield* turnOf(session, "hello");
          assert.strictEqual(json(said.text)["thinking"], "high");
          assert.deepStrictEqual(json(said.text)["skills"], ["/skills/unslop"]);
          assert.deepInclude(events, { type: "session.updated", effort: "high" });

          const odd = yield* harness.open(sessionOptions({ effort: "huge" }));
          const turn = yield* turnOf(odd, "hello");
          assert.strictEqual(json(turn.reply.text)["thinking"], null);
          const notice = turn.events.find((event) => event.type === "session.updated");
          assert.match(
            notice?.type === "session.updated" ? (notice.notice ?? "") : "",
            /Pi has no thinking level huge \(it has off, minimal, low, medium, high, xhigh, max\)/,
          );
        }).pipe(Effect.scoped),
      );

      it.effect("a turn's events: reasoning, message, usage, tool call, and the reply", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const { reply: said, events } = yield* turnOf(session, "events");
          assert.strictEqual(said.text, "Done.");
          assert.deepStrictEqual(shapeOf(events), [
            "turn.started",
            "reasoning.started",
            "reasoning.delta pondering",
            "message.started",
            "message.delta Let me ",
            "message.delta look.",
            "reasoning.completed pondering",
            "message.completed Let me look.",
            "usage",
            "tool.started t2 read read",
            "tool.completed t2 read read",
            "message.started",
            "message.delta Done.",
            "message.completed Done.",
            "usage",
            "turn.completed Done.",
          ]);
          // Pi says each message's usage: the turn's is their sum so far.
          assert.deepStrictEqual(events[14], {
            type: "usage",
            inputTokens: 13,
            outputTokens: 6,
            cachedReadTokens: 2,
            cachedWriteTokens: 0,
            totalTokens: 21,
            cost: { amount: 0.003, currency: "USD" },
          });
          assert.deepStrictEqual(events[8], {
            type: "usage",
            inputTokens: 10,
            outputTokens: 5,
            cachedReadTokens: 2,
            cachedWriteTokens: 0,
            totalTokens: 17,
            cost: { amount: 0.002, currency: "USD" },
          });
          assert.deepInclude(events[9], { tool: "read", input: { path: "README.md" } });
          assert.deepInclude(events[10], {
            status: "completed",
            output: { content: [{ type: "text", text: "# Nest" }] },
          });
        }).pipe(Effect.scoped),
      );

      it.effect("full access leaves Pi its own tools; its dialogs are asked through permit", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const writer = yield* harness.open(sessionOptions({ access: access("full") }));
          assert.strictEqual(json((yield* reply(writer, "hello")).text)["tools"], null);
          const confirmed = yield* turnOf(writer, "confirm");
          assert.strictEqual(confirmed.reply.text, "confirmed: true");
          assert.deepInclude(
            confirmed.events.find((event) => event.type === "permission.requested")?.request,
            { kind: "other", title: "Run rm?", input: { message: "rm -rf build" } },
          );
          const reader = yield* harness.open(
            sessionOptions({ permit: () => Effect.succeed({ outcome: "reject" }) }),
          );
          assert.strictEqual((yield* reply(reader, "confirm")).text, "confirmed: false");
        }).pipe(Effect.scoped),
      );

      it.effect("a later process goes on in the session file", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const id = yield* Effect.scoped(
            Effect.gen(function* () {
              const first = yield* harness.open(sessionOptions());
              yield* reply(first, "one");
              assert.isFalse(first.resumed);
              return first.id;
            }),
          );
          const again = yield* harness.open(sessionOptions({ resume: id }));
          assert.isTrue(again.resumed);
          assert.strictEqual(again.id, id);
          assert.deepStrictEqual(json((yield* reply(again, "two")).text)["prompts"], [
            "one",
            "two",
          ]);
          // A session file that is not there is a new session.
          const gone = yield* harness.open(
            sessionOptions({ resume: join(directory, "nope.jsonl") }),
          );
          assert.isFalse(gone.resumed);
        }).pipe(Effect.scoped),
      );

      it.effect("calls Nest's tools through the extension's MCP server", () =>
        Effect.gen(function* () {
          const tools = yield* mcpTools({
            list: [{ name: "add", description: "Adds", inputSchema: { type: "object" } }],
            call: (_name, input) => {
              const { a, b } = input as { a: number; b: number };
              return Effect.succeed({ text: String(a + b), isError: false });
            },
          });
          const session = yield* (yield* fake()).open(sessionOptions(tools));
          const { reply: said, events } = yield* turnOf(session, 'tool:add:{"a":2,"b":3}');
          assert.strictEqual(said.text, "tool said: 5");
          assert.isTrue(
            events.some((e) => e.type === "tool.started" && e.title === "mcp__nest__add"),
          );
          // `--tools` is an allowlist: read-only access still names Nest's tools.
          assert.strictEqual(
            json((yield* reply(session, "hello")).text)["tools"],
            "read,grep,find,ls,mcp__nest__*",
          );
        }).pipe(Effect.scoped),
      );

      it.effect("says what it does, and steers the turn in progress", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          assert.deepStrictEqual(harness.capabilities, {
            structuredOutput: false,
            nativeSkills: true,
            inProcessTools: false,
            resume: true,
            steer: true,
            attachments: false,
          });
          const session = yield* harness.open(sessionOptions());
          // Pi takes images as bytes, not references: attachments are Nest's to put in the text.
          assert.deepStrictEqual(session.capabilities, {
            resume: true,
            steer: true,
            attachments: false,
          });
          const steer = session.steer!;
          // No turn in progress: nothing is sent.
          assert.strictEqual(yield* steer({ text: "early", attachments: [] }), "declined");
          const turn = yield* reply(session, "await-steer").pipe(Effect.forkChild);
          let outcome: SteerAnswer = "declined";
          while (outcome === "declined") {
            yield* Effect.sleep("20 millis");
            outcome = yield* steer({ text: "use the other file", attachments: [] });
          }
          assert.strictEqual((yield* Fiber.join(turn)).text, "steered: use the other file");
          // The turn has settled: declined again.
          assert.strictEqual(yield* steer({ text: "late", attachments: [] }), "declined");
        }).pipe(Effect.scoped),
      );

      it.effect("tells a steer Pi refused from one it never answered", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const steer = (text: string) => session.steer!({ text, attachments: [] });
          const turn = yield* Effect.exit(reply(session, "await-steer")).pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          assert.strictEqual(yield* steer("refuse"), "declined");
          assert.strictEqual(yield* steer("crash"), "uncertain");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(turn)));
          assert.strictEqual(yield* steer("late"), "declined");
        }).pipe(Effect.scoped),
      );

      it.effect("a cancelled turn takes its unread steer with it", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const turn = yield* reply(session, "wait").pipe(Effect.forkChild);
          // `wait` does not read steers: Pi keeps this one queued.
          let outcome: SteerAnswer = "declined";
          while (outcome === "declined") {
            yield* Effect.sleep("20 millis");
            outcome = yield* session.steer!({ text: "unread", attachments: [] });
          }
          yield* Fiber.interrupt(turn);
          // Pi's abort would go on with it; Nest cleared it first, so the session never had it.
          const answer = json((yield* reply(session, "hello")).text);
          assert.deepStrictEqual(answer["prompts"], ["wait", "hello"]);
        }).pipe(Effect.scoped),
      );

      it.effect("reads usage limits, provider failures, cancellation and a bad model", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const session = yield* harness.open(sessionOptions());
          assert.strictEqual(yield* kindOf(reply(session, "fail:rate_limit")), "usage_limit");
          assert.strictEqual(yield* kindOf(reply(session, "fail:retry")), "provider");
          // A failed turn does not spoil the next.
          assert.isString(json((yield* reply(session, "hello")).text)["model"]);

          const waiting = yield* Effect.forkChild(kindOf(reply(session, "wait")));
          yield* Effect.sleep("50 millis");
          yield* session.cancel;
          assert.strictEqual(yield* Fiber.join(waiting), "cancelled");

          const error = yield* Effect.flip(harness.open(sessionOptions({ model: "bogus/x" })));
          assert.strictEqual(error.kind, "provider");
          assert.strictEqual(error.reason, "exited");
          // Pi's stderr says why; it is the cause, and not in the message.
          assert.match((error.cause as Error).message, /Model "bogus\/x" not found/);
          assert.notMatch(error.message, /bogus/);
        }).pipe(Effect.scoped),
      );

      it.effect("a closed session stops Pi with SIGTERM, not by ending its input", () =>
        Effect.gen(function* () {
          const log = join(directory, `exit-${randomUUID()}.log`);
          const harness = yield* build(
            pi({
              command: process.execPath,
              args: [FAKE_PI],
              env: { FAKE_PI_DIR: directory, FAKE_PI_EXIT_LOG: log },
            }),
          );
          const scope = yield* Scope.make();
          yield* harness.open(sessionOptions()).pipe(Scope.provide(scope));
          yield* Scope.close(scope, Exit.void);
          assert.strictEqual(readFileSync(log, "utf8"), "sigterm\n");
        }).pipe(Effect.scoped),
      );

      it.effect("a command that does not exist is a provider error", () =>
        Effect.gen(function* () {
          const harness = yield* build(pi({ command: "nest-no-such-pi" }));
          assert.strictEqual(yield* kindOf(harness.open(sessionOptions())), "provider");
        }).pipe(Effect.scoped),
      );
    },
  );
});
