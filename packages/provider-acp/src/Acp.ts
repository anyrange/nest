// A harness that runs a coding agent over the Agent Client Protocol: one agent process for each
// kind of session it opens (with subagents or not, with questions or not), started on the first of
// them and again if it dies. The presets `claude` and `codex` run the ACP adapters of Claude Code
// and Codex, and `antigravity` its own ACP server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  attachmentLines,
  attachmentName,
  bounded,
  boundedText,
  classifyFailure,
  ContentBlock,
  contentText,
  HarnessError,
  define,
  turn,
} from "@nest/core/Harness";
import type {
  Attachment,
  Background,
  Build,
  Capabilities as HarnessCapabilities,
  CompactionResult,
  Decision,
  Definition,
  Discovery,
  Harness,
  Input,
  McpEndpoint,
  McpServerConfig,
  ModelInfo,
  ModelSetting,
  PlanStep,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  Session,
  SessionEvent,
  SessionOptions,
  SlashCommand,
  Turn,
} from "@nest/core/Harness";
import * as Access from "@nest/core/Access";
import { debugTopics } from "@nest/core/JsonLines";
import * as Models from "@nest/core/Models";
import * as Stderr from "@nest/core/Stderr";
import * as Auth from "@nest/core/Auth";
import * as AcpAuth from "./AcpAuth.ts";
import * as Antigravity from "./Antigravity.ts";
import * as AntigravityAuth from "./AntigravityAuth.ts";
import * as Claude from "./Claude.ts";
import * as ClaudeAuth from "./ClaudeAuth.ts";
import * as ClaudeUsage from "./ClaudeUsage.ts";
import * as Codex from "./Codex.ts";
import * as CodexAuth from "./CodexAuth.ts";
import * as CodexHome from "./CodexHome.ts";
import * as CodexUsage from "./CodexUsage.ts";
import * as JsonRpc from "./JsonRpc.ts";
import * as LaunchArgs from "./LaunchArgs.ts";
import * as Workflows from "./Workflows.ts";
import { effortLabel, findable, notUsable, onPath } from "./Paths.ts";

export interface AcpOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** For messages. Default: the command. */
  readonly label?: string | undefined;
  /**
   * The session mode to set on every session, where the agent has it. Nest answers permission
   * requests only if the agent asks: the Claude preset sets `default` ("always ask"), as its own
   * default is `auto`, in which Claude decides without asking.
   */
  readonly mode?: string | undefined;
}

export interface ClaudeOptions extends Partial<AcpOptions> {
  /**
   * Where this Claude Code keeps its sign-in, settings and sessions (its `CLAUDE_CONFIG_DIR`),
   * instead of `~/.claude`: give two harnesses one each to run two accounts side by side.
   */
  readonly homeDir?: string | undefined;
  /**
   * What `claude` itself is started with for a session, as on its command line (`["--chrome"]`),
   * where `args` is its adapter's. Not what a run or Nest says: its access, model or session.
   */
  readonly launchArgs?: ReadonlyArray<string> | undefined;
  /**
   * Below `full`, whether an agent with subagents gets Claude Code's own (Explore, Plan and the
   * rest) instead of the one Nest defines, which has no more than the agent has. Claude Code
   * chooses their tools, and they reach every one of Nest's tools the session has. At `full`
   * they are always Claude Code's own. Default: false.
   */
  readonly builtinSubagents?: boolean | undefined;
}

export interface CodexOptions extends Partial<AcpOptions> {
  /**
   * Where this Codex keeps its sign-in, config and sessions (its `CODEX_HOME`), instead of
   * `~/.codex`; created if it is not there. Give two harnesses one each to run two accounts side
   * by side.
   */
  readonly homeDir?: string | undefined;
  /**
   * A home for this account's sign-in alone: the sessions, the config and all else are `homeDir`'s
   * (or `~/.codex`'s), by links to it made here. Two accounts then have the same threads. A folder
   * that is new or empty, apart from the other.
   */
  readonly accountHomeDir?: string | undefined;
  /**
   * What `codex app-server` is started with (`["-c", "model_provider=azure"]`), where `args` is its
   * adapter's. Not on Windows, where the adapter has no way to give it them.
   */
  readonly launchArgs?: ReadonlyArray<string> | undefined;
}

export interface AntigravityOptions extends Omit<Partial<AcpOptions>, "command"> {
  /** The `agy` to run. Default: the one on the `PATH`. */
  readonly command?: string | undefined;
  /**
   * Where this Antigravity keeps its sign-in, settings and sessions. Default:
   * `$NEST_HOME/antigravity` (`~/.nest/antigravity`), apart from your own `agy`'s: give two
   * harnesses one each to run two accounts side by side.
   */
  readonly homeDir?: string | undefined;
  /**
   * How it is signed in: with a Google account, by Google's page, or on the key in its `env`,
   * `GEMINI_API_KEY` (`gemini-api-key`) or `GOOGLE_API_KEY` (`agent-platform`). A key of another
   * method is then left out. Default: on the key it is given, else with a Google account.
   */
  readonly signInMethod?: Antigravity.SignInMethod | undefined;
}

// What Nest reads of ACP's messages. The agent may send more; it is ignored.

const Capabilities = Schema.Struct({
  loadSession: Schema.optional(Schema.NullOr(Schema.Boolean)),
  mcpCapabilities: Schema.optional(
    Schema.NullOr(Schema.Struct({ http: Schema.optional(Schema.NullOr(Schema.Boolean)) })),
  ),
  /** The content blocks a prompt may have beside text and `resource_link`. */
  promptCapabilities: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        image: Schema.optional(Schema.NullOr(Schema.Boolean)),
        audio: Schema.optional(Schema.NullOr(Schema.Boolean)),
        embeddedContext: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  sessionCapabilities: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        systemPrompt: Schema.optional(Schema.Unknown),
        fork: Schema.optional(Schema.Unknown),
        resume: Schema.optional(Schema.Unknown),
        close: Schema.optional(Schema.Unknown),
        /** `session/options`: what a new session would offer, without one. */
        options: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  /** `auth/status`: whether the agent can start sessions without a sign-in. */
  auth: Schema.optional(Schema.NullOr(Schema.Struct({ status: Schema.optional(Schema.Unknown) }))),
});
type Capabilities = typeof Capabilities.Type;

const InitializeResult = Schema.Struct({
  agentCapabilities: Schema.optional(Schema.NullOr(Capabilities)),
  agentInfo: Schema.optional(
    Schema.NullOr(Schema.Struct({ version: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  _meta: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

/**
 * The steering extension the Claude and Codex adapters share (`_session/steering`), advertised in
 * `initialize`'s `_meta`: ACP itself has no way to add to a turn in progress.
 */
const SteeringSupport = Schema.Struct({ supported: Schema.Boolean });
const decodeSteeringSupport = Schema.decodeUnknownOption(SteeringSupport);
const STEER_METHOD = "_session/steering";
/**
 * What `_session/steering` answers: `injected` into the running turn, or `promptRequired` when no
 * turn is running (asked for with `idleBehavior`; without it the adapter starts a turn itself,
 * `startedNewTurn`, which Nest would not follow).
 */
const SteerResult = Schema.Struct({ outcome: Schema.String });

const Text = Schema.optional(Schema.NullOr(Schema.String));

const SelectOption = Schema.Struct({
  value: Schema.String,
  name: Schema.String,
  description: Text,
});
const SelectGroup = Schema.Struct({ options: Schema.Array(SelectOption) });

const ConfigOption = Schema.Struct({
  id: Schema.String,
  /** `select`, or `boolean`, which Nest says it takes. */
  type: Schema.String,
  name: Text,
  category: Text,
  currentValue: Schema.optional(Schema.Unknown),
  options: Schema.optional(Schema.Array(Schema.Union([SelectOption, SelectGroup]))),
});
type ConfigOption = typeof ConfigOption.Type;

const SessionState = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  configOptions: Schema.optional(Schema.NullOr(Schema.Array(ConfigOption))),
  modes: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        currentModeId: Schema.String,
        availableModes: Schema.Array(Schema.Struct({ id: Schema.String, name: Text })),
      }),
    ),
  ),
});
type SessionState = typeof SessionState.Type;

/**
 * ACP's `auth/status` answer and `auth/status_update` notification: `authenticated`,
 * `unauthenticated`, `not_required` or `unknown` (and anything else is taken as `unknown`).
 */
const AuthStatus = Schema.Struct({ state: Schema.String });
const decodeAuthStatus = Schema.decodeUnknownOption(AuthStatus);

const authOf = (state: string | undefined): Discovery["auth"] =>
  state === "authenticated" || state === "not_required"
    ? "signed_in"
    : state === "unauthenticated"
      ? "signed_out"
      : "unknown";

const ConfigOptions = Schema.Struct({
  configOptions: Schema.optional(Schema.NullOr(Schema.Array(ConfigOption))),
});

const Count = Schema.optional(Schema.NullOr(Schema.Number));

const PromptResult = Schema.Struct({
  stopReason: Schema.String,
  /** The turn's tokens, where the agent reports them (the Claude adapter does). */
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        inputTokens: Count,
        outputTokens: Count,
        cachedReadTokens: Count,
        cachedWriteTokens: Count,
        thoughtTokens: Count,
        totalTokens: Count,
      }),
    ),
  ),
  _meta: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

/**
 * The turn's tokens by model, its subagents' included, in a prompt's `_meta`: the Claude adapter's
 * `usage` is its main loop's only.
 */
const Quota = Schema.Struct({
  model_usage: Schema.Array(
    Schema.Struct({
      token_count: Schema.Struct({
        totalTokens: Schema.Number,
        inputTokens: Schema.Number,
        outputTokens: Schema.Number,
        cachedInputTokens: Schema.Number,
        cachedWriteTokens: Schema.Number,
      }),
    }),
  ),
});

const TextContent = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

/** The Claude adapter's usage-limit state, in a `usage_update`'s `_meta`. */
const RateLimit = Schema.Struct({
  status: Schema.String,
  resetsAt: Schema.optional(Schema.Number),
  rateLimitType: Schema.optional(Schema.String),
  utilization: Schema.optional(Schema.Number),
});

const Update = Schema.Struct({
  sessionUpdate: Schema.String,
  content: Schema.optional(Schema.Unknown),
  toolCallId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  rawInput: Schema.optional(Schema.Unknown),
  rawOutput: Schema.optional(Schema.Unknown),
  // What follows is read by parts (`each`), so that one Nest cannot read hides nothing else.
  /** The files a tool call touches. */
  locations: Schema.optional(Schema.Unknown),
  /** `plan`'s steps. */
  entries: Schema.optional(Schema.Unknown),
  /** `plan_update`'s plan. */
  plan: Schema.optional(Schema.Unknown),
  /** `available_commands_update`. */
  availableCommands: Schema.optional(Schema.Unknown),
  // compaction_update, compaction_summary_chunk
  compactionId: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  // usage_update
  used: Schema.optional(Schema.Number),
  size: Schema.optional(Schema.Number),
  cost: Schema.optional(
    Schema.NullOr(Schema.Struct({ amount: Schema.Number, currency: Schema.String })),
  ),
  // current_mode_update, config_option_update
  currentModeId: Schema.optional(Schema.String),
  configOptions: Schema.optional(Schema.Array(Schema.Unknown)),
  // subagent_update (the subagent's session), session_message
  sessionId: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.Unknown),
  messageId: Schema.optional(Schema.String),
  senderSessionId: Schema.optional(Schema.String),
  recipientSessionId: Schema.optional(Schema.String),
  /** What the client may do with a subagent: `cancel` takes `session/cancel` for its session. */
  capabilities: Schema.optional(Schema.Unknown),
  _meta: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
type Update = typeof Update.Type;

const SessionNotification = Schema.Struct({ sessionId: Schema.String, update: Update });

const decodeLeft = Schema.decodeUnknownOption(
  Schema.Struct({
    claudeCode: Schema.Struct({
      toolName: Schema.optional(Schema.String),
      toolResponse: Schema.optional(
        Schema.Struct({ backgroundTaskId: Schema.optional(Schema.String) }),
      ),
    }),
  }),
);
const decodeExit = Schema.decodeUnknownOption(
  Schema.Struct({ terminal_exit: Schema.Struct({ terminal_id: Schema.String }) }),
);
const decodeTurnOrigin = Schema.decodeUnknownOption(
  Schema.Struct({
    "_claude/origin": Schema.Struct({
      kind: Schema.String,
      /** The run of the task the turn is about. */
      runId: Schema.optional(Schema.String),
    }),
  }),
);
const decodeSdkMessage = Schema.decodeUnknownOption(
  Schema.Struct({ sessionId: Schema.String, message: Schema.Unknown }),
);
const decodeMonitor = Schema.decodeUnknownOption(
  Schema.Struct({
    persistent: Schema.optional(Schema.Boolean),
    timeout_ms: Schema.optional(Schema.Number),
  }),
);

/** How long a request made in a turn the agent began by itself waits for one of Nest's to take it. */
const ADOPT_WAIT = "30 seconds";

/** How long a turn whose workflow ended waits for the agent to begin its answer to it. */
const ANSWER_WAIT = 30_000;

/** How long Claude Code's `Monitor` watches when it is not told. */
const MONITOR_TIMEOUT = 300_000;

/** What begins a turn: a word of the agent's, or a call of a tool. */
const BEGINS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/** A turn the agent began by itself: what it said until a turn of Nest's took it. */
interface OwnTurn {
  readonly updates: Array<readonly [update: Update, agent: string | undefined]>;
  /** What the session had cost before it. */
  readonly spent: number;
  /** The background work that ended before it, in words. */
  readonly after: ReadonlyArray<string>;
  readonly ended: Deferred.Deferred<void>;
  readonly taken: Deferred.Deferred<void>;
}

/** A subagent's work state, in a `subagent_update`. */
const SubagentState = Schema.Struct({
  state: Schema.String,
  stopReason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});

/** Whether a subagent in this state has work to do: one that waits for an answer has. */
const isWorking = (state: string) => state === "running" || state === "requires_action";

/** The subagents a turn launched, by their sessions. */
type Children = Map<string, { running: boolean; cancel: boolean }>;

const PermissionParams = Schema.Struct({
  sessionId: Schema.String,
  toolCall: Schema.Struct({
    toolCallId: Schema.optional(Schema.NullOr(Schema.String)),
    title: Schema.optional(Schema.NullOr(Schema.String)),
    kind: Schema.optional(Schema.NullOr(Schema.String)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    rawInput: Schema.optional(Schema.Unknown),
  }),
  options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String })),
});

/** A file a tool call touches. */
const Place = Schema.Struct({
  path: Schema.String,
  line: Schema.optional(Schema.NullOr(Schema.Number)),
});
/** What a tool call's `content` has, beside terminals: a file's change, or a block to show. */
const DiffContent = Schema.Struct({
  type: Schema.Literal("diff"),
  path: Schema.String,
  oldText: Text,
  newText: Text,
});
const ShownContent = Schema.Struct({ type: Schema.Literal("content"), content: Schema.Unknown });
/** What a command printed, in a tool call's `_meta`: how the adapters say it as it runs. */
const Printed = Schema.Struct({ data: Schema.String });

const PlanEntry = Schema.Struct({ content: Schema.String, status: Text, priority: Text });
const Plan = Schema.Struct({ entries: Schema.optional(Schema.Unknown), content: Text });

const Command = Schema.Struct({
  name: Schema.String,
  description: Text,
  input: Schema.optional(Schema.NullOr(Schema.Struct({ hint: Text }))),
});

/** What a plan's approval asks leave for: the plan, in Markdown. */
const ProposedPlan = Schema.Struct({ plan: Schema.String });

/** `elicitation/create`: a form the agent, or an MCP server of its, asks the user to fill in. */
const Elicitation = Schema.Struct({
  sessionId: Text,
  mode: Text,
  message: Text,
  requestedSchema: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        properties: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
      }),
    ),
  ),
});
type Elicitation = typeof Elicitation.Type;
/** The values a form's field takes, as JSON Schema says them. */
const Values = Schema.Struct({
  oneOf: Schema.optional(Schema.Unknown),
  anyOf: Schema.optional(Schema.Unknown),
  enum: Schema.optional(Schema.Unknown),
  /** The titles of `enum`'s values, in its order, as older MCP servers give them. */
  enumNames: Schema.optional(Schema.Unknown),
});
const Field = Schema.Struct({
  ...Values.fields,
  type: Schema.optional(Schema.Unknown),
  title: Text,
  description: Text,
  items: Schema.optional(Schema.NullOr(Values)),
});
const FieldValue = Schema.Struct({ const: Schema.String, title: Text, description: Text });

const ErrorMessage = Schema.Struct({ message: Schema.String });

const ErrorData = Schema.Struct({ errorKind: Schema.optional(Schema.String) });

const decodeErrorData = Schema.decodeUnknownOption(ErrorData);
const decodePermissionParams = Schema.decodeUnknownEffect(PermissionParams);
const decodeSessionNotification = Schema.decodeUnknownOption(SessionNotification);
const decodeQuota = Schema.decodeUnknownOption(Quota);
const decodeSubagentState = Schema.decodeUnknownOption(SubagentState);
const decodeTextBlocks = Schema.decodeUnknownOption(Schema.Array(TextContent));
const decodeRateLimit = Schema.decodeUnknownOption(RateLimit);
const decodeConfigOption = Schema.decodeUnknownOption(ConfigOption);
const decodePlace = Schema.decodeUnknownOption(Place);
const decodeDiff = Schema.decodeUnknownOption(DiffContent);
const decodeShown = Schema.decodeUnknownOption(ShownContent);
const decodeBlock = Schema.decodeUnknownOption(ContentBlock);
const decodePrinted = Schema.decodeUnknownOption(Printed);
const decodePlanEntry = Schema.decodeUnknownOption(PlanEntry);
const decodePlan = Schema.decodeUnknownOption(Plan);
const decodeCommand = Schema.decodeUnknownOption(Command);
const decodeProposedPlan = Schema.decodeUnknownOption(ProposedPlan);
const decodeElicitation = Schema.decodeUnknownEffect(Elicitation);
const decodeField = Schema.decodeUnknownOption(Field);
const decodeFieldValue = Schema.decodeUnknownOption(FieldValue);
const decodeString = Schema.decodeUnknownOption(Schema.String);
const decodeErrorMessage = Schema.decodeUnknownOption(ErrorMessage);

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32_000;
const REQUEST_CANCELLED = -32_800;
const INVALID_PARAMS = -32_602;

