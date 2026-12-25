// What the Claude preset adds to ACP: how it holds an access (its tool list, its sandbox, and
// the settings that a checkout would otherwise bring), and how it tells its models and sign-in
// without a session (Claude Code's own `initialize`).
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, basename, join } from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Access from "@nest/core/Access";
import type {
  Account,
  Discovery,
  HarnessError,
  ModelInfo,
  SessionOptions,
} from "@nest/core/Harness";
import * as JsonLines from "@nest/core/JsonLines";

import * as ClaudeUsage from "./ClaudeUsage.ts";
import { effortLabel, FAST_MODE, notUsable, onPath } from "./Paths.ts";
import { MESSAGES } from "./Workflows.ts";

// --- access ------------------------------------------------------------------------------------

/** Claude Code's tools that read and search, by the names its `tools` option takes. */
const READ_TOOLS = ["Read", "Grep", "Glob", "TodoWrite"] as const;
/** Its shell and the tool that stops a background shell: in the sandbox. */
export const SHELL_TOOLS = ["Bash", "TaskStop"] as const;
/** Its tools that change files. */
const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;
/** Its tools that reach the network themselves, outside the sandbox. */
const WEB_TOOLS = ["WebFetch", "WebSearch"] as const;

/**
 * Whether Claude Code's sandbox can start here: Seatbelt (`sandbox-exec`) on macOS, bubblewrap
 * and socat on Linux; nothing elsewhere. A sandbox that cannot start fails the session
 * (`failIfUnavailable`), so a session is opened with one only where it can.
 */
export const sandboxAvailable = (platform: NodeJS.Platform = process.platform): boolean =>
  platform === "darwin"
    ? existsSync("/usr/bin/sandbox-exec")
    : platform === "linux"
      ? onPath("bwrap") !== undefined && onPath("socat") !== undefined
      : false;

// What its sandbox was seen to do (Claude Code 2.1.337 on macOS): a command at `read` could not
// write in the workspace, and could read a file outside it and in the user's home.
const READ_REACH =
  "Its commands write nowhere in the workspace, but may in the system's temporary directory, and read whatever the machine's user can; its file tools read only in the workspace and the skills.";
const WORKSPACE_REACH =
  "Its commands write only in the workspace and the system's temporary directory, and read whatever the machine's user can; its file tools stay in the workspace and the skills.";
const ASKS_HOSTS = "Its sandbox asks for each host a command reaches.";

const NO_SANDBOX =
  "Claude Code's sandbox cannot start on this machine, so it has no shell at this level.";

/**
 * Claude Code's table. Below `full`, its tool list holds `none`, and its sandbox the shell's
 * reach at `read` and `workspace` (without a sandbox, or with `shell: false`, the shell is left
 * out). At `full` without a shell, its shell tools are disallowed. Its file tools are
 * held to the working directories by `blockReadsOutsideWorkingDirectories` and
 * `blockWritesOutsideWorkingDirectories`. At `full` it has no closed network.
 */
export const table =
  (sandbox: boolean): Access.Table =>
  (access) => {
    switch (access.level) {
      case "none":
        return Access.held("tools");
      case "read":
      case "workspace":
        if (!access.shell) {
          return Access.held(
            "tools",
            access.level === "read"
              ? "No shell: its file tools read only in the workspace and the skills."
              : "No shell: its file tools read and write only in the workspace and the skills.",
          );
        }
        return sandbox
          ? Access.held(
              "sandbox",
              `${access.level === "read" ? READ_REACH : WORKSPACE_REACH}${access.network ? ` ${ASKS_HOSTS}` : ""}`,
            )
          : Access.held("tools", NO_SANDBOX);
      case "full":
        if (!access.network) {
          return Access.notHeld(
            "At full access its tools reach the network; under best, it runs with the network on.",
          );
        }
        if (!access.shell) {
          return Access.held(
            access.permissions === "auto" ? "tools" : "prompts",
            "No shell: every other tool of its own, with no settings file (no hooks) and no MCP server but Nest's.",
          );
        }
        return access.permissions === "auto"
          ? Access.held("none")
          : Access.held(
              "prompts",
              "It asks only for what the machine's and the project's settings do not allow.",
            );
    }
  };

