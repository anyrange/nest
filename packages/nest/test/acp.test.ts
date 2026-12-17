import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as Stream from "effect/Stream";

import { build, HarnessError } from "@nest/core/Harness";
import type { SessionEvent, SteerAnswer } from "@nest/core/Harness";
import { acp, claude, codex, harnessErrorOf, matchModel } from "@nest/provider-acp/Acp";
import * as Claude from "@nest/provider-acp/Claude";
import * as JsonLines from "@nest/core/JsonLines";
import { RpcError } from "@nest/provider-acp/JsonRpc";
import * as ToolHost from "@nest/core/ToolHost";
import {
  access,
  FAKE_ACP,
  mcpTools,
  reply,
  sessionOptions,
  shapeOf,
  turnOf,
  withEnv,
} from "./helpers.ts";

const fake = (caps: Record<string, boolean | string> = {}, mode?: string) =>
  build(
    acp({
      command: process.execPath,
      args: [FAKE_ACP],
      env: { FAKE_ACP_CAPS: JSON.stringify(caps) },
      label: "fake",
      ...(mode === undefined ? {} : { mode }),
    }),
  );

const fakeClaude = build(claude({ command: process.execPath, args: [FAKE_ACP], label: "fake" }));

const json = (text: string) => JSON.parse(text) as Record<string, any>;

const kindOf = <A, R>(effect: Effect.Effect<A, HarnessError, R>) =>
  effect.pipe(
    Effect.as("none"),
    Effect.catch((error) => Effect.succeed(error.kind)),
  );