/** The requests that ask the user something: ACP's, and the name it had before it was ACP's. */
const QUESTION_METHODS = new Set(["elicitation/create", "session/elicitation"]);

/** How long a cancelled turn waits for the agent to answer its prompt before it ends anyway. */
const CANCEL_WAIT = "5 seconds";
/** What `agy` answers `authenticate` with when it has no sign-in, and no browser to get one in. */
const NO_BROWSER = "No browser is available here";

/**
 * What a harness says when its program is not on this machine. A preset's adapter alone would run
 * a copy of its own, signed in to nothing, so the preset is taken as not installed too.
 */
const notInstalled = (label: string, detail: string): Discovery => ({
  installed: false,
  auth: "unknown",
  unavailable: { reason: "not_installed", message: `${label} is not installed: ${detail}` },
  models: [],
  source: "none",
});

/**
 * How an agent says it takes no MCP servers from its client: ACP has no code for it, only words,
 * such as "session-level mcpServers declarations are not supported" or "does not support
 * per-session MCP servers". Nest's tools reach an agent that way, so it cannot run in Nest.
 */
const MCP_SERVERS_REFUSAL =
  /\bmcp ?servers(?: \w+){0,3} (?:is|are) not supported\b|\bnot support(?: [\w-]+){0,3} mcp ?servers\b/iu;

/** What a failure says of an agent that refuses MCP servers: Nest's words, not the agent's. */
const MCP_SERVERS_REFUSED =
  "it takes no MCP servers from its client, and Nest's tools reach it by one.";

/**
 * An ACP failure as a `HarnessError`. The Claude adapter puts the SDK's failure kind in
 * `data.errorKind` (`rate_limit`, `billing_error`, ...); everything else falls back to the words
 * of the message and of the agent's last stderr lines, which stay in the cause.
 */
export const harnessErrorOf = (
  label: string,
  error: JsonRpc.RpcError | HarnessError,
  stderr = "",
): HarnessError => {
  if (error._tag === "HarnessError") {
    return error;
  }
  const errorKind = Option.getOrUndefined(decodeErrorData(error.data))?.errorKind;
  const said = [error.text, error.data === undefined ? "" : JSON.stringify(error.data), stderr]
    .filter((part) => part !== "")
    .join(" ");
  const cause = stderr === "" ? error : new Error(`${error.text}\n${stderr}`, { cause: error });
  const make = (kind: HarnessError["kind"]) =>
    new HarnessError({
      kind,
      harness: label,
      reason: kind === "cancelled" ? "cancelled" : "failed",
      cause,
    });
  if (error.code === REQUEST_CANCELLED) {
    return make("cancelled");
  }
  if (error.code === AUTH_REQUIRED || errorKind === "authentication_failed") {
    return make("auth");
  }
  if (errorKind === "rate_limit" || errorKind === "billing_error") {
    return make("usage_limit");
  }
  // Its words may name its own settings, so they stay in the cause; the detail is Nest's.
  if (MCP_SERVERS_REFUSAL.test(said)) {
    return new HarnessError({
      kind: "provider",
      harness: label,
      reason: "failed",
      detail: MCP_SERVERS_REFUSED,
      cause,
    });
  }
  return make(classifyFailure(said));
};

/** The value of the model option that `wanted` names, by its value or name (`Models.findNamed`). */
export const matchModel = (
  values: ReadonlyArray<{ readonly value: string; readonly name: string }>,
  wanted: string,
): string | undefined =>
  Models.findNamed(values, ({ value, name }) => [value, name], wanted)?.value;

/** The ids of the option an agent sets reasoning effort with, where it gives no category. */
const EFFORT_IDS = new Set(["effort", "reasoning_effort", "thought_level"]);

const isEffortOption = (option: ConfigOption) =>
  option.category === "thought_level" || EFFORT_IDS.has(option.id);

const valuesOf = (option: ConfigOption) =>
  (option.options ?? []).flatMap((entry) => ("options" in entry ? entry.options : [entry]));

const isModelOption = (option: ConfigOption) =>
  option.category === "model" || option.id === "model";

/** The option that is the session's mode, as `session/set_mode` sets it. */
const isModeOption = (option: ConfigOption) => option.category === "mode" || option.id === "mode";

/** Codex's plan mode, which is apart from its modes: those are sandboxes. */
const isStyleOption = (option: ConfigOption) =>
  option.category === "collaboration_mode" || option.id === "collaboration_mode";

/** An ID to compare by: `fastMode`, `fast-mode` and `fast_mode` are one. */
const plain = (id: string) => id.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

const isTierOption = (option: ConfigOption) => plain(option.id) === "servicetier";

const SWITCHES: ReadonlyMap<string, boolean> = new Map([
  ["on", true],
  ["true", true],
  ["enabled", true],
  ["off", false],
  ["false", false],
  ["disabled", false],
]);

/** Whether an option is on or off: a `boolean`, or a `select` of two such values. */
const isSwitch = (option: ConfigOption) => {
  const values = valuesOf(option).map((entry) => SWITCHES.get(entry.value.toLowerCase()));
  return (
    option.type === "boolean" ||
    (option.type === "select" &&
      values.length === 2 &&
      values.includes(true) &&
      values.includes(false))
  );
};

const roleOf = (option: ConfigOption): NonNullable<ModelSetting["role"]> =>
  isEffortOption(option)
    ? "reasoning"
    : isModeOption(option) || isStyleOption(option)
      ? "mode"
      : option.category === "speed" || isTierOption(option)
        ? "speed"
        : "other";

/** The ID a setting has in Nest, the same for every agent (`Models.Options`), or the agent's own. */
const settingIdOf = (option: ConfigOption): string => {
  if (isEffortOption(option)) {
    return "effort";
  }
  if (isModeOption(option)) {
    return "mode";
  }
  if (isTierOption(option)) {
    return "serviceTier";
  }
  if (isSwitch(option) && (option.category === "speed" || plain(option.id) === "fastmode")) {
    return "fastMode";
  }
  return plain(option.id) === "thinking" ? "thinking" : option.id;
};

/** Every option an agent has for a session but its model, as a model's settings; effort first. */
const modelSettingsOf = (options: ReadonlyArray<ConfigOption>): ReadonlyArray<ModelSetting> => {
  const taken = new Set<string>();
  return options
    .filter(
      (option) => !isModelOption(option) && (option.type === "select" || option.type === "boolean"),
    )
    .toSorted((left, right) => Number(isEffortOption(right)) - Number(isEffortOption(left)))
    .map((option): ModelSetting => {
      const named = settingIdOf(option);
      const id = taken.has(named) ? option.id : named;
      taken.add(id);
      const effort = id === "effort";
      const label = effort ? "Effort" : (option.name ?? option.id);
      const role = roleOf(option);
      const value = option.currentValue;
      if (isSwitch(option)) {
        const on = typeof value === "string" ? SWITCHES.get(value.toLowerCase()) : value;
        return {
          id,
          label,
          kind: "boolean",
          role,
          values: [],
          ...(typeof on === "boolean" ? { default: on } : {}),
        };
      }
      return {
        id,
        label,
        kind: "select",
        role,
        values: valuesOf(option).map((entry) => ({
          id: entry.value,
          label: effort && entry.name === "" ? effortLabel(entry.value) : entry.name,
          ...(Predicate.isNullish(entry.description) ? {} : { description: entry.description }),
        })),
        ...(typeof value === "string" ? { default: value } : {}),
      };
    });
};

/** The option a setting's ID names: by its ID in Nest, or the agent's own. */
const optionNamed = (options: ReadonlyArray<ConfigOption>, id: string): ConfigOption | undefined =>
  options.find(
    (option) =>
      !isModelOption(option) &&
      (plain(settingIdOf(option)) === plain(id) || plain(option.id) === plain(id)),
  );

/** The value an option takes for `wanted`: its ID or name, whatever the case, or on and off. */
const valueFor = (
  option: ConfigOption,
  wanted: string | number | boolean,
): string | boolean | undefined => {
  const text = String(wanted).toLowerCase();
  const on = SWITCHES.get(text);
  if (option.type === "boolean") {
    return on;
  }
  if (option.type !== "select") {
    return undefined;
  }
  const values = valuesOf(option);
  return (
    values.find(
      (entry) => entry.value.toLowerCase() === text || entry.name.toLowerCase() === text,
    ) ??
    (on === undefined
      ? undefined
      : values.find((entry) => SWITCHES.get(entry.value.toLowerCase()) === on))
  )?.value;
};

/** What an option takes, in words. */
const takes = (option: ConfigOption) =>
  option.type === "boolean"
    ? "on or off"
    : valuesOf(option)
        .map((entry) => entry.value)
        .join(", ");

/**
 * The model and effort a session runs on, by its config options: each option's current value
 * and the name the agent shows for it. A model without an effort option leaves effort out.
 */
const settingsOf = (options: ReadonlyArray<ConfigOption> | null | undefined) => {
  const current = (option: ConfigOption | undefined) => {
    if (option?.type !== "select" || typeof option.currentValue !== "string") {
      return undefined;
    }
    const value = option.currentValue;
    const name = valuesOf(option).find((entry) => entry.value === value)?.name;
    return { value, name };
  };
  const model = current(options?.find(isModelOption));
  const effort = current(options?.find(isEffortOption));
  return {
    ...(model === undefined ? {} : { model: model.value }),
    ...(model?.name === undefined ? {} : { modelName: model.name }),
    ...(effort === undefined ? {} : { effort: effort.value }),
    ...(effort?.name === undefined ? {} : { effortName: effort.name }),
  };
};
type Settings = ReturnType<typeof settingsOf>;

const sameSettings = (left: Settings, right: Settings) =>
  left.model === right.model &&
  left.modelName === right.modelName &&
  left.effort === right.effort &&
  left.effortName === right.effortName;

/** The stdio-to-HTTP MCP bridge, for agents that cannot reach an HTTP MCP server. */
const BRIDGE = fileURLToPath(new URL("./mcp-bridge.js", import.meta.url));

const mcpServerOf = (endpoint: McpEndpoint, capabilities: Capabilities) =>
  capabilities.mcpCapabilities?.http === true
    ? {
        type: "http",
        name: endpoint.name,
        url: endpoint.url,
        headers: Object.entries(endpoint.headers).map(([name, value]) => ({ name, value })),
      }
    : // The address and its token go in the environment, not in arguments anyone can list.
      {
        name: endpoint.name,
        command: process.execPath,
        args: [BRIDGE],
        env: [
          { name: "NEST_MCP_URL", value: endpoint.url },
          { name: "NEST_MCP_HEADERS", value: JSON.stringify(endpoint.headers) },
        ],
      };

/**
 * Starts a program in a directory (its first argument), for an MCP server with one: ACP has no
 * field for it. The server has this process's stdio, and ends with it.
 */
const IN_DIRECTORY = `
const [cwd, command, ...args] = process.argv.slice(1);
const child = require("node:child_process").spawn(command, args, { cwd, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => { console.error(String(error)); process.exit(1); });
child.on("exit", (code) => process.exit(code ?? 1));
`;

/** An MCP server of the host's, as ACP gives one to an agent. */
const hostServerOf = (server: McpServerConfig) => {
  if (server.transport === "http") {
    return {
      type: "http",
      name: server.name,
      url: server.url,
      headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
    };
  }
  const args = server.args ?? [];
  return {
    name: server.name,
    ...(server.cwd === undefined
      ? { command: server.command, args }
      : {
          command: process.execPath,
          args: ["-e", IN_DIRECTORY, "--", server.cwd, server.command, ...args],
        }),
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
  };
};

/** Why an agent cannot be given an MCP server of the host's, in Nest's words; or that it can. */
const serverIssue = (server: McpServerConfig, capabilities: Capabilities): string | undefined => {
  if (server.name.toLowerCase() === "nest") {
    return "that name is Nest's own.";
  }
  // Nest's bridge carries only what Nest's own endpoint answers, so it is no way around this.
  return server.transport === "http" && capabilities.mcpCapabilities?.http !== true
    ? "it connects to no MCP server over HTTP."
    : undefined;
};

/** The ACP option kinds that carry out a decision, in the order they are looked for. */
const OPTION_KINDS: Readonly<Record<Decision["outcome"], ReadonlyArray<string>>> = {
  allow_once: ["allow_once", "allow_always"],
  allow_always: ["allow_always", "allow_once"],
  reject: ["reject_once", "reject_always"],
};

interface Route {
  /** An update of the session, or of its subagent `agent`'s session. */
  readonly update: (update: Update, agent: string | undefined) => void;
  /** A message of the Claude Agent SDK, as the Claude adapter passes it on. */
  readonly sdk: (message: unknown) => void;
  readonly permit: SessionOptions["permit"];
  readonly ask: SessionOptions["ask"];
  readonly access: Access.Settings;
  /** The turn in progress, which permission requests and questions are asked in. */
  readonly turn: () => Turn | undefined;
  /** Waits, in a turn the agent began by itself, until one of Nest's has taken it. */
  readonly adopted: Effect.Effect<void>;
  /** A tool call of the turn in progress, by its ID, as its updates left it. */
  readonly call: (toolCallId: string) => Call | undefined;
  /**
   * Takes the plan the agent asks leave to carry out. The answer, where Nest gives it itself: a
   * turn that was to make a plan, with nobody to approve it, ends with it.
   */
  readonly planned: (markdown: string | undefined) => Decision | undefined;
  /** The plan was turned down: the turn ends with it. */
  readonly kept: () => void;
}

/** The entries of a list that can be read. */
const each = <A>(decode: (value: unknown) => Option.Option<A>, list: unknown): ReadonlyArray<A> =>
  Array.isArray(list) ? list.flatMap((entry: unknown) => Option.toArray(decode(entry))) : [];

/** A value without the fields that are null, which ACP has where Nest leaves them out. */
// oxlint-disable-next-line quality/no-unknown-returns -- it is JSON as it came, for a schema to read.
const withoutNulls = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutNulls)
    : Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, field]) => field !== null)
            .map(([name, field]) => [name, withoutNulls(field)]),
        )
      : value;

/** The most base64 an event keeps of an image, a sound or a file. */
const MAX_DATA = 256 * 1024;

/** A block as an event keeps it: its text cut to a bound, and bytes past one only mentioned. */
const boundedBlock = (block: ContentBlock): ContentBlock => {
  switch (block.type) {
    case "text":
      return { ...block, text: boundedText(block.text) };
    case "image":
    case "audio":
      return block.data.length > MAX_DATA ? { type: "text", text: contentText([block]) } : block;
    case "resource": {
      const { text, blob } = block.resource;
      return blob !== undefined && blob.length > MAX_DATA
        ? { type: "text", text: contentText([block]) }
        : text === undefined
          ? block
          : { ...block, resource: { ...block.resource, text: boundedText(text) } };
    }
    case "resource_link":
      return block;
  }
};

const readBlock = (value: unknown) => decodeBlock(withoutNulls(value));

/** A file a tool call touches, as an event has it. */
type Location = { readonly path: string; readonly line?: number };
/** A file a tool call changes, as an event has it. */
type Diff = { readonly path: string; readonly oldText?: string; readonly newText?: string };

/**
 * What a tool call's update says it touches, changes and shows: only the fields it has, each of
 * which replaces what the call had. An empty list, or `null`, is one that clears it; `content`
 * holds both the diffs and the blocks, so it replaces both.
 */
const detailsOf = (update: Update) => {
  const locations =
    update.locations === undefined
      ? undefined
      : each(decodePlace, update.locations).map(({ path, line }): Location => ({
          path,
          ...(typeof line === "number" && Number.isInteger(line) ? { line } : {}),
        }));
  const diffs =
    update.content === undefined
      ? undefined
      : each(decodeDiff, update.content).map(({ path, oldText, newText }): Diff => ({
          path,
          ...(Predicate.isNullish(oldText) ? {} : { oldText: boundedText(oldText) }),
          ...(Predicate.isNullish(newText) ? {} : { newText: boundedText(newText) }),
        }));
  const content =
    update.content === undefined
      ? undefined
      : each(decodeShown, update.content)
          .flatMap((shown) => Option.toArray(readBlock(shown.content)))
          .map(boundedBlock);
  return {
    ...(locations === undefined ? {} : { locations }),
    ...(diffs === undefined ? {} : { diffs }),
    ...(content === undefined ? {} : { content }),
  };
};

/** Details as an event has them: a list there is, and none that is empty. */
const shownDetails = (details: {
  readonly locations?: ReadonlyArray<Location> | undefined;
  readonly diffs?: ReadonlyArray<Diff> | undefined;
  readonly content?: ReadonlyArray<ContentBlock> | undefined;
}) => ({
  ...(details.locations === undefined || details.locations.length === 0
    ? {}
    : { locations: details.locations }),
  ...(details.diffs === undefined || details.diffs.length === 0 ? {} : { diffs: details.diffs }),
  ...(details.content === undefined || details.content.length === 0
    ? {}
    : { content: details.content }),
});

/**
 * A tool call in progress, as its updates left it: each field the last one said, and what its
 * command has printed.
 */
