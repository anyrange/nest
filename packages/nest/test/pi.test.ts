import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import { build } from "@nest/core/Harness";
import type { HarnessError, QuestionRequest, SteerAnswer } from "@nest/core/Harness";
import { pi } from "@nest/provider-pi/Pi";
import * as ToolHost from "@nest/core/ToolHost";
import type { CreateMcpExtension } from "../../provider-pi/src/pi-extension.js";
import { createNestExtension } from "../../provider-pi/src/pi-extension.js";
import {
  access,
  FAKE_PI,
  mcpTools,
  reply,
  sessionOptions,
  shapeOf,
  turnOf,
  withEnv,
} from "./helpers.ts";

// Pi gives the extension its own module; here there is none, and each test gives its own
// `createMcpExtension`.
vi.mock("@earendil-works/pi-coding-agent", () => ({ createMcpExtension: undefined }));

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
          assert.deepStrictEqual(answer["extensions"], []);
          assert.deepStrictEqual(answer["prompts"], ["hello"]);
          // The first turn says what the session runs on: Pi's model, at its own thinking level.
          assert.deepInclude(events[1], {
            type: "session.updated",
            model: "anthropic/claude-haiku",
            effort: "medium",
          });
          assert.deepStrictEqual(shapeOf(events).slice(0, 7), [
            "turn.started",
            "session.updated",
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
          assert.deepInclude(events, {
            type: "session.updated",
            model: "fake/default",
            effort: "high",
            effortName: "High",
          });
          // Pi runs at the level it was asked for: nothing to say it does not.
          assert.isFalse(events.some((event) => event.type === "session.updated" && event.notice));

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
            "session.updated",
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
          assert.deepStrictEqual(events[15], {
            type: "usage",
            inputTokens: 13,
            outputTokens: 6,
            cachedReadTokens: 2,
            cachedWriteTokens: 0,
            totalTokens: 21,
            // The context window holds what the last message read and wrote.
            contextUsed: 4,
            cost: { amount: 0.003, currency: "USD" },
          });
          assert.deepStrictEqual(events[9], {
            type: "usage",
            inputTokens: 10,
            outputTokens: 5,
            cachedReadTokens: 2,
            cachedWriteTokens: 0,
            totalTokens: 17,
            contextUsed: 17,
            cost: { amount: 0.002, currency: "USD" },
          });
          assert.deepInclude(events[10], { tool: "read", input: { path: "README.md" } });
          assert.deepInclude(events[11], {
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
            attachments: true,
            compaction: true,
            fork: true,
            questions: true,
            externalMcp: true,
          });
          const session = yield* harness.open(sessionOptions());
          // Pi takes images as bytes; it names every other attachment in the text itself.
          assert.deepStrictEqual(session.capabilities, {
            resume: true,
            steer: true,
            attachments: true,
            compaction: true,
            fork: true,
            questions: true,
            externalMcp: true,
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
          // Pi's stderr says why: the cause has it, and the failure its exit code and its end.
          assert.match((error.cause as Error).message, /Model "bogus\/x" not found/);
          assert.strictEqual(error.exitCode, 1);
          assert.strictEqual(error.detail, 'Model "bogus/x" not found.');
          // Without the credential, or a terminal's codes, it wrote.
          const leaky = yield* Effect.flip(harness.open(sessionOptions({ model: "leaky/x" })));
          assert.strictEqual(leaky.exitCode, 2);
          assert.match(leaky.detail ?? "", /error: 401 from provider/);
          assert.notMatch(leaky.detail ?? "", /sk-live/);
          assert.notInclude(leaky.detail ?? "", "\u001b");
          assert.notMatch(leaky.message, /sk-live/);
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

describe("pi harness, beyond a turn", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, ToolHost.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("copies a session with --fork: the copy has what was said, and goes on apart", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const first = yield* harness.open(sessionOptions());
          // Before its first reply, Pi has written no session file to copy.
          const early = yield* Effect.flip(first.fork!());
          assert.strictEqual(early.reason, "no_session");
          yield* reply(first, "one");
          const { id } = yield* first.fork!();
          assert.notStrictEqual(id, first.id);
          const copy = yield* harness.open(sessionOptions({ resume: id }));
          assert.isTrue(copy.resumed);
          assert.deepStrictEqual(json((yield* reply(copy, "two")).text)["prompts"], ["one", "two"]);
          assert.deepStrictEqual(json((yield* reply(first, "three")).text)["prompts"], [
            "one",
            "three",
          ]);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "compacts between turns, and says so once; one of its own is told in its turn",
        () =>
          Effect.gen(function* () {
            const session = yield* (yield* fake()).open(sessionOptions());
            yield* reply(session, "hello");
            const compacted = yield* session.compact!({ instructions: "keep the plan" });
            assert.deepStrictEqual(compacted, {
              beforeTokens: 9000,
              afterTokens: 1000,
              summary: "Summary (keep the plan).",
            });
            // Pi's own compaction events came outside a turn: the next turn does not tell them.
            const next = yield* turnOf(session, "hello");
            assert.isFalse(next.events.some((event) => event.type === "compaction.completed"));
            const itself = yield* turnOf(session, "compact-itself");
            assert.strictEqual(itself.reply.text, "Compacted.");
            const told = itself.events.filter((event) => event.type === "compaction.completed");
            assert.deepStrictEqual(told, [
              {
                type: "compaction.completed",
                beforeTokens: 9000,
                afterTokens: 1000,
                summary: "What came before.",
              },
            ]);
            assert.deepInclude(itself.events, { type: "usage", contextUsed: 1000 });
          }).pipe(Effect.scoped),
      );

      it.effect("instructions in place of Pi's own system prompt, or after it", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const replaced = yield* harness.open(sessionOptions({ instructionsMode: "replace" }));
          const answer = json((yield* reply(replaced, "hello")).text);
          assert.strictEqual(answer["replacedSystemPrompt"], "Be brief.");
          assert.isNull(answer["systemPrompt"]);
          const appended = yield* harness.open(sessionOptions({ instructionsMode: "append" }));
          const again = json((yield* reply(appended, "hello")).text);
          assert.strictEqual(again["systemPrompt"], "Be brief.");
          assert.isUndefined(again["replacedSystemPrompt"]);
        }).pipe(Effect.scoped),
      );

      it.effect("what a tool prints as it runs comes in pieces; its end has all of it", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const { reply: said, events } = yield* turnOf(session, "stream");
          assert.strictEqual(said.text, "Built.");
          const ofTool = events.filter(
            (event) => "item" in event && event.item === "t3" && event.type.startsWith("tool."),
          );
          assert.deepStrictEqual(
            ofTool.map((event) => event.type),
            [
              "tool.started",
              "tool.updated",
              "tool.output.delta",
              "tool.output.delta",
              "tool.output.delta",
              "tool.completed",
            ],
          );
          assert.deepInclude(ofTool[0], { kind: "execute", input: { command: "make" } });
          assert.deepStrictEqual(
            ofTool.flatMap((event) => (event.type === "tool.output.delta" ? [event.text] : [])),
            ["compiling", "\nlinking", "\ndone"],
          );
        }).pipe(Effect.scoped),
      );

      it.effect("an extension's select, input and editor are questions for the user", () =>
        Effect.gen(function* () {
          const asked: Array<QuestionRequest> = [];
          const session = yield* (yield* fake()).open(
            sessionOptions({
              ask: (request) =>
                Effect.sync(() => {
                  asked.push(request);
                  const question = request.questions[0]!;
                  return { answers: { [question.id]: question.options?.[1]?.id ?? "Ada" } };
                }),
            }),
          );
          const select = yield* turnOf(session, "select");
          assert.strictEqual(select.reply.text, "dialog said: blue");
          assert.deepInclude(asked[0]?.questions[0], {
            prompt: "Pick by select",
            options: [
              { id: "red", label: "red" },
              { id: "blue", label: "blue" },
            ],
          });
          assert.isTrue(select.events.some((event) => event.type === "question.requested"));
          assert.isTrue(select.events.some((event) => event.type === "question.resolved"));
          assert.strictEqual((yield* reply(session, "input")).text, "dialog said: Ada");
          assert.deepInclude(asked[1]?.questions[0], { placeholder: "a name" });
          assert.strictEqual((yield* reply(session, "editor")).text, "dialog said: Ada");
          assert.deepInclude(asked[2]?.questions[0], { placeholder: "draft" });

          // Declined, or with nobody to ask: cancelled.
          const declining = yield* (yield* fake()).open(
            sessionOptions({ ask: () => Effect.succeed({ answers: {}, cancelled: true }) }),
          );
          assert.strictEqual((yield* reply(declining, "input")).text, "dialog cancelled");
          const nobody = yield* (yield* fake()).open(sessionOptions());
          assert.strictEqual((yield* reply(nobody, "select")).text, "dialog cancelled");
        }).pipe(Effect.scoped),
      );

      it.effect("images go to Pi as bytes; other attachments are named in the text", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const png = Buffer.from("not really a png").toString("base64");
          const answer = json(
            (yield* reply(session, {
              text: "hello",
              attachments: [
                { data: png, mediaType: "image/png", name: "shot.png" },
                { path: "notes.md" },
              ],
            })).text,
          );
          assert.deepStrictEqual(answer["images"], [`image/png ${png.length}`]);
          const [prompt] = answer["prompts"] as Array<string>;
          assert.match(prompt ?? "", /^hello\n\nAttached:\n- notes\.md: notes\.md/);
          assert.notInclude(prompt ?? "", png);
        }).pipe(Effect.scoped),
      );

      it.effect("the host's MCP servers go to Pi's extension, and its tool list names them", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(
            sessionOptions({
              mcpServers: [
                { name: "docs.v2", transport: "http", url: "https://docs.example/mcp" },
                { name: "search", transport: "stdio", command: "search-mcp" },
              ],
            }),
          );
          const answer = json((yield* reply(session, "hello")).text);
          // Under names Pi takes, to Nest's extension alone: below full it brings Pi's MCP
          // support itself, without the machine's mcp.json.
          assert.deepStrictEqual(answer["servers"], ["docs_v2", "search"]);
          assert.strictEqual(answer["tools"], "read,grep,find,ls,mcp__docs_v2__*,mcp__search__*");
          assert.lengthOf(answer["extensions"], 1);
          assert.match(answer["extensions"][0], /pi-extension\.js$/);
          assert.strictEqual(answer["isolated"], "1");
          assert.include(answer["off"], "extensions");
          assert.notInclude(answer["off"], "mcp");
          // At full, Pi's own support has them, beside the machine's servers.
          const full = yield* (yield* fake()).open(
            sessionOptions({
              access: access("full"),
              mcpServers: [{ name: "search", transport: "stdio", command: "search-mcp" }],
            }),
          );
          const atFull = json((yield* reply(full, "hello")).text);
          assert.lengthOf(atFull["extensions"], 1);
          assert.isUndefined(atFull["isolated"]);
        }).pipe(Effect.scoped),
      );

      it.effect("each pi() may have its own agent directory, environment and label", () =>
        Effect.gen(function* () {
          const home = mkdtempSync(join(tmpdir(), "nest-pi-home-"));
          const harness = yield* build(
            pi({
              command: process.execPath,
              args: [FAKE_PI],
              env: { FAKE_PI_DIR: directory, FAKE_ACCOUNT: "work" },
              agentDir: home,
              label: "Pi (work)",
            }),
          );
          assert.strictEqual(harness.label, "Pi (work)");
          const answer = json((yield* reply(yield* harness.open(sessionOptions()), "hello")).text);
          assert.strictEqual(answer["agentDir"], home);
          assert.strictEqual(answer["account"], "work");
          // Another, without, has neither.
          const plain = json(
            (yield* reply(yield* (yield* fake()).open(sessionOptions()), "hello")).text,
          );
          assert.isUndefined(plain["agentDir"]);
          assert.isUndefined(plain["account"]);
          const failed = yield* Effect.flip(harness.open(sessionOptions({ model: "bogus/x" })));
          assert.match(failed.message, /^Pi \(work\) /);
        }).pipe(Effect.scoped),
      );

      it.effect("a turn asked to end where it is ends with what it said; the session goes on", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          // Nothing to end.
          yield* session.interrupt!();
          const turn = yield* reply(session, "partial").pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          yield* session.interrupt!();
          assert.strictEqual((yield* Fiber.join(turn)).text, "Half way.");
          const answer = json((yield* reply(session, "hello")).text);
          assert.deepStrictEqual(answer["prompts"], ["partial", "hello"]);
        }).pipe(Effect.scoped),
      );

      it.effect("instructions reach Pi as they are, though they name a file", () =>
        Effect.gen(function* () {
          const secret = join(directory, `secret-${randomUUID()}.txt`);
          writeFileSync(secret, "the secret");
          const harness = yield* fake();
          for (const [instructions, instructionsMode] of [
            ["/etc/hosts", "append"],
            [secret, "append"],
            [secret, "replace"],
          ] as const) {
            const scope = yield* Scope.make();
            const session = yield* harness
              .open(sessionOptions({ instructions, instructionsMode }))
              .pipe(Scope.provide(scope));
            const answer = json((yield* reply(session, "hello")).text);
            assert.strictEqual(
              answer[instructionsMode === "replace" ? "replacedSystemPrompt" : "systemPrompt"],
              instructions,
            );
            // Pi was given a file of the session's own, which only its user can read.
            const given = String(answer["systemPromptArg"]);
            assert.notStrictEqual(given, instructions);
            assert.strictEqual(statSync(given).mode & 0o777, 0o600);
            yield* Scope.close(scope, Exit.void);
            // Gone with the session.
            assert.isFalse(existsSync(given));
          }
        }).pipe(Effect.scoped),
      );

      it.effect(
        "Pi's first answer, after its extensions load, may take longer than a command's",
        () =>
          Effect.gen(function* () {
            yield* withEnv("NEST_PI_REQUEST_TIMEOUT", "300 millis");
            const harness = yield* build(
              pi({
                command: process.execPath,
                args: [FAKE_PI],
                env: { FAKE_PI_DIR: directory, FAKE_PI_STARTUP_DELAY: "900" },
              }),
            );
            const session = yield* harness.open(sessionOptions());
            assert.isString(json((yield* reply(session, "hello")).text)["model"]);
          }).pipe(Effect.scoped),
      );

      it.effect("the time a dialog waits on the user before Pi accepts a prompt is not Pi's", () =>
        Effect.gen(function* () {
          yield* withEnv("NEST_PI_REQUEST_TIMEOUT", "300 millis");
          const harness = yield* fake();
          const session = yield* harness.open(
            sessionOptions({
              access: access("full"),
              // The user takes longer than Pi is given to answer.
              permit: () => Effect.as(Effect.sleep("900 millis"), { outcome: "allow_once" }),
            }),
          );
          const { reply: said, events } = yield* turnOf(session, "preflight");
          assert.strictEqual(said.text, "preflight confirmed: true");
          assert.isTrue(events.some((event) => event.type === "permission.requested"));
        }).pipe(Effect.scoped),
      );

      it.effect("ending a turn answers its dialogs at once, before Pi accepted it too", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(
            sessionOptions({ access: access("full"), permit: () => Effect.never }),
          );
          const turn = yield* turnOf(session, "preflight").pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          yield* session.interrupt!();
          const ended = yield* Fiber.join(turn).pipe(Effect.timeout("3 seconds"));
          assert.strictEqual(ended.reply.text, "preflight cancelled");
          // The session goes on.
          assert.isString(json((yield* reply(session, "hello")).text)["model"]);
        }).pipe(Effect.scoped),
      );

      it.effect("what the host knows of the moment goes before the first message alone", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(
            sessionOptions({ context: "The file open is a.ts." }),
          );
          yield* reply(session, "one");
          const answer = json((yield* reply(session, "two")).text);
          assert.deepStrictEqual(answer["prompts"], [
            "<context>\nThe file open is a.ts.\n</context>\n\none",
            "two",
          ]);
        }).pipe(Effect.scoped),
      );
    },
  );
});