describe("acp harness", () => {
  // Real processes, so the real clock.
  it.layer(Layer.mergeAll(NodeServices.layer, ToolHost.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("sends the instructions as a system prompt and picks the model", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const session = yield* harness.open(sessionOptions({ model: "opus" }));
          const { reply: said, events } = yield* turnOf(session, "hello");
          const answer = json(said.text);
          assert.strictEqual(session.model, "opus");
          assert.strictEqual(answer["systemPrompt"], "Be brief.");
          assert.strictEqual(answer["model"], "opus");
          assert.deepStrictEqual(answer["prompts"], ["hello"]);
          // The reply is the message after the last tool call.
          assert.deepStrictEqual(shapeOf(events).slice(0, 7), [
            "turn.started",
            "session.updated",
            "message.started",
            "message.delta thinking... ",
            "message.completed thinking... ",
            "tool.started call-0 other Read file",
            "tool.completed call-0 other Read file",
          ]);
        }).pipe(Effect.scoped),
      );

      it.effect("sets the effort a model has, and says so where it has none", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const high = yield* harness.open(sessionOptions({ model: "opus", effort: "high" }));
          const told = yield* turnOf(high, "hello");
          assert.strictEqual(json(told.reply.text)["effort"], "high");
          // What it runs on, as the agent shows it.
          assert.deepInclude(told.events, {
            type: "session.updated",
            model: "opus",
            modelName: "Opus",
            effort: "high",
            effortName: "High",
          });
          // Only the first turn says it.
          const again = yield* turnOf(high, "hello");
          assert.isFalse(again.events.some((event) => event.type === "session.updated"));

          const sonnet = yield* harness.open(sessionOptions({ model: "sonnet", effort: "high" }));
          const notice = (yield* turnOf(sonnet, "hello")).events.find(
            (event) => event.type === "session.updated",
          );
          assert.match(
            notice?.type === "session.updated" ? (notice.notice ?? "") : "",
            /fake has no effort setting for this model: effort high is not set\./,
          );
          const max = yield* harness.open(sessionOptions({ model: "opus", effort: "max" }));
          const unknown = (yield* turnOf(max, "hello")).events.find(
            (event) => event.type === "session.updated",
          );
          assert.match(
            unknown?.type === "session.updated" ? (unknown.notice ?? "") : "",
            /no effort max for this model \(it has default, low, medium, high\)/,
          );
        }).pipe(Effect.scoped),
      );

      it.effect("tells what the session runs on: its default, and when the agent changes it", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          // Nothing asked: the agent's default model and effort.
          const opus = yield* harness.open(sessionOptions({ model: "opus" }));
          const first = yield* turnOf(opus, "hello");
          assert.deepInclude(first.events, {
            type: "session.updated",
            model: "opus",
            modelName: "Opus",
            effort: "default",
            effortName: "Default",
          });
          // The agent switches models itself: the new one, which has no effort setting.
          const switched = yield* turnOf(opus, "switch:sonnet");
          assert.deepInclude(switched.events, {
            type: "session.updated",
            model: "sonnet",
            modelName: "Sonnet",
          });
          const next = yield* turnOf(opus, "hello");
          const started = next.events[0];
          assert.strictEqual(started?.type === "turn.started" && started.model, "sonnet");
          // The same setting again says nothing.
          const same = yield* turnOf(opus, "switch:sonnet");
          assert.isFalse(same.events.some((event) => event.type === "session.updated"));
        }).pipe(Effect.scoped),
      );

      it.effect("a turn's cost is its own, though the agent counts the session's", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const costs = [];
          for (let index = 0; index < 2; index++) {
            const { events } = yield* turnOf(session, "events");
            costs.push(
              events.flatMap((event) =>
                event.type === "usage" && event.cost ? [event.cost.amount] : [],
              ),
            );
          }
          assert.deepStrictEqual(
            costs.map((cost) => cost.map((amount) => amount.toFixed(2))),
            [["0.01"], ["0.01"]],
          );
        }).pipe(Effect.scoped),
      );

      it.effect("sets the session mode it is given, so permission requests reach Nest", () =>
        Effect.gen(function* () {
          const asked = yield* reply(
            yield* (yield* fake({}, "default")).open(sessionOptions()),
            "hi",
          );
          const left = yield* reply(yield* (yield* fake()).open(sessionOptions()), "hi");
          assert.strictEqual(json(asked.text)["mode"], "default");
          assert.strictEqual(json(left.text)["mode"], "auto");
        }).pipe(Effect.scoped),
      );

      it.effect("under strict, refuses to open in a mode it is not asked for", () =>
        Effect.gen(function* () {
          // The mode is missing.
          const missing = yield* Effect.flip(
            (yield* fake({ modes: "auto" }, "default")).open(sessionOptions()),
          );
          assert.strictEqual(missing.reason, "access_not_held");
          assert.match(missing.message, /mode "default".*has auto/);
          // The agent clamps it to another as it sets it.
          const clamped = yield* Effect.flip(
            (yield* fake({ clamp: "auto" }, "default")).open(sessionOptions()),
          );
          assert.strictEqual(clamped.reason, "access_not_held");
          assert.match(clamped.message, /mode "default".*is in auto/);
          assert.strictEqual(clamped.kind, "provider");
          // Under best, it opens, and the first turn says what it could not set.
          const best = yield* (yield* fake({ clamp: "auto" }, "default")).open(
            sessionOptions({ enforce: "best" }),
          );
          const { events } = yield* turnOf(best, "hi");
          const notice = events.find((event) => event.type === "session.updated" && event.notice);
          assert.match(
            notice?.type === "session.updated" ? (notice.notice ?? "") : "",
            /mode "default"/,
          );
        }).pipe(Effect.scoped),
      );

      it.effect(
        "opens a Claude session below full access with the level's tools and no settings",
        () =>
          Effect.gen(function* () {
            const harness = yield* build(
              claude({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
            );
            const skill = { name: "unslop", description: "Plain words.", path: "/skills/unslop" };
            const options = sessionOptions({ access: access("read"), skills: [skill] });
            const read = yield* harness.open(options);
            const readAnswer = json((yield* reply(read, "hi")).text);
            // The meta its table's sandbox gives (Claude Code's own sandbox, where it starts).
            const restricted = Claude.sessionMeta(Claude.sandboxAvailable())(options);
            assert.deepStrictEqual(readAnswer["meta"], restricted);
            assert.deepInclude(readAnswer["meta"]["claudeCode"]["options"], { settingSources: [] });
            assert.strictEqual(readAnswer["mode"], "default");
            // A resumed session too: the adapter starts its query again with these options.
            const resumed = yield* harness.open({ ...options, resume: read.id });
            assert.isTrue(resumed.resumed);
            assert.deepStrictEqual(json((yield* reply(resumed, "again")).text)["meta"], restricted);

            const full = yield* harness.open(sessionOptions({ access: access("full") }));
            assert.isNull(json((yield* reply(full, "hi")).text)["meta"]);
            // At full with no shell: no settings file (so no hook runs a command) and no MCP
            // server but Nest's (so none a checkout brings runs one).
            const noShell = yield* harness.open(
              sessionOptions({ access: { ...access("full"), shell: false } }),
            );
            assert.deepStrictEqual(json((yield* reply(noShell, "hi")).text)["meta"], {
              claudeCode: {
                options: {
                  settingSources: [],
                  strictMcpConfig: true,
                  disallowedTools: [...Claude.SHELL_TOOLS],
                },
              },
            });
            // Below full, no MCP server but Nest's either.
            assert.isTrue(readAnswer["meta"]["claudeCode"]["options"]["strictMcpConfig"]);
            assert.isTrue(harness.access?.(access("read")).held);
          }).pipe(Effect.scoped),
      );

      it.effect("opens a Codex session in the mode its access maps to, with no meta", () =>
        Effect.gen(function* () {
          const harness = yield* build(
            codex({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
          );
          const modeAt = (level: "none" | "read" | "workspace" | "full") =>
            Effect.gen(function* () {
              const session = yield* harness.open(sessionOptions({ access: access(level) }));
              const answer = json((yield* reply(session, "hi")).text);
              assert.isNull(answer["meta"]);
              return String(answer["mode"]);
            });
          assert.strictEqual(yield* modeAt("none"), "read-only");
          assert.strictEqual(yield* modeAt("read"), "read-only");
          assert.strictEqual(yield* modeAt("workspace"), "workspace-write");
          assert.strictEqual(yield* modeAt("full"), "agent-full-access");
          assert.isFalse(harness.access?.(access("none")).held);
        }).pipe(Effect.scoped),
      );

      it.effect("refuses a Codex session below full in a checkout with its own .codex", () =>
        Effect.gen(function* () {
          const harness = yield* build(
            codex({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
          );
          const checkout = mkdtempSync(join(tmpdir(), "nest-codex-"));
          mkdirSync(join(checkout, ".git"));
          mkdirSync(join(checkout, "src"));
          // Fine without one.
          yield* harness.open(sessionOptions({ cwd: join(checkout, "src") }));
          mkdirSync(join(checkout, ".codex"));
          writeFileSync(
            join(checkout, ".codex", "config.toml"),
            '[sandbox_workspace_write]\nwritable_roots = ["/"]\n',
          );
          const refused = yield* Effect.flip(
            harness.open(sessionOptions({ cwd: join(checkout, "src") })),
          );
          assert.strictEqual(refused.reason, "access_not_held");
          assert.include(refused.message, join(checkout, ".codex", "config.toml"));
          // Under best it opens, and says so; at full there is nothing to hold.
          const best = yield* harness.open(
            sessionOptions({ cwd: join(checkout, "src"), enforce: "best" }),
          );
          const { events } = yield* turnOf(best, "hi");
          assert.isTrue(
            events.some(
              (event) => event.type === "session.updated" && event.notice?.includes(".codex"),
            ),
          );
          yield* harness.open(
            sessionOptions({ cwd: join(checkout, "src"), access: access("full", "auto", true) }),
          );
          // A non-git directory under HOME does not pick up $HOME/.codex/config.toml.
          const fakeHome = mkdtempSync(join(tmpdir(), "nest-codex-home-"));
          const nonGit = join(fakeHome, "projects", "scratch");
          mkdirSync(join(fakeHome, ".codex"), { recursive: true });
          writeFileSync(join(fakeHome, ".codex", "config.toml"), "model = 'x'\n");
          mkdirSync(nonGit, { recursive: true });
          const priorHome = process.env["HOME"];
          process.env["HOME"] = fakeHome;
          try {
            yield* harness.open(sessionOptions({ cwd: nonGit }));
          } finally {
            if (priorHome === undefined) {
              delete process.env["HOME"];
            } else {
              process.env["HOME"] = priorHome;
            }
          }
        }).pipe(Effect.scoped),
      );

      it.effect("puts the instructions before the first prompt without systemPrompt support", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake({ systemPrompt: false })).open(sessionOptions());
          const first = json((yield* reply(session, "one")).text);
          const second = json((yield* reply(session, "two")).text);
          assert.strictEqual(first["systemPrompt"], null);
          assert.strictEqual(first["prompts"][0], "Be brief.\n\n---\n\none");
          assert.strictEqual(second["prompts"][1], "two");
        }).pipe(Effect.scoped),
      );

      it.effect("an unknown model fails as a provider error", () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            (yield* fake()).open(sessionOptions({ model: "gpt-9" })),
          );
          assert.strictEqual(error.kind, "provider");
          assert.strictEqual(error.reason, "unknown_model");
          assert.match(error.message, /has no model "gpt-9"/);
        }).pipe(Effect.scoped),
      );

      it.effect("gives the Claude adapter an id it does not list, and tells what it runs", () =>
        Effect.gen(function* () {
          const harness = yield* fakeClaude;
          const session = yield* harness.open(sessionOptions({ model: "claude-opus-5-5" }));
          assert.strictEqual(json((yield* reply(session, "one")).text)["model"], "opus");
          // One it cannot find is refused, not matched by some of its words.
          const error = yield* Effect.flip(
            harness.open(sessionOptions({ model: "claude-sonnet-4" })),
          );
          assert.strictEqual(error.reason, "unknown_model");
        }).pipe(Effect.scoped),
      );

      it.effect("resumes a session it still has", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const first = yield* harness.open(sessionOptions());
          yield* reply(first, "hello");
          const again = yield* harness.open(sessionOptions({ resume: first.id }));
          const answer = json((yield* reply(again, "again")).text);
          assert.isTrue(again.resumed);
          assert.strictEqual(again.id, first.id);
          assert.deepStrictEqual(answer["prompts"], ["hello", "again"]);
          const gone = yield* harness.open(sessionOptions({ resume: "nope" }));
          assert.isFalse(gone.resumed);
        }).pipe(Effect.scoped),
      );

      it.effect("calls Nest's tools over HTTP MCP and answers permission requests", () =>
        Effect.gen(function* () {
          const tools = yield* mcpTools({
            list: [{ name: "add", description: "Adds", inputSchema: { type: "object" } }],
            call: (_name, input) => {
              const { a, b } = input as { a: number; b: number };
              return Effect.succeed({ text: String(a + b), isError: false });
            },
          });
          const asked: Array<string> = [];
          const session = yield* (yield* fake()).open(
            sessionOptions({
              ...tools,
              permit: (request) => {
                asked.push(`${request.kind}:${request.title}`);
                return Effect.succeed(
                  request.title.startsWith("mcp__nest__")
                    ? { outcome: "allow_once" }
                    : { outcome: "reject", reason: "read access" },
                );
              },
            }),
          );
          assert.strictEqual(
            (yield* reply(session, 'tool:add:{"a":2,"b":3}')).text,
            "tool said: 5",
          );
          const refused = yield* turnOf(session, "edit");
          assert.strictEqual(refused.reply.text, "edit refused");
          assert.deepStrictEqual(asked, ["other:mcp__nest__add", "edit:Edit README.md"]);
          const requested = refused.events.find((event) => event.type === "permission.requested");
          const resolved = refused.events.find((event) => event.type === "permission.resolved");
          assert.deepInclude(requested?.request, {
            toolCall: "call-2",
            kind: "edit",
            title: "Edit README.md",
            input: { path: "README.md" },
            allowAlways: true,
          });
          assert.deepStrictEqual(resolved, {
            type: "permission.resolved",
            request: requested!.request.id,
            decision: { outcome: "reject", reason: "read access" },
          });
        }).pipe(Effect.scoped),
      );

      it.effect(
        "a subagent's work is its own: its prompt, tool calls, leave and answer, and its end",
        () =>
          Effect.gen(function* () {
            const harness = yield* fakeClaude;
            const session = yield* harness.open(sessionOptions({ subagents: { tools: [] } }));
            const { reply: said, events } = yield* turnOf(session, "subagent");
            const child = `${session.id}-sub`;
            // The reply is the session's own last message, never the subagent's.
            assert.strictEqual(said.text, "Verified.");
            const of = (agent: string | undefined) =>
              events.filter((event) => "agent" in event && event.agent === agent);
            assert.deepStrictEqual(
              of(child).map((event) => {
                switch (event.type) {
                  case "subagent.updated":
                    return `${event.type} ${event.state ?? ""}${event.prompt ?? ""}`;
                  case "tool.started":
                  case "tool.completed":
                  case "message.completed":
                    return `${event.type} ${"title" in event ? event.title : event.text}`;
                  default:
                    return event.type;
                }
              }),
              [
                "subagent.updated running",
                "subagent.updated Try to refute it.",
                "tool.started Read store.py",
                "tool.completed Read store.py",
                "message.started",
                "message.delta",
                "message.completed Kept.",
                "subagent.updated idle",
              ],
            );
            assert.deepInclude(
              events.find((event) => event.type === "subagent.updated"),
              {
                title: "Verify the finding",
                description: "general-purpose",
              },
            );
            assert.deepInclude(
              events.find(
                (event) => event.type === "subagent.updated" && event.prompt !== undefined,
              ),
              { launch: "call-agent" },
            );
            // Its permission request is asked in the session's turn.
            assert.isTrue(events.some((event) => event.type === "permission.resolved"));
          }).pipe(Effect.scoped),
      );

      it.effect("subagents at once: one ends, one fails, one is stopped with its turn", () =>
        Effect.gen(function* () {
          const harness = yield* fakeClaude;
          const session = yield* harness.open(sessionOptions({ subagents: { tools: [] } }));
          const { reply: said, events } = yield* turnOf(session, "subagents");
          assert.strictEqual(said.text, "Two of three.");
          const of = (name: string) =>
            events.flatMap((event): Array<unknown> => {
              if (!("agent" in event) || event.agent !== `${session.id}-${name}`) {
                return [];
              }
              if (event.type === "subagent.updated") {
                const { type: _type, agent: _agent, ...fields } = event;
                return [fields];
              }
              return event.type === "message.completed" ? [event.text] : [];
            });
          const start = (name: string) => [
            { title: `Check ${name}`, description: "general-purpose", state: "running" },
            { launch: `call-${name}`, prompt: `Do ${name}.` },
          ];
          // A wait for an answer is work, and running on is nothing new.
          assert.deepStrictEqual(of("good"), [
            ...start("good"),
            "It holds.",
            { state: "idle", stopReason: "end_turn" },
          ]);
          assert.deepStrictEqual(of("bad"), [
            ...start("bad"),
            "Hm",
            { state: "idle", stopReason: "error", error: "boom" },
          ]);
          assert.deepStrictEqual(of("left"), [...start("left"), "Still look"]);
          // The tokens are all the models', where the turn had subagents.
          assert.deepStrictEqual(
            events.findLast((event) => event.type === "usage"),
            {
              type: "usage",
              inputTokens: 110,
              outputTokens: 10,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              totalTokens: 120,
            },
          );
          const after = json((yield* reply(session, "hi")).text);
          assert.deepStrictEqual(after["cancels"], [`${session.id}-left`]);
        }).pipe(Effect.scoped),
      );

      it.effect("takes subagents as sessions only where the agent is given them", () =>
        Effect.gen(function* () {
          const harness = yield* fakeClaude;
          const answerOf = (overrides: Parameters<typeof sessionOptions>[0]) =>
            Effect.gen(function* () {
              const session = yield* harness.open(sessionOptions(overrides));
              return json((yield* reply(session, "hi")).text);
            });
          assert.isUndefined((yield* answerOf({}))["subagents"]);
          assert.isUndefined((yield* answerOf({ subagents: false }))["subagents"]);
          assert.isUndefined(
            (yield* answerOf({ access: access("none"), subagents: { tools: [] } }))["subagents"],
          );
          const given = yield* answerOf({ subagents: { tools: ["read_diff"] } });
          assert.isTrue(given["subagents"]);
          assert.include(given["meta"]["claudeCode"]["options"]["tools"], "Agent");
          // Without them, what one says is the session's own.
          const plain = yield* harness.open(sessionOptions());
          const { events } = yield* turnOf(plain, "subagent");
          assert.isFalse(events.some((event) => "agent" in event));
          assert.isTrue(events.some((event) => event.type === "tool.started"));
        }).pipe(Effect.scoped),
      );

      it.effect("a turn's events: reasoning, message, tool call, usage, and the reply", () =>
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
            "tool.started call-3 read Read README.md",
            "tool.completed call-3 read Read README.md",
            "usage",
            "session.updated",
            "message.started",
            "message.delta Done.",
            "usage",
            "message.completed Done.",
            "turn.completed Done.",
          ]);
          const turn = events[0]!;
          assert.strictEqual(turn.type === "turn.started" && turn.session, session.id);
          // Its default model, with no effort setting.
          assert.deepStrictEqual(events[1], {
            type: "session.updated",
            model: "default",
            modelName: "Default (recommended)",
          });
          // One turn's items have IDs of their own, under the turn's.
          const items = events.flatMap((event) =>
            event.type === "message.started" || event.type === "reasoning.started"
              ? [event.item]
              : [],
          );
          assert.strictEqual(new Set(items).size, 3);
          assert.isTrue(
            items.every((item) => turn.type === "turn.started" && item.startsWith(`${turn.turn}/`)),
          );
          assert.deepInclude(events[9], { input: { path: "README.md" } });
          assert.deepInclude(events[10], { status: "completed", output: "# Nest" });
          assert.deepStrictEqual(events[11], {
            type: "usage",
            contextUsed: 1200,
            contextSize: 200_000,
            cost: { amount: 0.01, currency: "USD" },
            limit: {
              status: "allowed",
              resetsAt: 1_700_000_000,
              window: "five_hour",
              utilization: 0.5,
            },
          });
          assert.deepStrictEqual(events[12], { type: "session.updated", mode: "auto" });
          assert.deepStrictEqual(events[15], {
            type: "usage",
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
          });
        }).pipe(Effect.scoped),
      );

      it.effect("allows always when asked to, and answers cancelled once the turn is gone", () =>
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          let decide: "always" | "never" = "always";
          const session = yield* (yield* fake()).open(
            sessionOptions({
              permit: () =>
                decide === "always" ? Effect.succeed({ outcome: "allow_always" }) : Effect.never,
            }),
          );
          assert.strictEqual((yield* reply(session, "edit")).text, "edited (always)");

          // A request nobody answers is released when the turn is interrupted.
          decide = "never";
          const events: Array<SessionEvent> = [];
          const waiting = yield* session.prompt({ text: "edit", attachments: [] }).pipe(
            Stream.runForEach((event) => {
              events.push(event);
              return event.type === "permission.requested"
                ? Deferred.succeed(asked, undefined)
                : Effect.void;
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(asked);
          yield* Fiber.interrupt(waiting);
          assert.deepStrictEqual(shapeOf(events), [
            "turn.started",
            "permission.requested edit Edit README.md",
          ]);
          // The agent got `cancelled`, and the session goes on.
          decide = "always";
          assert.strictEqual((yield* reply(session, "edit")).text, "edited (always)");
        }).pipe(Effect.scoped),
      );

      it.effect("an agent process does not inherit Nest's own credentials", () =>
        Effect.gen(function* () {
          yield* withEnv("NEST_MCP_TOKEN", "operator-secret");
          yield* withEnv("NEST_KEEP", "kept");
          const records: Array<unknown> = [];
          const done = yield* Deferred.make<void>();
          const lines = yield* JsonLines.spawn({
            label: "env",
            command: process.execPath,
            args: [
              "-e",
              "console.log(JSON.stringify({ token: process.env.NEST_MCP_TOKEN ?? null, kept: process.env.NEST_KEEP ?? null }))",
            ],
            env: {},
            onRecord: (record) =>
              Effect.andThen(
                Effect.sync(() => records.push(record)),
                Deferred.succeed(done, undefined),
              ),
          });
          yield* Deferred.await(done);
          yield* Effect.ignore(lines.closed);
          assert.deepStrictEqual(records, [{ token: null, kept: "kept" }]);
        }).pipe(Effect.scoped),
      );

      it.effect("passes the bridge as a stdio server when the agent has no HTTP MCP", () =>
        Effect.gen(function* () {
          const tools = yield* mcpTools({ list: [], call: () => Effect.die("unused") });
          const session = yield* (yield* fake({ http: false })).open(sessionOptions(tools));
          assert.deepStrictEqual(json((yield* reply(session, "hello")).text)["mcp"], ["stdio"]);
        }).pipe(Effect.scoped),
      );

      it.effect("says what it does: before a session, and from the agent's handshake", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          // A generic agent says whether it resumes and steers only in its handshake.
          assert.deepStrictEqual(harness.capabilities, {
            structuredOutput: false,
            nativeSkills: false,
            inProcessTools: false,
            attachments: true,
          });
          const session = yield* harness.open(sessionOptions());
          assert.deepStrictEqual(session.capabilities, {
            resume: true,
            steer: true,
            attachments: true,
          });
          assert.isDefined(session.steer);
          // An agent without the steering extension or `session/resume` says so.
          const plain = yield* (yield* fake({ steer: false, resume: false })).open(
            sessionOptions(),
          );
          assert.deepStrictEqual(plain.capabilities, {
            resume: false,
            steer: false,
            attachments: true,
          });
          assert.isUndefined(plain.steer);
        }).pipe(Effect.scoped),
      );

      it.effect("steers the turn in progress, and declines with none", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const steer = session.steer!;
          // No turn: the agent is asked to leave it to Nest, and it is declined.
          assert.strictEqual(yield* steer({ text: "early", attachments: [] }), "declined");
          const turn = yield* reply(session, "await-steer").pipe(Effect.forkChild);
          // The agent takes a steer once its prompt is running.
          let outcome: SteerAnswer = "declined";
          while (outcome === "declined") {
            yield* Effect.sleep("20 millis");
            outcome = yield* steer({
              text: "use the other file",
              attachments: [{ url: "https://example.com/spec.md" }],
            });
          }
          assert.strictEqual(
            (yield* Fiber.join(turn)).text,
            "steered: use the other file (spec.md https://example.com/spec.md)",
          );
        }).pipe(Effect.scoped),
      );

      it.effect("tells a steer the agent refused from one it never answered", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const steer = (text: string) => session.steer!({ text, attachments: [] });
          const turn = yield* Effect.exit(reply(session, "await-steer")).pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          assert.strictEqual(yield* steer("refuse"), "declined");
          // The agent's process ends with the steer in its hands: it may have been read.
          assert.strictEqual(yield* steer("crash"), "uncertain");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(turn)));
          // With no process there, nothing is sent.
          assert.strictEqual(yield* steer("late"), "declined");
        }).pipe(Effect.scoped),
      );

      it.effect("gives attachments as resource links", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions({ cwd: "/work" }));
          const answer = json(
            (yield* reply(session, {
              text: "hello",
              attachments: [
                { path: "docs/plan.md", mediaType: "text/markdown" },
                { url: "https://example.com/a/b.png?x=1", name: "Screenshot" },
              ],
            })).text,
          );
          assert.deepStrictEqual(answer["prompts"], ["hello"]);
          assert.deepStrictEqual(answer["links"], [
            "plan.md file:///work/docs/plan.md text/markdown",
            "Screenshot https://example.com/a/b.png?x=1",
          ]);
        }).pipe(Effect.scoped),
      );

      it.effect("reads usage limits, missing logins, cancellation and crashes", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const session = yield* harness.open(sessionOptions());
          assert.strictEqual(yield* kindOf(reply(session, "fail:rate_limit")), "usage_limit");
          assert.strictEqual(yield* kindOf(reply(session, "fail:auth")), "auth");

          // Interrupting a turn cancels it on the agent, which ends it as cancelled.
          const waiting = yield* Effect.forkChild(kindOf(reply(session, "wait")));
          yield* Effect.sleep("50 millis");
          yield* session.cancel;
          assert.strictEqual(yield* Fiber.join(waiting), "cancelled");

          const interrupted = yield* Effect.forkChild(reply(session, "wait"));
          yield* Effect.sleep("50 millis");
          yield* Fiber.interrupt(interrupted);

          assert.strictEqual(yield* kindOf(reply(session, "crash")), "provider");
          // The next session gets a new process.
          const fresh = yield* harness.open(sessionOptions());
          assert.isString(json((yield* reply(fresh, "hello")).text)["model"]);
        }).pipe(Effect.scoped),
      );

      it.effect("discovers the models a new session offers, from a session it closes", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const found = yield* harness.discover!;
          assert.deepStrictEqual(found, {
            installed: true,
            version: "1.2.3",
            auth: "unknown",
            models: [
              { id: "default", label: "Default (recommended)", options: [] },
              { id: "sonnet", label: "Sonnet", options: [] },
              { id: "opus", label: "Opus", options: [] },
            ],
            defaultModel: "default",
            source: "session",
          });
          // That session was opened and closed: the next is the second.
          assert.strictEqual((yield* harness.open(sessionOptions())).id, "fake-2");
        }).pipe(Effect.scoped),
      );

      it.effect("discovers with session/options and auth/status, opening no session", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ options: true, auth: "unauthenticated" });
          const found = yield* harness.discover!;
          assert.strictEqual(found.source, "listing");
          assert.strictEqual(found.auth, "signed_out");
          assert.strictEqual(found.unavailable?.reason, "signed_out");
          assert.strictEqual(found.models.length, 3);
          assert.strictEqual((yield* harness.open(sessionOptions())).id, "fake-1");
          const signedIn = yield* fake({ options: true, auth: "authenticated" });
          assert.strictEqual((yield* signedIn.discover!).auth, "signed_in");
        }).pipe(Effect.scoped),
      );

      it.effect("a command that is not installed is discovered as not installed", () =>
        Effect.gen(function* () {
          const harness = yield* build(acp({ command: "nest-no-such-agent-command" }));
          const found = yield* harness.discover!;
          assert.isFalse(found.installed);
          assert.strictEqual(found.unavailable?.reason, "not_installed");
        }).pipe(Effect.scoped),
      );

      it.effect("a command that does not exist is a provider error", () =>
        Effect.gen(function* () {
          const harness = yield* build(acp({ command: "nest-no-such-agent-command" }));
          assert.strictEqual(yield* kindOf(harness.open(sessionOptions())), "provider");
        }).pipe(Effect.scoped),
      );
    },
  );
});