interface Call {
  title: string;
  kind: string;
  printed: string;
  /** Its input, as the last update that had one said it. */
  input: unknown;
  /** Whether an update changed its input after it started. */
  inputChanged: boolean;
  /** Its output so far, as the last update that had one said it. */
  output: unknown;
  locations: ReadonlyArray<Location> | undefined;
  diffs: ReadonlyArray<Diff> | undefined;
  content: ReadonlyArray<ContentBlock> | undefined;
}

const newCall = (update: Update): Call => ({
  title: update.title ?? "",
  kind: update.kind ?? "other",
  printed: "",
  input: update.rawInput,
  inputChanged: false,
  output: update.rawOutput,
  locations: undefined,
  diffs: undefined,
  content: undefined,
});

/** Takes in an update's details: each one it has replaces the call's. */
const foldDetails = (call: Call, details: ReturnType<typeof detailsOf>) => {
  if (details.locations !== undefined) {
    call.locations = details.locations;
  }
  if (details.diffs !== undefined) {
    call.diffs = details.diffs;
  }
  if (details.content !== undefined) {
    call.content = details.content;
  }
};

/**
 * What a command printed since the last update, which `call` then has too: a piece to add
 * (`terminal_output_delta`), or all there is now (`terminal_output`). All of it that does not go
 * on from what there was replaces it, and is no piece: the call's end has it.
 */
const printedBy = (call: Call, update: Update): string => {
  const piece = decodePrinted(update._meta?.["terminal_output_delta"]);
  if (Option.isSome(piece)) {
    call.printed += piece.value.data;
    return piece.value.data;
  }
  const whole = decodePrinted(update._meta?.["terminal_output"]);
  if (Option.isNone(whole)) {
    return "";
  }
  const before = call.printed;
  call.printed = whole.value.data;
  return call.printed.startsWith(before) ? call.printed.slice(before.length) : "";
};

/**
 * What a tool call answered: its own output, the last an update had, or what its command printed.
 */
const outputOf = (call: Call) =>
  call.output !== undefined
    ? { output: bounded(call.output) }
    : call.printed === ""
      ? {}
      : { output: bounded(call.printed) };

/** What a tool call ended with: its output, its input where it changed, and its details. */
const endOf = (call: Call) => ({
  ...(call.inputChanged && call.input !== undefined ? { input: bounded(call.input) } : {}),
  ...outputOf(call),
  ...shownDetails(call),
});

/**
 * A compaction as its updates left it, by its ID: ACP's `compaction_update` is an upsert, whose
 * `summary` replaces the summary (`null` or `[]` clears it, and left out keeps it), and each
 * `compaction_summary_chunk` adds to it.
 */
interface Compaction {
  status: string;
  summary: string;
  error: string | undefined;
  /** Whether a turn has told of its end. */
  told: boolean;
}

/** The ID of an agent's compaction; one that gives none has one compaction at a time. */
const compactionIdOf = (update: Update) => update.compactionId ?? "";

/** The text of a summary as `compaction_update` gives it: blocks, or text from an older agent. */
const summaryText = (summary: unknown): string =>
  Array.isArray(summary)
    ? contentText(each(readBlock, summary))
    : Option.getOrElse(decodeString(summary), () => "");

/** Why a compaction failed, as the agent says. */
const compactionError = (error: unknown): string | undefined =>
  Option.match(decodeErrorMessage(error), {
    onNone: () => Option.getOrUndefined(decodeString(error)),
    onSome: (said) => said.message,
  });

/** Takes in a compaction's update or summary chunk; the compaction as it is now. */
const foldCompaction = (
  compactions: Map<string, Compaction>,
  update: Update,
): Compaction | undefined => {
  if (
    update.sessionUpdate !== "compaction_update" &&
    update.sessionUpdate !== "compaction_summary_chunk"
  ) {
    return undefined;
  }
  const id = compactionIdOf(update);
  const known = compactions.get(id);
  const compaction = known ?? {
    status: "in_progress",
    summary: "",
    error: undefined,
    told: false,
  };
  compactions.set(id, compaction);
  if (update.sessionUpdate === "compaction_summary_chunk") {
    compaction.summary += Option.match(readBlock(update.content), {
      onNone: () => "",
      onSome: (block) => contentText([block]),
    });
    return compaction;
  }
  // An agent that reuses no ID starts a new compaction once the last one ended.
  if (
    known !== undefined &&
    update.compactionId === undefined &&
    compaction.status !== "in_progress"
  ) {
    compaction.summary = "";
    compaction.error = undefined;
    compaction.told = false;
  }
  compaction.status = update.status ?? compaction.status;
  if (update.summary !== undefined) {
    compaction.summary = update.summary === null ? "" : summaryText(update.summary);
  }
  if (update.error !== undefined) {
    compaction.error = update.error === null ? undefined : compactionError(update.error);
  }
  return compaction;
};

/** What a compaction left, where the agent shows it. */
const summaryOf = (compaction: Compaction): { readonly summary?: string } =>
  compaction.summary === "" ? {} : { summary: compaction.summary };

const STEP_STATUS: Readonly<Record<string, PlanStep["status"]>> = {
  pending: "pending",
  in_progress: "in_progress",
  completed: "completed",
};
const STEP_PRIORITY: Readonly<Record<string, NonNullable<PlanStep["priority"]>>> = {
  high: "high",
  medium: "medium",
  low: "low",
};

/** A plan's steps. */
const stepsOf = (entries: unknown): ReadonlyArray<PlanStep> =>
  each(decodePlanEntry, entries).map(({ content, status, priority }) => {
    const importance = STEP_PRIORITY[priority ?? ""];
    return {
      text: content,
      status: STEP_STATUS[status ?? ""] ?? "pending",
      ...(importance === undefined ? {} : { priority: importance }),
    };
  });

const commandsOf = (list: unknown): ReadonlyArray<SlashCommand> =>
  each(decodeCommand, list).map(({ name, description, input }) => ({
    name: name.replace(/^\//, ""),
    ...(Predicate.isNullish(description) || description === "" ? {} : { description }),
    ...(Predicate.isNullish(input?.hint) || input.hint === "" ? {} : { hint: input.hint }),
  }));

// --- questions ---------------------------------------------------------------------------------

/** The values a form's field offers, as a question's options. */
const choicesOf = (values: typeof Values.Type): ReadonlyArray<QuestionOption> => {
  const named = each(decodeFieldValue, values.oneOf ?? values.anyOf);
  return named.length > 0
    ? named.map((value) => ({
        id: value.const,
        label: value.title ?? value.const,
        ...(Predicate.isNullish(value.description) ? {} : { description: value.description }),
      }))
    : (Array.isArray(values.enum) ? values.enum : []).flatMap((value: unknown, index) => {
        if (typeof value !== "string") {
          return [];
        }
        // Its title, where an older MCP server lists the titles beside the values.
        const title: unknown = Array.isArray(values.enumNames)
          ? values.enumNames[index]
          : undefined;
        return [{ id: value, label: typeof title === "string" && title !== "" ? title : value }];
      });
};

const YES_NO: ReadonlyArray<QuestionOption> = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];
const YES = new Set(["yes", "true", "on", "y"]);

type FieldAnswer = string | number | boolean | ReadonlyArray<string>;

/** A form as questions, and what fills it in from their answers. */
interface Form {
  readonly questions: ReadonlyArray<QuestionItem>;
  readonly fill: (answers: QuestionAnswer["answers"]) => Record<string, FieldAnswer>;
}

/**
 * The questions of an agent's form, one for each of its fields, by the field's name. Beside a
 * field with options, the adapters put one for a text of the user's own (`question_0_custom`,
 * `question_0_note`): the two are one question, answered by an option or a text.
 */
const formOf = (asked: Elicitation): Form => {
  const message = asked.message ?? "";
  const fields = Object.entries(asked.requestedSchema?.properties ?? {}).flatMap(([id, value]) =>
    Option.toArray(decodeField(value)).map((field) => {
      const several = field.type === "array";
      const options =
        field.type === "boolean" ? YES_NO : choicesOf(several ? (field.items ?? {}) : field);
      return { id, field, several, options };
    }),
  );
  const ownText = new Map<string, string>();
  for (const { id, options } of fields) {
    const beside = fields.find(
      (other) =>
        options.length > 0 &&
        other.options.length === 0 &&
        other.id.startsWith(id) &&
        /^_(custom|note\d*)$/.test(other.id.slice(id.length)),
    );
    if (beside !== undefined) {
      ownText.set(id, beside.id);
    }
  }
  const besides = new Set(ownText.values());
  const asking = fields.filter(({ id }) => !besides.has(id));
  return {
    questions: asking.map(({ id, field, several, options }) => ({
      id,
      ...(Predicate.isNullish(field.title) ? {} : { header: field.title }),
      prompt:
        field.description ??
        (asking.length === 1 && message !== "" ? message : undefined) ??
        field.title ??
        id,
      ...(options.length === 0 ? {} : { options }),
      ...(several ? { multiSelect: true } : {}),
      ...(ownText.has(id) ? { allowFreeText: true } : {}),
    })),
    fill: (answers) => {
      const content: Record<string, FieldAnswer> = {};
      for (const { id, field, several, options } of asking) {
        const answer = answers[id];
        const given = (answer === undefined ? [] : typeof answer === "string" ? [answer] : answer)
          .map((text) => text.trim())
          .filter((text) => text !== "");
        if (given.length === 0) {
          continue;
        }
        if (field.type === "boolean") {
          content[id] = YES.has((given[0] ?? "").toLowerCase());
          continue;
        }
        if (options.length === 0) {
          const text = given.join("\n");
          const number = Number(text);
          if (field.type !== "number" && field.type !== "integer") {
            content[id] = several ? given : text;
          } else if (
            field.type === "integer"
              ? // Past 2^53 a JSON number rounds: such an answer is left out, not sent changed.
                Number.isSafeInteger(number)
              : Number.isFinite(number)
          ) {
            content[id] = number;
          }
          continue;
        }
        const named = given.map((text) => ({
          text,
          option: options.find(
            (option) =>
              option.id === text ||
              option.id.toLowerCase() === text.toLowerCase() ||
              option.label.toLowerCase() === text.toLowerCase(),
          )?.id,
        }));
        const chosen = named.flatMap(({ option }) => (option === undefined ? [] : [option]));
        const own = named.filter(({ option }) => option === undefined).map(({ text }) => text);
        const [first] = chosen;
        if (first !== undefined) {
          content[id] = several ? chosen : first;
        }
        const beside = ownText.get(id);
        if (own.length > 0 && beside !== undefined) {
          content[beside] = own.join("\n");
        }
      }
      return content;
    },
  };
};

/** The question of a form with nothing to fill in, which only asks for a yes. */
const CONFIRM = "confirm";

/**
 * The `usage` event of an ACP `usage_update`, with the Claude adapter's rate limit. Its cost is
 * the session's so far: `before` is what the session had cost when the turn started.
 */
const usageOf = (update: Update, before: number): SessionEvent => {
  const limit = decodeRateLimit(update._meta?.["_claude/rateLimit"]);
  return {
    type: "usage",
    ...(update.used === undefined ? {} : { contextUsed: update.used }),
    ...(update.size === undefined ? {} : { contextSize: update.size }),
    ...(Predicate.isNullish(update.cost)
      ? {}
      : {
          cost: {
            amount: Math.max(0, update.cost.amount - before),
            currency: update.cost.currency,
          },
        }),
    ...(limit._tag === "None"
      ? {}
      : {
          limit: {
            status: limit.value.status,
            ...(limit.value.resetsAt === undefined ? {} : { resetsAt: limit.value.resetsAt }),
            ...(limit.value.rateLimitType === undefined
              ? {}
              : { window: limit.value.rateLimitType }),
            ...(limit.value.utilization === undefined
              ? {}
              : { utilization: limit.value.utilization }),
          },
        }),
  };
};

/** The `usage` event of a prompt's answer, where it has one. */
const tokensOf = (usage: (typeof PromptResult.Type)["usage"]): SessionEvent | undefined => {
  if (Predicate.isNullish(usage)) {
    return undefined;
  }
  const fields = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    reasoningTokens: usage.thoughtTokens,
    totalTokens: usage.totalTokens,
  };
  const known = Object.entries(fields).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  );
  return known.length === 0 ? undefined : { type: "usage", ...Object.fromEntries(known) };
};

/** The tokens of a turn with subagents: theirs too, where the agent counts them by model. */
const withSubagents = (result: typeof PromptResult.Type): (typeof PromptResult.Type)["usage"] => {
  const quota = decodeQuota(result._meta?.["quota"]);
  if (Option.isNone(quota) || quota.value.model_usage.length === 0) {
    return result.usage;
  }
  const total = { input: 0, output: 0, read: 0, write: 0, all: 0 };
  for (const { token_count: count } of quota.value.model_usage) {
    total.input += count.inputTokens;
    total.output += count.outputTokens;
    total.read += count.cachedInputTokens;
    total.write += count.cachedWriteTokens;
    total.all += count.totalTokens;
  }
  return {
    ...result.usage,
    inputTokens: total.input,
    outputTokens: total.output,
    cachedReadTokens: total.read,
    cachedWriteTokens: total.write,
    totalTokens: total.all,
  };
};

/** Whether an agent takes a system prompt in place of its own, by its `systemPrompt` capability. */
const canOverride = (capability: unknown): boolean =>
  Predicate.hasProperty(capability, "mode") &&
  Predicate.hasProperty(capability.mode, "override") &&
  Predicate.isNotNullish(capability.mode.override);

/**
 * Where one agent process's sessions are: the session IDs it gave, which another process may give
 * too, so each process has its own.
 */
interface Router {
  readonly routes: Map<string, Route>;
  /**
   * The parent session of each subagent session the agent announced (ACP's subagent sessions):
   * a subagent's updates and permission requests go to the route of its root session.
   */
  readonly parents: Map<string, string>;
  /** The commands each session has, as its agent last said: often before its first turn. */
  readonly announced: Map<string, ReadonlyArray<SlashCommand>>;
  readonly rootOf: (sessionId: string) => string;
}

const makeRouter = (): Router => {
  const parents = new Map<string, string>();
  return {
    routes: new Map(),
    parents,
    announced: new Map(),
    rootOf: (sessionId) => {
      let root = sessionId;
      const seen = new Set<string>();
      for (let parent = parents.get(root); parent !== undefined; parent = parents.get(root)) {
        // A cycle the agent made is cut where it closes.
        if (seen.has(parent)) {
          break;
        }
        seen.add(root);
        root = parent;
      }
      return root;
    },
  };
};

interface Live {
  readonly peer: JsonRpc.Peer;
  /** The sessions on this process. */
  readonly router: Router;
  readonly capabilities: Capabilities;
  /** The agent's version, from `initialize`'s `agentInfo`. */
  readonly version: string | undefined;
  /** Whether the agent takes `_session/steering`. */
  readonly steering: boolean;
  readonly scope: Scope.Closeable;
}

/**
 * Whether an agent takes a kind of block: only where it says it does. ACP's baseline is text and
 * `resource_link`; one that says nothing of the others is given them as text.
 */
const takesBlock = (
  prompts: Capabilities["promptCapabilities"],
  kind: "image" | "audio" | "embeddedContext",
): boolean => prompts?.[kind] === true;

/**
 * An attachment as ACP's blocks have it: a path as a `file:` URI, from the session's directory
 * when relative, and a URL, as `resource_link`, which every ACP agent takes; bytes as an image, a
 * sound or a resource with its contents. Of a kind of bytes the agent says it does not take, it
 * is given the text, or told there is one. Bytes Nest keeps come here already read; an `id` that
 * still is one is only a link to it.
 */
const blockOf =
  (cwd: string, prompts: Capabilities["promptCapabilities"]) => (attachment: Attachment) => {
    const { mediaType } = attachment;
    const name = attachmentName(attachment);
    if (!("data" in attachment)) {
      return {
        type: "resource_link",
        uri:
          "path" in attachment
            ? pathToFileURL(resolve(cwd, attachment.path)).href
            : "url" in attachment
              ? attachment.url
              : `nest-attachment://${encodeURIComponent(attachment.id)}`,
        name,
        ...(mediaType === undefined ? {} : { mimeType: mediaType }),
      };
    }
    const { data } = attachment;
    const mimeType = attachment.mediaType;
    const mention = { type: "text", text: `\n\n${attachmentLines([attachment])}` };
    if (mimeType.startsWith("image/")) {
      return takesBlock(prompts, "image") ? { type: "image", data, mimeType } : mention;
    }
    if (mimeType.startsWith("audio/")) {
      return takesBlock(prompts, "audio") ? { type: "audio", data, mimeType } : mention;
    }
    const uri = `attachment:///${attachment.name === undefined ? "file" : encodeURIComponent(attachment.name)}`;
    if (mimeType.startsWith("text/")) {
      const text = Buffer.from(data, "base64").toString("utf8");
      return takesBlock(prompts, "embeddedContext")
        ? { type: "resource", resource: { uri, mimeType, text } }
        : { type: "text", text: `\n\n${name}:\n\n${text}` };
    }
    return takesBlock(prompts, "embeddedContext")
      ? { type: "resource", resource: { uri, mimeType, blob: data } }
      : mention;
  };

/**
 * What a preset adds to a session's `session/new`, `session/resume` or `session/load` as its
 * `_meta`, for the session's options: an adapter's own settings, which ACP has no field for.
 */
type SessionMeta = (
  session: Pick<SessionOptions, "access" | "cwd" | "skills" | "subagents"> &
    Partial<Pick<SessionOptions, "ask" | "mcpServers" | "mode">> & {
      /** Whether the session may be put in plan mode after it opens (`setMode`). */
      readonly plans?: boolean | undefined;
    },
) => object | undefined;

