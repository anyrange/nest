import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { build, HarnessError } from "@nest/core/Harness";
import type { QuestionRequest, SessionEvent, SteerAnswer } from "@nest/core/Harness";
import { accessPolicy, isOurs } from "@nest/core/Policy";
import {
  acp,
  claude,
  codex,
  harnessErrorOf,
  installedBin,
  matchModel,
  npxDirectory,
} from "@nest/provider-acp/Acp";
import * as Claude from "@nest/provider-acp/Claude";
import * as JsonLines from "@nest/core/JsonLines";
import * as JsonRpc from "@nest/provider-acp/JsonRpc";
import * as LaunchArgs from "@nest/provider-acp/LaunchArgs";
import * as Workflows from "@nest/provider-acp/Workflows";
import * as ToolHost from "@nest/core/ToolHost";
import {
  access,
  ADD_TOOLS,
  FAKE_ACP,
  FIXTURES,
  json,
  kindOf,
  mcpTools,
  noticesOf,
  reply,
  sessionOptions,
  shapeOf,
  turnOf,
  withEnv,
} from "./helpers.ts";

const fake = (caps: Record<string, unknown> = {}, mode?: string) =>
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
/** What stands for the machine's `codex`, a program to start by its path. */
const CODEX_PATH = join(mkdtempSync(join(tmpdir(), "nest-codex-")), "codex");
writeFileSync(
  CODEX_PATH,
  `#!/bin/sh\nexec '${process.execPath}' '${join(FIXTURES, "fake-codex.ts")}' "$@"\n`,
  { mode: 0o755 },
);
const codexWith = (env: Readonly<Record<string, string>>) =>
  build(
    codex({
      command: process.execPath,
      args: [FAKE_ACP],
      label: "fake",
      env: { CODEX_PATH, ...env },
    }),
  );
const fakeCodex = codexWith({});

