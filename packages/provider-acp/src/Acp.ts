// A harness that runs a coding agent over the Agent Client Protocol: one agent process per
// harness, started on the first session and again if it dies, with every session of the
// harness on it. The presets `claude` and `codex` run the ACP adapters of Claude Code and Codex.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  attachmentName,
  bounded,
  classifyFailure,
  HarnessError,
  define,
  turn,
} from "@nest/core/Harness";
import type {
  Attachment,
  Build,
  Decision,
  Definition,
  Discovery,
  Harness,
  Input,
  McpEndpoint,
  ModelInfo,
  Session,
  SessionEvent,
  SessionOptions,
  Turn,
} from "@nest/core/Harness";
import * as Access from "@nest/core/Access";
import { debugTopics } from "@nest/core/JsonLines";
import * as Models from "@nest/core/Models";
import * as AcpAuth from "./AcpAuth.ts";
import * as Claude from "./Claude.ts";
import * as ClaudeAuth from "./ClaudeAuth.ts";
import * as ClaudeUsage from "./ClaudeUsage.ts";
import * as Codex from "./Codex.ts";
import * as CodexAuth from "./CodexAuth.ts";
import * as CodexUsage from "./CodexUsage.ts";
import * as JsonRpc from "./JsonRpc.ts";
import { effortLabel, findable, onPath } from "./Paths.ts";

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

// What Nest reads of ACP's messages. The agent may send more; it is ignored.

const Capabilities = Schema.Struct({
  loadSession: Schema.optional(Schema.NullOr(Schema.Boolean)),
  mcpCapabilities: Schema.optional(
    Schema.NullOr(Schema.Struct({ http: Schema.optional(Schema.NullOr(Schema.Boolean)) })),
  ),
  sessionCapabilities: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        systemPrompt: Schema.optional(Schema.Unknown),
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

const SelectOption = Schema.Struct({ value: Schema.String, name: Schema.String });
const SelectGroup = Schema.Struct({ options: Schema.Array(SelectOption) });

const ConfigOption = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  category: Schema.optional(Schema.NullOr(Schema.String)),
  currentValue: Schema.optional(Schema.Unknown),
  options: Schema.optional(Schema.Array(Schema.Union([SelectOption, SelectGroup]))),
});

const SessionState = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  configOptions: Schema.optional(Schema.NullOr(Schema.Array(ConfigOption))),
  modes: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        currentModeId: Schema.String,
        availableModes: Schema.Array(Schema.Struct({ id: Schema.String })),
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

const ErrorData = Schema.Struct({ errorKind: Schema.optional(Schema.String) });

const decodeErrorData = Schema.decodeUnknownOption(ErrorData);
const decodePermissionParams = Schema.decodeUnknownEffect(PermissionParams);
const decodeSessionNotification = Schema.decodeUnknownOption(SessionNotification);
const decodeTextContent = Schema.decodeUnknownOption(TextContent);
const decodeQuota = Schema.decodeUnknownOption(Quota);
const decodeSubagentState = Schema.decodeUnknownOption(SubagentState);
const decodeTextBlocks = Schema.decodeUnknownOption(Schema.Array(TextContent));
const decodeRateLimit = Schema.decodeUnknownOption(RateLimit);
const decodeConfigOption = Schema.decodeUnknownOption(ConfigOption);

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32_000;
const REQUEST_CANCELLED = -32_800;
const INVALID_PARAMS = -32_602;

/** How long a cancelled turn waits for the agent to answer its prompt before it ends anyway. */
const CANCEL_WAIT = "5 seconds";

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
  const errorKind = decodeErrorData(error.data).pipe((data) =>
    data._tag === "Some" ? data.value.errorKind : undefined,
  );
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

const isEffortOption = (option: typeof ConfigOption.Type) =>
  option.category === "thought_level" || EFFORT_IDS.has(option.id);

const valuesOf = (option: typeof ConfigOption.Type) =>
  (option.options ?? []).flatMap((entry) => ("options" in entry ? entry.options : [entry]));

const isModelOption = (option: typeof ConfigOption.Type) =>
  option.category === "model" || option.id === "model";

/**
 * The model and effort a session runs on, by its config options: each option's current value
 * and the name the agent shows for it. A model without an effort option leaves effort out.
 */