/** What a preset adds to an ACP agent: how it holds an access, and how it opens a session for one. */
interface Preset {
  readonly meta?: SessionMeta | undefined;
  /** The directory the agent's processes start in. Default: Nest's own. */
  readonly cwd?: string | undefined;
  /** The agent's environment, in place of `AcpOptions.env`; `undefined` takes a variable away. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * What holds a session to its access that only the agent's environment can say: the variables
   * its process gets over `env`, one process for each set of them, or why it cannot be held.
   */
  readonly held?:
    | ((
        session: Pick<SessionOptions, "access">,
      ) => Effect.Effect<Codex.Held, never, ChildProcessSpawner.ChildProcessSpawner>)
    | undefined;
  /** Whether its agent quotes the keys of a tool's input (`Capabilities.quotesKeys`). */
  readonly quotesKeys?: boolean | undefined;
  /** Runs before the agent starts: what it fails with, the run does. */
  readonly before?: Effect.Effect<void, HarnessError> | undefined;
  /** Why the agent, by the version it says, cannot be used. */
  readonly refuses?: ((version: string | undefined) => string | undefined) | undefined;
  /** The method to `authenticate` by before a session opens, for an agent that has to be told. */
  readonly authenticate?: string | undefined;
  /** The mode a session at an access runs in; it wins over `AcpOptions.mode`. */
  readonly mode?: ((access: Access.Settings) => string) | undefined;
  /** Whether a session at an access may be put in a mode. Default: `allowsMode`. */
  readonly allowsMode?: ((mode: string, access: Access.Settings) => boolean) | undefined;
  readonly access?: Access.Table | undefined;
  /**
   * What, in the session's directory, would keep it from holding its access, in Nest's words
   * (a checkout's own Codex config): under `strict` the open fails, under `best` the first turn
   * says so.
   */
  readonly concern?: ((session: SessionOptions) => string | undefined) | undefined;
  /** Whether a command the agent asks leave for, by its tool, is held to the access once allowed. */
  readonly holdsCommand?:
    | ((access: Access.Settings, tool: string | undefined) => boolean)
    | undefined;
  /** What a session at an access is told after its instructions. */
  readonly note?: ((access: Access.Settings) => string | undefined) | undefined;
  /**
   * What its sessions do, known of the adapter before one opens (its pinned version resumes,
   * steers, and compacts by a `/compact` message); a generic agent says only in its handshake.
   */
  readonly sessions?:
    | Pick<HarnessCapabilities, "resume" | "steer" | "compaction" | "fork" | "modes" | "questions">
    | undefined;
  /**
   * Whether a session's agent is given subagents, where `meta` can allow them. Such a session is
   * opened on a connection that takes subagents as sessions of their own.
   */
  readonly subagents?:
    | ((session: Pick<SessionOptions, "access" | "subagents">) => boolean)
    | undefined;
  /**
   * Whether its adapter takes a model by an id its model option does not list, and finds the
   * value for it: Claude's lists `opus`, and takes `claude-opus-5-5`.
   */
  readonly resolvesModels?: boolean | undefined;
  /**
   * Whether its agent goes on by itself once something it left in the background ends, as the
   * Claude adapter tells it: a turn with no prompt, whose last `usage_update` has its origin.
   */
  readonly background?: boolean | undefined;
}

/** What the Claude and Codex adapters' sessions do. */
const ADAPTER_SESSIONS = {
  resume: true,
  steer: true,
  compaction: true,
  fork: true,
  modes: true,
  questions: true,
} as const;

/** The service tiers that are fast mode, on or off, for an adapter that has only that. */
const TIERS: ReadonlyMap<string, boolean> = new Map([
  ["fast", true],
  ["priority", true],
  ["default", false],
  ["standard", false],
]);

/** The modes that, by the names agents share, ask or change nothing. */
const HELD_MODES = new Set(["plan", "ask", "architect", "default", "readonly"]);

/**
 * Whether a session at an access may be put in a mode of an agent Nest knows nothing of: one whose
 * name says it is held, or any at `full` without prompts.
 */
const allowsMode = (mode: string, access: Access.Settings): boolean =>
  (access.level === "full" && access.permissions === "auto") || HELD_MODES.has(plain(mode));

/**
 * What a turn whose prompt was answered goes on for: the workflows its agent launched, what the
 * agent says once each ends, and the answers to what it was sent since.
 */
interface Staying {
  /** The runs of the workflows that ended and that the agent has yet to answer. */
  readonly owed: Set<string>;
  /** Whether the agent has begun a turn of its own, and until when that is waited for. */
  begun: boolean;
  until: number;
  /** How many prompts it was sent since that it has not answered, and the answers. */
  asked: number;
  readonly answers: Array<Exit.Exit<typeof PromptResult.Type, HarnessError>>;
  /** Sends it a prompt that is part of the turn. */
  readonly send: (input: Input) => Effect.Effect<void>;
  /** Done when any of it changes. */
  changed: Deferred.Deferred<void>;
}

/** A turn as it ends: whether it was asked to, and the plan it was to make. */
interface Ending {
  readonly asked: Deferred.Deferred<void>;
  interrupted: boolean;
  plan: string | undefined;
  /** Whether the plan was turned down, so that the agent stopped with it. */
  kept: boolean;
  /** Whether it is being stopped, however. */
  stopping: boolean;
  staying: Staying | undefined;
}

const wake = (staying: Staying | undefined) => {
  if (staying !== undefined) {
    const { changed } = staying;
    staying.changed = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(changed, Effect.void);
  }
};

const sum = (x: number | null | undefined, y: number | null | undefined) => (x ?? 0) + (y ?? 0);

/** Two prompts' answers as one turn's: the later one's end, and the tokens of both. */
const joinResults = (
  one: typeof PromptResult.Type,
  other: typeof PromptResult.Type,
): typeof PromptResult.Type => {
  const [a, b] = [one.usage, other.usage];
  if (a === null || a === undefined || b === null || b === undefined) {
    return { ...other, usage: b ?? a };
  }
  return {
    ...other,
    usage: {
      inputTokens: sum(a.inputTokens, b.inputTokens),
      outputTokens: sum(a.outputTokens, b.outputTokens),
      cachedReadTokens: sum(a.cachedReadTokens, b.cachedReadTokens),
      cachedWriteTokens: sum(a.cachedWriteTokens, b.cachedWriteTokens),
      thoughtTokens: sum(a.thoughtTokens, b.thoughtTokens),
      totalTokens: sum(a.totalTokens, b.totalTokens),
    },
  };
};

