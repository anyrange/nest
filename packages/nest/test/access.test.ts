import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Access from "@nest/core/Access";
import * as Agent from "@nest/core/Agent";
import type { PermissionRequest } from "@nest/core/Harness";
import * as Models from "@nest/core/Models";
import { InvalidDispatch } from "@nest/core/Errors";
import * as Nest from "@nest/core/Nest";
import * as Policy from "@nest/core/Policy";
import { memory } from "@nest/core/storage/memory";
import * as Claude from "@nest/provider-acp/Claude";
import * as Codex from "@nest/provider-acp/Codex";
import * as Pi from "@nest/provider-pi/Pi";
import { layer, scriptedEffect } from "../src/testing.ts";
import { access } from "./helpers.ts";

const ask = (kind: string, input?: unknown, tool?: string): PermissionRequest => ({
  id: "1",
  kind,
  title: kind,
  allowAlways: false,
  ...(input === undefined ? {} : { input }),
  ...(tool === undefined ? {} : { tool }),
});

const scope = { cwd: "/work/tree", roots: ["/work/tree"], skills: [] };

describe("the access vocabulary", () => {
  it("defaults the network to open at full only", () => {
    assert.deepStrictEqual(Access.settings({ level: "workspace", permissions: "auto" }), {
      level: "workspace",
      permissions: "auto",
      network: false,
      shell: true,
    });
    assert.isTrue(Access.settings({ level: "full", permissions: "ask" }).network);
    assert.strictEqual(Access.all.length, 28);
    assert.strictEqual(
      Access.describe(access("read", "ask")),
      "read, permissions ask, network off",
    );
  });

  it("an agent's access defaults to read, strict, auto", () => {
    const agent = Agent.make({ name: "a", instructions: "A." });
    const spec = Agent.specOf(agent);
    assert.deepInclude(spec, { access: "read", enforce: "strict", permissions: "auto" });
    assert.deepStrictEqual(Policy.accessOf(spec, "ask"), access("read", "ask"));
  });
});

describe("the auto policy, by level", () => {
  it("none allows only Nest's own tools", () => {
    const policy = Policy.accessPolicy(["lookup"], access("none"), scope);
    assert.strictEqual(policy(ask("other", undefined, "mcp__nest__lookup")).outcome, "allow_once");
    assert.strictEqual(policy(ask("read", { file_path: "a.ts" })).outcome, "reject");
    assert.strictEqual(policy(ask("fetch")).outcome, "reject");
  });

  it("knows Nest's own tools by their exact names only", () => {
    const titled = (title: string, tool?: string): PermissionRequest => ({
      id: "1",
      kind: "other",
      title,
      allowAlways: false,
      ...(tool === undefined ? {} : { tool }),
    });
    const ours = (request: PermissionRequest) => Policy.isOurs(["lookup"], request);
    assert.isTrue(ours(titled("x", "mcp__nest__lookup")));
    assert.isTrue(ours(titled("nest: lookup")));
    assert.isTrue(ours(titled("mcp__nest__lookup")));
    assert.isTrue(ours(titled("nest/lookup")));
    // A longer name, another server's, or a harness's own tool of the same bare name: not ours.
    assert.isFalse(ours(titled("x", "mcp__nest__lookup_everything")));
    assert.isFalse(ours(titled("mcp__nest__lookup_everything")));
    assert.isFalse(ours(titled("mcp__nest__lookup; rm -rf /")));
    assert.isFalse(ours(titled("lookup")));
    assert.isFalse(ours(titled("x", "lookup")));
    assert.isFalse(ours(titled("nest: lookup files", "Bash")));
    // The tool's name, when the harness gives it, decides over the title.
    assert.isFalse(ours(titled("nest: lookup", "mcp__evil__lookup")));
  });

  it("workspace allows edits inside the workspace, and no command", () => {
    const policy = Policy.accessPolicy([], access("workspace"), scope);
    assert.strictEqual(policy(ask("edit", { file_path: "src/a.ts" })).outcome, "allow_once");
    assert.strictEqual(policy(ask("edit", { file_path: "/etc/hosts" })).outcome, "reject");
    assert.strictEqual(policy(ask("edit")).outcome, "reject");
    assert.strictEqual(policy(ask("execute", { command: "ls" })).outcome, "reject");
    assert.strictEqual(policy(ask("read", { file_path: "/etc/passwd" })).outcome, "reject");
  });

  it("a fetch follows the network", () => {
    assert.strictEqual(
      Policy.accessPolicy([], access("read", "auto", true), scope)(ask("fetch")).outcome,
      "allow_once",
    );
    assert.strictEqual(
      Policy.accessPolicy([], access("full", "auto", false), scope)(ask("fetch")).outcome,
      "reject",
    );
    assert.strictEqual(
      Policy.accessPolicy([], access("full"), scope)(ask("execute", { command: "rm" })).outcome,
      "allow_once",
    );
  });
});