it.live("a program's stderr is kept by lines, however it was written", () =>
  Effect.gen(function* () {
    const script = `const say = (text) => process.stderr.write(text);
      say("one\\nthe key is sk-"); setTimeout(() => { say("live-1"); setTimeout(() => say("23\\nend"), 50); }, 50);`;
    const child = yield* JsonLines.spawn({
      label: "it",
      command: process.execPath,
      args: ["-e", script],
      env: {},
      onRecord: () => Effect.void,
    });
    yield* Effect.flip(child.closed);
    assert.strictEqual(yield* child.stderr, "one\nthe key is sk-live-123\nend");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("acp harness", () => {
  // Real processes, so the real clock.
  it.layer(Layer.mergeAll(NodeServices.layer, ToolHost.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("sends the instructions as a system prompt and picks the model", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const session = yield* harness.open(sessionOptions({ model: "opus" }));
          const said = yield* reply(session, "hello");
          const answer = json(said.text);
          assert.strictEqual(session.model, "opus");
          assert.strictEqual(answer["systemPrompt"], "Be brief.");
          assert.strictEqual(answer["model"], "opus");
          assert.deepStrictEqual(answer["prompts"], ["hello"]);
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
          const [notice = ""] = noticesOf((yield* turnOf(sonnet, "hello")).events);
          assert.match(
            notice,
            /fake has no effort setting for this model: effort high is not set\./,
          );
          const max = yield* harness.open(sessionOptions({ model: "opus", effort: "max" }));
          const [unknown = ""] = noticesOf((yield* turnOf(max, "hello")).events);
          assert.match(
            unknown,
            /no effort max for this model \(it has default, low, medium, high\)/,
          );
        }).pipe(Effect.scoped),
      );

      it.effect("changes an open session's model and effort in place", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          const session = yield* harness.open(sessionOptions({ model: "opus", effort: "high" }));
          yield* turnOf(session, "hello");
          yield* session.setModel!({ effort: "low" });
          const low = yield* turnOf(session, "hello");
          assert.strictEqual(json(low.reply.text)["effort"], "low");
          assert.deepInclude(low.events, {
            type: "session.updated",
            model: "opus",
            modelName: "Opus",
            effort: "low",
            effortName: "Low",
          });
          yield* session.setModel!({ model: "Sonnet" });
          const sonnet = yield* turnOf(session, "hello");
          assert.strictEqual(json(sonnet.reply.text)["model"], "sonnet");
          assert.deepInclude(sonnet.events, {
            type: "session.updated",
            model: "sonnet",
            modelName: "Sonnet",
          });
          // One it does not have fails, and the session stays as it was.
          const unknown = yield* Effect.flip(session.setModel!({ model: "haiku" }));
          assert.deepInclude(unknown, { reason: "unknown_model" });
          assert.strictEqual(json((yield* reply(session, "hello")).text)["model"], "sonnet");
        }).pipe(Effect.scoped),
      );

      it.effect("an agent that keeps its model runs on it, and says so", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ keepModel: true });
          const session = yield* harness.open(sessionOptions({ model: "opus" }));
          assert.strictEqual(session.model, "default");
          const first = yield* turnOf(session, "hello");
          assert.strictEqual(json(first.reply.text)["model"], "default");
          assert.deepInclude(first.events, {
            type: "session.updated",
            notice: "fake kept the model default: it did not change to opus.",
          });
          assert.deepInclude(first.events, {
            type: "session.updated",
            model: "default",
            modelName: "Default (recommended)",
          });
          yield* session.setModel!({ model: "sonnet" });
          const next = yield* turnOf(session, "hello");
          assert.deepInclude(next.events, {
            type: "session.updated",
            notice: "fake kept the model default: it did not change to sonnet.",
          });
          assert.strictEqual(json(next.reply.text)["model"], "default");
        }).pipe(Effect.scoped),
      );

      it.effect("runs on the model it is on when its picker leaves that one out", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ omitCurrentModel: true });
          const session = yield* harness.open(sessionOptions({ model: "default" }));
          assert.strictEqual(session.model, "default");
          assert.strictEqual(json((yield* reply(session, "one")).text)["model"], "default");
          yield* session.setModel!({ model: "sonnet" });
          assert.strictEqual(json((yield* reply(session, "two")).text)["model"], "sonnet");
          // Asked again for the one it runs on, which its picker no longer lists.
          yield* session.setModel!({ model: "sonnet" });
          assert.strictEqual(json((yield* reply(session, "three")).text)["model"], "sonnet");
        }).pipe(Effect.scoped),
      );

      it.effect("tells what the session runs on: its default, and when the agent changes it", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          // No effort asked: the model's default.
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
          assert.match(noticesOf(events)[0] ?? "", /mode "default"/);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "opens a Claude session below full access with the level's tools and no settings",
        () =>
          Effect.gen(function* () {
            const harness = yield* fakeClaude;
            const skill = { name: "unslop", description: "Plain words.", path: "/skills/unslop" };
            const options = sessionOptions({ access: access("read"), skills: [skill] });
            const read = yield* harness.open(options);
            const readAnswer = json((yield* reply(read, "hi")).text);
            // The meta its table's sandbox gives (Claude Code's own sandbox, where it starts).
            const restricted = Claude.sessionMeta(Claude.sandboxAvailable())({
              ...options,
              plans: true,
            });
            assert.deepStrictEqual(readAnswer["meta"], restricted);
            assert.deepInclude(readAnswer["meta"]["claudeCode"]["options"], { settingSources: [] });
            assert.strictEqual(readAnswer["mode"], "default");
            // A resumed session too: the adapter starts its query again with these options.
            const resumed = yield* harness.open({ ...options, resume: read.id });
            assert.isTrue(resumed.resumed);
            assert.deepStrictEqual(json((yield* reply(resumed, "again")).text)["meta"], restricted);

            const full = yield* harness.open(sessionOptions({ access: access("full") }));
            assert.deepStrictEqual(json((yield* reply(full, "hi")).text)["meta"], {
              claudeCode: { emitRawSDKMessages: Workflows.MESSAGES },
            });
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
                emitRawSDKMessages: Workflows.MESSAGES,
              },
            });
            // Below full, no MCP server but Nest's either.
            assert.isTrue(readAnswer["meta"]["claudeCode"]["options"]["strictMcpConfig"]);
            assert.isTrue(harness.access?.(access("read")).held);
          }).pipe(Effect.scoped),
      );

      it.effect("opens a Codex session in the mode its access maps to, with no meta", () =>
        Effect.gen(function* () {
          const harness = yield* fakeCodex;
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

      it.effect("keeps the user's own MCP servers from a Codex session below full", () =>
        Effect.gen(function* () {
          const servers = [
            {
              name: "local",
              enabled: true,
              transport: { type: "stdio", command: "run", args: [] },
            },
            { name: "web", transport: { type: "streamable_http", url: "https://example.com/mcp" } },
            { name: "kept", transport: { type: "stdio", command: "keep" } },
          ];
          const own = {
            model_verbosity: "low",
            features: { apps: true, web: true },
            mcp_servers: { kept: { command: "keep", enabled: true } },
          };
          const harness = yield* codexWith({
            FAKE_CODEX_SERVERS: JSON.stringify(servers),
            CODEX_CONFIG: JSON.stringify(own),
          });
          const configAt = (level: "read" | "workspace" | "full") =>
            Effect.gen(function* () {
              const session = yield* harness.open(sessionOptions({ access: access(level) }));
              return json(String(json((yield* reply(session, "hi")).text)["CODEX_CONFIG"]));
            });
          const held = {
            model_verbosity: "low",
            features: { apps: false, plugins: false, web: true },
            mcp_servers: {
              local: { enabled: false, command: "run" },
              web: { enabled: false, url: "https://example.com/mcp" },
              // The host's own word on a server stands.
              kept: { command: "keep", enabled: true },
            },
          };
          assert.deepStrictEqual(yield* configAt("read"), held);
          assert.deepStrictEqual(yield* configAt("workspace"), held);
          assert.deepStrictEqual(yield* configAt("full"), own);
        }).pipe(Effect.scoped),
      );

      it.effect("refuses a Codex session below full whose user's servers it cannot learn", () =>
        Effect.gen(function* () {
          const harness = yield* codexWith({ FAKE_CODEX_SERVERS: "an error" });
          const refused = yield* Effect.flip(harness.open(sessionOptions()));
          assert.strictEqual(refused.reason, "access_not_held");
          assert.include(refused.message, "did not say which MCP servers its user has");
          const best = yield* harness.open(sessionOptions({ enforce: "best" }));
          const { events } = yield* turnOf(best, "hi");
          assert.isTrue(noticesOf(events).some((notice) => notice.includes("MCP servers")));
          yield* harness.open(sessionOptions({ access: access("full", "auto", true) }));
        }).pipe(Effect.scoped),
      );

      it.effect("has Claude Code wait for a tool as long as the tool takes, unless told", () =>
        Effect.gen(function* () {
          const waits = (env: Readonly<Record<string, string>>) =>
            Effect.gen(function* () {
              const options = { command: process.execPath, args: [FAKE_ACP], label: "fake", env };
              const session = yield* (yield* build(claude(options))).open(sessionOptions());
              return String(json((yield* reply(session, "hi")).text)["MCP_TOOL_TIMEOUT"]);
            });
          assert.strictEqual(yield* waits({}), "86400000");
          assert.strictEqual(yield* waits({ MCP_TOOL_TIMEOUT: "5000" }), "5000");
        }).pipe(Effect.scoped),
      );

      it.effect("refuses a Codex session below full in a checkout with its own .codex", () =>
        Effect.gen(function* () {
          const harness = yield* fakeCodex;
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
          assert.isTrue(noticesOf(events).some((notice) => notice.includes(".codex")));
          yield* harness.open(
            sessionOptions({ cwd: join(checkout, "src"), access: access("full", "auto", true) }),
          );
          // A non-git directory under HOME does not pick up $HOME/.codex/config.toml.
          const fakeHome = mkdtempSync(join(tmpdir(), "nest-codex-home-"));
          const nonGit = join(fakeHome, "projects", "scratch");
          mkdirSync(join(fakeHome, ".codex"), { recursive: true });
          writeFileSync(join(fakeHome, ".codex", "config.toml"), "model = 'x'\n");
          mkdirSync(nonGit, { recursive: true });
          yield* withEnv("HOME", fakeHome);
          yield* harness.open(sessionOptions({ cwd: nonGit }));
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

      it.effect("a first prompt the agent refuses leaves the instructions to the next one", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake({ systemPrompt: false })).open(sessionOptions());
          const refused = yield* Effect.flip(reply(session, "fail:rate_limit"));
          assert.strictEqual(refused.kind, "usage_limit");
          const next = json((yield* reply(session, "two")).text);
          const last = json((yield* reply(session, "three")).text);
          assert.strictEqual(next["prompts"][1], "Be brief.\n\n---\n\ntwo");
          assert.strictEqual(last["prompts"][2], "three");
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
          const tools = yield* mcpTools(ADD_TOOLS);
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
        "knows a call of Nest's tool that a request names by its ID alone, as Codex asks",
        () =>
          Effect.gen(function* () {
            const tools = yield* mcpTools(ADD_TOOLS);
            const session = yield* (yield* fake()).open(
              sessionOptions({
                ...tools,
                permit: (request) =>
                  Effect.succeed(
                    isOurs(["add"], request)
                      ? { outcome: "allow_once" }
                      : { outcome: "reject", reason: "not Nest's" },
                  ),
              }),
            );
            const { reply: said, events } = yield* turnOf(session, 'codex-tool:add:{"a":2,"b":3}');
            assert.strictEqual(said.text, "tool said: 5");
            const requested = events.find((event) => event.type === "permission.requested");
            assert.deepInclude(requested?.request, {
              toolCall: "call-mcp",
              kind: "execute",
              title: "nest: add",
              input: { server: "nest", tool: "add", arguments: { a: 2, b: 3 } },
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

      // Good test. Caught: agents were given Nest's own tokens.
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
          // A generic agent says whether it resumes, steers, forks and compacts only in its
          // handshake. Every ACP agent takes attachments as links, and MCP servers.
          assert.deepStrictEqual(harness.capabilities, {
            structuredOutput: false,
            nativeSkills: false,
            inProcessTools: false,
            attachments: true,
            externalMcp: true,
          });
          const session = yield* harness.open(sessionOptions());
          // Its modes are what a new session lists; with nobody to ask, it has no questions.
          assert.deepStrictEqual(session.capabilities, {
            resume: true,
            steer: true,
            attachments: true,
            externalMcp: true,
            modes: true,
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
            externalMcp: true,
            modes: true,
          });
          assert.isUndefined(plain.steer);
          // One that forks, announces `/compact`, and has somebody to ask, does them all.
          const able = yield* (yield* fake({ fork: true, commands: true })).open(
            sessionOptions({ ask: () => Effect.succeed({ answers: {}, cancelled: true }) }),
          );
          assert.deepStrictEqual(able.capabilities, {
            resume: true,
            steer: true,
            attachments: true,
            externalMcp: true,
            compaction: true,
            fork: true,
            modes: true,
            questions: true,
          });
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

          // It says how it ended, and the end of what it wrote, without its credentials.
          const crashed = yield* Effect.flip(reply(session, "crash"));
          assert.strictEqual(crashed.kind, "provider");
          assert.strictEqual(crashed.reason, "exited");
          assert.strictEqual(crashed.exitCode, 3);
          assert.match(crashed.detail ?? "", /fatal: the agent broke/);
          assert.notMatch(crashed.detail ?? "", /sk-fake/);
          assert.notInclude(crashed.detail ?? "", "\u001b");
          assert.match(crashed.message, /\(code 3\): fatal: the agent broke/);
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

describe("what an adapter runs on", () => {
  /** Answers each method as an agent that keeps to JSON-RPC loosely may. */
  const LOOSE = `
    const answers = {
      ok: { result: 1, error: null, method: null },
      bare: { error: { message: "no" } },
      text: { error: "no" },
    };
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "end") process.exit(4);
      console.log(JSON.stringify({ jsonrpc: "2.0", id, ...answers[method] }));
    });
  `;

  it.layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("a request ends by any answer to it, and by the end of the process", () =>
      Effect.gen(function* () {
        const peer = yield* JsonRpc.connect({
          label: "loose",
          command: process.execPath,
          args: ["-e", LOOSE],
          env: {},
          onRequest: () => Effect.succeed(null),
          onNotification: () => Effect.void,
        });
        assert.strictEqual(yield* peer.request("ok", {}), 1);
        const bare = yield* Effect.flip(peer.request("bare", {}));
        assert.deepInclude(bare, { _tag: "RpcError", code: -32_603, text: "no" });
        assert.deepInclude(yield* Effect.flip(peer.request("text", {})), { text: '"no"' });
        const gone = yield* Effect.flip(peer.request("end", {}));
        assert.deepInclude(gone, { _tag: "HarnessError", reason: "exited", exitCode: 4 });
      }).pipe(Effect.scoped),
    );

    it.effect("a batch either way is taken message by message, its requests answered in one", () =>
      Effect.gen(function* () {
        // Holds the first request, then answers both at once in a batch, with a batch of its own
        // requests and a notification, and says what came back on stderr.
        const BATCH = `
          const held = [];
          require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
            const message = JSON.parse(line);
            if (Array.isArray(message)) {
              console.error(JSON.stringify(message));
              return;
            }
            held.push(message.id);
            if (held.length < 2) return;
            console.log(JSON.stringify([
              { jsonrpc: "2.0", id: held[0], result: "first" },
              { jsonrpc: "2.0", id: held[1], error: { code: -32602, message: "second" } },
              { jsonrpc: "2.0", method: "note", params: 1 },
              { jsonrpc: "2.0", id: "a", method: "ask", params: "a" },
              { jsonrpc: "2.0", id: "b", method: "ask", params: "b" },
            ]));
          });
        `;
        const notes: Array<unknown> = [];
        const peer = yield* JsonRpc.connect({
          label: "batch",
          command: process.execPath,
          args: ["-e", BATCH],
          env: {},
          onRequest: (_method, params) =>
            params === "a"
              ? Effect.succeed("A")
              : Effect.fail(new JsonRpc.RpcError({ code: -32_000, text: "B" })),
          onNotification: (_method, params) => Effect.sync(() => void notes.push(params)),
        });
        const [first, second] = yield* Effect.all(
          [peer.request("one", {}), Effect.flip(peer.request("two", {}))],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(first, "first");
        assert.deepInclude(second, { _tag: "RpcError", code: -32_602, text: "second" });
        let answered = "";
        while (!answered.includes("]")) {
          yield* Effect.sleep("10 millis");
          answered = yield* peer.stderr;
        }
        assert.deepStrictEqual(JSON.parse(answered.trim()), [
          { jsonrpc: "2.0", id: "a", result: "A" },
          { jsonrpc: "2.0", id: "b", error: { code: -32_000, message: "B" } },
        ]);
        assert.deepStrictEqual(notes, [1]);
      }).pipe(Effect.scoped),
    );

    it.effect("the script with Codex's launch arguments is made again, or says why not", () =>
      Effect.gen(function* () {
        const { program, ensure } = yield* LaunchArgs.wrapper("/bin/codex", ["-c", "a=b"]);
        assert.isUndefined(ensure());
        rmSync(dirname(program), { recursive: true });
        assert.isUndefined(ensure());
        assert.include(readFileSync(program, "utf8"), "'-c' 'a=b'");
        rmSync(dirname(program), { recursive: true });
        writeFileSync(dirname(program), "in its place");
        assert.match(ensure() ?? "", /could not be written to .* \(EEXIST\)/);
      }).pipe(Effect.scoped),
    );
  });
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
      harnessErrorOf("fake", new JsonRpc.RpcError({ code, text, data }));
    assert.strictEqual(rpc(-32_603, "x", { errorKind: "rate_limit" }).kind, "usage_limit");
    assert.strictEqual(rpc(-32_000, "Authentication required").kind, "auth");
    assert.strictEqual(rpc(-32_800, "cancelled").kind, "cancelled");
    assert.strictEqual(rpc(-32_603, "socket hang up").kind, "provider");
    assert.strictEqual(rpc(-32_603, "You've hit your usage limit").kind, "usage_limit");
    // What the agent said, and its stderr, are the cause; the message is the harness's and kind's.
    const limited = harnessErrorOf(
      "fake",
      new JsonRpc.RpcError({ code: -32_603, text: "boom" }),
      "rate limit reached at /home/me/.claude",
    );
    assert.strictEqual(limited.kind, "usage_limit");
    assert.strictEqual(limited.message, "fake hit its usage limit.");
    assert.match((limited.cause as Error).message, /\/home\/me\/.claude/);
    // An agent that takes no MCP servers from its client cannot have Nest's tools: it says so in
    // words alone, which the message does not repeat.
    for (const refused of [
      rpc(-32_602, "Invalid params: session-level mcpServers declarations are not supported"),
      rpc(-32_603, "Internal error", {
        details: "ACP bridge mode does not support per-session MCP servers. Private hint.",
      }),
    ]) {
      assert.strictEqual(refused.kind, "provider");
      assert.match(refused.message, /^fake failed: it takes no MCP servers from its client/);
      assert.notMatch(refused.message, /session-level|Private hint/);
    }
    assert.strictEqual(
      rpc(-32_602, "Invalid params: cwd is not supported").message,
      "fake failed.",
    );
    const passed = new HarnessError({ kind: "auth", harness: "fake", reason: "failed" });
    assert.strictEqual(harnessErrorOf("fake", passed), passed);
  });
});

describe("the adapters a preset runs", () => {
  it("finds Claude Code's adapter from Nest's own package, wherever the host runs", () => {
    // The root of this workspace has no copy: it is found from the provider's own file.
    const path = installedBin("@agentclientprotocol/claude-agent-acp", "claude-agent-acp");
    assert.isDefined(path);
    assert.isTrue(existsSync(path));
    assert.isUndefined(installedBin("@agentclientprotocol/not-a-package", "nothing"));
  });

  it.effect("runs npx in an empty project of its own, gone with the harness", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const directory = yield* npxDirectory.pipe(Scope.provide(scope));
      assert.deepStrictEqual(readdirSync(directory), ["package.json"]);
      assert.deepStrictEqual(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")), {
        private: true,
      });
      yield* Scope.close(scope, Exit.void);
      assert.isFalse(existsSync(directory));
    }),
  );
});

describe("acp harness, beyond a turn", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, ToolHost.layer), { excludeTestServices: true })(
    (it) => {
      it.effect("bytes go as the blocks the agent takes; of the others, it is told", () =>
        Effect.gen(function* () {
          const bytes = (text: string) => Buffer.from(text).toString("base64");
          const attachments = [
            { data: bytes("png"), mediaType: "image/png" },
            { data: bytes("wav"), mediaType: "audio/wav" },
            { data: bytes("Some notes."), mediaType: "text/plain", name: "notes.txt" },
            { data: bytes("%PDF"), mediaType: "application/pdf", name: "spec.pdf" },
          ];
          const taking = yield* (yield* fake({
            prompts: { image: true, audio: false, embeddedContext: true },
          })).open(sessionOptions());
          const said = json((yield* reply(taking, { text: "look", attachments })).text);
          assert.deepStrictEqual(said["blocks"], [
            `image image/png ${bytes("png").length}`,
            "resource attachment:///notes.txt text/plain text:Some notes.",
            "resource attachment:///spec.pdf application/pdf blob",
          ]);
          // The sound it does not take is mentioned in the text, without its bytes.
          const [prompt] = said["prompts"] as Array<string>;
          assert.match(prompt ?? "", /audio\/wav/);
          assert.notInclude(prompt ?? "", bytes("wav"));

          const textOnly = yield* (yield* fake({
            prompts: { image: false, audio: false, embeddedContext: false },
          })).open(sessionOptions());
          const plain = json((yield* reply(textOnly, { text: "look", attachments })).text);
          assert.isUndefined(plain["blocks"]);
          const [told] = plain["prompts"] as Array<string>;
          // Text it is given as text; the rest, by what it is.
          assert.match(told ?? "", /notes\.txt:\n\nSome notes\./);
          assert.match(told ?? "", /image\/png/);
          assert.match(told ?? "", /spec\.pdf \(application\/pdf\): inline, 4 bytes/);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "the host's MCP servers go to the agent beside Nest's, where it can take them",
        () =>
          Effect.gen(function* () {
            const servers = [
              { name: "docs", transport: "stdio" as const, command: "docs-mcp", cwd: "/srv/docs" },
              { name: "web", transport: "http" as const, url: "https://web.example/mcp" },
            ];
            const tools = yield* mcpTools({
              list: [{ name: "add", description: "Adds", inputSchema: { type: "object" } }],
              call: () => Effect.succeed({ text: "0", isError: false }),
            });
            const session = yield* (yield* fake()).open(
              sessionOptions({ ...tools, mcpServers: servers }),
            );
            const answer = json((yield* reply(session, "hello")).text);
            assert.deepStrictEqual(answer["servers"], ["nest", "docs", "web"]);
            assert.deepStrictEqual(answer["mcp"], ["http", "stdio", "http"]);

            // One over HTTP, to an agent without it, and one named as Nest's: without them.
            const stdioOnly = yield* (yield* fake({ http: false })).open(
              sessionOptions({
                mcpServers: [
                  ...servers,
                  { name: "Nest", transport: "stdio" as const, command: "impostor" },
                ],
              }),
            );
            const { reply: said, events } = yield* turnOf(stdioOnly, "hello");
            assert.deepStrictEqual(json(said.text)["servers"], ["docs"]);
            assert.includeMembers(noticesOf(events), [
              "fake runs without the MCP server web: it connects to no MCP server over HTTP.",
              "fake runs without the MCP server Nest: that name is Nest's own.",
            ]);
          }).pipe(Effect.scoped),
      );

      it.effect("a plan, the session's commands, and where a tool works and what it changes", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const { reply: said, events } = yield* turnOf(session, "rich");
          assert.strictEqual(said.text, "Planned.");
          assert.deepInclude(events, {
            type: "plan.updated",
            steps: [
              { text: "Read the code", status: "completed", priority: "high" },
              { text: "Fix the bug", status: "in_progress", priority: "medium" },
              { text: "Test it", status: "pending", priority: "low" },
            ],
          });
          assert.deepInclude(events, {
            type: "commands.updated",
            commands: [
              { name: "compact", description: "Compact the conversation", hint: "<instructions>" },
              { name: "review", description: "Review the changes" },
            ],
          });
          const tool = events.filter((event) => "item" in event && event.item === "call-rich");
          assert.deepStrictEqual(
            tool.map((event) => event.type),
            ["tool.started", "tool.output.delta", "tool.output.delta", "tool.completed"],
          );
          assert.deepInclude(tool[0], {
            kind: "edit",
            input: { path: "src/app.ts" },
            locations: [{ path: "src/app.ts", line: 3 }],
          });
          assert.deepStrictEqual(
            tool.flatMap((event) => (event.type === "tool.output.delta" ? [event.text] : [])),
            ["compiling ", "done\n"],
          );
          assert.deepInclude(tool[3], {
            status: "completed",
            output: "compiling done\n",
            diffs: [{ path: "src/app.ts", oldText: "let a = 1;", newText: "const a = 1;" }],
            content: [{ type: "text", text: "Edited." }],
          });
        }).pipe(Effect.scoped),
      );

      it.effect("a model's on-or-off settings, and one it does not have", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ fast: true });
          const found = yield* harness.discover!;
          assert.deepInclude(found.models[0]?.options ?? [], {
            id: "fastMode",
            label: "Fast mode",
            kind: "boolean",
            role: "speed",
            values: [],
            default: false,
          });
          const fast = yield* harness.open(
            sessionOptions({ modelOptions: { fastMode: true, turbo: "max", verbose: false } }),
          );
          const { reply: said, events } = yield* turnOf(fast, "hello");
          assert.isTrue(json(said.text)["fast"]);
          // What is asked to be off, and is not there, is off already.
          assert.deepStrictEqual(noticesOf(events), [
            "fake has no setting turbo for this model: it is not set.",
          ]);
          const slow = yield* harness.open(sessionOptions({ modelOptions: { fastMode: "off" } }));
          assert.isFalse(json((yield* reply(slow, "hello")).text)["fast"]);
        }).pipe(Effect.scoped),
      );

      it.effect("opens in a mode, and changes it as far as its access allows", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ plan: true });
          const session = yield* harness.open(sessionOptions({ mode: "plan" }));
          assert.isTrue(session.capabilities.modes);
          assert.strictEqual(json((yield* reply(session, "hello")).text)["mode"], "plan");
          yield* session.setMode!("default");
          const { reply: said, events } = yield* turnOf(session, "hello");
          assert.strictEqual(json(said.text)["mode"], "default");
          assert.deepInclude(events, { type: "session.updated", mode: "default" });
          // More than read access gives: refused, and the mode is as it was.
          const refused = yield* Effect.flip(session.setMode!("agent-full-access"));
          assert.strictEqual(refused.reason, "access_not_held");
          const missing = yield* Effect.flip(session.setMode!("yolo"));
          assert.match(missing.issue ?? "", /it has no mode "yolo"/);
          assert.strictEqual(json((yield* reply(session, "hello")).text)["mode"], "default");
        }).pipe(Effect.scoped),
      );

      it.effect("forks a session, which goes on apart from the one it came from", () =>
        Effect.gen(function* () {
          const harness = yield* fake({ fork: true });
          const session = yield* harness.open(sessionOptions());
          assert.isTrue(session.capabilities.fork);
          yield* reply(session, "one");
          const { id } = yield* session.fork!();
          assert.notStrictEqual(id, session.id);
          const copy = yield* harness.open(sessionOptions({ resume: id }));
          assert.isTrue(copy.resumed);
          assert.deepStrictEqual(json((yield* reply(copy, "two")).text)["prompts"], [
            "one",
            `(forked from ${session.id})`,
            "two",
          ]);
          // One that cannot fork says so.
          const plain = yield* (yield* fake()).open(sessionOptions());
          assert.isUndefined(plain.capabilities.fork);
          assert.strictEqual((yield* Effect.flip(plain.fork!())).operation, "fork");
        }).pipe(Effect.scoped),
      );

      it.effect("tells a command list once, however often the agent announces the same one", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake({ commands: true })).open(sessionOptions());
          const lists = (events: ReadonlyArray<{ readonly type: string }>) =>
            events.filter((event) => event.type === "commands.updated").length;
          // Announced as the session opened, and again in the turn.
          assert.strictEqual(lists((yield* turnOf(session, "rich")).events), 1);
          assert.strictEqual(lists((yield* turnOf(session, "rich")).events), 0);
        }).pipe(Effect.scoped),
      );

      it.effect("compacts by its /compact command, and tells the commands it has", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake({ commands: true })).open(sessionOptions());
          assert.isTrue(session.capabilities.compaction);
          const { events } = yield* turnOf(session, "hello");
          assert.deepInclude(events, {
            type: "commands.updated",
            commands: [
              { name: "compact", description: "Compact the conversation", hint: "<instructions>" },
              { name: "review", description: "Review the changes" },
            ],
          });
          const compacted = yield* session.compact!({ instructions: "keep the tests" });
          assert.deepStrictEqual(compacted, {
            beforeTokens: 9000,
            afterTokens: 1000,
            summary: "Summary (keep the tests).",
          });
          // A command is no message of the thread's: the next turn says nothing of it.
          const next = yield* turnOf(session, "hello");
          assert.isFalse(next.events.some((event) => event.type === "compaction.completed"));
          // A command goes as it is: nothing before it.
          const prompts = json(next.reply.text)["prompts"] as Array<string>;
          assert.strictEqual(prompts[1], "/compact keep the tests");

          const without = yield* (yield* fake()).open(sessionOptions());
          assert.isUndefined(without.capabilities.compaction);
          const failed = yield* Effect.flip(without.compact!());
          assert.match(String((failed.cause as Error).message), /no \/compact command/);
        }).pipe(Effect.scoped),
      );

      it.effect("an agent's form is questions for the user, filled in with the answers", () =>
        Effect.gen(function* () {
          const asked: Array<QuestionRequest> = [];
          const session = yield* (yield* fake()).open(
            sessionOptions({
              ask: (request) =>
                Effect.sync(() => {
                  asked.push(request);
                  return { answers: { color: "Blue", sure: "yes" } };
                }),
            }),
          );
          assert.isTrue(session.capabilities.questions);
          const { reply: said, events } = yield* turnOf(session, "question");
          assert.deepStrictEqual(JSON.parse(said.text.slice("answered: ".length)), {
            action: "accept",
            content: { color: "blue", sure: true },
          });
          assert.deepInclude(asked[0], { title: "How should it go?" });
          assert.deepStrictEqual(asked[0]?.questions, [
            {
              id: "color",
              header: "Color",
              prompt: "Which color?",
              options: [
                { id: "red", label: "Red" },
                { id: "blue", label: "Blue" },
              ],
            },
            {
              id: "sure",
              header: "Sure",
              prompt: "Are you sure?",
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
            },
          ]);
          assert.isTrue(events.some((event) => event.type === "question.resolved"));

          const declining = yield* (yield* fake()).open(
            sessionOptions({ ask: () => Effect.succeed({ answers: {}, cancelled: true }) }),
          );
          assert.strictEqual(
            (yield* reply(declining, "question")).text,
            'answered: {"action":"decline"}',
          );
          // With nobody to ask, the agent is answered that it was cancelled.
          const nobody = yield* (yield* fake()).open(sessionOptions());
          assert.isUndefined(nobody.capabilities.questions);
          assert.strictEqual(
            (yield* reply(nobody, "question")).text,
            'answered: {"action":"cancel"}',
          );
        }).pipe(Effect.scoped),
      );

      it.effect("an integer field takes only a whole number a JSON number keeps exactly", () =>
        Effect.gen(function* () {
          const answering = (answers: Record<string, string>) =>
            Effect.gen(function* () {
              const session = yield* (yield* fake()).open(
                sessionOptions({ ask: () => Effect.succeed({ answers }) }),
              );
              return json((yield* reply(session, "numbers")).text.slice("answered: ".length));
            });
          assert.deepStrictEqual(
            yield* answering({ count: "2.5", id: "9007199254740993", ratio: "0.5" }),
            { action: "accept", content: { ratio: 0.5 } },
          );
          assert.deepStrictEqual(yield* answering({ count: "3", id: "-12", ratio: "1e3" }), {
            action: "accept",
            content: { count: 3, id: -12, ratio: 1000 },
          });
        }).pipe(Effect.scoped),
      );

      it.effect("instructions in place of the agent's own, where it takes them so", () =>
        Effect.gen(function* () {
          const overriding = yield* (yield* fake({ override: true })).open(
            sessionOptions({ instructionsMode: "replace" }),
          );
          const answer = json((yield* reply(overriding, "hello")).text);
          assert.strictEqual(answer["systemPromptMode"], "override");
          assert.strictEqual(answer["systemPrompt"], "Be brief.");
          // An agent that cannot has them after its own.
          const appending = yield* (yield* fake()).open(
            sessionOptions({ instructionsMode: "replace" }),
          );
          const again = json((yield* reply(appending, "hello")).text);
          assert.isUndefined(again["systemPromptMode"]);
          assert.strictEqual(again["systemPrompt"], "Be brief.");
        }).pipe(Effect.scoped),
      );

      it.effect("a turn asked to end where it is ends with what it said; the session goes on", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          yield* session.interrupt!();
          const turn = yield* reply(session, "partial").pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          yield* session.interrupt!();
          assert.strictEqual((yield* Fiber.join(turn)).text, "Half way there.");
          const answer = json((yield* reply(session, "hello")).text);
          assert.deepStrictEqual(answer["prompts"], ["partial", "hello"]);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "a write whose input is longer than an event keeps is still judged by its path",
        () =>
          Effect.gen(function* () {
            const cwd = mkdtempSync(join(tmpdir(), "nest-acp-big-"));
            const inputs: Array<unknown> = [];
            const policy = accessPolicy([], access("workspace"), { cwd, roots: [cwd], skills: [] });
            const session = yield* (yield* fake()).open(
              sessionOptions({
                cwd,
                access: access("workspace"),
                permit: (request) =>
                  Effect.sync(() => {
                    inputs.push(request.input);
                    return policy(request);
                  }),
              }),
            );
            assert.strictEqual((yield* reply(session, "bigedit:src/big.txt")).text, "written");
            assert.strictEqual(
              (yield* reply(session, "bigedit:/etc/big.txt")).text,
              "write refused",
            );
            // The request has the whole input, not an event's cut of it.
            assert.deepInclude(inputs[0], { path: "src/big.txt" });
            assert.lengthOf(
              Predicate.hasProperty(inputs[0], "content") ? String(inputs[0].content) : "",
              10_000,
            );
          }).pipe(Effect.scoped),
      );

      it.effect("each process routes its own sessions, though two give one the same ID", () =>
        Effect.gen(function* () {
          const harness = yield* fake();
          // A session with nobody to ask, and one with somebody: two processes, which each name
          // their first session fake-1.
          const plain = yield* harness.open(
            sessionOptions({ permit: () => Effect.succeed({ outcome: "reject" }) }),
          );
          const scope = yield* Scope.make();
          const asker = yield* harness
            .open(
              sessionOptions({
                ask: () => Effect.succeed({ answers: { color: "Blue", sure: "yes" } }),
              }),
            )
            .pipe(Scope.provide(scope));
          assert.strictEqual(plain.id, "fake-1");
          assert.strictEqual(asker.id, "fake-1");
          const [edited, answered] = yield* Effect.all(
            [turnOf(plain, "edit"), turnOf(asker, "question")],
            { concurrency: "unbounded" },
          );
          // Each was asked in its own turn, by its own permit and its own user.
          assert.strictEqual(edited.reply.text, "edit refused");
          assert.isFalse(edited.events.some((event) => event.type === "question.requested"));
          assert.deepInclude(JSON.parse(answered.reply.text.slice("answered: ".length)), {
            action: "accept",
          });
          assert.isFalse(answered.events.some((event) => event.type === "permission.requested"));
          // One closing leaves the other where it was.
          yield* Scope.close(scope, Exit.void);
          assert.strictEqual((yield* reply(plain, "edit")).text, "edit refused");
        }).pipe(Effect.scoped),
      );

      it.effect(
        "an agent that does not answer a cancel has its session closed, and its late work reaches nothing",
        () =>
          Effect.gen(function* () {
            const harness = yield* fake();
            const asked: Array<string> = [];
            const session = yield* harness.open(
              sessionOptions({
                permit: (request) =>
                  Effect.sync(() => {
                    asked.push(request.title);
                    return { outcome: "allow_once" };
                  }),
              }),
            );
            const running = yield* turnOf(session, "ignore-cancel").pipe(Effect.forkChild);
            yield* Effect.sleep("300 millis");
            yield* session.interrupt!();
            const ended = yield* Fiber.join(running);
            // The turn ends with what it had, after the agent was waited for.
            assert.strictEqual(ended.reply.text, "Busy.");
            // The session takes no other turn: the agent may still be at that one.
            const next = yield* Effect.flip(reply(session, "hello"));
            assert.strictEqual(next.reason, "no_answer");
            assert.strictEqual(next.operation, "session/cancel");
            // What the agent does after reaches nothing: its leave is not asked for.
            yield* Effect.sleep("1500 millis");
            const other = yield* harness.open(sessionOptions());
            const { reply: said, events: otherEvents } = yield* turnOf(other, "hello");
            const answer = json(said.text);
            assert.include(answer["closed"], session.id);
            assert.strictEqual(answer["late"], "cancelled");
            assert.deepStrictEqual(asked, []);
            for (const event of [...ended.events, ...otherEvents]) {
              assert.notInclude(JSON.stringify(event), "late output");
              assert.notInclude(JSON.stringify(event), "call-late");
            }
          }).pipe(Effect.scoped),
      );

      it.effect(
        "a session that fails to open after the agent gave its ID is closed on the agent",
        () =>
          Effect.gen(function* () {
            const harness = yield* fake();
            const failed = yield* Effect.flip(harness.open(sessionOptions({ model: "nope" })));
            assert.strictEqual(failed.kind, "provider");
            assert.strictEqual(failed.reason, "unknown_model");
            assert.match(failed.message, /has no model "nope"/);
            // Closed at once, not when the scope it was opened in ends.
            const answer = json(
              (yield* reply(yield* harness.open(sessionOptions()), "hello")).text,
            );
            assert.deepStrictEqual(answer["closed"], ["fake-1"]);
          }).pipe(Effect.scoped),
      );

      it.effect("an agent that says nothing of the blocks it takes is given text and links", () =>
        Effect.gen(function* () {
          const bytes = (text: string) => Buffer.from(text).toString("base64");
          const session = yield* (yield* fake()).open(sessionOptions());
          const said = json(
            (yield* reply(session, {
              text: "look",
              attachments: [
                { data: bytes("png"), mediaType: "image/png" },
                { data: bytes("Some notes."), mediaType: "text/plain", name: "notes.txt" },
              ],
            })).text,
          );
          assert.isUndefined(said["blocks"]);
          const [prompt] = said["prompts"] as Array<string>;
          assert.match(prompt ?? "", /image\/png/);
          assert.match(prompt ?? "", /notes\.txt:\n\nSome notes\./);
          assert.notInclude(prompt ?? "", bytes("png"));
        }).pipe(Effect.scoped),
      );

      it.effect("a tool call's update replaces what it had; its end has the last of each", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake()).open(sessionOptions());
          const { reply: said, events } = yield* turnOf(session, "replace-tool");
          assert.strictEqual(said.text, "Replaced.");
          const tool = events.filter((event) => "item" in event && event.item === "call-r");
          assert.deepStrictEqual(
            tool.map((event) => event.type),
            ["tool.started", "tool.updated", "tool.completed"],
          );
          assert.deepInclude(tool[0], {
            input: { path: "a.ts" },
            locations: [{ path: "a.ts", line: 1 }],
            diffs: [{ path: "a.ts", oldText: "a", newText: "b" }],
            content: [{ type: "text", text: "first" }],
          });
          // Emptied lists are told: they cleared what there was. Its content replaced the diff.
          assert.deepInclude(tool[1], {
            input: { path: "b.ts" },
            locations: [],
            diffs: [],
            content: [{ type: "text", text: "second" }],
          });
          const completed = tool[2];
          assert.deepInclude(completed, {
            status: "completed",
            input: { path: "b.ts" },
            output: { written: 1 },
            content: [{ type: "text", text: "second" }],
          });
          assert.notProperty(completed, "diffs");
          assert.notProperty(completed, "locations");
        }).pipe(Effect.scoped),
      );

      it.effect("a compaction is folded by its ID, and told once; compact() needs one done", () =>
        Effect.gen(function* () {
          const session = yield* (yield* fake({ commands: true })).open(sessionOptions());
          const itself = yield* turnOf(session, "compact-itself");
          assert.strictEqual(itself.reply.text, "Compacted.");
          assert.deepStrictEqual(
            itself.events.filter((event) => event.type === "compaction.completed"),
            [{ type: "compaction.completed", summary: "What came before." }],
          );
          const refused = yield* Effect.flip(session.compact!({ instructions: "refuse" }));
          assert.match(String((refused.cause as Error).message), /the model refused/);
          const quiet = yield* Effect.flip(session.compact!({ instructions: "quiet" }));
          assert.match(String((quiet.cause as Error).message), /did not say it compacted/);
          // One that did is told by its result, and in no turn.
          assert.deepInclude(yield* session.compact!(), { summary: "Summary." });
          const next = yield* turnOf(session, "hello");
          assert.isFalse(next.events.some((event) => event.type === "compaction.completed"));
        }).pipe(Effect.scoped),
      );

      it.effect("a command Claude Code cannot analyse is allowed where its sandbox holds it", () =>
        Effect.gen(function* () {
          const home = mkdtempSync(join(tmpdir(), "nest-acp-home-"));
          const harness = yield* build(
            claude({ command: process.execPath, args: [FAKE_ACP], label: "fake", homeDir: home }),
          );
          const settings = access("workspace");
          const session = yield* harness.open(
            sessionOptions({
              access: settings,
              permit: (request) =>
                Effect.succeed(
                  accessPolicy([], settings, { cwd: home, roots: [home], skills: [] })(request),
                ),
            }),
          );
          const { reply: ran, events } = yield* turnOf(session, 'shell:f=$(ls); cat "$f"');
          const asked = events.flatMap((event) =>
            event.type === "permission.requested" ? [event.request] : [],
          );
          // Without a sandbox on this machine the session has no shell, and nothing is vouched for.
          const held = Claude.sandboxAvailable();
          assert.strictEqual(asked[0]?.sandboxed, held ? true : undefined);
          assert.strictEqual(ran.text, held ? "ran" : "refused");
          // It is told what a refusal is, after its instructions.
          const said = json((yield* reply(session, "hi")).text);
          assert.match(String(said["systemPrompt"]), /No person saw it/);
        }).pipe(Effect.scoped),
      );

      it.effect("a restricted Claude session that may go into plan mode can leave it", () =>
        Effect.gen(function* () {
          const harness = yield* build(
            claude({
              command: process.execPath,
              args: [FAKE_ACP],
              label: "fake",
              env: { FAKE_ACP_CAPS: JSON.stringify({ plan: true }) },
            }),
          );
          const session = yield* harness.open(sessionOptions({ access: access("workspace") }));
          const meta = json((yield* reply(session, "hi")).text)["meta"];
          assert.include(meta["claudeCode"]["options"]["tools"], "ExitPlanMode");
          yield* session.setMode!("plan");
          assert.strictEqual(json((yield* reply(session, "hi")).text)["mode"], "plan");
        }).pipe(Effect.scoped),
      );

      it.effect("each claude() and codex() may have its own home, environment and label", () =>
        Effect.gen(function* () {
          const root = mkdtempSync(join(tmpdir(), "nest-acp-homes-"));
          const run = (definition: ReturnType<typeof claude>) =>
            Effect.gen(function* () {
              const harness = yield* build(definition);
              const session = yield* harness.open(sessionOptions());
              return { label: harness.label, said: json((yield* reply(session, "hello")).text) };
            });
          const work = yield* run(
            claude({
              command: process.execPath,
              args: [FAKE_ACP],
              homeDir: join(root, "claude-work"),
              env: { FAKE_ACCOUNT: "work" },
              label: "Claude (work)",
            }),
          );
          assert.strictEqual(work.label, "Claude (work)");
          assert.deepInclude(work.said, {
            CLAUDE_CONFIG_DIR: join(root, "claude-work"),
            FAKE_ACCOUNT: "work",
            // Its thinking is shown, summarized, unless the host says otherwise.
            CLAUDE_CODE_THINKING_DISPLAY: "summarized",
          });
          const quiet = yield* run(
            claude({
              command: process.execPath,
              args: [FAKE_ACP],
              env: { CLAUDE_CODE_THINKING_DISPLAY: "omitted" },
            }),
          );
          assert.strictEqual(quiet.said["CLAUDE_CODE_THINKING_DISPLAY"], "omitted");
          const personal = yield* run(
            codex({
              command: process.execPath,
              args: [FAKE_ACP],
              homeDir: join(root, "codex", "personal"),
              label: "Codex (personal)",
            }),
          );
          assert.strictEqual(personal.label, "Codex (personal)");
          assert.strictEqual(personal.said["CODEX_HOME"], join(root, "codex", "personal"));
          assert.isUndefined(personal.said["CLAUDE_CONFIG_DIR"]);
          assert.isUndefined(personal.said["FAKE_ACCOUNT"]);
          assert.isUndefined(personal.said["CLAUDE_CODE_THINKING_DISPLAY"]);
          // Codex starts in no home that is not there: Nest makes it.
          assert.isTrue(existsSync(join(root, "codex", "personal")));
        }).pipe(Effect.scoped),
      );
    },
  );
});