const make: (options: AcpOptions, preset?: Preset) => Build = Effect.fnUntraced(function* (
  options: AcpOptions,
  preset: Preset = {},
) {
  const meta = preset.meta;
  const label = options.label ?? options.command;
  const harnessScope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const debug = (yield* debugTopics).includes("acp");
  const lock = yield* Semaphore.make(1);
  /**
   * The agent's processes, each started when it is first needed, by what the client says of
   * itself in `initialize`, for all the sessions on it:
   *
   * - whether it takes subagents as sessions, for the sessions that are given subagents: to a
   *   client that does, the Claude adapter answers a prompt without waiting for the subagents in
   *   the background, which a `full` session left as the machine has it may launch;
   * - whether it takes questions, for the sessions with somebody to ask: to one that does, the
   *   adapters give the agent the tool that asks them.
   */
  const lives = new Map<string, Live>();
  /** The last sign-in state the agent pushed (`auth/status_update`). */
  let pushedAuth: string | undefined;

  const decode =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, operation: string) =>
    (value: unknown) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(
          (cause) =>
            new HarnessError({
              kind: "provider",
              harness: label,
              reason: "unreadable",
              operation,
              cause,
            }),
        ),
      );

  /** It cannot do this, or not now. */
  const unable = (operation: string, why: string) =>
    new HarnessError({
      kind: "provider",
      harness: label,
      reason: "failed",
      operation,
      cause: new Error(`${label}: ${why}`),
    });
  /** An access it cannot hold, or a mode it may not take, or did not. */
  const refuse = (issue: string) =>
    new HarnessError({ kind: "provider", harness: label, reason: "access_not_held", issue });

  /**
   * Asks the turn in progress, which reports the request and its answer. With no turn, or once
   * the turn has ended, the request is answered `cancelled`, as ACP wants after a cancel.
   */
  const answerPermission = Effect.fnUntraced(function* (
    { routes, rootOf }: Router,
    params: unknown,
  ) {
    const request = yield* decodePermissionParams(params).pipe(
      Effect.mapError(
        () => new JsonRpc.RpcError({ code: INVALID_PARAMS, text: "Invalid permission request" }),
      ),
    );
    const route = routes.get(rootOf(request.sessionId));
    yield* route?.adopted ?? Effect.void;
    const turn = route?.turn();
    const { toolCall } = request;
    // A request may name a call the agent already reported and leave out what it said of it, as
    // ACP's tool call updates do: Codex asks leave for an MCP tool call by its ID alone.
    const known = Predicate.isNullish(toolCall.toolCallId)
      ? undefined
      : route?.call(toolCall.toolCallId);
    const title = toolCall.title ?? known?.title ?? "";
    const kind = toolCall.kind ?? known?.kind ?? "other";
    const input = toolCall.rawInput ?? known?.input;
    // Leave to go on from a plan. What it may do "always" is to leave the modes that ask.
    const leavesPlan = toolCall.kind === "switch_mode";
    const answered = leavesPlan
      ? route?.planned(Option.getOrUndefined(decodeProposedPlan(toolCall.rawInput))?.plan)
      : undefined;
    const tool = toolCall.name ?? undefined;
    const sandboxed =
      kind === "execute" &&
      route !== undefined &&
      preset.holdsCommand?.(route.access, tool) === true;
    const mayLoosen =
      !leavesPlan || (route?.access.level === "full" && route.access.permissions === "auto");
    const decision =
      route === undefined || turn === undefined
        ? undefined
        : yield* turn.ask(answered === undefined ? route.permit : () => Effect.succeed(answered), {
            ...(Predicate.isNullish(toolCall.toolCallId) ? {} : { toolCall: toolCall.toolCallId }),
            kind,
            title,
            ...(tool === undefined ? {} : { tool }),
            ...(input === undefined ? {} : { input }),
            ...(sandboxed ? { sandboxed } : {}),
            allowAlways:
              !leavesPlan && request.options.some((option) => option.kind === "allow_always"),
          });
    if (leavesPlan && decision?.outcome === "reject") {
      route?.kept();
    }
    const kinds =
      decision === undefined
        ? []
        : leavesPlan && decision.outcome !== "reject"
          ? ["allow_once", ...(mayLoosen ? ["allow_always"] : [])]
          : OPTION_KINDS[decision.outcome];
    const option =
      decision === undefined
        ? undefined
        : kinds
            .map((kind) => request.options.find((entry) => entry.kind === kind))
            .find((entry) => entry !== undefined);
    if (debug) {
      process.stderr.write(
        `[acp] permission ${JSON.stringify(toolCall)} -> ${decision?.outcome ?? "cancelled"}\n`,
      );
    }
    return option === undefined
      ? { outcome: { outcome: "cancelled" } }
      : {
          outcome: { outcome: "selected", optionId: option.optionId },
          // ACP has no field for why; an agent that reads this can tell its model. The Claude
          // adapter does not (`Claude.refusals`).
          ...(decision?.reason === undefined ? {} : { _meta: { reason: decision.reason } }),
        };
  });

  /**
   * Puts an agent's form to the turn in progress as questions, and fills it in with the answers.
   * With nobody to ask, no turn, or a form that is a page to open, it is answered `cancel`; one
   * the user declined to answer, `decline`.
   */
  const answerQuestion = Effect.fnUntraced(function* ({ routes, rootOf }: Router, params: unknown) {
    const asked = yield* decodeElicitation(params).pipe(
      Effect.mapError(
        () => new JsonRpc.RpcError({ code: INVALID_PARAMS, text: "Invalid elicitation" }),
      ),
    );
    const route = Predicate.isNullish(asked.sessionId)
      ? undefined
      : routes.get(rootOf(asked.sessionId));
    yield* route?.adopted ?? Effect.void;
    const turn = route?.turn();
    if (route?.ask === undefined || turn === undefined || (asked.mode ?? "form") !== "form") {
      return { action: "cancel" };
    }
    const form = formOf(asked);
    const confirms = form.questions.length === 0;
    const answer = yield* turn.question(
      route.ask,
      confirms
        ? { questions: [{ id: CONFIRM, prompt: asked.message ?? "Continue?", options: YES_NO }] }
        : {
            ...(form.questions.length > 1 && Predicate.isNotNullish(asked.message)
              ? { title: asked.message }
              : {}),
            questions: form.questions,
          },
    );
    if (answer === undefined) {
      return { action: "cancel" };
    }
    if (confirms) {
      const said = [answer.answers[CONFIRM] ?? ""].flat()[0] ?? "";
      return answer.cancelled !== true && YES.has(said.trim().toLowerCase())
        ? { action: "accept", content: {} }
        : { action: "decline" };
    }
    const content = form.fill(answer.answers);
    return answer.cancelled === true || Object.keys(content).length === 0
      ? { action: "decline" }
      : { action: "accept", content };
  });

  const onNotification =
    ({ routes, parents, announced, rootOf }: Router) =>
    (method: string, params: unknown) =>
      Effect.sync(() => {
        if (debug) {
          process.stderr.write(`[acp] ${method} ${JSON.stringify(params)}\n`);
        }
        if (method === "auth/status_update") {
          const status = decodeAuthStatus(params);
          if (Option.isSome(status)) {
            pushedAuth = status.value.state;
          }
          return;
        }
        if (method === Workflows.SDK_MESSAGE) {
          const said = decodeSdkMessage(params);
          if (Option.isSome(said)) {
            routes.get(said.value.sessionId)?.sdk(said.value.message);
          }
          return;
        }
        if (method !== "session/update") {
          return;
        }
        const notification = decodeSessionNotification(params);
        if (notification._tag === "None") {
          return;
        }
        const { sessionId, update } = notification.value;
        if (
          update.sessionUpdate === "subagent_update" &&
          update.sessionId !== undefined &&
          update.sessionId !== rootOf(sessionId)
        ) {
          parents.set(update.sessionId, sessionId);
        }
        const root = rootOf(sessionId);
        if (update.sessionUpdate === "available_commands_update" && root === sessionId) {
          announced.set(root, commandsOf(update.availableCommands));
        }
        routes.get(root)?.update(update, root === sessionId ? undefined : sessionId);
      });

  const start = Effect.fnUntraced(function* (
    subagents: boolean,
    questions: boolean,
    held: Readonly<Record<string, string>>,
  ) {
    const scope = yield* Scope.fork(harnessScope);
    const router = makeRouter();
    return yield* Effect.gen(function* () {
      yield* preset.before ?? Effect.void;
      const peer = yield* JsonRpc.connect({
        label,
        command: options.command,
        args: options.args ?? [],
        env: { ...(preset.env ?? options.env), ...held },
        ...(preset.cwd === undefined ? {} : { cwd: preset.cwd }),
        debug,
        onRequest: (method, params) => {
          if (debug) {
            process.stderr.write(`[acp] request ${method} ${JSON.stringify(params)}\n`);
          }
          return method === "session/request_permission"
            ? answerPermission(router, params)
            : QUESTION_METHODS.has(method)
              ? answerQuestion(router, params)
              : Effect.fail(
                  new JsonRpc.RpcError({
                    code: JsonRpc.METHOD_NOT_FOUND,
                    text: `Nest has no ${method}`,
                  }),
                );
        },
        onNotification: onNotification(router),
      });
      const initialized = yield* peer
        .request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            // Subagents as sessions of their own, so that their work is told apart from the
            // session's.
            ...(subagents ? { subagents: {} } : {}),
            // Forms only: a page to open is for a sign-in, which `AcpAuth` does.
            ...(questions ? { elicitation: { form: {} } } : {}),
            session: { configOptions: { boolean: {} }, compaction: {} },
            // What a command prints as it runs: the adapters' own extension.
            _meta: { terminal_output: true, terminal_output_delta: true },
          },
          clientInfo: { name: "nest", version: "0.0.0" },
        })
        .pipe(
          // An agent that refuses to start says why on stderr: it goes in the cause.
          Effect.catchTags({
            RpcError: (error) =>
              Effect.flatMap(peer.stderr, (tail) =>
                Effect.fail(harnessErrorOf(label, error, tail)),
              ),
          }),
          // One that ended says how, and what it wrote last.
          Stderr.diagnosed(peer.stderr),
          Effect.flatMap(decode(InitializeResult, "initialize")),
        );
      const steering = decodeSteeringSupport(initialized._meta?.["steering"]);
      const version = initialized.agentInfo?.version;
      const refused = preset.refuses?.(version ?? undefined);
      if (refused !== undefined) {
        return yield* unable("initialize", refused);
      }
      if (preset.authenticate !== undefined) {
        yield* peer
          .request("authenticate", { methodId: preset.authenticate })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "RpcError" && error.text.startsWith(NO_BROWSER)
                ? new HarnessError({ kind: "auth", harness: label, reason: "failed", cause: error })
                : harnessErrorOf(label, error),
            ),
          );
      }
      return {
        peer,
        router,
        capabilities: initialized.agentCapabilities ?? {},
        version: Predicate.isNotNullish(version) ? version : undefined,
        steering: steering._tag === "Some" && steering.value.supported,
        scope,
      } satisfies Live;
    }).pipe(
      Scope.provide(scope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
  });

  /** The agent process for such sessions, started again when it has died. */
  const ensure = ({
    subagents = false,
    questions = false,
    held = {},
  }: {
    readonly subagents?: boolean;
    readonly questions?: boolean;
    readonly held?: Readonly<Record<string, string>>;
  } = {}) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const which = `${subagents ? "subagents" : ""}/${questions ? "questions" : ""}/${JSON.stringify(held)}`;
        const live = lives.get(which);
        if (live !== undefined && !(yield* live.peer.isClosed)) {
          return live;
        }
        if (live !== undefined) {
          yield* Scope.close(live.scope, Exit.void);
        }
        lives.delete(which);
        const started = yield* start(subagents, questions, held);
        lives.set(which, started);
        return started;
      }),
    );

  /**
   * Opens a session. `setup.close` is its cleanup from the moment the agent gave its ID: an open
   * that fails after it closes the session on the agent at once.
   */
  const openSession = Effect.fn("Acp.open")(function* (
    session: SessionOptions,
    setup: { close?: Effect.Effect<void> },
  ) {
    const held: Codex.Held =
      preset.held === undefined
        ? {}
        : yield* preset
            .held(session)
            .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const concern = preset.concern?.(session) ?? held.concern;
    if (concern !== undefined && session.enforce !== "best") {
      return yield* refuse(concern);
    }
    const { peer, capabilities, steering, router } = yield* ensure({
      subagents: preset.subagents?.(session) === true,
      questions: session.ask !== undefined,
      ...(held.env === undefined ? {} : { held: held.env }),
    });
    const { routes, parents, announced, rootOf } = router;
    /** A failure of the process that ended, with its exit code and the end of its stderr. */
    const diagnosed = Stderr.diagnosed(peer.stderr);
    const request = (method: string, params: unknown) =>
      peer.request(method, params).pipe(
        Effect.mapError((error) => harnessErrorOf(label, error)),
        diagnosed,
      );
    const sessionCapabilities = capabilities.sessionCapabilities ?? {};
    // The agent reaches Nest's tools over MCP: served for the session's scope.
    const endpoint = yield* session.mountMcp;
    const hostServers = (session.mcpServers ?? []).map((server) => ({
      server,
      issue: serverIssue(server, capabilities),
    }));
    const mcpServers = [
      ...(endpoint === undefined ? [] : [mcpServerOf(endpoint, capabilities)]),
      ...hostServers.flatMap(({ server, issue }) =>
        issue === undefined ? [hostServerOf(server)] : [],
      ),
    ];
    // ACP's `override` takes the place of the agent's own system prompt; `append` adds to it.
    const overrides = canOverride(sessionCapabilities.systemPrompt);
    const replaces = session.instructionsMode === "replace";
    const instructions = [session.instructions, preset.note?.(session.access) ?? ""]
      .filter((part) => part !== "")
      .join("\n\n");
    const systemPrompt =
      Predicate.isNotNullish(sessionCapabilities.systemPrompt) && instructions !== ""
        ? {
            mode: replaces && overrides ? "override" : "append",
            content: [{ type: "text", text: instructions }],
          }
        : undefined;
    const withPrompt = systemPrompt === undefined ? {} : { systemPrompt };
    // A model's settings may have the mode, as `Models.Options` does.
    const optionMode = Object.entries(session.modelOptions ?? {}).find(
      ([name]) => plain(name) === "mode",
    )?.[1];
    const startMode = session.mode ?? (optionMode === undefined ? undefined : String(optionMode));
    // A session may be put in plan mode later, where its access allows it: it needs what leaves it.
    const sessionMeta = meta?.({
      ...session,
      mode: startMode,
      plans: (preset.allowsMode ?? allowsMode)("plan", session.access),
    });
    const withMeta = sessionMeta === undefined ? {} : { _meta: sessionMeta };

    let state: SessionState | undefined;
    let sessionId: string | undefined;

    if (session.resume !== undefined) {
      const params = {
        sessionId: session.resume,
        cwd: session.cwd,
        mcpServers,
        ...withPrompt,
        ...withMeta,
      };
      const method = Predicate.isNotNullish(sessionCapabilities.resume)
        ? "session/resume"
        : capabilities.loadSession === true
          ? "session/load"
          : undefined;
      if (method !== undefined) {
        // The history `session/load` replays goes nowhere: no route is set yet. A session
        // the agent no longer has means a new one.
        const resumed = yield* request(method, params).pipe(
          Effect.flatMap(decode(SessionState, method)),
          Effect.option,
        );
        if (resumed._tag === "Some") {
          state = resumed.value;
          sessionId = session.resume;
        }
      }
    }

    const resumed = sessionId !== undefined;
    if (sessionId === undefined) {
      state = yield* request("session/new", {
        cwd: session.cwd,
        mcpServers,
        ...withPrompt,
        ...withMeta,
      }).pipe(Effect.flatMap(decode(SessionState, "session/new")));
      if (state.sessionId === undefined) {
        return yield* new HarnessError({
          kind: "provider",
          harness: label,
          reason: "no_session",
        });
      }
      sessionId = state.sessionId;
    }
    const id = sessionId;

    /** Set once the session cannot go on: the agent may still be at its last turn. */
    let broken: HarnessError | undefined;
    /** The route the session's updates and requests take, once it is set. */
    let route: Route | undefined;
    let closed = false;
    /**
     * Ends the session on the agent, once: no update, request or command of it reaches Nest
     * after, and the agent drops it where it can.
     */
    const close = Effect.gen(function* () {
      if (closed) {
        return;
      }
      closed = true;
      if (routes.get(id) === route) {
        routes.delete(id);
      }
      announced.delete(id);
      for (const child of [...parents.keys()].filter((child) => rootOf(child) === id)) {
        parents.delete(child);
      }
      if (Predicate.isNotNullish(sessionCapabilities.close) && !(yield* peer.isClosed)) {
        // An agent that does not answer is not waited for.
        yield* peer
          .request("session/close", { sessionId: id })
          .pipe(Effect.timeoutOption(CANCEL_WAIT), Effect.ignore);
      }
    });
    /**
     * The agent did not answer a cancel in time: whatever it does yet (its output, its requests,
     * its tool calls) may come at any time, so the session takes no other turn. It is closed, and
     * what the agent sends of it after reaches nothing.
     */
    const abandon = Effect.suspend(() => {
      broken ??= new HarnessError({
        kind: "provider",
        harness: label,
        reason: "no_answer",
        operation: "session/cancel",
      });
      return close;
    });
    // From here on, whatever fails closes it: none is left open on the agent.
    setup.close = close;
    yield* Effect.addFinalizer(() => close);

    // The mode the access needs. The agent may lack it, or clamp it as it sets it (it says so
    // with `current_mode_update` before its answer): under `strict` the open fails, so failover
    // tries the next model; under `best` the first turn says so.
    const modes = state?.modes;
    const wantedMode = preset.mode?.(session.access) ?? options.mode;
    let modeIssue: string | undefined;
    /** The mode the session is in, as far as the agent says. */
    let modeNow = modes?.currentModeId;
    if (wantedMode !== undefined && modes?.currentModeId !== wantedMode) {
      // A resumed session may not list its modes: it is asked anyway, and its answer decides.
      const available = Predicate.isNullish(modes)
        ? undefined
        : modes.availableModes.map((mode) => mode.id);
      if (available === undefined || available.includes(wantedMode)) {
        // What the agent says its mode is as it sets it; nothing said, it took the one asked.
        let said: string | undefined;
        routes.set(id, {
          sdk: () => undefined,
          update: (update) => {
            if (update.sessionUpdate === "current_mode_update" && update.currentModeId) {
              said = update.currentModeId;
            }
          },
          permit: session.permit,
          ask: undefined,
          access: session.access,
          turn: () => undefined,
          adopted: Effect.void,
          call: () => undefined,
          planned: () => undefined,
          kept: () => undefined,
        });
        const set = yield* request("session/set_mode", { sessionId: id, modeId: wantedMode }).pipe(
          Effect.ensuring(Effect.sync(() => routes.delete(id))),
          Effect.result,
        );
        if (Result.isFailure(set)) {
          if (available !== undefined) {
            return yield* set.failure;
          }
          modeIssue = `it has no session modes, so mode "${wantedMode}" could not be set.`;
        } else {
          modeNow = said ?? wantedMode;
          if (modeNow !== wantedMode) {
            modeIssue = `it was asked for mode "${wantedMode}", and is in ${modeNow}.`;
          }
        }
      } else {
        modeIssue = `it has no mode "${wantedMode}" (it has ${available.length === 0 ? "none" : available.join(", ")}).`;
      }
    }
    if (modeIssue !== undefined && session.enforce !== "best") {
      return yield* refuse(modeIssue);
    }

    const modelOption = state?.configOptions?.find(isModelOption);
    const isSelect = modelOption?.type === "select";
    let model =
      isSelect && typeof modelOption?.currentValue === "string"
        ? modelOption.currentValue
        : undefined;

    /** A model the agent kept after declining the one asked for, and the one it declined. */
    let declined: { readonly kept: string; readonly asked: string } | undefined;
    if (session.model !== undefined) {
      if (modelOption === undefined || !isSelect) {
        return yield* new HarnessError({
          kind: "provider",
          harness: label,
          reason: "fixed_model",
          model: session.model,
        });
      }
      const values = valuesOf(modelOption);
      const unknown = new HarnessError({
        kind: "provider",
        harness: label,
        reason: "unknown_model",
        model: session.model,
        cause: new Error(`Its models: ${values.map((entry) => entry.value).join(", ")}.`),
      });
      // An adapter that resolves ids gets one it does not list as it is: guessing by its words
      // could pick another version. A picker may leave out the model the session runs on.
      const listed =
        session.model === model
          ? model
          : preset.resolvesModels === true
            ? values.find((entry) => entry.value === session.model)?.value
            : matchModel(values, session.model);
      const value = listed ?? (preset.resolvesModels === true ? session.model : undefined);
      if (value === undefined) {
        return yield* unknown;
      }
      if (value !== model) {
        // Its answer has the options as they are now: a model has efforts of its own.
        const changed = yield* request("session/set_config_option", {
          sessionId: id,
          configId: modelOption.id,
          value,
        }).pipe(
          Effect.mapError((error) =>
            listed === undefined && error.kind === "provider" ? unknown : error,
          ),
          Effect.flatMap(decode(ConfigOptions, "session/set_config_option")),
        );
        if (Predicate.isNotNullish(changed.configOptions) && state !== undefined) {
          state = { ...state, configOptions: changed.configOptions };
        }
        // An agent may answer with the model it keeps rather than fail: it runs on that one.
        const kept = settingsOf(changed.configOptions).model;
        if (listed !== undefined && kept !== undefined && kept !== value) {
          declined = { kept, asked: value };
        }
      }
      // A resolved id comes back as the value the adapter lists it by.
      model =
        declined?.kept ??
        (listed === undefined ? (settingsOf(state?.configOptions).model ?? value) : value);
    }

    /** The session's options as they are now. */
    let settable: ReadonlyArray<ConfigOption> = state?.configOptions ?? [];
    const setOption = Effect.fnUntraced(function* (option: ConfigOption, value: string | boolean) {
      const changed = yield* request("session/set_config_option", {
        sessionId: id,
        configId: option.id,
        ...(typeof value === "boolean" ? { type: "boolean" } : {}),
        value,
      }).pipe(Effect.flatMap(decode(ConfigOptions, "session/set_config_option")));
      settable =
        changed.configOptions ??
        // An agent that does not answer with its options runs at the value it was given.
        settable.map((entry) =>
          entry.id === option.id ? { ...entry, currentValue: value } : entry,
        );
    });
    /**
     * Sets the reasoning effort, by the option the agent has for it. One the model does not have is
     * not set: what to tell of it.
     */
    const setEffort = Effect.fnUntraced(function* (effort: string) {
      const option = settable.find(isEffortOption);
      const value = option?.type === "select" ? valueFor(option, effort) : undefined;
      if (option === undefined || value === undefined) {
        return option === undefined
          ? `${label} has no effort setting for this model: effort ${effort} is not set.`
          : `${label} has no effort ${effort} for this model (it has ${takes(option)}): it is not set.`;
      }
      if (option.currentValue !== value) {
        yield* setOption(option, value);
      }
      return undefined;
    });

    // What is told on the first turn, and what happens between two, on the next.
    const told: Array<SessionEvent> = [];
    for (const { server, issue } of hostServers) {
      if (issue !== undefined) {
        told.push({
          type: "session.updated",
          notice: `${label} runs without the MCP server ${server.name}: ${issue}`,
        });
      }
    }
    if (concern !== undefined) {
      told.push({
        type: "session.updated",
        notice: `${label} runs without the access it was given: ${concern}`,
      });
    }
    if (modeIssue !== undefined) {
      told.push({
        type: "session.updated",
        notice: `${label} runs without the access it was given: ${modeIssue}`,
      });
    }
    if (declined !== undefined) {
      told.push({
        type: "session.updated",
        notice: `${label} kept the model ${declined.kept}: it did not change to ${declined.asked}.`,
      });
    }
    if (session.effort !== undefined) {
      const notice = yield* setEffort(session.effort);
      if (notice !== undefined) {
        told.push({ type: "session.updated", notice });
      }
    }
    // The other settings, each by the option the agent has for it. A mode is set last, by what
    // the access allows, however it was asked for.
    let wantedStart = startMode;
    for (const [name, given] of Object.entries(session.modelOptions ?? {})) {
      const tier = plain(name) === "servicetier";
      const named = optionNamed(settable, name);
      if (
        plain(name) === "mode" ||
        (named !== undefined && (isModeOption(named) || isStyleOption(named)))
      ) {
        wantedStart ??= String(given);
        continue;
      }
      // Codex's adapter has its fast tier as fast mode, and no other.
      const option = named ?? (tier ? optionNamed(settable, "fastMode") : undefined);
      const wanted = named === undefined && tier ? TIERS.get(plain(String(given))) : given;
      const value =
        option === undefined || wanted === undefined ? undefined : valueFor(option, wanted);
      if (option === undefined || value === undefined) {
        // What is asked to be off, and is not there, is off.
        if (option !== undefined || given !== false) {
          told.push({
            type: "session.updated",
            notice:
              option === undefined
                ? `${label} has no setting ${name} for this model: it is not set.`
                : `${label} has no ${name} ${String(given)} for this model (it takes ${takes(option)}): it is not set.`,
          });
        }
        continue;
      }
      if (option.currentValue !== value) {
        const set = yield* setOption(option, value).pipe(Effect.result);
        if (Result.isFailure(set)) {
          told.push({
            type: "session.updated",
            notice: `${label} did not take ${name} ${String(given)}: it is not set.`,
          });
        }
      }
    }
    // What the session runs on, asked for or its agent's default: told on the first turn, and
    // again whenever the agent changes it.
    let settings = settingsOf(settable);
    if (Object.keys(settings).length > 0) {
      told.push({ type: "session.updated", ...settings });
    }
    // What the session had cost so far, as the agent counts it (the Claude adapter, cumulatively).
    let spent = 0;
    /** The tokens in its context window, as it last said. */
    let used: number | undefined;

    // Without a system prompt, the instructions lead the first prompt.
    let preface =
      systemPrompt === undefined && !resumed && instructions !== "" ? instructions : undefined;
    /** What the host knows of the moment goes with the first prompt that is not a command. */
    let context = session.context === "" ? undefined : session.context;
    let onUpdate: ((update: Update, agent: string | undefined) => void) | undefined;
    let current: Turn | undefined;
    /** The tool calls of the turn in progress, by their IDs. */
    let calls: Map<string, Call> | undefined;
    let ending: Ending | undefined;

    /** What the agent left running, by its tool call: in words, and until when at most. */
    const left = new Map<string, { readonly title: string; readonly until: number }>();
    /** What of it has ended, since the agent last went on by itself. */
    let over: Array<string> = [];
    /** The turn the agent began by itself, until one of Nest's takes it. */
    let own: OwnTurn | undefined;
    /** Whether somebody takes the agent's own turns: without, they are not kept. */
    let watched = false;
    let begins = Deferred.makeUnsafe<void>();

    /** Keeps what an update says of the agent's background work, and of a turn of its own. */
    const updateBackground = (update: Update, agent: string | undefined) => {
      const item = update.toolCallId;
      if (item !== undefined && agent === undefined) {
        const call = calls?.get(item);
        const said = Option.getOrUndefined(decodeLeft(update._meta))?.claudeCode;
        const title = left.get(item)?.title ?? call?.title ?? update.title ?? "a command";
        if (said?.toolResponse?.backgroundTaskId !== undefined) {
          left.set(item, { title, until: Number.POSITIVE_INFINITY });
        } else if (said?.toolName === "Monitor" && update.status === "completed") {
          const watch = Option.getOrUndefined(decodeMonitor(call?.input));
          left.set(item, {
            title,
            until:
              watch?.persistent === true
                ? Number.POSITIVE_INFINITY
                : Date.now() + (watch?.timeout_ms ?? MONITOR_TIMEOUT),
          });
        }
        if (Option.isSome(decodeExit(update._meta)) && left.delete(item)) {
          over.push(title);
        }
      }
      if (current !== undefined || onUpdate !== undefined || !watched) {
        return;
      }
      if (own === undefined && agent === undefined && BEGINS.has(update.sessionUpdate)) {
        own = {
          updates: [],
          spent,
          after: over,
          ended: Deferred.makeUnsafe<void>(),
          taken: Deferred.makeUnsafe<void>(),
        };
        over = [];
        Deferred.doneUnsafe(begins, Effect.void);
      }
      own?.updates.push([update, agent]);
    };

    /** The workflows its agent launched. */
    const workflows = Workflows.make();
    const tellWorkflows = () => {
      if (current !== undefined) {
        for (const event of workflows.news(Date.now())) {
          current.emit(event);
        }
      }
    };

    /** What an update of the agent's says of the turn of its own that a turn of Nest's waits for. */
    const updateStaying = (update: Update) => {
      const staying = ending?.staying;
      if (staying === undefined) {
        return;
      }
      const origin = Option.getOrUndefined(decodeTurnOrigin(update._meta))?.["_claude/origin"];
      if (update.sessionUpdate === "usage_update" && origin !== undefined) {
        if (origin.kind === "human") {
          return;
        }
        // It ended: the next thing the agent says is another message.
        current?.endText();
        over = [];
        if (origin.runId === undefined) {
          staying.owed.clear();
        } else {
          staying.owed.delete(origin.runId);
        }
        staying.begun = false;
        staying.until = Date.now() + ANSWER_WAIT;
        wake(staying);
      } else if (!staying.begun && staying.asked === 0 && BEGINS.has(update.sessionUpdate)) {
        staying.begun = true;
        wake(staying);
      }
    };

    /** Says it in the turn in progress, or in the next one. */
    const tell = (event: SessionEvent) => {
      if (current === undefined) {
        told.push(event);
      } else {
        current.emit(event);
      }
    };
    // The list as it was last told, as JSON: agents announce the same one again and again, and it
    // can be tens of kilobytes.
    let toldCommands: string | undefined;
    const tellCommands = () => {
      const commands = announced.get(id);
      const list = commands === undefined ? undefined : JSON.stringify(commands);
      if (commands !== undefined && list !== toldCommands) {
        toldCommands = list;
        tell({ type: "commands.updated", commands });
      }
    };

    /** The mode the host put the session in, until the session leaves it. */
    let hostMode: string | undefined;
    /** What the agent said its mode is, since it was last asked for one. */
    let saidMode: string | undefined;
    const enterMode = (mode: string) => {
      modeNow = mode;
      if (mode !== hostMode) {
        hostMode = undefined;
      }
    };

    /** Takes in what the session's options say it runs on now, and tells of a change. */
    const takeSettings = () => {
      const next = settingsOf(settable);
      if (next.model !== undefined) {
        model = next.model;
      }
      if (Object.keys(next).length > 0 && !sameSettings(next, settings)) {
        settings = next;
        tell({ type: "session.updated", ...settings });
      }
    };

    /** The session's compactions, by ID, as their updates left them. */
    const compactions = new Map<string, Compaction>();

    /** What an update says of the session itself, in a turn or between two. */
    const updateSession = (update: Update) => {
      switch (update.sessionUpdate) {
        case "current_mode_update":
          if (update.currentModeId !== undefined) {
            saidMode = update.currentModeId;
            enterMode(update.currentModeId);
            tell({ type: "session.updated", mode: update.currentModeId });
          }
          return;
        case "config_option_update": {
          settable = each(decodeConfigOption, update.configOptions);
          const style = settable.find(isStyleOption)?.currentValue;
          if (typeof style === "string" && (style === "plan") !== (modeNow === "plan")) {
            enterMode(style);
            tell({ type: "session.updated", mode: style });
          }
          takeSettings();
          return;
        }
        case "available_commands_update":
          // Between turns, the next one starts with the last of them.
          if (current !== undefined) {
            tellCommands();
          }
          return;
        case "usage_update":
          used = update.used ?? used;
          if (Predicate.isNotNullish(update.cost)) {
            spent = update.cost.amount;
          }
          return;
        case "compaction_update":
        case "compaction_summary_chunk":
          foldCompaction(compactions, update);
          return;
        default:
          return;
      }
    };

    /** The turn of the agent's own that is under way, until its end, taken or not. */
    let ownEnds: Deferred.Deferred<void> | undefined;
    route = {
      update: (update, agent) => {
        if (preset.background === true) {
          updateBackground(update, agent);
          ownEnds = own?.ended ?? ownEnds;
        }
        if (agent === undefined) {
          updateSession(update);
        }
        onUpdate?.(update, agent);
        if (agent === undefined) {
          updateStaying(update);
        }
        const origin = Option.getOrUndefined(decodeTurnOrigin(update._meta));
        if (
          ownEnds !== undefined &&
          update.sessionUpdate === "usage_update" &&
          origin !== undefined &&
          origin["_claude/origin"].kind !== "human"
        ) {
          Deferred.doneUnsafe(ownEnds, Effect.void);
          ownEnds = undefined;
        }
      },
      sdk: (message) => {
        const ended = workflows.read(message);
        tellWorkflows();
        const staying = ending?.staying;
        if (staying !== undefined) {
          for (const { run } of ended) {
            staying.owed.add(run);
            staying.until = Date.now() + ANSWER_WAIT;
          }
          wake(staying);
        }
      },
      adopted: Effect.suspend(() =>
        own === undefined
          ? Effect.void
          : Effect.asVoid(Effect.timeoutOption(Deferred.await(own.taken), ADOPT_WAIT)),
      ),
      permit: session.permit,
      ask: session.ask,
      access: session.access,
      turn: () => current,
      call: (toolCallId) => calls?.get(toolCallId),
      planned: (markdown) => {
        if (markdown !== undefined) {
          current?.emit({ type: "plan.updated", markdown });
          if (ending !== undefined) {
            ending.plan = markdown;
          }
        }
        return hostMode === "plan" && session.access.permissions === "auto"
          ? { outcome: "reject", reason: "The plan is what was asked for: end with it." }
          : undefined;
      },
      kept: () => {
        if (ending !== undefined) {
          ending.kept = true;
        }
      },
    };
    routes.set(id, route);

    /** The mode the session was opened in, for its access: it may always go back to it. */
    const baseMode = modeNow;
    const mayEnter = (mode: string) =>
      mode === baseMode || (preset.allowsMode ?? allowsMode)(mode, session.access);

    /** Puts the open session on another model or effort, by the options it set them with. */
    const changeModel = Effect.fnUntraced(function* (wanted: {
      readonly model?: string | undefined;
      readonly effort?: string | undefined;
    }) {
      if (wanted.model !== undefined) {
        const option = settable.find(isModelOption);
        if (option === undefined || option.type !== "select") {
          return yield* new HarnessError({
            kind: "provider",
            harness: label,
            reason: "fixed_model",
            model: wanted.model,
          });
        }
        const values = valuesOf(option);
        // A picker may leave out the model the session runs on: that one needs no change.
        const value =
          wanted.model === option.currentValue
            ? wanted.model
            : preset.resolvesModels === true
              ? (values.find((entry) => entry.value === wanted.model)?.value ?? wanted.model)
              : matchModel(values, wanted.model);
        if (value === undefined) {
          return yield* new HarnessError({
            kind: "provider",
            harness: label,
            reason: "unknown_model",
            model: wanted.model,
          });
        }
        if (option.currentValue !== value) {
          yield* setOption(option, value);
          // An agent may answer with the model it keeps rather than fail: it runs on that one.
          const kept = settingsOf(settable).model;
          if (
            values.some((entry) => entry.value === value) &&
            kept !== undefined &&
            kept !== value
          ) {
            tell({
              type: "session.updated",
              notice: `${label} kept the model ${kept}: it did not change to ${value}.`,
            });
          }
        }
      }
      if (wanted.effort !== undefined) {
        // As it opens: an effort the model does not have is said, and not set.
        const notice = yield* setEffort(wanted.effort);
        if (notice !== undefined) {
          tell({ type: "session.updated", notice });
        }
      }
      takeSettings();
    });

    /**
     * Puts the session in a mode: one of the agent's, where its access allows it, or Codex's plan
     * mode. Fails where it has none, may not, or the agent leaves it in another.
     */
    const changeMode = Effect.fnUntraced(function* (wanted: string) {
      if (broken !== undefined) {
        return yield* broken;
      }
      const option = settable.find(isModeOption);
      const style = settable.find(isStyleOption);
      const listed =
        modes?.availableModes ??
        (option === undefined
          ? undefined
          : valuesOf(option).map((entry) => ({ id: entry.value, name: entry.name })));
      const found = listed?.find((mode) =>
        [mode.id, mode.name].some((name) => name?.toLowerCase() === wanted.toLowerCase()),
      )?.id;
      const styled =
        found === undefined && style !== undefined ? valueFor(style, wanted) : undefined;
      if (style !== undefined && typeof styled === "string") {
        if (style.currentValue !== styled) {
          yield* setOption(style, styled);
        }
        hostMode = styled;
        modeNow = styled;
        tell({ type: "session.updated", mode: styled });
        return;
      }
      // A resumed session may not list its modes: it is asked anyway, and its answer decides.
      const mode = found ?? (listed === undefined ? wanted : undefined);
      if (mode === undefined) {
        return yield* refuse(
          `it has no mode "${wanted}" (it has ${listed?.map((entry) => entry.id).join(", ") || "none"}).`,
        );
      }
      if (!mayEnter(mode)) {
        return yield* refuse(`mode "${mode}" would give it more than its access does.`);
      }
      if (style?.currentValue === "plan") {
        yield* setOption(style, "default");
      }
      const before = modeNow;
      const set = (modeId: string) =>
        listed !== undefined && Predicate.isNullish(modes) && option !== undefined
          ? setOption(option, modeId)
          : request("session/set_mode", { sessionId: id, modeId }).pipe(Effect.asVoid);
      saidMode = undefined;
      if (mode !== before) {
        yield* set(mode);
      }
      const now = yield* Effect.sync(() => saidMode);
      if (now !== undefined && now !== mode) {
        if (!mayEnter(now) && before !== undefined) {
          yield* set(before);
        }
        return yield* refuse(`it was asked for mode "${mode}", and is in ${now}.`);
      }
      hostMode = mode;
      modeNow = mode;
      if (now === undefined) {
        tell({ type: "session.updated", mode });
      }
    });
    const cancel = peer.notify("session/cancel", { sessionId: id }).pipe(Effect.ignore);

    const style = settable.find(isStyleOption);
    if (wantedStart !== undefined) {
      const asked = wantedStart;
      const changed = yield* changeMode(asked).pipe(Effect.result);
      if (Result.isFailure(changed)) {
        // Asked for one, the agent took another, which is more than the access gives it.
        if (modeNow !== undefined && !mayEnter(modeNow) && session.enforce !== "best") {
          return yield* changed.failure;
        }
        told.push({
          type: "session.updated",
          notice: `${label} is not in mode ${asked}: ${changed.failure.issue ?? "it did not take it."}`,
        });
      }
    } else if (style?.currentValue === "plan") {
      // Resumed as an earlier run left it, which asked for a plan; this one does not.
      yield* setOption(style, "default").pipe(Effect.ignore);
    }

    /**
     * What one ACP session update adds to the turn's events: of the session, or of its subagent
     * `agent`, whose own usage and settings are the session's business, not the turn's.
     */
    const updateTurn = (
      turn: Turn,
      tools: Map<string, Call>,
      children: Children,
      before: number,
    ) => {
      let contextBefore = used;
      /** Tells what a call printed, and its end where the update is it: whether it was. */
      const tellOutput = (
        update: Update,
        item: string,
        call: Call,
        of: { readonly agent?: string },
      ): boolean => {
        const text = printedBy(call, update);
        if (text !== "") {
          turn.emit({ type: "tool.output.delta", item, ...of, text });
        }
        if (update.status !== "completed" && update.status !== "failed") {
          return false;
        }
        tools.delete(item);
        turn.emit({
          type: "tool.completed",
          item,
          ...of,
          title: call.title,
          kind: call.kind,
          status: update.status,
          ...endOf(call),
        });
        return true;
      };
      return (update: Update, agent: string | undefined) => {
        const of = agent === undefined ? {} : { agent };
        switch (update.sessionUpdate) {
          case "agent_message_chunk":
          case "agent_thought_chunk": {
            // What is not text (an image, a link) is mentioned where it stands.
            const content = readBlock(update.content);
            if (Option.isSome(content)) {
              turn.text(
                update.sessionUpdate === "agent_message_chunk" ? "message" : "reasoning",
                contentText([content.value]),
                agent,
              );
            }
            return;
          }
          case "subagent_update": {
            if (update.sessionId === undefined) {
              return;
            }
            const state = decodeSubagentState(update.state);
            const known = children.get(update.sessionId);
            const child = known ?? { running: true, cancel: false };
            children.set(update.sessionId, child);
            if (update.capabilities !== undefined) {
              child.cancel =
                Predicate.hasProperty(update.capabilities, "cancel") &&
                Predicate.isNotNullish(update.capabilities.cancel);
            }
            const wasRunning = child.running;
            if (state._tag === "Some") {
              child.running = isWorking(state.value.state);
              if (!child.running) {
                turn.endText(update.sessionId);
              }
            }
            // The agent says it is running again after each answer it waited for.
            if (
              known !== undefined &&
              child.running === wasRunning &&
              Predicate.isNullish(update.title) &&
              Predicate.isNullish(update.description)
            ) {
              return;
            }
            turn.emit({
              type: "subagent.updated",
              agent: update.sessionId,
              ...(Predicate.isNullish(update.title) ? {} : { title: update.title }),
              ...(Predicate.isNullish(update.description)
                ? {}
                : { description: update.description }),
              ...(state._tag === "None"
                ? {}
                : {
                    state: isWorking(state.value.state) ? "running" : "idle",
                    ...(state.value.stopReason === undefined
                      ? {}
                      : { stopReason: state.value.stopReason }),
                    ...(state.value.error === undefined
                      ? {}
                      : { error: state.value.error.message }),
                  }),
            });
            return;
          }
          case "session_message": {
            // What a subagent was asked, as its own session receives it: the message's ID is the
            // tool call that launched it. Its answer goes the other way, and a subagent of its
            // own answers it here too: neither is what it was asked.
            const text = decodeTextBlocks(update.content);
            if (
              agent === undefined ||
              update.recipientSessionId !== agent ||
              (update.senderSessionId !== undefined &&
                parents.get(update.senderSessionId) === agent) ||
              text._tag === "None"
            ) {
              return;
            }
            turn.emit({
              type: "subagent.updated",
              agent,
              ...(update.messageId === undefined ? {} : { launch: update.messageId }),
              prompt: text.value.map((block) => block.text).join(""),
            });
            return;
          }
          case "tool_call": {
            // A tool call ends the message before it: the reply is the last message.
            turn.endText(agent);
            const item = update.toolCallId ?? "";
            const call = newCall(update);
            const details = detailsOf(update);
            foldDetails(call, details);
            tools.set(item, call);
            turn.emit({
              type: "tool.started",
              item,
              ...of,
              title: call.title,
              kind: call.kind,
              ...(Predicate.isNullish(update.name) ? {} : { tool: update.name }),
              ...(update.rawInput === undefined ? {} : { input: bounded(update.rawInput) }),
              ...shownDetails(details),
            });
            tellOutput(update, item, call, of);
            return;
          }
          case "tool_call_update": {
            const item = update.toolCallId ?? "";
            // Its updates often leave out what the call started with: each field it has
            // replaces the call's, and the rest stay as they were.
            const call = tools.get(item) ?? newCall({ sessionUpdate: "tool_call" });
            if (Predicate.isNotNullish(update.title)) {
              call.title = update.title;
            }
            if (Predicate.isNotNullish(update.kind)) {
              call.kind = update.kind;
            }
            if (update.rawInput !== undefined) {
              call.input = update.rawInput;
              call.inputChanged = true;
            }
            if (update.rawOutput !== undefined) {
              call.output = update.rawOutput;
            }
            const details = detailsOf(update);
            foldDetails(call, details);
            tools.set(item, call);
            const isEnded = tellOutput(update, item, call, of);
            if (
              !isEnded &&
              (Predicate.isNotNullish(update.title) ||
                Predicate.isNotNullish(update.kind) ||
                update.rawInput !== undefined ||
                Object.keys(details).length > 0)
            ) {
              turn.emit({
                type: "tool.updated",
                item,
                ...of,
                ...(Predicate.isNullish(update.title) ? {} : { title: update.title }),
                ...(Predicate.isNullish(update.kind) ? {} : { kind: update.kind }),
                ...(update.rawInput === undefined ? {} : { input: bounded(update.rawInput) }),
                // A list it replaced is told whole, an empty one too: it cleared it.
                ...details,
              });
            }
            return;
          }
          case "plan":
            turn.emit({ type: "plan.updated", ...of, steps: stepsOf(update.entries) });
            return;
          case "plan_update": {
            const plan = Option.getOrUndefined(decodePlan(update.plan));
            if (Array.isArray(plan?.entries)) {
              turn.emit({ type: "plan.updated", ...of, steps: stepsOf(plan.entries) });
            } else if (Predicate.isNotNullish(plan?.content)) {
              turn.emit({ type: "plan.updated", ...of, markdown: plan.content });
            }
            return;
          }
          case "compaction_update":
          case "compaction_summary_chunk": {
            // The session's fold has taken it in: its end is told once.
            const compaction = compactions.get(compactionIdOf(update));
            if (
              agent === undefined &&
              compaction !== undefined &&
              compaction.status === "completed" &&
              !compaction.told
            ) {
              compaction.told = true;
              turn.emit({
                type: "compaction.completed",
                ...(contextBefore === undefined ? {} : { beforeTokens: contextBefore }),
                ...summaryOf(compaction),
              });
            }
            return;
          }
          case "usage_update":
            if (agent === undefined) {
              contextBefore = update.used ?? contextBefore;
              turn.emit(usageOf(update, before));
            }
            return;
          default:
            return;
        }
      };
    };

    const embeds = capabilities.promptCapabilities?.embeddedContext === true;
    const contentOf = ({ text, attachments }: Input) => [
      { type: "text", text },
      ...attachments.map(blockOf(session.cwd, capabilities.promptCapabilities)),
    ];
    /** Whether a message is one of the session's commands, which nothing may come before. */
    const isCommand = (text: string) => {
      const name = /^\s*\/(\S+)/.exec(text)?.[1];
      return (
        name !== undefined && (announced.get(id) ?? []).some((command) => command.name === name)
      );
    };
    /** A prompt's blocks, with what the session was opened with and the agent has not seen. */
    const firstOf = (input: Input) => {
      if (isCommand(input.text)) {
        return contentOf(input);
      }
      const lead = [
        ...(preface === undefined ? [] : [`${preface}\n\n---\n\n`]),
        ...(context === undefined || embeds ? [] : [`<context>\n${context}\n</context>\n\n`]),
      ].join("");
      const blocks = [
        ...contentOf({ ...input, text: `${lead}${input.text}` }),
        ...(context !== undefined && embeds
          ? [
              {
                type: "resource",
                resource: { uri: "nest-context:///", mimeType: "text/plain", text: context },
              },
            ]
          : []),
      ];
      preface = undefined;
      context = undefined;
      return blocks;
    };

    /** One thing at a time: a turn waits for a compaction to end. */
    const idle = yield* Semaphore.make(1);

    /** Why the agent's process is gone, with its exit code and what it wrote last. */
    const exited = diagnosed(peer.closed);

    /**
     * Waits for a cancelled prompt's answer, as ACP asks; an agent that gives none in time has
     * the session abandoned.
     */
    const stopped = (prompting: Fiber.Fiber<unknown, HarnessError>) =>
      Fiber.await(prompting).pipe(
        Effect.timeoutOption(CANCEL_WAIT),
        Effect.flatMap((answered) =>
          Option.isSome(answered)
            ? Effect.void
            : Fiber.interrupt(prompting).pipe(Effect.andThen(abandon)),
        ),
      );

    /**
     * Goes on with a turn whose prompt was answered while workflows its agent launched work: the
     * agent answers each once it ends, in a turn of its own, which is part of this one. What the
     * agent is sent meanwhile (`steer`) is too.
     */
    const stay = Effect.fnUntraced(function* (
      first: typeof PromptResult.Type,
      turn: Turn,
      end: Ending,
    ) {
      if (first.stopReason !== "end_turn" || workflows.running().length === 0) {
        return first;
      }
      turn.endText();
      const scope = yield* Effect.scope;
      const staying: Staying = {
        owed: new Set(),
        begun: false,
        until: 0,
        asked: 0,
        answers: [],
        send: (input) =>
          Effect.suspend(() => {
            staying.asked += 1;
            return request("session/prompt", { sessionId: id, prompt: contentOf(input) }).pipe(
              Effect.flatMap(decode(PromptResult, "session/prompt")),
              Effect.exit,
              Effect.tap((answer) =>
                Effect.sync(() => {
                  staying.asked -= 1;
                  staying.answers.push(answer);
                  staying.begun = false;
                  staying.until = Date.now() + ANSWER_WAIT;
                  turn.endText();
                  wake(staying);
                }),
              ),
              Effect.forkIn(scope),
              Effect.asVoid,
            );
          }),
        changed: Deferred.makeUnsafe<void>(),
      };
      end.staying = staying;
      let result = first;
      for (;;) {
        for (const answer of staying.answers.splice(0)) {
          result = joinResults(result, yield* answer);
          if (result.stopReason !== "end_turn") {
            return result;
          }
        }
        const { changed } = staying;
        const isWorking = workflows.running().length > 0 || staying.asked > 0;
        if (!isWorking && end.stopping) {
          return { ...result, stopReason: "cancelled" };
        }
        if (isWorking || (staying.owed.size > 0 && staying.begun)) {
          yield* Deferred.await(changed);
          continue;
        }
        const left = staying.until - Date.now();
        if (staying.owed.size === 0 || left <= 0) {
          return result;
        }
        yield* Effect.timeoutOption(Deferred.await(changed), left);
      }
    });

    /**
     * A turn that ends as `asking` does: the prompt's answer, or the end of the turn the agent
     * began by itself, and then with the workflows its agent launched (`stay`). What the agent had
     * said of one of those by then is the turn's.
     */
    const turnUntil = (asking: Effect.Effect<unknown, HarnessError>) =>
      turn(
        { session: id, model },
        Effect.fnUntraced(
          function* (current_) {
            const end: Ending = {
              asked: yield* Deferred.make<void>(),
              interrupted: false,
              plan: undefined,
              kept: false,
              stopping: false,
              staying: undefined,
            };
            yield* idle.withPermits(1)(
              Effect.sync(() => {
                current = current_;
                ending = end;
              }),
            );
            if (broken !== undefined) {
              return yield* broken;
            }
            if (yield* peer.isClosed) {
              return yield* exited;
            }
            for (const event of told.splice(0)) {
              current_.emit(event);
            }
            tellCommands();
            const children: Children = new Map();
            calls = new Map();
            const update = updateTurn(current_, calls, children, own?.spent ?? spent);
            onUpdate = update;
            if (own !== undefined) {
              const { updates, taken } = own;
              own = undefined;
              begins = Deferred.makeUnsafe<void>();
              for (const [said, agent] of updates) {
                update(said, agent);
              }
              yield* Deferred.succeed(taken, undefined);
            }
            workflows.retell();
            tellWorkflows();
            // The prompt runs in a fiber of the turn's own, so that interrupting the turn can
            // tell the agent to stop and wait for it to answer `cancelled`, as ACP asks: what
            // the agent says until then is this turn's, not the next one's.
            const prompting = yield* asking.pipe(
              Effect.flatMap(decode(PromptResult, "session/prompt")),
              Effect.flatMap((answer) => Effect.raceFirst(stay(answer, current_, end), exited)),
              Effect.forkScoped,
            );
            /** Whether the agent did not answer the cancel `interrupt` sent it in time. */
            let unanswered = false;
            const result = yield* Effect.raceFirst(
              Fiber.join(prompting),
              // Asked to end (`interrupt`), an agent that does not answer is not waited for:
              // the turn ends with what it has, and the session with it.
              Deferred.await(end.asked).pipe(
                Effect.andThen(Effect.sleep(CANCEL_WAIT)),
                Effect.andThen(
                  Effect.sync(() => {
                    unanswered = true;
                  }),
                ),
                Effect.as<typeof PromptResult.Type>({ stopReason: "cancelled" }),
              ),
            ).pipe(
              Effect.catchIf(
                (error) => end.interrupted && error.kind === "cancelled",
                () => Effect.succeed<typeof PromptResult.Type>({ stopReason: "cancelled" }),
              ),
              Effect.onInterrupt(() =>
                cancel.pipe(
                  // ACP: requests still waiting for an answer are answered `cancelled`.
                  Effect.andThen(current_.release),
                  Effect.andThen(stopStaying(end)),
                  Effect.andThen(stopped(prompting)),
                ),
              ),
            );
            if (unanswered) {
              yield* Fiber.interrupt(prompting);
              yield* abandon;
            }
            // A subagent that runs on has no turn to answer: it is stopped, where it can be.
            for (const [child, { running, cancel: stops }] of children) {
              if (running && stops) {
                yield* peer.notify("session/cancel", { sessionId: child }).pipe(Effect.ignore);
              }
            }
            const tokens = tokensOf(children.size === 0 ? result.usage : withSubagents(result));
            if (tokens !== undefined) {
              current_.emit(tokens);
            }
            switch (result.stopReason) {
              case "cancelled":
                // A turn that was asked to end, or that stopped with its plan, did not fail.
                if (!end.interrupted && !end.kept) {
                  return yield* new HarnessError({
                    kind: "cancelled",
                    harness: label,
                    reason: "cancelled",
                  });
                }
                break;
              case "refusal":
                return yield* new HarnessError({
                  kind: "provider",
                  harness: label,
                  reason: "refused",
                });
              default:
                break;
            }
            current_.endText();
            const last = current_.lastMessage().trim();
            const plan = end.kept ? (end.plan?.trim() ?? "") : "";
            return {
              text: last.includes(plan)
                ? last
                : [last, plan].filter((part) => part !== "").join("\n\n"),
            };
          },
          Effect.ensuring(
            Effect.sync(() => {
              onUpdate = undefined;
              current = undefined;
              calls = undefined;
              ending = undefined;
            }),
          ),
        ),
      );

    /** The turn was cancelled: it waits for its workflows to stop, and for no answer to them. */
    const stopStaying = (end: Ending) =>
      Effect.sync(() => {
        end.stopping = true;
        wake(end.staying);
      });

    const prompt = (input: Input) =>
      turnUntil(
        Effect.suspend(() => {
          const owed = { preface, context };
          return request("session/prompt", { sessionId: id, prompt: firstOf(input) }).pipe(
            // A prompt the agent answered with an error did not end as a turn: what led it is
            // owed to the next prompt, so a session whose first prompt failed keeps its
            // instructions. One that was cancelled may have been read, and is not sent again.
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (error.kind !== "cancelled") {
                  preface ??= owed.preface;
                  context ??= owed.context;
                }
              }),
            ),
          );
        }),
      );

    /** The agent's own turn, from its start to the end the adapter tells, or its process's. */
    const background: Background = {
      running: () => {
        const now = Date.now();
        return [
          ...[...left.values()].flatMap(({ title, until }) => (until > now ? [title] : [])),
          ...workflows.running(),
          ...(own === undefined ? [] : ["a turn of its own"]),
        ];
      },
      begun: Effect.suspend(() => {
        watched = true;
        return Effect.map(Deferred.await(begins), () => own?.after ?? []);
      }),
      turn: () => {
        const ends = own?.ended;
        return ends === undefined
          ? undefined
          : turnUntil(
              Effect.raceFirst(Effect.as(Deferred.await(ends), { stopReason: "end_turn" }), exited),
            );
      },
    };

    /**
     * Adds to the turn in progress through the steering extension. With `promptRequired` the agent
     * leaves an idle session alone, so a steer that comes too late is declined, for Nest to send
     * as the next message; one the agent answers with an error is declined too. With no answer that
     * can be read (its process ended first), the turn may have it. A turn that goes on for its
     * workflows has an idle agent: it is sent a prompt, which is part of the turn.
     */
    const steer = (input: Input) =>
      Effect.gen(function* () {
        if (current === undefined || broken !== undefined || (yield* peer.isClosed)) {
          return "declined" as const;
        }
        const answered = yield* peer
          .request(STEER_METHOD, {
            sessionId: id,
            prompt: contentOf(input),
            _meta: { steering: { idleBehavior: "promptRequired" } },
          })
          .pipe(Effect.result);
        if (Result.isFailure(answered)) {
          return Predicate.isTagged(answered.failure, "RpcError")
            ? ("declined" as const)
            : ("uncertain" as const);
        }
        // `startedNewTurn`, from an adapter that ignores `idleBehavior`, delivered it too.
        return yield* decode(
          SteerResult,
          STEER_METHOD,
        )(answered.success).pipe(
          Effect.flatMap((answer) => {
            if (answer.outcome !== "promptRequired") {
              return Effect.succeed("accepted" as const);
            }
            const staying = ending?.stopping === true ? undefined : ending?.staying;
            return staying === undefined
              ? Effect.succeed("declined" as const)
              : Effect.as(staying.send(input), "accepted" as const);
          }),
          Effect.orElseSucceed(() => "uncertain" as const),
        );
      });

    const resumes =
      Predicate.isNotNullish(sessionCapabilities.resume) || capabilities.loadSession === true;
    const canCompact = () =>
      preset.sessions?.compaction === true ||
      (announced.get(id) ?? []).some((command) => command.name === "compact");

    /**
     * ACP has no request for it: the agents that compact when told to take a `/compact` message,
     * and say what came of it with `compaction_update`. It is no turn of Nest's.
     */
    const compact = (asked: { readonly instructions?: string } = {}) =>
      idle.withPermits(1)(
        Effect.gen(function* () {
          if (!canCompact()) {
            return yield* unable("compact", "it has no /compact command.");
          }
          if (current !== undefined || own !== undefined) {
            return yield* unable("compact", "a turn is in progress.");
          }
          if (broken !== undefined) {
            return yield* broken;
          }
          if (yield* peer.isClosed) {
            return yield* exited;
          }
          // The window before is what the agent last said it was, until it says it compacted.
          const seen: {
            before: number | undefined;
            after: number | undefined;
            /** The compaction this command started: the first the agent tells of. */
            compaction: Compaction | undefined;
          } = { before: used, after: undefined, compaction: undefined };
          onUpdate = (update, agent) => {
            if (agent !== undefined) {
              return;
            }
            if (update.sessionUpdate === "usage_update" && update.used !== undefined) {
              seen[seen.compaction?.status === "completed" ? "after" : "before"] = update.used;
            }
            if (
              update.sessionUpdate === "compaction_update" ||
              update.sessionUpdate === "compaction_summary_chunk"
            ) {
              seen.compaction ??= compactions.get(compactionIdOf(update));
            }
          };
          const instructions = asked.instructions?.trim() ?? "";
          const prompting = yield* request("session/prompt", {
            sessionId: id,
            prompt: [{ type: "text", text: `/compact ${instructions}`.trim() }],
          }).pipe(Effect.forkScoped);
          const result = yield* Fiber.join(prompting).pipe(
            Effect.onInterrupt(() => cancel.pipe(Effect.andThen(stopped(prompting)))),
            Effect.flatMap(decode(PromptResult, "session/prompt")),
          );
          const compaction = seen.compaction;
          // No turn tells of it: it was no turn of the thread's.
          if (compaction !== undefined) {
            compaction.told = true;
          }
          // Only a compaction the agent says it completed is one.
          if (compaction?.status !== "completed" || result.stopReason !== "end_turn") {
            const why =
              compaction?.error ??
              (result.stopReason === "refusal"
                ? "the model refused"
                : result.stopReason === "cancelled"
                  ? "it was cancelled"
                  : compaction === undefined
                    ? "it did not say it compacted"
                    : compaction.status === "completed"
                      ? `it stopped (${result.stopReason})`
                      : `it ended ${compaction.status}`);
            return yield* unable("compact", `it did not compact: ${why}.`);
          }
          return {
            ...(seen.before === undefined ? {} : { beforeTokens: seen.before }),
            ...(seen.after === undefined ? {} : { afterTokens: seen.after }),
            ...summaryOf(compaction),
          } satisfies CompactionResult;
        }).pipe(
          Effect.scoped,
          Effect.ensuring(
            Effect.sync(() => {
              if (current === undefined) {
                onUpdate = undefined;
              }
            }),
          ),
        ),
      );

    const canFork = Predicate.isNotNullish(sessionCapabilities.fork) && resumes;
    /**
     * The agent has the copy open, with this session's options: it is closed, for the `open` that
     * goes on with it to open it with its own.
     */
    const fork = () =>
      Effect.gen(function* () {
        if (!canFork) {
          return yield* unable("fork", "it cannot fork a session.");
        }
        if (broken !== undefined) {
          return yield* broken;
        }
        const forked = yield* request("session/fork", {
          sessionId: id,
          cwd: session.cwd,
          mcpServers: [],
          ...withPrompt,
          ...withMeta,
        }).pipe(Effect.flatMap(decode(SessionState, "session/fork")));
        if (forked.sessionId === undefined) {
          return yield* new HarnessError({
            kind: "provider",
            harness: label,
            reason: "no_session",
          });
        }
        if (Predicate.isNotNullish(sessionCapabilities.close)) {
          yield* request("session/close", { sessionId: forked.sessionId }).pipe(Effect.ignore);
        }
        announced.delete(forked.sessionId);
        return { id: forked.sessionId };
      });

    /** ACP's cancel, after which the turn ends with what it has: it was asked to, and did not fail. */
    const interrupt = () =>
      Effect.suspend(() => {
        const turn = current;
        const end = ending;
        if (turn === undefined || end === undefined) {
          return Effect.void;
        }
        end.interrupted = true;
        return peer.notify("session/cancel", { sessionId: id }).pipe(
          // ACP: requests still waiting for an answer are answered `cancelled`.
          Effect.andThen(turn.release),
          Effect.andThen(Deferred.succeed(end.asked, undefined)),
          Effect.andThen(stopStaying(end)),
          Effect.asVoid,
        );
      });

    const hasModes =
      preset.sessions?.modes === true ||
      (modes?.availableModes ?? []).length > 0 ||
      settable.some((option) => isModeOption(option) || isStyleOption(option));

    return {
      id,
      resumed,
      model,
      capabilities: {
        resume: resumes,
        steer: steering,
        // `resource_link` is one of the two content blocks every ACP agent takes.
        attachments: true,
        // Every ACP agent takes MCP servers over stdio.
        externalMcp: true,
        ...(canCompact() ? { compaction: true } : {}),
        ...(canFork ? { fork: true } : {}),
        ...(hasModes ? { modes: true } : {}),
        ...(session.ask === undefined ? {} : { questions: true }),
      },
      prompt,
      ...(steering ? { steer } : {}),
      ...(preset.background === true ? { background } : {}),
      compact,
      fork,
      interrupt,
      setMode: changeMode,
      setModel: changeModel,
      cancel,
      isClosed: () => closed || broken !== undefined,
      close,
    } satisfies Session;
  });

  const open = (session: SessionOptions) =>
    Effect.suspend(() => {
      const setup: { close?: Effect.Effect<void> } = {};
      return openSession(session, setup).pipe(Effect.onError(() => setup.close ?? Effect.void));
    });

  /**
   * What the agent says of itself without a model turn. It is started (the process its sessions
   * then use); its version is `initialize`'s `agentInfo`; its sign-in `auth/status`, or what it
   * pushed since, where it has it. Its models are the values of the model option a new session
   * would offer: from `session/options` where it has it, which opens nothing, or else from a
   * session opened for nothing else in the system's temporary directory, at `read` access, and
   * closed where the agent can close one. Every other option a session has is a setting: of the
   * current model only, but for a mode.
   */
  const discover: Effect.Effect<Discovery> = Effect.gen(function* () {
    if (!findable(options.command)) {
      return notInstalled(label, `Nest finds no \`${options.command}\` to run.`);
    }
    const { peer, capabilities, version, router } = yield* ensure();
    const request = (method: string, params: unknown) =>
      peer.request(method, params).pipe(Effect.mapError((error) => harnessErrorOf(label, error)));
    const asked = Predicate.isNotNullish(capabilities.auth?.status)
      ? decodeAuthStatus(yield* request("auth/status", {}).pipe(Effect.orElseSucceed(() => ({}))))
      : Option.none();
    const sessionMeta = meta?.({
      access: Access.settings({ level: "read", permissions: "auto" }),
      cwd: tmpdir(),
      skills: [],
    });
    const withMeta = sessionMeta === undefined ? {} : { _meta: sessionMeta };
    const listing = Predicate.isNotNullish(capabilities.sessionCapabilities?.options);
    const state = listing
      ? yield* request("session/options", { cwd: tmpdir(), ...withMeta }).pipe(
          Effect.flatMap(decode(SessionState, "session/options")),
        )
      : yield* request("session/new", { cwd: tmpdir(), mcpServers: [], ...withMeta }).pipe(
          Effect.flatMap(decode(SessionState, "session/new")),
        );
    if (
      !listing &&
      state.sessionId !== undefined &&
      Predicate.isNotNullish(capabilities.sessionCapabilities?.close)
    ) {
      yield* request("session/close", { sessionId: state.sessionId }).pipe(Effect.ignore);
      router.announced.delete(state.sessionId);
    }
    // What the agent pushed while it answered wins over an `unknown` it answered first.
    const stated = Option.getOrUndefined(asked)?.state;
    const auth = authOf(
      stated === undefined || stated === "unknown" ? (pushedAuth ?? stated) : stated,
    );
    const modelOption = state.configOptions?.find(isModelOption);
    const current =
      typeof modelOption?.currentValue === "string" ? modelOption.currentValue : undefined;
    const settings = modelSettingsOf(state.configOptions ?? []);
    const models =
      modelOption?.type === "select"
        ? valuesOf(modelOption).map(({ value, name, description }): ModelInfo => ({
            id: value,
            label: name,
            ...(Predicate.isNullish(description) ? {} : { description }),
            // A model has settings of its own, and only the current one's are known; a mode is
            // the session's, whatever its model.
            options: settings.filter((setting) => value === current || setting.role === "mode"),
          }))
        : [];
    return {
      installed: true,
      ...(version === undefined ? {} : { version }),
      auth,
      ...(auth === "signed_out"
        ? {
            unavailable: {
              reason: "signed_out" as const,
              message: `${label} is not signed in.`,
            },
          }
        : {}),
      models,
      ...(current === undefined ? {} : { defaultModel: current }),
      source: listing ? "listing" : "session",
    } satisfies Discovery;
  }).pipe(
    Effect.catch((error: HarnessError) =>
      Effect.succeed(
        notUsable(`${label} did not start, or did not say what it has: ${error.message}`),
      ),
    ),
  );

  return {
    label,
    // ACP has no result schema or skills, and its agents run out of process. Every agent takes
    // attachments as `resource_link`s, and MCP servers; the rest is a known adapter's, or its
    // handshake's.
    capabilities: {
      structuredOutput: false,
      nativeSkills: false,
      inProcessTools: false,
      ...(preset.subagents === undefined ? {} : { subagents: true }),
      ...(preset.quotesKeys === true ? { quotesKeys: true } : {}),
      ...preset.sessions,
      attachments: true,
      externalMcp: true,
    },
    open,
    ...(preset.access === undefined ? {} : { access: preset.access }),
    discover,
    auth: AcpAuth.make({ ...options, label }, spawner),
  } satisfies Harness;
});