/** The tools a session at `access` has, by Claude Code's names. */
const toolsFor = (access: Access.Settings, sandbox: boolean): ReadonlyArray<string> => {
  const web = access.network ? WEB_TOOLS : [];
  switch (access.level) {
    case "none":
      return [...web];
    case "read":
      return [...READ_TOOLS, ...(sandbox && access.shell ? SHELL_TOOLS : []), ...web];
    case "workspace":
      return [
        ...READ_TOOLS,
        ...WRITE_TOOLS,
        ...(sandbox && access.shell ? SHELL_TOOLS : []),
        ...web,
      ];
    case "full":
      return [];
  }
};

/** The folders of this machine an administrator's settings for Claude Code are in. */
const SYSTEM = {
  settings:
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code",
  preferences: "/Library/Managed Preferences",
};

/** Where an administrator's settings for Claude Code are, on this machine or as it last fetched them. */
const managedFiles = (
  env: Readonly<Record<string, string | undefined>>,
  { settings, preferences }: typeof SYSTEM,
): { readonly read: ReadonlyArray<string>; readonly opaque: ReadonlyArray<string> } => {
  const plist = "com.anthropic.claudecode.plist";
  return {
    read: [
      join(settings, "managed-settings.json"),
      join(env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), "remote-settings.json"),
    ],
    opaque: [
      join(settings, "managed-settings.d"),
      ...(process.platform === "darwin"
        ? [join(preferences, plist), join(preferences, userInfo().username, plist)]
        : []),
    ],
  };
};

/**
 * Whether an administrator's settings may change what holds a session: they win over the ones
 * Nest opens it with, and may turn the sandbox off, leave commands out of it, or have some asked
 * for. What cannot be read is taken to.
 */
const isManaged = (
  env: Readonly<Record<string, string | undefined>>,
  system: typeof SYSTEM,
): boolean => {
  if (env["CLAUDE_CODE_MANAGED_SETTINGS_PATH"] !== undefined) {
    return true;
  }
  const { read, opaque } = managedFiles(env, system);
  return (
    opaque.some((path) => existsSync(path)) ||
    read.some((path) => {
      if (!existsSync(path)) {
        return false;
      }
      try {
        return /"(?:sandbox|permissions)"/.test(readFileSync(path, "utf8"));
      } catch {
        return true;
      }
    })
  );
};

/**
 * Whether a command a session at `access` asks leave for runs in the sandbox once allowed. With
 * permissions `auto` a sandboxed command does not ask, save one Claude Code cannot analyse: over
 * about 10,000 characters ("Parser aborted"), or with a quoted `$(...)` or variable from one. It
 * asks for the analysis, not for a way out. Seen with Claude Code 2.1.357 on macOS, its API played
 * by a script: each such command, allowed, could not write outside the workspace (nor in it at
 * `read`) or reach a host, also when it asked for `dangerouslyDisableSandbox`. `system` is for
 * tests: this machine may have an administrator's settings.
 */
export const holdsCommand =
  (sandbox: boolean, env: Readonly<Record<string, string | undefined>>, system = SYSTEM) =>
  (access: Access.Settings, tool: string | undefined): boolean =>
    tool === "Bash" &&
    access.level !== "full" &&
    toolsFor(access, sandbox).includes("Bash") &&
    !isManaged(env, system);

/**
 * What a session is told of refusals. The adapter answers every one with "User refused permission
 * to run tool", whoever refused and why, and drops the reason Nest gives it (0.115.0 to 0.119.2),
 * so an agent takes a rule for its user's decision. None where a person may be the one to refuse.
 */
export const refusals = (access: Access.Settings, sandbox: boolean): string | undefined => {
  if (access.permissions !== "auto" || access.level === "full") {
    return undefined;
  }
  const tools = toolsFor(access, sandbox);
  const rules = [
    ...(tools.includes("Read") ? ["reads files only in the workspace and the skills"] : []),
    ...(tools.includes("Write") ? ["changes files only in the workspace"] : []),
    ...(access.network ? [] : ["has no network"]),
  ];
  return [
    'A tool call answered with "User refused permission to run tool" was refused by an automatic rule of this application. No person saw it, and nobody decided against what you are doing.',
    ...(rules.length === 0 ? [] : [`This session ${rules.join(", ")}.`]),
    `Reach the same goal another way before you settle for less${tools.includes("Write") ? ": write a file with the Write tool rather than in a command, or split a long command into short ones" : ""}.`,
  ].join(" ");
};