const settingsOf = (options: ReadonlyArray<typeof ConfigOption.Type> | null | undefined) => {
  const current = (option: typeof ConfigOption.Type | undefined) => {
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

/** The ACP option kinds that carry out a decision, in the order they are looked for. */
const OPTION_KINDS: Readonly<Record<Decision["outcome"], ReadonlyArray<string>>> = {
  allow_once: ["allow_once", "allow_always"],
  allow_always: ["allow_always", "allow_once"],
  reject: ["reject_once", "reject_always"],
};

interface Route {
  /** An update of the session, or of its subagent `agent`'s session. */
  readonly update: (update: Update, agent: string | undefined) => void;
  readonly permit: SessionOptions["permit"];
  /** The turn in progress, which permission requests are asked in. */
  readonly turn: () => Turn | undefined;
}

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

interface Live {
  readonly peer: JsonRpc.Peer;
  readonly capabilities: Capabilities;
  /** The agent's version, from `initialize`'s `agentInfo`. */
  readonly version: string | undefined;
  /** Whether the agent takes `_session/steering`. */
  readonly steering: boolean;
  readonly scope: Scope.Closeable;
}

/**
 * An attachment as ACP's `resource_link` block, which every ACP agent takes: a path as a `file:`
 * URI, from the session's directory when relative.
 */
const resourceLinkOf = (cwd: string) => (attachment: Attachment) => ({
  type: "resource_link",
  uri: "path" in attachment ? pathToFileURL(resolve(cwd, attachment.path)).href : attachment.url,
  name: attachmentName(attachment),
  ...(attachment.mediaType === undefined ? {} : { mimeType: attachment.mediaType }),
});

/**
 * What a preset adds to a session's `session/new`, `session/resume` or `session/load` as its
 * `_meta`, for the session's options: an adapter's own settings, which ACP has no field for.
 */
type SessionMeta = (
  session: Pick<SessionOptions, "access" | "cwd" | "skills" | "subagents">,
) => object | undefined;

/** What a preset adds to an ACP agent: how it holds an access, and how it opens a session for one. */
interface Preset {
  readonly meta?: SessionMeta | undefined;
  /** The mode a session at an access runs in; it wins over `AcpOptions.mode`. */
  readonly mode?: ((access: Access.Settings) => string) | undefined;
  readonly access?: Access.Table | undefined;
  /**
   * What, in the session's directory, would keep it from holding its access, in Nest's words
   * (a checkout's own Codex config): under `strict` the open fails, under `best` the first turn
   * says so.
   */
  readonly concern?: ((session: SessionOptions) => string | undefined) | undefined;
  /**
   * What its sessions do, known of the adapter before one opens (its pinned version resumes and
   * steers); a generic agent says only in its handshake.
   */
  readonly sessions?: { readonly resume: boolean; readonly steer: boolean } | undefined;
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
}

/** What the Claude and Codex adapters' sessions do. */
const ADAPTER_SESSIONS = { resume: true, steer: true } as const;

const make: (options: AcpOptions, preset?: Preset) => Build = Effect.fnUntraced(function* (
  options: AcpOptions,
  preset: Preset = {},
) {
  const meta = preset.meta;
  const label = options.label ?? options.command;
  const harnessScope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const debug = (yield* debugTopics).includes("acp");
  const routes = new Map<string, Route>();
  /**
   * The parent session of each subagent session the agent announced (ACP's subagent sessions):
   * a subagent's updates and permission requests go to the route of its root session.
   */
  const parents = new Map<string, string>();
  const rootOf = (sessionId: string) => {
    let root = sessionId;
    for (let parent = parents.get(root); parent !== undefined; parent = parents.get(root)) {
      root = parent;
    }
    return root;
  };
  const lock = yield* Semaphore.make(1);
  /**
   * The agent's processes, each started when it is first needed: `subagents` for the sessions
   * that are given subagents, `plain` for every other. A client says in `initialize`, for all its
   * sessions, whether it takes subagents as sessions; to one that does, the Claude adapter
   * answers a prompt without waiting for the subagents in the background, which a `full` session
   * left as the machine has it may launch.
   */
  const lives: { plain?: Live; subagents?: Live } = {};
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

  /**
   * Asks the turn in progress, which reports the request and its answer. With no turn, or once
   * the turn has ended, the request is answered `cancelled`, as ACP wants after a cancel.
   */
  const answerPermission = Effect.fnUntraced(function* (params: unknown) {
    const request = yield* decodePermissionParams(params).pipe(
      Effect.mapError(
        () => new JsonRpc.RpcError({ code: INVALID_PARAMS, text: "Invalid permission request" }),
      ),
    );
    const route = routes.get(rootOf(request.sessionId));
    const turn = route?.turn();
    const { toolCall } = request;
    const decision =
      route === undefined || turn === undefined
        ? undefined
        : yield* turn.ask(route.permit, {
            ...(Predicate.isNullish(toolCall.toolCallId) ? {} : { toolCall: toolCall.toolCallId }),
            kind: toolCall.kind ?? "other",
            title: toolCall.title ?? "",
            ...(Predicate.isNullish(toolCall.name) ? {} : { tool: toolCall.name }),
            ...(toolCall.rawInput === undefined ? {} : { input: bounded(toolCall.rawInput) }),
            allowAlways: request.options.some((option) => option.kind === "allow_always"),
          });
    const option =
      decision === undefined
        ? undefined
        : OPTION_KINDS[decision.outcome]
            .map((kind) => request.options.find((entry) => entry.kind === kind))
            .find((entry) => entry !== undefined);
    if (debug) {
      process.stderr.write(
        `[acp] permission ${JSON.stringify(toolCall)} -> ${decision?.outcome ?? "cancelled"}\n`,
      );
    }
    return option === undefined
      ? { outcome: { outcome: "cancelled" } }
      : { outcome: { outcome: "selected", optionId: option.optionId } };
  });

  const onNotification = (method: string, params: unknown) =>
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
      routes.get(root)?.update(update, root === sessionId ? undefined : sessionId);
    });

  const start = Effect.fnUntraced(function* (subagents: boolean) {
    const scope = yield* Scope.fork(harnessScope);
    return yield* Effect.gen(function* () {
      const peer = yield* JsonRpc.connect({
        label,
        command: options.command,
        args: options.args ?? [],
        env: options.env ?? {},
        debug,
        onRequest: (method, params) => {
          if (debug) {
            process.stderr.write(`[acp] request ${method} ${JSON.stringify(params)}\n`);
          }
          return method === "session/request_permission"
            ? answerPermission(params)
            : Effect.fail(
                new JsonRpc.RpcError({
                  code: JsonRpc.METHOD_NOT_FOUND,
                  text: `Nest has no ${method}`,
                }),
              );
        },
        onNotification,
      });
      const initialized = yield* peer
        .request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          // Subagents as sessions of their own, so that their work is told apart from the
          // session's.
          clientCapabilities: subagents ? { subagents: {} } : {},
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
          Effect.flatMap(decode(InitializeResult, "initialize")),
        );
      const steering = decodeSteeringSupport(initialized._meta?.["steering"]);
      const version = initialized.agentInfo?.version;
      return {
        peer,
        capabilities: initialized.agentCapabilities ?? {},
        version: Predicate.isNotNullish(version) ? version : undefined,
        steering: steering._tag === "Some" && steering.value.supported,
        scope,
      } satisfies Live;
    }).pipe(
      Scope.provide(scope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.tapError(() => Scope.close(scope, Exit.void)),
    );
  });

  /** The agent process, started again when it has died. */
  const ensure = (which: keyof typeof lives) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const live = lives[which];
        if (live !== undefined && !(yield* live.peer.isClosed)) {
          return live;
        }
        if (live !== undefined) {
          yield* Scope.close(live.scope, Exit.void);
        }
        delete lives[which];
        const started = yield* start(which === "subagents");
        lives[which] = started;
        return started;
      }),
    );

  const open = Effect.fn("Acp.open")(function* (session: SessionOptions) {
    const concern = preset.concern?.(session);
    if (concern !== undefined && session.enforce !== "best") {
      return yield* new HarnessError({
        kind: "provider",
        harness: label,
        reason: "access_not_held",
        issue: concern,
      });
    }
    const { peer, capabilities, steering } = yield* ensure(
      preset.subagents?.(session) === true ? "subagents" : "plain",
    );
    const request = (method: string, params: unknown) =>
      peer.request(method, params).pipe(Effect.mapError((error) => harnessErrorOf(label, error)));
    const sessionCapabilities = capabilities.sessionCapabilities ?? {};
    // The agent reaches Nest's tools over MCP: served for the session's scope.
    const endpoint = yield* session.mountMcp;
    const mcpServers = endpoint === undefined ? [] : [mcpServerOf(endpoint, capabilities)];
    const systemPrompt =
      Predicate.isNotNullish(sessionCapabilities.systemPrompt) && session.instructions !== ""
        ? { mode: "append", content: [{ type: "text", text: session.instructions }] }
        : undefined;
    const withPrompt = systemPrompt === undefined ? {} : { systemPrompt };
    const sessionMeta = meta?.(session);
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

    // The mode the access needs. The agent may lack it, or clamp it as it sets it (it says so
    // with `current_mode_update` before its answer): under `strict` the open fails, so failover
    // tries the next model; under `best` the first turn says so.
    const modes = state?.modes;
    const wantedMode = preset.mode?.(session.access) ?? options.mode;
    let modeIssue: string | undefined;
    if (wantedMode !== undefined && modes?.currentModeId !== wantedMode) {
      // A resumed session may not list its modes: it is asked anyway, and its answer decides.
      const available = Predicate.isNullish(modes)
        ? undefined
        : modes.availableModes.map((mode) => mode.id);
      if (available === undefined || available.includes(wantedMode)) {
        // What the agent says its mode is as it sets it; nothing said, it took the one asked.
        let modeNow: string | undefined;
        routes.set(id, {
          update: (update) => {
            if (update.sessionUpdate === "current_mode_update" && update.currentModeId) {
              modeNow = update.currentModeId;
            }
          },
          permit: session.permit,
          turn: () => undefined,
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
        } else if (modeNow !== undefined && modeNow !== wantedMode) {
          modeIssue = `it was asked for mode "${wantedMode}", and is in ${modeNow}.`;
        }
      } else {
        modeIssue = `it has no mode "${wantedMode}" (it has ${available.length === 0 ? "none" : available.join(", ")}).`;
      }
    }
    if (modeIssue !== undefined && session.enforce !== "best") {
      if (Predicate.isNotNullish(sessionCapabilities.close)) {
        yield* request("session/close", { sessionId: id }).pipe(Effect.ignore);
      }
      return yield* new HarnessError({
        kind: "provider",
        harness: label,
        reason: "access_not_held",
        issue: modeIssue,
      });
    }

    const modelOption = state?.configOptions?.find(isModelOption);
    const isSelect = modelOption?.type === "select";
    let model =
      isSelect && typeof modelOption?.currentValue === "string"
        ? modelOption.currentValue
        : undefined;

    if (session.model !== undefined) {
      if (modelOption === undefined || !isSelect) {
        return yield* new HarnessError({
          kind: "provider",
          harness: label,
          reason: "fixed_model",
          model: session.model,
        });
      }
      const values = (modelOption.options ?? []).flatMap((entry) =>
        "options" in entry ? entry.options : [entry],
      );
      const unknown = new HarnessError({
        kind: "provider",
        harness: label,
        reason: "unknown_model",
        model: session.model,
        cause: new Error(`Its models: ${values.map((entry) => entry.value).join(", ")}.`),
      });
      // An adapter that resolves ids gets one it does not list as it is: guessing by its words
      // could pick another version.
      const listed =
        preset.resolvesModels === true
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
      }
      // A resolved id comes back as the value the adapter lists it by.
      model = listed === undefined ? (settingsOf(state?.configOptions).model ?? value) : value;
    }

    // The reasoning effort, by the option the agent has for it; told on the first turn.
    const told: Array<SessionEvent> = [];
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
    if (session.effort !== undefined) {
      const option = state?.configOptions?.find(isEffortOption);
      const wanted = session.effort.toLowerCase();
      const value =
        option?.type === "select"
          ? valuesOf(option).find(
              (entry) =>
                entry.value.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
            )?.value
          : undefined;
      if (option === undefined || value === undefined) {
        told.push({
          type: "session.updated",
          notice:
            option === undefined
              ? `${label} has no effort setting for this model: effort ${session.effort} is not set.`
              : `${label} has no effort ${session.effort} for this model (it has ${valuesOf(option)
                  .map((entry) => entry.value)
                  .join(", ")}): it is not set.`,
        });
      } else {
        if (option.currentValue !== value) {
          const changed = yield* request("session/set_config_option", {
            sessionId: id,
            configId: option.id,
            value,
          }).pipe(Effect.flatMap(decode(ConfigOptions, "session/set_config_option")));
          if (state !== undefined) {
            state = {
              ...state,
              configOptions: Predicate.isNotNullish(changed.configOptions)
                ? changed.configOptions
                : // An agent that does not answer with its options runs at the value it was given.
                  (state.configOptions ?? []).map((entry) =>
                    entry === option ? { ...entry, currentValue: value } : entry,
                  ),
            };
          }
        }
      }
    }
    // What the session runs on, asked for or its agent's default: told on the first turn, and
    // again whenever the agent changes it.
    let settings = settingsOf(state?.configOptions);
    if (Object.keys(settings).length > 0) {
      told.push({ type: "session.updated", ...settings });
    }
    // What the session had cost so far, as the agent counts it (the Claude adapter, cumulatively).
    let spent = 0;

    // Without a system prompt, the instructions lead the first prompt.
    let preface =
      systemPrompt === undefined && !resumed && session.instructions !== ""
        ? session.instructions
        : undefined;
    let onUpdate: ((update: Update, agent: string | undefined) => void) | undefined;
    let current: Turn | undefined;

    routes.set(id, {
      update: (update, agent) => onUpdate?.(update, agent),
      permit: session.permit,
      turn: () => current,
    });

    const cancel = peer.notify("session/cancel", { sessionId: id }).pipe(Effect.ignore);
    const close = Effect.gen(function* () {
      if (!routes.delete(id)) {
        return;
      }
      for (const child of [...parents.keys()].filter((child) => rootOf(child) === id)) {
        parents.delete(child);
      }
      if (Predicate.isNotNullish(sessionCapabilities.close) && !(yield* peer.isClosed)) {
        yield* peer.request("session/close", { sessionId: id }).pipe(Effect.ignore);
      }
    });
    yield* Effect.addFinalizer(() => close);

    /**
     * What one ACP session update adds to the turn's events: of the session, or of its subagent
     * `agent`, whose own usage and settings are the session's business, not the turn's.
     */
    const updateTurn =
      (
        turn: Turn,
        tools: Map<string, { title: string; kind: string }>,
        children: Children,
        before: number,
      ) =>
      (update: Update, agent: string | undefined) => {
        const of = agent === undefined ? {} : { agent };
        switch (update.sessionUpdate) {
          case "agent_message_chunk":
          case "agent_thought_chunk": {
            const content = decodeTextContent(update.content);
            if (content._tag === "None") {
              return;
            }
            turn.text(
              update.sessionUpdate === "agent_message_chunk" ? "message" : "reasoning",
              content.value.text,
              agent,
            );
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
            const known = { title: update.title ?? "", kind: update.kind ?? "other" };
            tools.set(item, known);
            turn.emit({
              type: "tool.started",
              item,
              ...of,
              ...known,
              ...(Predicate.isNullish(update.name) ? {} : { tool: update.name }),
              ...(update.rawInput === undefined ? {} : { input: bounded(update.rawInput) }),
            });
            if (update.status === "completed" || update.status === "failed") {
              turn.emit({
                type: "tool.completed",
                item,
                ...of,
                ...known,
                status: update.status,
                ...(update.rawOutput === undefined ? {} : { output: bounded(update.rawOutput) }),
              });
            }
            return;
          }
          case "tool_call_update": {
            const item = update.toolCallId ?? "";
            // Its updates often leave out the title and kind the call started with.
            const known = tools.get(item) ?? { title: "", kind: "other" };
            if (Predicate.isNotNullish(update.title)) {
              known.title = update.title;
            }
            if (Predicate.isNotNullish(update.kind)) {
              known.kind = update.kind;
            }
            tools.set(item, known);
            if (update.status === "completed" || update.status === "failed") {
              turn.emit({
                type: "tool.completed",
                item,
                ...of,
                ...known,
                status: update.status,
                ...(update.rawOutput === undefined ? {} : { output: bounded(update.rawOutput) }),
              });
            } else if (
              Predicate.isNotNullish(update.title) ||
              Predicate.isNotNullish(update.kind) ||
              update.rawInput !== undefined
            ) {
              turn.emit({
                type: "tool.updated",
                item,
                ...of,
                ...(Predicate.isNullish(update.title) ? {} : { title: update.title }),
                ...(Predicate.isNullish(update.kind) ? {} : { kind: update.kind }),
                ...(update.rawInput === undefined ? {} : { input: bounded(update.rawInput) }),
              });
            }
            return;
          }
          case "usage_update": {
            if (agent !== undefined) {
              return;
            }
            turn.emit(usageOf(update, before));
            if (Predicate.isNotNullish(update.cost)) {
              spent = update.cost.amount;
            }
            return;
          }
          case "current_mode_update":
            if (agent === undefined && update.currentModeId !== undefined) {
              turn.emit({ type: "session.updated", mode: update.currentModeId });
            }
            return;
          case "config_option_update": {
            if (agent !== undefined) {
              return;
            }
            const options = (update.configOptions ?? [])
              .map((entry) => decodeConfigOption(entry))
              .flatMap((entry) => (entry._tag === "Some" ? [entry.value] : []));
            const next = settingsOf(options);
            if (next.model !== undefined) {
              model = next.model;
            }
            if (Object.keys(next).length > 0 && !sameSettings(next, settings)) {
              settings = next;
              turn.emit({ type: "session.updated", ...settings });
            }
            return;
          }
          default:
            return;
        }
      };

    const contentOf = ({ text, attachments }: Input) => [
      { type: "text", text },
      ...attachments.map(resourceLinkOf(session.cwd)),
    ];

    const prompt = (input: Input) =>
      turn(
        { session: id, model },
        Effect.fnUntraced(
          function* (current_) {
            if (yield* peer.isClosed) {
              return yield* new HarnessError({
                kind: "provider",
                harness: label,
                reason: "exited",
              });
            }
            const sent =
              preface === undefined
                ? input
                : { ...input, text: `${preface}\n\n---\n\n${input.text}` };
            preface = undefined;
            current = current_;
            for (const event of told.splice(0)) {
              current_.emit(event);
            }
            const children: Children = new Map();
            onUpdate = updateTurn(current_, new Map(), children, spent);
            // The prompt runs in a fiber of the turn's own, so that interrupting the turn can
            // tell the agent to stop and wait for it to answer `cancelled`, as ACP asks: what
            // the agent says until then is this turn's, not the next one's.
            const prompting = yield* request("session/prompt", {
              sessionId: id,
              prompt: contentOf(sent),
            }).pipe(Effect.forkScoped);
            const result = yield* Fiber.join(prompting).pipe(
              Effect.onInterrupt(() =>
                cancel.pipe(
                  // ACP: requests still waiting for an answer are answered `cancelled`.
                  Effect.andThen(current_.release),
                  Effect.andThen(Fiber.await(prompting)),
                  Effect.timeoutOption(CANCEL_WAIT),
                ),
              ),
              Effect.flatMap(decode(PromptResult, "session/prompt")),
            );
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
                return yield* new HarnessError({
                  kind: "cancelled",
                  harness: label,
                  reason: "cancelled",
                });
              case "refusal":
                return yield* new HarnessError({
                  kind: "provider",
                  harness: label,
                  reason: "refused",
                });
              default:
                current_.endText();
                return { text: current_.lastMessage().trim() };
            }
          },
          Effect.ensuring(
            Effect.sync(() => {
              onUpdate = undefined;
              current = undefined;
            }),
          ),
        ),
      );

    /**
     * Adds to the turn in progress through the steering extension. With `promptRequired` the agent
     * leaves an idle session alone, so a steer that comes too late is declined, for Nest to send
     * as the next message; one the agent answers with an error is declined too. With no answer that
     * can be read (its process ended first), the turn may have it.
     */
    const steer = (input: Input) =>
      Effect.gen(function* () {
        if (current === undefined || (yield* peer.isClosed)) {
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
          Effect.map((answer) =>
            answer.outcome === "promptRequired" ? ("declined" as const) : ("accepted" as const),
          ),
          Effect.orElseSucceed(() => "uncertain" as const),
        );
      });

    return {
      id,
      resumed,
      model,
      capabilities: {
        resume:
          Predicate.isNotNullish(sessionCapabilities.resume) || capabilities.loadSession === true,
        steer: steering,
        // `resource_link` is one of the two content blocks every ACP agent takes.
        attachments: true,
      },
      prompt,
      ...(steering ? { steer } : {}),
      cancel,
      close,
    } satisfies Session;
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      routes.clear();
      return Effect.forEach(
        Object.values(lives),
        (live: Live) => Scope.close(live.scope, Exit.void),
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

  /**
   * What the agent says of itself without a model turn. It is started (the process its sessions
   * then use); its version is `initialize`'s `agentInfo`; its sign-in `auth/status`, or what it
   * pushed since, where it has it. Its models are the values of the model option a new session
   * would offer: from `session/options` where it has it, which opens nothing, or else from a
   * session opened for nothing else in the system's temporary directory, at `read` access, and
   * closed where the agent can close one. The effort option is the current model's only.
   */
  const discover: Effect.Effect<Discovery> = Effect.gen(function* () {
    if (!findable(options.command)) {
      return {
        installed: false,
        auth: "unknown",
        unavailable: {
          reason: "not_installed",
          message: `${label} is not installed: Nest finds no \`${options.command}\` to run.`,
        },
        models: [],
        source: "none",
      } satisfies Discovery;
    }
    const { peer, capabilities, version } = yield* ensure("plain");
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
    }
    // What the agent pushed while it answered wins over an `unknown` it answered first.
    const stated = Option.getOrUndefined(asked)?.state;
    const auth = authOf(
      stated === undefined || stated === "unknown" ? (pushedAuth ?? stated) : stated,
    );
    const modelOption = state.configOptions?.find(isModelOption);
    const effortOption = state.configOptions?.find(isEffortOption);
    const current =
      typeof modelOption?.currentValue === "string" ? modelOption.currentValue : undefined;
    const effort =
      effortOption?.type === "select"
        ? {
            id: "effort",
            label: "Effort",
            values: valuesOf(effortOption).map((entry) => ({
              id: entry.value,
              label: entry.name === "" ? effortLabel(entry.value) : entry.name,
            })),
            ...(typeof effortOption.currentValue === "string"
              ? { default: effortOption.currentValue }
              : {}),
          }
        : undefined;
    const models =
      modelOption?.type === "select"
        ? valuesOf(modelOption).map(({ value, name }): ModelInfo => ({
            id: value,
            label: name,
            options: value === current && effort !== undefined ? [effort] : [],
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
      Effect.succeed({
        installed: true,
        auth: "unknown",
        unavailable: {
          reason: "failed",
          message: `${label} did not start, or did not say what it has: ${error.message}`,
        },
        models: [],
        source: "none",
      } satisfies Discovery),
    ),
  );

  return {
    label,
    // ACP has no result schema or skills, and its agents run out of process. Every agent takes
    // attachments as `resource_link`s; resuming and steering are a known adapter's, or its
    // handshake's.
    capabilities: {
      structuredOutput: false,
      nativeSkills: false,
      inProcessTools: false,
      ...(preset.subagents === undefined ? {} : { subagents: true }),
      ...preset.sessions,
      attachments: true,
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
 * Where an npm package's bin is, from the project or from Nest itself, so a preset runs the
 * adapter the project installed without a shell or `npx`.
 */
const installedBin = (pkg: string, bin: string): string | undefined => {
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

/**
 * What a preset says when its program is not on this machine: the adapter alone would run a copy
 * of its own, signed in to nothing, so the harness is taken as not installed.
 */
const notInstalled = (label: string, program: string, variable: string): Discovery => ({
  installed: false,
  auth: "unknown",
  unavailable: {
    reason: "not_installed",
    message: `${label} is not installed: there is no \`${program}\` on PATH (or set ${variable}).`,
  },
  models: [],
  source: "none",
});

/** Any agent that speaks ACP over stdio, such as `acp({ command: "gemini", args: ["--acp"] })`. */
export const acp = (options: AcpOptions): Definition => define(make(options));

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
      return make({ label, ...options, command: options.command }, extra);
    }
    const path = installedBin(pkg, bin);
    return path === undefined
      ? make({ label, ...options, command: "npx", args: ["-y", `${pkg}@${version}`] }, extra)
      : make({ label, ...options, command: process.execPath, args: [path] }, extra);
  });

/**
 * Claude Code through its ACP adapter, signed in as `claude` is on this machine. Runs the
 * installed `@agentclientprotocol/claude-agent-acp`, or fetches it with `npx`. The adapter runs
 * the machine's own `claude` (by `CLAUDE_CODE_EXECUTABLE`) when there is one, rather than the
 * copy bundled with the Claude Agent SDK. Below `full` access a session has the level's tools,
 * runs its shell in Claude Code's sandbox where it can start, and reads no settings file
 * (`Claude.sessionMeta`, by the table `Claude.table`). Its `discover`, `auth` and `planUsage` ask
 * that `claude` (`Claude.discover`, `ClaudeAuth`, `ClaudeUsage.probe`); with none, it is not
 * installed; with a `command` of its own, `discover` and `auth` ask the adapter.
 */
export const claude = (options: Partial<AcpOptions> = {}): Definition =>
  define(
    Effect.suspend(() => {
      const executable =
        process.env["CLAUDE_CODE_EXECUTABLE"] ??
        options.env?.["CLAUDE_CODE_EXECUTABLE"] ??
        onPath("claude");
      const sandbox = Claude.sandboxAvailable();
      return preset(
        "@agentclientprotocol/claude-agent-acp",
        "0.115.0",
        "claude-agent-acp",
        "Claude Code",
        {
          mode: "default",
          ...options,
          env: {
            ...(executable === undefined ? {} : { CLAUDE_CODE_EXECUTABLE: executable }),
            ...options.env,
          },
        },
        {
          meta: Claude.sessionMeta(sandbox),
          subagents: Claude.hasSubagents,
          access: Claude.table(sandbox),
          resolvesModels: true,
          sessions: ADAPTER_SESSIONS,
        },
      ).pipe(
        Effect.flatMap((harness) =>
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Harness => ({
            ...harness,
            planUsage: ClaudeUsage.probe({ command: executable, env: options.env }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
            // The machine's program says what the adapter runs, unless another adapter is given;
            // without one, Claude Code is not installed here.
            ...(options.command !== undefined
              ? {}
              : {
                  discover:
                    executable === undefined
                      ? Effect.succeed(
                          notInstalled("Claude Code", "claude", "CLAUDE_CODE_EXECUTABLE"),
                        )
                      : Claude.discover({ command: executable, env: options.env }).pipe(
                          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                        ),
                  auth: ClaudeAuth.make(
                    executable === undefined
                      ? undefined
                      : { command: executable, env: options.env },
                    spawner,
                  ),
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
 * with a `command` of its own, `discover` and `auth` ask the adapter.
 */
export const codex = (options: Partial<AcpOptions> = {}): Definition =>
  define(
    Effect.suspend(() => {
      const executable =
        process.env["CODEX_PATH"] ?? options.env?.["CODEX_PATH"] ?? onPath("codex");
      return preset(
        "@agentclientprotocol/codex-acp",
        "2.13.0",
        "codex-acp",
        "Codex",
        {
          ...options,
          env: {
            ...(executable === undefined ? {} : { CODEX_PATH: executable }),
            ...options.env,
          },
        },
        {
          mode: Codex.modeFor,
          access: Codex.table,
          concern: Codex.concern,
          sessions: ADAPTER_SESSIONS,
        },
      ).pipe(
        Effect.flatMap((harness) =>
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Harness => ({
            ...harness,
            planUsage: CodexUsage.probe({ command: executable, env: options.env }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
            // The machine's program says what the adapter runs, unless another adapter is given;
            // without one, Codex is not installed here.
            ...(options.command !== undefined
              ? {}
              : {
                  discover:
                    executable === undefined
                      ? Effect.succeed(notInstalled("Codex", "codex", "CODEX_PATH"))
                      : Codex.discover({ command: executable, env: options.env }).pipe(
                          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                        ),
                  auth: CodexAuth.make(
                    executable === undefined
                      ? undefined
                      : { command: executable, env: options.env },
                    spawner,
                  ),
                }),
          })),
        ),
      );
    }),
  );
