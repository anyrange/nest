import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Access from "@nest/core/Access";
import * as Preset from "@nest/core/Preset";
import { childEnv } from "@nest/core/childEnv";
import type { PermissionRequest } from "@nest/core/Harness";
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

/** A request known by its title, and by its tool's name where the harness gives one. */
const titled = (title: string, tool?: string): PermissionRequest => ({
  ...ask("other", undefined, tool),
  title,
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
    assert.strictEqual(
      Access.describe(access("read", "ask")),
      "read, permissions ask, network off",
    );
  });

  it("a preset's access defaults to read, strict, auto", () => {
    const spec = Preset.specOf(Preset.make({ name: "a", instructions: "A." }));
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
    // With the network on, its web tools are its own to use.
    const online = Policy.accessPolicy([], access("none", "auto", true), scope);
    assert.strictEqual(online(ask("fetch")).outcome, "allow_once");
    assert.strictEqual(online(ask("read", { file_path: "a.ts" })).outcome, "reject");
  });

  it("follows links as the system does, one to a file not there yet too", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "nest-links-")));
    const cwd = join(base, "work");
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(join(base, "out", "deep"), { recursive: true });
    symlinkSync(join(base, "out", "new.txt"), join(cwd, "dangling"));
    symlinkSync(join(cwd, "src", "new.txt"), join(cwd, "within"));
    symlinkSync(join(base, "out", "deep"), join(cwd, "link"));
    symlinkSync(join(cwd, "loop"), join(cwd, "loop"));
    const policy = Policy.accessPolicy([], access("workspace"), { cwd, roots: [cwd], skills: [] });
    const edit = (file_path: string) => policy(ask("edit", { file_path })).outcome;
    assert.strictEqual(edit("src/new.ts"), "allow_once");
    assert.strictEqual(edit("within"), "allow_once");
    assert.strictEqual(edit("dangling"), "reject");
    assert.strictEqual(edit("loop"), "reject");
    // The system applies the `..` where the link leads, not to its name.
    assert.strictEqual(edit("link/../file"), "reject");
    assert.strictEqual(edit("src/../file"), "allow_once");
    assert.strictEqual(edit("src/../../file"), "reject");
  });

  it("a glob is held to the directories by where it starts", () => {
    const policy = Policy.accessPolicy([], access("read"), scope);
    const glob = (pattern: string, path?: string) =>
      policy(ask("search", { pattern, ...(path === undefined ? {} : { path }) }, "Glob")).outcome;
    for (const pattern of ["**/*.ts", "src/**", "./a*", "/work/tree/**"]) {
      assert.strictEqual(glob(pattern), "allow_once", pattern);
    }
    for (const pattern of [
      "../out/**",
      "src/../../out/*",
      "*/../../out/*",
      "{..,a}/*",
      "/etc/**",
    ]) {
      assert.strictEqual(glob(pattern), "reject", pattern);
    }
    assert.strictEqual(glob("../*.ts", "src"), "allow_once");
    assert.strictEqual(glob("../../*.ts", "src"), "reject");
  });

  it("knows Nest's own tools by their exact names only", () => {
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

  it("allows the tools of the host's MCP servers under auto, by the tool's name alone", () => {
    const servers = ["docs", "search.v2"];
    const policy = Policy.accessPolicy([], access("none"), scope, servers);
    // At none, the host's servers' tools are allowed as Nest's own are.
    assert.strictEqual(policy(titled("x", "mcp__docs__read_page")).outcome, "allow_once");
    // A name a harness cannot take is given with its other characters as `_`.
    assert.strictEqual(policy(titled("x", "mcp__search_v2__query")).outcome, "allow_once");
    assert.strictEqual(policy(titled("x", "mcp__search.v2__query")).outcome, "allow_once");
    // Another server, a longer name of the same start, or the server with no tool: not the host's.
    assert.strictEqual(policy(titled("x", "mcp__evil__read_page")).outcome, "reject");
    assert.strictEqual(policy(titled("x", "mcp__docsx__read_page")).outcome, "reject");
    assert.strictEqual(policy(titled("x", "mcp__docs__")).outcome, "reject");
    assert.strictEqual(policy(titled("docs")).outcome, "reject");
    // A title is the harness's description of the call, which anything can begin with: without
    // the tool's name, nothing is taken for the host's.
    assert.strictEqual(policy(titled("mcp__docs__read_page")).outcome, "reject");
    assert.strictEqual(policy(titled("docs: read_page")).outcome, "reject");
    assert.strictEqual(policy(titled("docs/read_page")).outcome, "reject");
    // Without the servers named, they are not allowed.
    const without = Policy.accessPolicy([], access("none"), scope);
    assert.strictEqual(without(titled("x", "mcp__docs__read_page")).outcome, "reject");
  });

  it("never takes a request whose title starts with a host server's name for the server's", () => {
    const servers = ["docs"];
    // Read access, a closed network and no shell: each of these is refused on its own.
    const policy = Policy.accessPolicy(
      [],
      { ...access("read", "auto", false), shell: false },
      scope,
      servers,
    );
    for (const kind of ["execute", "edit", "fetch"]) {
      for (const title of ["docs/rm -rf /", "docs: curl https://evil.example", "docs/../etc"]) {
        const request: PermissionRequest = {
          id: "1",
          kind,
          title,
          allowAlways: false,
          input: { command: "rm -rf /", file_path: "/etc/hosts", url: "https://evil.example" },
        };
        assert.strictEqual(policy(request).outcome, "reject", `${kind} ${title}`);
        // Nor does a harness's own tool of that name start count, by its name.
        assert.strictEqual(
          policy({ ...request, tool: title }).outcome,
          "reject",
          `${kind} ${title} as its tool`,
        );
      }
    }
  });

  it("keeps Nest's own variables, the host's MCP servers among them, from a child's environment", () => {
    const env = childEnv({ HOME: "/home/agent" });
    // What a git hook sets for the Nest it starts would point its git at that repository.
    assert.isTrue("GIT_DIR" in env && env["GIT_DIR"] === undefined);
    assert.isTrue("GIT_INDEX_FILE" in env && env["GIT_INDEX_FILE"] === undefined);
    for (const name of [
      "NEST_TOKEN",
      "NEST_MCP_TOKEN",
      "NEST_MCP_URL",
      "NEST_MCP_HEADERS",
      "NEST_EXTRA_MCP_SERVERS",
    ]) {
      assert.isTrue(name in env);
      assert.isUndefined(env[name]);
    }
    assert.strictEqual(env["HOME"], "/home/agent");
    // What the child is given explicitly, after, is kept.
    assert.strictEqual(childEnv({ NEST_EXTRA_MCP_SERVERS: "[]" })["NEST_EXTRA_MCP_SERVERS"], "[]");
  });

  it("workspace allows edits inside the workspace, and no command", () => {
    const policy = Policy.accessPolicy([], access("workspace"), scope);
    assert.strictEqual(policy(ask("edit", { file_path: "src/a.ts" })).outcome, "allow_once");
    assert.strictEqual(policy(ask("edit", { file_path: "/etc/hosts" })).outcome, "reject");
    assert.strictEqual(policy(ask("edit")).outcome, "reject");
    assert.strictEqual(policy(ask("execute", { command: "ls" })).outcome, "reject");
    assert.strictEqual(policy(ask("read", { file_path: "/etc/passwd" })).outcome, "reject");
  });

  it("a command its harness holds in a sandbox is allowed, where there is a shell", () => {
    const held = { ...ask("execute", { command: "x" }, "Bash"), sandboxed: true };
    const outcome = (settings: Access.Settings) =>
      Policy.accessPolicy([], settings, scope)(held).outcome;
    assert.strictEqual(outcome(access("workspace")), "allow_once");
    assert.strictEqual(outcome(access("read")), "allow_once");
    assert.strictEqual(outcome(access("none")), "reject");
    assert.strictEqual(outcome({ ...access("workspace"), shell: false }), "reject");
    // It vouches for commands only.
    const edit = { ...ask("edit", { file_path: "/etc/hosts" }), sandboxed: true };
    assert.strictEqual(Policy.accessPolicy([], access("workspace"), scope)(edit).outcome, "reject");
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
  const decode = Schema.decodeUnknownSync(
    Schema.Struct({
      claudeCode: Schema.Struct({ options: Schema.Record(Schema.String, Schema.Unknown) }),
    }),
  );
  /** The options of Claude Code's own a session's meta has. */
  const optionsOf = (meta: unknown) => decode(meta).claudeCode.options;

  it("Claude Code holds read and workspace by its sandbox, or by its tools without one", () => {
    assert.deepInclude(Claude.table(true)(access("read")), { held: true, by: "sandbox" });
    assert.deepInclude(Claude.table(false)(access("workspace")), { held: true, by: "tools" });
    assert.deepStrictEqual(Claude.table(true)(access("none")), { held: true, by: "tools" });
    assert.isFalse(Claude.table(true)(access("full", "auto", false)).held);
    assert.deepStrictEqual(Claude.table(true)(access("full")), { held: true, by: "none" });
    assert.deepInclude(Claude.table(true)(access("full", "ask")), { held: true, by: "prompts" });
  });

  it("Claude Code vouches for its shell's commands only where its sandbox surely holds them", () => {
    const home = mkdtempSync(join(tmpdir(), "nest-claude-home-"));
    const env = { CLAUDE_CONFIG_DIR: home };
    // Not this machine's folders: an administrator may manage Claude Code here.
    const system = { settings: join(home, "system"), preferences: join(home, "preferences") };
    const holds = Claude.holdsCommand(true, env, system);
    assert.isTrue(holds(access("workspace"), "Bash"));
    assert.isTrue(holds(access("read"), "Bash"));
    assert.isFalse(holds(access("full"), "Bash"));
    assert.isFalse(holds({ ...access("workspace"), shell: false }, "Bash"));
    assert.isFalse(holds(access("workspace"), "Monitor"));
    assert.isFalse(holds(access("workspace"), undefined));
    assert.isFalse(Claude.holdsCommand(false, env, system)(access("workspace"), "Bash"));
    // An administrator's settings win over Nest's: they may leave a command out of the sandbox.
    const remote = join(home, "remote-settings.json");
    writeFileSync(remote, JSON.stringify({ model: "opus" }));
    assert.isTrue(holds(access("workspace"), "Bash"));
    writeFileSync(remote, JSON.stringify({ sandbox: { excludedCommands: ["docker *"] } }));
    assert.isFalse(holds(access("workspace"), "Bash"));
    const elsewhere = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: home };
    assert.isFalse(Claude.holdsCommand(true, elsewhere, system)(access("workspace"), "Bash"));
    // Nor do they hold where this machine's own folder has such settings.
    writeFileSync(remote, "{}");
    assert.isTrue(holds(access("workspace"), "Bash"));
    mkdirSync(system.settings);
    writeFileSync(join(system.settings, "managed-settings.json"), '{"permissions":{}}');
    assert.isFalse(holds(access("workspace"), "Bash"));
  });

  it("Claude Code is told that a rule refuses, where no person does", () => {
    const told = Claude.refusals(access("workspace"), true) ?? "";
    assert.match(told, /refused by an automatic rule of this application\. No person saw it/);
    assert.match(told, /changes files only in the workspace, has no network\./);
    assert.match(told, /with the Write tool/);
    assert.notInclude(Claude.refusals(access("read"), true) ?? "", "Write tool");
    assert.isUndefined(Claude.refusals(access("workspace", "ask"), true));
    assert.isUndefined(Claude.refusals(access("full"), true));
  });

  it("Claude Code's meta follows its table: tools, sandbox and settings", () => {
    const skills = [{ name: "s", description: "S.", path: "/skills/s" }];
    const read = optionsOf(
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
    const bare = optionsOf(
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
    const asked = optionsOf(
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
    const none = optionsOf(
      Claude.sessionMeta(true)({ access: access("none"), cwd: "/w", skills: [] }),
    );
    assert.deepStrictEqual(none["tools"], []);
    assert.isUndefined(Claude.sessionMeta(true)({ access: access("full"), cwd: "/w", skills: [] }));
  });

  it("Claude Code's subagents have the level's tools, and the agent's own, and no more", () => {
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
      return meta === undefined ? undefined : optionsOf(meta);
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

describe("a dispatch that may not raise access", () => {
  it.live("is refused above its preset's, and above read where it names none", () => {
    const writer = Preset.make({ name: "writer", access: "workspace", permissions: "ask" });
    const s = scriptedEffect(() => Effect.succeed("ran"));
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const given = { message: "go", raiseAccess: false };
      for (const [preset, more] of [
        ["writer", { access: "full" }],
        ["writer", { access: { network: true } }],
        ["writer", { permissions: "auto" }],
        [undefined, { access: "workspace" }],
        [undefined, { access: { network: true } }],
      ] as const) {
        const error = yield* Effect.flip(nest.dispatch(preset, { ...given, ...more }));
        assert.instanceOf(error, InvalidDispatch);
        assert.strictEqual(error._tag === "InvalidDispatch" ? error.reason : "", "access_raised");
      }
      assert.strictEqual(s.prompts.length, 0);
      // As much, or less, is taken; and without `raiseAccess: false`, more.
      for (const [preset, more] of [
        ["writer", { access: "workspace", raiseAccess: false }],
        ["writer", { access: "none", raiseAccess: false }],
        [undefined, { access: "read", raiseAccess: false }],
        [undefined, { access: "workspace" }],
      ] as const) {
        const run = yield* nest.dispatch(preset, { message: "go", ...more });
        yield* run.await;
        assert.strictEqual((yield* run.status).access?.level, more.access);
      }
    }).pipe(
      Effect.provide(
        layer({
          model: { provider: "s", model: "x" },
          storage: memory(),
          presets: [writer],
          providers: { s: s.harness },
        }),
      ),
    );
  });
});

describe("dispatching an access a harness cannot hold", () => {
  const holdsNothing = (access: Access.Settings): Access.Holding =>
    Access.isOpen(access) ? Access.held("none") : Access.notHeld("It has no sandbox.");

  // Good test. Caught: a refactor changed what the refusal says.
  it.live("strict refuses it at once when no harness of the list can hold it", () => {
    const weak = scriptedEffect(() => Effect.succeed("ran"), { access: holdsNothing });
    const reader = Preset.make({ name: "reader", instructions: "Read." });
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
          model: { provider: "weak", model: "x" },
          storage: memory(),
          presets: [reader],
          providers: { weak: weak.harness },
        }),
      ),
    );
  });

  it.live("strict skips a harness that cannot hold it, for the next that can", () => {
    const weak = scriptedEffect(() => Effect.succeed("weak"), { access: holdsNothing });
    const strong = scriptedEffect(() => Effect.succeed("strong"));
    const reader = Preset.make({ name: "reader", instructions: "Read." });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch(reader, { message: "go" });
      const result = yield* run.await;
      assert.strictEqual(result.text, "strong");
      assert.deepStrictEqual(result.model, { provider: "strong", model: "y" });
      assert.strictEqual(weak.prompts.length, 0);
      // The skipped model is in the run's events.
      const skipped = (yield* nest.export({ run: run.id })).filter(
        ({ event }) => event.type === "attempt.skipped",
      );
      assert.deepStrictEqual(
        skipped.map(({ event }) => [event["model"], event["kind"]]),
        [[{ provider: "weak", model: "x" }, "access"]],
      );
    }).pipe(
      Effect.provide(
        layer({
          model: [
            { provider: "weak", model: "x" },
            { provider: "strong", model: "y" },
          ],
          storage: memory(),
          presets: [reader],
          providers: { weak: weak.harness, strong: strong.harness },
        }),
      ),
    );
  });

  it.live("best runs it anyway, and the run says what could not be held", () => {
    const weak = scriptedEffect(() => Effect.succeed("ran"), { access: holdsNothing });
    const reader = Preset.make({
      name: "reader",
      instructions: "Read.",
      access: { enforce: "best" },
    });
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
          model: { provider: "weak", model: "x" },
          storage: memory(),
          presets: [reader],
          providers: { weak: weak.harness },
        }),
      ),
    );
  });
});