// --- subagents ---------------------------------------------------------------------------------

/** Claude Code's tool that launches a subagent, and the one that runs many from a script. */
const SUBAGENT_TOOLS = ["Agent", "Workflow"] as const;

/** Claude Code's tools that ask the user: a plan's approval, and a question. */
const PLAN_TOOL = "ExitPlanMode";
const QUESTION_TOOL = "AskUserQuestion";

/** Whether a session's agent is given subagents: asked for, and not at `none`. */
export const hasSubagents = (session: Pick<SessionOptions, "access" | "subagents">): boolean =>
  session.subagents !== undefined && session.subagents !== false && session.access.level !== "none";

/**
 * Subagents in the foreground: the turn waits for them. In the background, as Claude Code runs
 * them by itself, the adapter's prompt is answered before they have done anything, and what they
 * find comes in a turn of the session's own, which is no turn of Nest's. It also takes away
 * background commands.
 */
const FOREGROUND = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } as const;

/** The launches refused below `full`: a copy of the session, and one in a checkout of its own. */
const SUBAGENT_DENY = ["Agent(fork)", "Agent(isolation:worktree)", "Agent(isolation:remote)"];

/**
 * What lets an agent below `full` launch subagents that have no more than it has: one definition
 * of Nest's own, and none of Claude Code's (Explore and Plan, whose tools are Claude Code's
 * choice) nor a fork, which has every tool of its parent. `tools` is the level's list and the
 * agent's own tools, without `Agent`, so a subagent launches none. The session's sandbox,
 * settings and permissions are the subagent's too. An isolated subagent would get a git worktree
 * in the checkout, which is a write: it is refused.
 */
const subagentOptions = (tools: ReadonlyArray<string>, own: ReadonlyArray<string>) => ({
  env: {
    ...FOREGROUND,
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
    CLAUDE_CODE_FORK_SUBAGENT: "0",
  },
  agents: {
    // The name Claude Code takes when a launch names no type.
    "general-purpose": {
      description:
        "Does one task on its own and answers with what it found. It knows only what its prompt says, so give it everything it needs. It has the tools you have to look into the workspace, and cannot launch subagents.",
      prompt:
        "You are a subagent: another agent gave you one task. Do it with the tools you have, and end with a message that answers it, complete in itself: that message is all the other agent gets.",
      tools: [...tools, ...own.map((name) => `mcp__nest__${name}`)],
      model: "inherit",
      background: false,
    },
  },
  deny: SUBAGENT_DENY,
});

/**
 * Claude Code's own subagents below `full`, for a host that asks for them (`builtinSubagents`):
 * Explore, Plan and the rest, with the tools Claude Code gives each of what the session has, and
 * all of Nest's tools the session has.
 */
const builtinSubagentOptions = { env: FOREGROUND, deny: SUBAGENT_DENY } as const;

// --- modes -------------------------------------------------------------------------------------

/**
 * Whether a session at `access` may be put in a permission mode. `default` asks, `plan` changes
 * nothing, and `dontAsk` refuses what it would ask. `acceptEdits` edits without asking, as a
 * session that writes in the workspace without asking does anyway. The others (`auto`,
 * `bypassPermissions`) decide in Nest's place, so they need `full` without prompts.
 */
export const allowsMode = (mode: string, access: Access.Settings): boolean =>
  (access.level === "full" && access.permissions === "auto") ||
  mode === "default" ||
  mode === "plan" ||
  mode === "dontAsk" ||
  (mode === "acceptEdits" && access.level === "workspace" && access.permissions === "auto");

// --- the session's options ---------------------------------------------------------------------

/** The rule that allows every tool of an MCP server, by the name Claude Code gives its tools. */
const mcpRule = (server: string) => `mcp__${server.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}__*`;