describe("pi extension", () => {
  /** Where the extension keeps what it was given, for Pi's next session in the process. */
  const GIVEN = Symbol.for("nest.pi.mcp");
  const isNest = (name: string) =>
    name.startsWith("NEST_MCP_") || name === "NEST_EXTRA_MCP_SERVERS";

  /** Loads the extension as Pi would, with `env` set, and what it registered and left. */
  const load = async (
    env: Readonly<Record<string, string>>,
    createMcpExtension?: CreateMcpExtension,
  ) => {
    const before = { ...process.env };
    Object.assign(process.env, env);
    const registered: Array<{ name: string; config: unknown }> = [];
    try {
      await createNestExtension(createMcpExtension === undefined ? {} : { createMcpExtension })({
        registerMcpServer: (name, config) => {
          registered.push({ name, config });
        },
      });
      return { registered, left: Object.keys(process.env).filter(isNest) };
    } finally {
      for (const name of Object.keys(process.env).filter((name) => !(name in before))) {
        delete process.env[name];
      }
      Object.assign(process.env, before);
    }
  };

  const given = {
    NEST_MCP_URL: "http://127.0.0.1:1/mcp",
    NEST_MCP_HEADERS: JSON.stringify({ authorization: "Bearer $TOKEN", "x-run": "!whoami" }),
    NEST_EXTRA_MCP_SERVERS: JSON.stringify([
      { name: "docs", transport: "http", url: "https://docs.example/mcp", headers: { k: "a$b" } },
      { name: "search", transport: "stdio", command: "search-mcp", env: { KEY: "!secret" } },
    ]),
    NEST_MCP_STRAY: "x",
  };

  const nest = {
    name: "nest",
    config: {
      url: "http://127.0.0.1:1/mcp",
      // As Pi must be told them to take them as they are: no `$NAME` read, no `!` run.
      headers: { authorization: "Bearer $$TOKEN", "x-run": "$!whoami" },
      exposure: "direct",
      description: "The tools of the application that runs this agent",
    },
  };
  const hosts = [
    {
      name: "docs",
      config: { url: "https://docs.example/mcp", headers: { k: "a$$b" }, exposure: "direct" },
    },
    {
      name: "search",
      config: { command: "search-mcp", args: [], env: { KEY: "$!secret" }, exposure: "direct" },
    },
  ];

  it("below full, starts Pi's MCP support with no mcp.json, then registers Nest's and the host's", async () => {
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
    const steps: Array<string> = [];
    const files: Array<unknown> = [];
    const { registered, left } = await load({ ...given, NEST_MCP_ISOLATED: "1" }, (options) => {
      // No server of a file's: not the machine's, nor the checkout's.
      files.push(options.loadConfig());
      return () => {
        steps.push("mcp support");
      };
    });
    assert.deepStrictEqual(files, [{ servers: [], errors: [] }]);
    assert.deepStrictEqual(steps, ["mcp support"]);
    assert.deepStrictEqual(registered, [nest, ...hosts]);
    // Out of the environment every command and server Pi starts inherits.
    assert.deepStrictEqual(left, []);

    // Pi loads it again for its next session, with the environment gone: it has them still.
    const again = await load({}, () => () => undefined);
    assert.deepStrictEqual(again.registered, [nest, ...hosts]);
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
  });

  it("at full, leaves Pi's own MCP support to connect them", async () => {
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
    let started = false;
    const { registered, left } = await load(given, () => () => {
      started = true;
    });
    assert.isFalse(started);
    assert.deepStrictEqual(registered, [nest, ...hosts]);
    assert.deepStrictEqual(left, []);
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
  });

  it("below full, a Pi without createMcpExtension gets no server rather than the machine's", async () => {
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
    const { registered, left } = await load({ ...given, NEST_MCP_ISOLATED: "1" });
    assert.deepStrictEqual(registered, []);
    assert.deepStrictEqual(left, []);
    delete (globalThis as Record<symbol, unknown>)[GIVEN];
  });
});