/** What `installedBin` reads of a package's `package.json`. */
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      bin: Schema.optional(
        Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
      ),
    }),
  ),
);

/**
 * Where an npm package's bin is, from the project or from Nest itself (whose package depends on
 * Claude Code's adapter), so a preset runs the installed adapter without a shell or `npx`.
 */
export const installedBin = (pkg: string, bin: string): string | undefined => {
  for (const base of [join(process.cwd(), "noop.js"), import.meta.filename]) {
    try {
      const manifest = createRequire(base).resolve(`${pkg}/package.json`);
      const { bin: bins } = decodeManifest(readFileSync(manifest, "utf8"));
      const relative = typeof bins === "string" ? bins : bins?.[bin];
      if (relative !== undefined) {
        const path = join(dirname(manifest), relative);
        if (existsSync(path)) {
          return path;
        }
      }
    } catch {
      // Not installed from here.
    }
  }
  return undefined;
};

/** Has the agent not start while `issue` says why it cannot. */
const refusing = (label: string, issue: () => string | undefined): Pick<Preset, "before"> => ({
  before: Effect.suspend(() => {
    const detail = issue();
    return detail === undefined
      ? Effect.void
      : Effect.fail(
          new HarnessError({ kind: "provider", harness: label, reason: "start_failed", detail }),
        );
  }),
});