/** The folder of a skill, which a session at `read` or `workspace` may read too. */
const skillFolder = (path: string) => (basename(path) === "SKILL.md" ? dirname(path) : path);

/** A session's `_meta`, as the Claude adapter reads it. */
interface Meta {
  readonly claudeCode: {
    /** The Agent SDK's options. */
    readonly options?: object;
    readonly emitRawSDKMessages?: typeof MESSAGES;
  };
}

/**
 * The Claude adapter's options for a session, in its `_meta.claudeCode.options`, which it passes
 * to the Claude Agent SDK. At `full`, none: Claude Code as the machine's user has it; with no
 * shell, `settingSources: []`, `strictMcpConfig` and its shell tools disallowed, since a hook or
 * a stdio MCP server runs commands. Below:
 *
 * - `settingSources: []`: no settings file of the machine's user, of the checkout or local, so
 *   no allow rule, hook, plugin or MCP server that a checkout brings applies;
 * - `strictMcpConfig`: no MCP server but the ones Nest gives (its own), not the user's
 *   (`~/.claude.json`) nor a checkout's `.mcp.json`;
 * - `tools`: only the level's tools (`toolsFor`);
 * - `sandbox` where it can start and the shell is there: commands run in Claude Code's sandbox,
 *   which never lets one out (`allowUnsandboxedCommands: false`), writes nowhere in the
 *   workspace at `read`, and reaches no host with the network off. With permissions `auto`, a
 *   sandboxed command runs without asking (`autoAllowBashIfSandboxed`), save one Claude Code
 *   cannot analyse (`holdsCommand`);
 * - `settings.permissions`: file tools read and write only in the working directories, and read
 *   the skills' folders too;
 * - the `Agent` tool where the agent has subagents, with `subagentOptions`. At `full`, they are
 *   Claude Code's own, in the foreground; with `subagents: false`, its tools for them are
 *   disallowed. With `builtinSubagents`, they are Claude Code's own below `full` too;
 * - `allowedTools`: with permissions `auto`, every tool of the host's own MCP servers, which the
 *   host chose to give. With `ask`, the caller is asked for each;
 * - the tools that ask: `ExitPlanMode` for a session opened with a mode, or that may be put in
 *   plan mode later (`plans`), which without it could never leave it; and `AskUserQuestion` for
 *   one with somebody to ask.
 */
export const sessionMeta =
  (sandbox: boolean, { builtinSubagents = false }: { readonly builtinSubagents?: boolean } = {}) =>
  (
    session: Pick<SessionOptions, "access" | "cwd" | "skills" | "subagents"> &
      Partial<Pick<SessionOptions, "ask" | "mcpServers" | "mode">> & {
        /** Whether the session may be put in plan mode after it opens. */
        readonly plans?: boolean | undefined;
      },
  ): Meta | undefined => {
    const { access } = session;
    const subagents = hasSubagents(session);
    if (access.level === "full") {
      const disallowedTools = [
        ...(access.shell ? [] : SHELL_TOOLS),
        ...(session.subagents === false ? SUBAGENT_TOOLS : []),
      ];
      const options = {
        ...(access.shell ? {} : { settingSources: [], strictMcpConfig: true }),
        ...(disallowedTools.length === 0 ? {} : { disallowedTools }),
        ...(subagents ? { env: FOREGROUND } : {}),
      };
      return Object.keys(options).length === 0 ? undefined : { claudeCode: { options } };
    }
    const tools = toolsFor(access, sandbox);
    const { deny, ...launching } =
      subagents && session.subagents
        ? builtinSubagents
          ? builtinSubagentOptions
          : subagentOptions(tools, session.subagents.tools)
        : { deny: undefined };
    const shell = tools.includes("Bash");
    const servers = session.mcpServers ?? [];
    return {
      claudeCode: {
        options: {
          settingSources: [],
          strictMcpConfig: true,
          tools: [
            ...tools,
            ...(subagents ? ["Agent"] : []),
            ...(session.mode === undefined && session.plans !== true ? [] : [PLAN_TOOL]),
            ...(session.ask === undefined ? [] : [QUESTION_TOOL]),
          ],
          ...(servers.length === 0 || access.permissions !== "auto"
            ? {}
            : { allowedTools: servers.map((server) => mcpRule(server.name)) }),
          ...launching,
          ...(shell
            ? {
                sandbox: {
                  enabled: true,
                  failIfUnavailable: true,
                  allowUnsandboxedCommands: false,
                  autoAllowBashIfSandboxed: access.permissions === "auto",
                  ...(access.level === "read" ? { filesystem: { denyWrite: [session.cwd] } } : {}),
                  ...(access.network
                    ? {}
                    : { network: { allowedDomains: [], strictAllowlist: true } }),
                },
              }
            : {}),
          settings: {
            permissions: {
              blockReadsOutsideWorkingDirectories: true,
              blockWritesOutsideWorkingDirectories: true,
              blockReadsExemptPaths: session.skills.map((skill) => skillFolder(skill.path)),
              ...(deny === undefined ? {} : { deny }),
            },
          },
        },
      },
    };
  };