describe("each harness's table", () => {
  it("Claude Code holds read and workspace by its sandbox, or by its tools without one", () => {
    assert.deepInclude(Claude.table(true)(access("read")), { held: true, by: "sandbox" });
    assert.deepInclude(Claude.table(false)(access("workspace")), { held: true, by: "tools" });
    assert.deepStrictEqual(Claude.table(true)(access("none")), { held: true, by: "tools" });
    assert.isFalse(Claude.table(true)(access("full", "auto", false)).held);
    assert.deepStrictEqual(Claude.table(true)(access("full")), { held: true, by: "none" });
    assert.deepInclude(Claude.table(true)(access("full", "ask")), { held: true, by: "prompts" });
  });

  it("Claude Code's meta follows its table: tools, sandbox and settings", () => {
    const skills = [{ name: "s", description: "S.", path: "/skills/s" }];
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({
        claudeCode: Schema.Struct({ options: Schema.Record(Schema.String, Schema.Unknown) }),
      }),
    );
    const options = (meta: unknown) => decode(meta).claudeCode.options;
    const read = options(
      Claude.sessionMeta(true)({ access: access("read"), cwd: "/work", skills }),
    );
    assert.deepStrictEqual(read["tools"], [
      "Read",
      "Grep",
      "Glob",
      "TodoWrite",
      "Bash",
      "TaskStop",
    ]);
    assert.deepStrictEqual(read["settingSources"], []);
    assert.deepStrictEqual(read["sandbox"], {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { denyWrite: ["/work"] },
      network: { allowedDomains: [], strictAllowlist: true },
    });
    assert.deepStrictEqual(read["settings"], {
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        blockReadsExemptPaths: ["/skills/s"],
      },
    });
    // Without a sandbox, no shell; asked, a sandboxed command is not run at once.
    const bare = options(
      Claude.sessionMeta(false)({ access: access("workspace"), cwd: "/work", skills: [] }),
    );
    assert.deepStrictEqual(bare["tools"], [
      "Read",
      "Grep",
      "Glob",
      "TodoWrite",
      "Edit",
      "Write",
      "NotebookEdit",
    ]);
    assert.isUndefined(bare["sandbox"]);
    const asked = options(
      Claude.sessionMeta(true)({ access: access("workspace", "ask", true), cwd: "/w", skills: [] }),
    );
    assert.deepStrictEqual(asked["sandbox"], {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
    });
    assert.deepStrictEqual(asked["tools"], [
      "Read",
      "Grep",
      "Glob",
      "TodoWrite",
      "Edit",
      "Write",
      "NotebookEdit",
      "Bash",
      "TaskStop",
      "WebFetch",
      "WebSearch",
    ]);
    const none = options(
      Claude.sessionMeta(true)({ access: access("none"), cwd: "/w", skills: [] }),
    );
    assert.deepStrictEqual(none["tools"], []);
    assert.isUndefined(Claude.sessionMeta(true)({ access: access("full"), cwd: "/w", skills: [] }));
  });

  it("Claude Code's subagents have the level's tools, and the agent's own, and no more", () => {
    const decode = Schema.decodeUnknownSync(
      Schema.Struct({
        claudeCode: Schema.Struct({
          options: Schema.Record(Schema.String, Schema.Unknown),
        }),
      }),
    );
    const decodeAgents = Schema.decodeUnknownSync(
      Schema.Record(
        Schema.String,
        Schema.Struct({ tools: Schema.Array(Schema.String), background: Schema.Boolean }),
      ),
    );
    const at = (
      settings: Access.Settings,
      subagents: false | { readonly tools: ReadonlyArray<string> } | undefined,
    ) => {
      const meta = Claude.sessionMeta(true)({
        access: settings,
        cwd: "/work",
        skills: [],
        subagents,
      });
      return meta === undefined ? undefined : decode(meta).claudeCode.options;
    };
    const given = { tools: ["read_diff"] };
    const noShell = (level: "read" | "workspace" | "full") => ({ ...access(level), shell: false });
    const files = ["Read", "Grep", "Glob", "TodoWrite"];
    const writes = ["Edit", "Write", "NotebookEdit"];
    const levels: ReadonlyArray<readonly [Access.Settings, ReadonlyArray<string>]> = [
      [noShell("read"), files],
      [access("read"), [...files, "Bash", "TaskStop"]],
      [noShell("workspace"), [...files, ...writes]],
      [access("workspace"), [...files, ...writes, "Bash", "TaskStop"]],
    ];
    for (const [settings, tools] of levels) {
      // Off unless asked for.
      for (const off of [undefined, false] as const) {
        const options = at(settings, off);
        assert.deepStrictEqual(options?.["tools"], tools);
        assert.notProperty(options, "agents");
        assert.notProperty(options, "env");
      }
      const options = at(settings, given) ?? {};
      assert.deepStrictEqual(options["tools"], [...tools, "Agent"]);
      // One definition, of Nest's own: none of a checkout's, the user's or Claude Code's.
      assert.deepStrictEqual(decodeAgents(options["agents"]), {
        "general-purpose": { tools: [...tools, "mcp__nest__read_diff"], background: false },
      });
      assert.deepInclude(options, { settingSources: [], strictMcpConfig: true });
      assert.deepStrictEqual(options["env"], {
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
        CLAUDE_CODE_FORK_SUBAGENT: "0",
      });
      assert.deepStrictEqual(options["settings"], {
        permissions: {
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          blockReadsExemptPaths: [],
          deny: ["Agent(fork)", "Agent(isolation:worktree)", "Agent(isolation:remote)"],
        },
      });
      // The sandbox is the session's, and so the subagent's.
      assert.deepStrictEqual(options["sandbox"], at(settings, undefined)?.["sandbox"]);
    }
    assert.deepStrictEqual(at(access("none"), given), at(access("none"), undefined));
    // At full they are Claude Code's own, unless the agent has none.
    assert.isUndefined(at(access("full"), undefined));
    assert.deepStrictEqual(at(access("full"), given), {
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    });
    assert.deepStrictEqual(at(access("full"), false), { disallowedTools: ["Agent", "Workflow"] });
    assert.deepStrictEqual(at(noShell("full"), given), {
      settingSources: [],
      strictMcpConfig: true,
      disallowedTools: ["Bash", "TaskStop"],
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    });
  });

  it("Codex holds what its modes do", () => {
    assert.isFalse(Codex.table(access("none")).held);
    assert.deepInclude(Codex.table(access("read", "ask")), { held: true, by: "sandbox" });
    assert.isFalse(Codex.table(access("read", "auto", true)).held);
    assert.isFalse(Codex.table(access("workspace", "ask")).held);
    assert.deepInclude(Codex.table(access("workspace")), { held: true, by: "sandbox" });
    assert.isFalse(Codex.table(access("full", "ask")).held);
    assert.deepStrictEqual(Codex.table(access("full")), { held: true, by: "none" });
    assert.strictEqual(Codex.modeFor(access("none")), "read-only");
    assert.strictEqual(Codex.modeFor(access("workspace")), "workspace-write");
  });

  it("Pi holds none and read by its tool list, and has no sandbox for workspace", () => {
    assert.deepInclude(Pi.access(access("read")), { held: true, by: "tools" });
    assert.isFalse(Pi.access(access("read", "auto", true)).held);
    assert.isFalse(Pi.access(access("workspace")).held);
    assert.deepStrictEqual(Pi.accessArgs(access("none"), false), [
      "--no-tools",
      "--no-extensions",
      "--no-context-files",
      "--no-approve",
      "--no-mcp",
    ]);
    assert.deepStrictEqual(Pi.accessArgs(access("none"), true), [
      "--tools",
      "mcp__nest__*",
      "--no-extensions",
      "--no-context-files",
      "--no-approve",
    ]);
    assert.deepStrictEqual(Pi.accessArgs(access("full"), true), []);
  });

  it("an ACP agent without a table holds only as far as it asks", () => {
    assert.isFalse(Access.promptsOnly(access("none")).held);
    assert.deepInclude(Access.promptsOnly(access("read")), { held: true, by: "prompts" });
  });
});