/** Any agent that speaks ACP over stdio, such as `acp({ command: "opencode", args: ["acp"] })`. */
export const acp = (options: AcpOptions): Definition => define(make(options));

/**
 * A directory of Nest's own for `npx` to start in, removed with the harness: an empty project
 * (`package.json` and nothing else), so `npx` looks for the package in no other. From inside a
 * workspace whose dependencies hold the adapter, `npx` takes that copy, whose bin nothing
 * linked, and the command is not found; from under a shared directory, another user's
 * `node_modules` could answer.
 */
export const npxDirectory = Effect.acquireRelease(
  Effect.sync(() => {
    const directory = mkdtempSync(join(tmpdir(), "nest-npx-"));
    writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
    return directory;
  }),
  (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true })),
);

const preset = (
  pkg: string,
  version: string,
  bin: string,
  label: string,
  options: Partial<AcpOptions>,
  extra: Preset = {},
): Build =>
  Effect.suspend(() => {
    if (options.command !== undefined) {
      return make({ ...options, label, command: options.command }, extra);
    }
    const path = installedBin(pkg, bin);
    return path === undefined
      ? Effect.flatMap(npxDirectory, (cwd) =>
          make(
            { ...options, label, command: "npx", args: ["-y", `${pkg}@${version}`] },
            { ...extra, cwd },
          ),
        )
      : make({ ...options, label, command: process.execPath, args: [path] }, extra);
  });