/** A session's `_meta` with arguments for Claude Code's own command line. */
export const withExtraArgs = (
  meta: Meta | undefined,
  extraArgs: Readonly<Record<string, null>>,
): Meta => ({
  claudeCode: { options: { ...meta?.claudeCode.options, extraArgs } },
});

/**
 * A session's `_meta` that has the adapter pass on what the Agent SDK says of its workflows, for a
 * session whose agent may launch one: at `full`, unless it was given no subagents.
 */
export const withWorkflows = (
  session: Pick<SessionOptions, "access" | "subagents">,
  meta: Meta | undefined,
): Meta | undefined =>
  session.access.level !== "full" || session.subagents === false
    ? meta
    : { claudeCode: { ...meta?.claudeCode, emitRawSDKMessages: MESSAGES } };

// --- discovery ---------------------------------------------------------------------------------

/** What Nest reads of the answer to Claude Code's `initialize` control request. */
const Initialized = Schema.Struct({
  claude_code_version: Schema.optional(Schema.String),
  models: Schema.optional(
    Schema.Array(
      Schema.Struct({
        value: Schema.String,
        /** The model the value runs now, where the value is a name for it (`opus`). */
        resolvedModel: Schema.optional(Schema.NullOr(Schema.String)),
        displayName: Schema.optional(Schema.String),
        description: Schema.optional(Schema.String),
        supportsEffort: Schema.optional(Schema.Boolean),
        supportedEffortLevels: Schema.optional(Schema.Array(Schema.String)),
        supportsFastMode: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  account: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
        apiProvider: Schema.optional(Schema.NullOr(Schema.String)),
        apiKeySource: Schema.optional(Schema.NullOr(Schema.String)),
        email: Schema.optional(Schema.NullOr(Schema.String)),
        organization: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
type Initialized = typeof Initialized.Type;
const decodeInitialized = Schema.decodeUnknownOption(Initialized);

/** What Nest reads of `claude auth status --json`. */
const AuthStatus = Schema.fromJsonString(Schema.Struct({ loggedIn: Schema.Boolean }));
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

/**
 * Whether `initialize`'s account shows a credential, as the Claude adapter judges it: an API key,
 * a subscription, or a provider other than Anthropic's own (Bedrock, Vertex, Foundry).
 */
const signedInBy = (account: Initialized["account"]): boolean =>
  Predicate.isNotNullish(account) &&
  (Predicate.isNotNullish(account.apiKeySource) ||
    Predicate.isNotNullish(account.subscriptionType) ||
    (Predicate.isNotNullish(account.apiProvider) && account.apiProvider !== "firstParty"));

/** A plan as a person knows it: Claude Code says `Claude Max`, and older ones `max`. */
const planName = (plan: string): string =>
  /^claude\b/i.test(plan) ? plan : `Claude ${plan.charAt(0).toUpperCase()}${plan.slice(1)}`;

/** Who the account is, for a person to tell two apart; `undefined` when it does not say. */
const accountOf = (account: Initialized["account"]): Account | undefined => {
  const { email, organization, subscriptionType: plan } = account ?? {};
  const known = {
    ...(Predicate.isNotNullish(email) ? { email } : {}),
    ...(Predicate.isNotNullish(organization) ? { organization } : {}),
    ...(Predicate.isNotNullish(plan) && plan !== "" ? { plan: planName(plan) } : {}),
  };
  return Object.keys(known).length === 0 ? undefined : known;
};

type Listed = NonNullable<Initialized["models"]>[number];

/** The row that points at the model Claude Code runs by itself. */
const DEFAULT = "default";

/** The effort each model runs at when none is asked for, by its row's `value`. */
type DefaultEfforts = ReadonlyMap<string, string>;

/** A row of `initialize` as the model `id`, with its efforts, and fast mode where it has it. */
const modelOf = (
  model: Listed,
  id: string,
  aliases: ReadonlyArray<string>,
  defaults: DefaultEfforts,
): ModelInfo => ({
  id,
  label: model.value === DEFAULT && id !== DEFAULT ? id : (model.displayName ?? model.value),
  ...(aliases.length === 0 ? {} : { aliases }),
  ...(model.description === undefined ? {} : { description: model.description }),
  options: [
    ...(model.supportsEffort === true && (model.supportedEffortLevels ?? []).length > 0
      ? [
          {
            id: "effort",
            label: "Effort",
            values: (model.supportedEffortLevels ?? []).map((level) => ({
              id: level,
              label: effortLabel(level),
            })),
            ...(defaults.has(model.value) ? { default: defaults.get(model.value) } : {}),
          },
        ]
      : []),
    ...(model.supportsFastMode === true ? [FAST_MODE] : []),
  ],
});

/**
 * The models of `initialize`, by the ids they run as (`claude-opus-5-5`), with the values Claude
 * Code lists them by (`opus`) as aliases. The `default` row is an alias of the model it points
 * at. A row that does not say what it runs, or runs what another row does, keeps its value.
 */
export const modelsOf = (
  rows: ReadonlyArray<Listed>,
  defaults: DefaultEfforts = new Map(),
): Pick<Discovery, "models" | "defaultModel"> => {
  const pointer = rows.find((row) => row.value === DEFAULT);
  const others = rows.filter((row) => row !== pointer);
  const taken = new Set(others.map((row) => row.value));
  const named = others.map((row) => {
    const resolved = row.resolvedModel ?? row.value;
    if (resolved === row.value || taken.has(resolved)) {
      return { row, id: row.value };
    }
    taken.add(resolved);
    return { row, id: resolved };
  });
  const runs = pointer?.resolvedModel ?? undefined;
  const target =
    runs === undefined
      ? undefined
      : (named.find(({ id }) => id === runs) ??
        named.find(({ row }) => row.resolvedModel === runs));
  const models = named.map((entry) =>
    modelOf(
      entry.row,
      entry.id,
      [
        ...(entry.id === entry.row.value ? [] : [entry.row.value]),
        ...(entry === target ? [DEFAULT] : []),
      ],
      defaults,
    ),
  );
  if (pointer === undefined) {
    return { models };
  }
  if (target !== undefined) {
    return { models, defaultModel: target.id };
  }
  const id = runs ?? DEFAULT;
  return {
    models: [modelOf(pointer, id, id === DEFAULT ? [] : [DEFAULT], defaults), ...models],
    defaultModel: id,
  };
};

/** What Nest reads of `get_settings`: what the session's next message would run on. */
const Settings = Schema.Struct({
  applied: Schema.Struct({
    model: Schema.String,
    effort: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const decodeSettings = Schema.decodeUnknownOption(Settings);

/**
 * The effort each of `rows` runs at when none is asked for. `initialize` does not say, but a session
 * put on a model does. It is put there by a setting and not by `set_model`, which takes about a
 * second for a model's full id. What Claude Code does not tell is left out: one that does not know
 * the requests, or ends or stalls on them, still has its models listed.
 */
const defaultEfforts = Effect.fnUntraced(function* (
  ask: (request: ClaudeUsage.ControlRequest) => Effect.Effect<ClaudeUsage.Answer, HarnessError>,
  rows: ReadonlyArray<Listed>,
) {
  const found = new Map<string, string>();
  yield* Effect.gen(function* () {
    for (const row of rows) {
      const levels = row.supportsEffort === true ? (row.supportedEffortLevels ?? []) : [];
      if (levels.length === 0) {
        continue;
      }
      const put = yield* ask({ subtype: "apply_flag_settings", settings: { model: row.value } });
      const told = put.ok ? yield* ask({ subtype: "get_settings" }) : put;
      if (!told.ok) {
        return;
      }
      const applied = Option.getOrUndefined(decodeSettings(told.value))?.applied;
      const effort = applied?.effort ?? undefined;
      // Of this model, and not of one it was left on.
      const same = applied?.model === (row.resolvedModel ?? row.value);
      if (same && effort !== undefined && levels.includes(effort)) {
        found.set(row.value, effort);
      }
    }
  }).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
  return found;
});

/** The `claude` to ask. */
export interface Program {
  readonly command: string;
  /** Put before Nest's arguments. */
  readonly args?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** For messages. Default: `Claude Code`. */
  readonly label?: string | undefined;
}

/**
 * Whether `claude auth status --json` says it is signed in; `undefined` when it does not say. It
 * exits with 1 when it is not.
 */
export const signedIn = (
  program: Program,
): Effect.Effect<boolean | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =>
  JsonLines.output({
    command: program.command,
    args: [...(program.args ?? []), "auth", "status", "--json"],
    env: program.env,
    anyExit: true,
  }).pipe(Effect.map((text) => Option.getOrUndefined(decodeAuthStatus(text))?.loggedIn));

/**
 * Asks the machine's `claude` what it is, without a model turn: it starts with nothing it would
 * load or keep (`ClaudeUsage.PROBE_ARGS`), answers `initialize` with its version, its models
 * (`modelsOf`) and its account, says the effort each runs at (`defaultEfforts`), and stops. Where the account shows no credential,
 * `claude auth status --json` says whether it is signed in (`signedIn`).
 */
export const discover = (
  options: Program,
  /** What its sessions are started with besides: with one it does not know, it fails here. */
  args: ReadonlyArray<string> = [],
): Effect.Effect<Discovery, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const label = options.label ?? "Claude Code";
    const answer = yield* ClaudeUsage.control(
      { ...options, args: [...(options.args ?? []), ...args] },
      Effect.fnUntraced(function* (ask) {
        const told = yield* ask({ subtype: "initialize" });
        const initialized = told.ok ? decodeInitialized(told.value) : Option.none();
        const rows = Option.getOrUndefined(initialized)?.models ?? [];
        return { ok: told.ok, initialized, defaults: yield* defaultEfforts(ask, rows) };
      }),
    ).pipe(Effect.option);
    if (Option.isNone(answer) || !answer.value.ok) {
      // Without the arguments themselves, which may hold a secret.
      const given = args.length === 0 ? "" : ", with its launch arguments";
      return notUsable(`${label} did not start to say what it has${given}.`);
    }
    const { initialized, defaults } = answer.value;
    if (Option.isNone(initialized)) {
      return notUsable(`${label} answered with something Nest cannot read.`);
    }
    const { claude_code_version: version, models = [], account } = initialized.value;
    const auth = signedInBy(account)
      ? "signed_in"
      : yield* signedIn(options).pipe(
          Effect.map((loggedIn) =>
            loggedIn === undefined
              ? ("unknown" as const)
              : loggedIn
                ? ("signed_in" as const)
                : ("signed_out" as const),
          ),
        );
    const who = auth === "signed_in" ? accountOf(account) : undefined;
    return {
      installed: true,
      ...(version === undefined ? {} : { version }),
      auth,
      ...(who === undefined ? {} : { account: who }),
      ...(auth === "signed_out"
        ? {
            unavailable: {
              reason: "signed_out" as const,
              message: `${label} is not signed in: run \`claude\` and \`/login\`, or set ANTHROPIC_API_KEY.`,
            },
          }
        : {}),
      ...modelsOf(models, defaults),
      source: "listing",
    } satisfies Discovery;
  });