describe("acp helpers", () => {
  it("matchModel", () => {
    const values = [
      { value: "default", name: "Default (recommended)" },
      { value: "sonnet", name: "Sonnet" },
      { value: "claude-opus-5-5", name: "Opus 5.5" },
    ];
    assert.strictEqual(matchModel(values, "sonnet"), "sonnet");
    assert.strictEqual(matchModel(values, "Opus 5.5"), "claude-opus-5-5");
    assert.strictEqual(matchModel(values, "opus"), "claude-opus-5-5");
    assert.strictEqual(matchModel(values, "haiku"), undefined);
    // Another version is no match, however many of its words are there.
    const opus = [
      { value: "claude-opus-5", name: "Opus 5" },
      { value: "claude-haiku-4-5-20251001", name: "Haiku 4.5" },
    ];
    assert.strictEqual(matchModel(opus, "claude-opus-5-5"), undefined);
    assert.strictEqual(matchModel(opus, "claude-haiku-5-5"), undefined);
    const both = [...opus, { value: "claude-opus-5-5", name: "Opus 5.5" }];
    assert.strictEqual(matchModel(both, "opus-5.5"), "claude-opus-5-5");
    assert.strictEqual(matchModel(both, "opus-5"), "claude-opus-5");
    assert.strictEqual(matchModel(both, "opus"), undefined);
  });

  it("harnessErrorOf", () => {
    const rpc = (code: number, text: string, data?: unknown) =>
      harnessErrorOf("fake", new RpcError({ code, text, data }));
    assert.strictEqual(rpc(-32_603, "x", { errorKind: "rate_limit" }).kind, "usage_limit");
    assert.strictEqual(rpc(-32_000, "Authentication required").kind, "auth");
    assert.strictEqual(rpc(-32_800, "cancelled").kind, "cancelled");
    assert.strictEqual(rpc(-32_603, "socket hang up").kind, "provider");
    assert.strictEqual(rpc(-32_603, "You've hit your usage limit").kind, "usage_limit");
    // What the agent said, and its stderr, are the cause; the message is the harness's and kind's.
    const limited = harnessErrorOf(
      "fake",
      new RpcError({ code: -32_603, text: "boom" }),
      "rate limit reached at /home/me/.claude",
    );
    assert.strictEqual(limited.kind, "usage_limit");
    assert.strictEqual(limited.message, "fake hit its usage limit.");
    assert.match((limited.cause as Error).message, /\/home\/me\/.claude/);
    const passed = new HarnessError({ kind: "auth", harness: "fake", reason: "failed" });
    assert.strictEqual(harnessErrorOf("fake", passed), passed);
  });
});