/** The Claude adapter's variable for how a session's thinking is shown: `summarized` or `omitted`. */
const THINKING_DISPLAY = "CLAUDE_CODE_THINKING_DISPLAY";

/** Claude Code's variable for how long it waits for an MCP server's tool, in milliseconds. */
const TOOL_TIMEOUT = "MCP_TOOL_TIMEOUT";

/** A `homeDir` as a path: `~` is the machine's user's, and a relative one is from Nest's directory. */
const homePath = (directory: string) =>
  resolve(
    directory === "~" || directory.startsWith("~/")
      ? join(homedir(), directory.slice(1))
      : directory,
  );

/** The homes of a Codex whose account has one of its own; `undefined` for one that has not. */
export const codexHomes = (options: {
  readonly homeDir?: string | undefined;
  readonly accountHomeDir?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}): CodexHome.Homes | undefined =>
  options.accountHomeDir === undefined
    ? undefined
    : {
        account: homePath(options.accountHomeDir),
        shared: homePath(
          options.homeDir ?? options.env?.["CODEX_HOME"] ?? process.env["CODEX_HOME"] ?? "~/.codex",
        ),
      };

/**
 * Claude Code through its ACP adapter, signed in as `claude` is on this machine. Its sessions
 * show their thinking summarized (`CLAUDE_CODE_THINKING_DISPLAY`, unless set). Runs the
 * `@agentclientprotocol/claude-agent-acp` Nest's package depends on (or the project's), or, where
 * neither is found, fetches it with `npx`. The adapter runs
 * the machine's own `claude` (by `CLAUDE_CODE_EXECUTABLE`) when there is one, rather than the
 * copy bundled with the Claude Agent SDK. Below `full` access a session has the level's tools,
 * runs its shell in Claude Code's sandbox where it can start, and reads no settings file
 * (`Claude.sessionMeta`, by the table `Claude.table`). Its `discover`, `auth` and `planUsage` ask
 * that `claude` (`Claude.discover`, `ClaudeAuth`, `ClaudeUsage.probe`); with none, it is not
 * installed; with a `command` of its own, `discover` and `auth` ask the adapter. All of them run
 * with `env` and in `homeDir`, so that two of these may be two accounts.
 */
export const claude = ({
  homeDir,
  builtinSubagents = false,
  launchArgs = [],
  ...options
}: ClaudeOptions = {}): Definition =>
  define(
    Effect.suspend(() => {
      const label = options.label ?? "Claude Code";
      const wrong = LaunchArgs.claudeProblem(launchArgs);
      const sessionMeta = Claude.sessionMeta(Claude.sandboxAvailable(), { builtinSubagents });
      const extraArgs = LaunchArgs.claudeExtra(launchArgs);
      const env =
        homeDir === undefined
          ? options.env
          : { ...options.env, CLAUDE_CONFIG_DIR: homePath(homeDir) };
      const executable =
        env?.["CLAUDE_CODE_EXECUTABLE"] ??
        process.env["CLAUDE_CODE_EXECUTABLE"] ??
        onPath("claude");
      const program = executable === undefined ? undefined : { command: executable, env, label };
      const sandbox = Claude.sandboxAvailable();
      return preset(
        "@agentclientprotocol/claude-agent-acp",
        "0.115.0",
        "claude-agent-acp",
        label,
        {
          mode: "default",
          ...options,
          env: {
            ...(executable === undefined ? {} : { CLAUDE_CODE_EXECUTABLE: executable }),
            // Recent models send their thinking empty unless it is asked for summarized; how much
            // they think is their effort's. The machine's or the host's own setting wins.
            ...(process.env[THINKING_DISPLAY] === undefined
              ? { [THINKING_DISPLAY]: "summarized" }
              : {}),
            // Claude Code gives up on a tool after a minute, though the tool goes on. How long one of
            // Nest's may take is the tool's own to say (`timeout`), and the turn's.
            ...(process.env[TOOL_TIMEOUT] === undefined
              ? { [TOOL_TIMEOUT]: String(24 * 60 * 60 * 1000) }
              : {}),
            ...env,
          },
        },
        {
          meta: (session) =>
            Claude.withWorkflows(
              session,
              launchArgs.length === 0
                ? sessionMeta(session)
                : Claude.withExtraArgs(sessionMeta(session), extraArgs),
            ),
          ...refusing(label, () => wrong),
          allowsMode: Claude.allowsMode,
          subagents: Claude.hasSubagents,
          access: Claude.table(sandbox),
          holdsCommand: Claude.holdsCommand(sandbox, { ...process.env, ...env }),
          note: (access) => Claude.refusals(access, sandbox),
          resolvesModels: true,
          background: true,
          sessions: ADAPTER_SESSIONS,
        },
      ).pipe(
        Effect.flatMap((harness) =>
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Harness => ({
            ...harness,
            planUsage: ClaudeUsage.probe({ command: executable, env }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
            // The machine's program says what the adapter runs, unless another adapter is given;
            // without one, Claude Code is not installed here.
            ...(options.command !== undefined
              ? {}
              : {
                  discover:
                    program === undefined
                      ? Effect.succeed(
                          notInstalled(
                            label,
                            "there is no `claude` on PATH (or set CLAUDE_CODE_EXECUTABLE).",
                          ),
                        )
                      : wrong !== undefined
                        ? Effect.succeed(notUsable(wrong))
                        : Claude.discover(program, LaunchArgs.claudeArgs(launchArgs)).pipe(
                            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                          ),
                  auth: ClaudeAuth.make(program, spawner),
                }),
          })),
        ),
      );
    }),
  );

/**
 * Codex through its ACP adapter, signed in as `codex` is on this machine (`~/.codex/auth.json`),
 * or with `CODEX_API_KEY`. The adapter runs the machine's own `codex` (by `CODEX_PATH`) when
 * there is one, rather than the copy bundled with it. A session runs in the mode its access maps
 * to (`Codex.modeFor`, by the table `Codex.table`). Its `discover`, `auth` and `planUsage` ask
 * that `codex` (`Codex.discover`, `CodexAuth`, `CodexUsage.probe`); with none, it is not installed;
 * with a `command` of its own, `discover` and `auth` ask the adapter. All of them run with `env`
 * and in `homeDir`, so that two of these may be two accounts.
 */
export const codex = ({
  homeDir,
  accountHomeDir,
  launchArgs = [],
  ...options
}: CodexOptions = {}): Definition =>
  define(
    Effect.gen(function* () {
      const label = options.label ?? "Codex";
      const homes = codexHomes({ homeDir, accountHomeDir, env: options.env });
      const home = homes?.account ?? (homeDir === undefined ? undefined : homePath(homeDir));
      if (home !== undefined && homes === undefined) {
        // Codex starts in no home that is not there. One that cannot be made, it says so itself.
        try {
          mkdirSync(home, { recursive: true, mode: 0o700 });
        } catch {
          // As above.
        }
      }
      const env =
        home === undefined
          ? options.env
          : {
              // Its databases are the shared home's, unless the person has them elsewhere.
              ...(homes === undefined || process.env["CODEX_SQLITE_HOME"] !== undefined
                ? {}
                : { CODEX_SQLITE_HOME: homes.shared }),
              ...options.env,
              CODEX_HOME: home,
            };
      const executable = env?.["CODEX_PATH"] ?? process.env["CODEX_PATH"] ?? onPath("codex");
      const program =
        executable === undefined
          ? undefined
          : { command: executable, env, label, serverArgs: launchArgs };
      // The adapter runs the program `CODEX_PATH` names, and has no arguments for it.
      const wrapped =
        launchArgs.length === 0 || !LaunchArgs.canWrap || executable === undefined
          ? undefined
          : yield* LaunchArgs.wrapper(executable, launchArgs);
      const wrong = () =>
        LaunchArgs.codexProblem(launchArgs) ??
        (launchArgs.length > 0 && wrapped === undefined
          ? LaunchArgs.canWrap
            ? `${label} takes launch arguments only where \`codex\` is on PATH (or set CODEX_PATH): the copy its adapter brings takes none.`
            : `${label} takes no arguments on this system.`
          : homes === undefined
            ? undefined
            : CodexHome.prepare(homes));
      /** Asks what `ask` does, once the account's home is what it is to be. */
      const prepared = <A, E, R>(ask: Effect.Effect<A, E, R>, or: (issue: string) => A) =>
        Effect.suspend(() => {
          const issue = wrong();
          return issue === undefined ? ask : Effect.succeed(or(issue));
        });
      return yield* preset(
        "@agentclientprotocol/codex-acp",
        "2.13.0",
        "codex-acp",
        label,
        {
          ...options,
          env: {
            ...(executable === undefined ? {} : { CODEX_PATH: executable }),
            ...env,
            ...(wrapped === undefined ? {} : { CODEX_PATH: wrapped.program }),
          },
        },
        {
          mode: Codex.modeFor,
          allowsMode: Codex.allowsMode,
          access: Codex.table,
          concern: Codex.concern,
          held: Codex.held({ command: executable, env, label }),
          ...refusing(label, () => wrong() ?? wrapped?.ensure()),
          sessions: ADAPTER_SESSIONS,
        },
      ).pipe(
        Effect.flatMap((harness) =>
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Harness => ({
            ...harness,
            planUsage: prepared(
              CodexUsage.probe({ command: executable, env, serverArgs: launchArgs }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ),
              (message) => ({
                available: false,
                checkedAt: new Date().toISOString(),
                reason: "failed",
                message,
              }),
            ),
            // The machine's program says what the adapter runs, unless another adapter is given;
            // without one, Codex is not installed here.
            ...(options.command !== undefined
              ? {}
              : {
                  discover:
                    program === undefined
                      ? Effect.succeed(
                          notInstalled(label, "there is no `codex` on PATH (or set CODEX_PATH)."),
                        )
                      : prepared(
                          Codex.discover(program).pipe(
                            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                          ),
                          notUsable,
                        ),
                  auth: CodexAuth.make(program, spawner, () => {
                    const issue = wrong();
                    return issue === undefined ? undefined : Auth.failed(issue);
                  }),
                }),
          })),
        ),
      );
    }),
  );

/**
 * Google's Antigravity, by its own ACP server (`agy acp`), in a profile of Nest's own
 * (`Antigravity.ts`): its Google sign-in is apart from the one of your terminal or IDE, which Nest
 * neither uses nor signs out. With `GEMINI_API_KEY` or `GOOGLE_API_KEY` in `env` it runs on that key
 * instead; one in Nest's own environment is not passed on. It asks before it acts, at every access,
 * and Nest answers by the session's. `command` is another `agy`.
 */
export const antigravity = ({
  homeDir,
  signInMethod,
  ...options
}: AntigravityOptions = {}): Definition =>
  define(
    Effect.suspend(() => {
      const label = options.label ?? "Antigravity";
      const command = options.command ?? onPath("agy") ?? "agy";
      const profile = Antigravity.profileOf({
        command,
        args: options.args,
        label,
        directory: homeDir === undefined ? Antigravity.defaultHome() : homePath(homeDir),
        env: options.env,
        signInMethod,
      });
      return make(
        { mode: "default", ...options, label, command, args: Antigravity.argsOf(profile) },
        {
          env: profile.env,
          authenticate: profile.method,
          refuses: (version) => Antigravity.tooOld(label, version),
          before: Effect.try({
            try: () => Antigravity.prepare(profile),
            catch: (cause) =>
              new HarnessError({ kind: "provider", harness: label, reason: "failed", cause }),
          }).pipe(
            // Without one of its own, `agy` would run on the machine's.
            Effect.andThen(
              Effect.suspend(() =>
                Antigravity.isSignedIn(profile)
                  ? Effect.void
                  : Effect.fail(
                      new HarnessError({ kind: "auth", harness: label, reason: "failed" }),
                    ),
              ),
            ),
          ),
          sessions: { resume: true, fork: true },
          quotesKeys: true,
        },
      ).pipe(
        Effect.flatMap((harness) =>
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Harness => ({
            ...harness,
            discover: Effect.suspend(() =>
              findable(command)
                ? Antigravity.discover(profile, harness.discover ?? Effect.never).pipe(
                    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  )
                : Effect.succeed(notInstalled(label, "there is no `agy` on PATH.")),
            ),
            auth: findable(command)
              ? AntigravityAuth.make(profile, spawner)
              : Auth.notInstalled(label),
          })),
        ),
      );
    }),
  );