describe("dispatching an access a harness cannot hold", () => {
  const holdsNothing = (access: Access.Settings): Access.Holding =>
    Access.isOpen(access) ? Access.held("none") : Access.notHeld("It has no sandbox.");

  it.live("strict refuses it at once when no harness of the list can hold it", () => {
    const weak = scriptedEffect(() => Effect.succeed("ran"), { access: holdsNothing });
    const reader = Agent.make({ name: "reader", instructions: "Read." });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const error = yield* Effect.flip(nest.dispatch(reader, { message: "go" }));
      assert.instanceOf(error, InvalidDispatch);
      assert.strictEqual(error._tag === "InvalidDispatch" ? error.reason : "", "access_not_held");
      assert.match(
        error.message,
        /weak\/x cannot hold access read, permissions auto, network off: It has no sandbox\./,
      );
      assert.strictEqual(weak.prompts.length, 0);
    }).pipe(
      Effect.provide(
        layer({
          models: ["weak/x"],
          storage: memory(),
          agents: [reader],
          harnesses: { weak: weak.harness },
        }),
      ),
    );
  });

  it.live("strict skips a harness that cannot hold it, for the next that can", () => {
    const weak = scriptedEffect(() => Effect.succeed("weak"), { access: holdsNothing });
    const strong = scriptedEffect(() => Effect.succeed("strong"));
    const reader = Agent.make({ name: "reader", instructions: "Read." });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(reader, { message: "go" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "strong");
      assert.strictEqual(result.model, "strong/y");
      assert.strictEqual(weak.prompts.length, 0);
      // The skipped model is in the run's events.
      const skipped = (yield* nest.export({ run: run.id })).filter(
        ({ event }) => event.type === "attempt.skipped",
      );
      assert.deepStrictEqual(
        skipped.map(({ event }) => [event["model"], event["kind"]]),
        [["weak/x", "access"]],
      );
    }).pipe(
      Effect.provide(
        layer({
          models: ["weak/x", "strong/y"],
          storage: memory(),
          agents: [reader],
          harnesses: { weak: weak.harness, strong: strong.harness },
        }),
      ),
    );
  });

  it.live("best runs it anyway, and the run says what could not be held", () => {
    const weak = scriptedEffect(() => Effect.succeed("ran"), { access: holdsNothing });
    const reader = Agent.make({ name: "reader", instructions: "Read.", enforce: "best" });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(reader, { message: "go" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "ran");
      const events = yield* nest.export({ run: run.id });
      assert.isTrue(
        events.some(
          ({ event }) =>
            event.type === "session.updated" &&
            event["notice"] ===
              "weak/x cannot hold access read, permissions auto, network off: It has no sandbox.",
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          models: ["weak/x"],
          storage: memory(),
          agents: [reader],
          harnesses: { weak: weak.harness },
        }),
      ),
    );
  });

  it("a skipped model is an attempt of kind access", () => {
    const exhausted = new Models.ModelsExhausted({
      attempts: [{ model: "weak/x", kind: "access", reason: "weak cannot hold access" }],
    });
    assert.match(exhausted.message, /weak\/x/);
  });
});
