// A harness is what an agent runs on: a coding agent over ACP (Claude Code, Codex, any agent of
// the ACP registry) or Pi over its RPC mode. Nest owns what is around a turn (instructions,
// tools, the typed result, the thread, failover); the harness owns the turn itself.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type {
  Permissions as AccessPermissions,
  Settings as AccessSettings,
  Table as AccessTable,
} from "./Access.ts";
import type { Capability as AuthCapability } from "./Auth.ts";

/**
 * Why a harness could not finish a turn.
 *
 * - `usage_limit`: the plan or key is out of quota. The next model is tried.
 * - `auth`: not signed in. The next model is tried.
 * - `provider`: the provider or the agent process failed. The next model is tried.
 * - `timeout`: the turn took longer than its time limit, and was stopped. The next model is tried.
 * - `idle`: the harness said nothing (no message, tool call or usage) for its idle time, outside
 *   an approval or one of Nest's tools, and the turn was stopped. The next model is tried.
 * - `cancelled`: the turn was stopped. Nothing more is tried.
 */
export const FailureKind = Schema.Literals([
  "usage_limit",
  "auth",
  "provider",
  "timeout",
  "idle",
  "cancelled",
]);
export type FailureKind = typeof FailureKind.Type;

/**
 * What went wrong, for the message and for diagnostics. Failover reads only the kind.
 *
 * - `start_failed`: the harness's process could not start.
 * - `exited`: its process ended, or its output closed.
 * - `stopped`: Nest stopped it, or Nest itself stopped.
 * - `unreadable`: it answered `operation` with something Nest cannot read.
 * - `no_answer`: it did not answer `operation` in time.
 * - `unknown_model`, `fixed_model`: it has no `model`, or does not let a client choose one.
 * - `no_session`: it gave no session ID to go on with later.
 * - `refused`: the model refused to answer.
 * - `failed`: the harness or its provider reported a failure, which `cause` holds.
 * - `cancelled`, `timeout`: the turn was stopped, by someone or by its time limit.
 * - `access_not_held`: under `enforce: "strict"`, it could not be set up to hold the session's
 *   access (a mode it lacks, or one it would not take); `issue` says how, in Nest's words.
 */
export const FailureReason = Schema.Literals([
  "start_failed",
  "exited",
  "stopped",
  "unreadable",
  "no_answer",
  "unknown_model",
  "fixed_model",
  "no_session",
  "refused",
  "failed",
  "cancelled",
  "timeout",
  "idle",
  "access_not_held",
]);
export type FailureReason = typeof FailureReason.Type;

const KIND_TEXT: Readonly<Record<FailureKind, string>> = {
  usage_limit: "hit its usage limit",
  auth: "is not signed in",
  provider: "failed",
  timeout: "timed out",
  idle: "went quiet",
  cancelled: "was cancelled",
};

/**
 * A harness could not finish: the kind is all that failover reads. The message is built from the
 * fields alone, `detail` among them: the end of what the harness or its provider said, cleaned. All
 * it said (its error, its stderr) is kept in `cause`, for logs, never for a client.
 */
export class HarnessError extends Schema.TaggedError<HarnessError>()("HarnessError", {
  kind: FailureKind,
  /** The harness's label, such as `Claude Code`. */
  harness: Schema.String,
  reason: FailureReason,
  /** The protocol operation, such as `session/prompt`, for `unreadable` and `no_answer`. */
  operation: Schema.optional(Schema.String),
  /** The model asked for, for `unknown_model` and `fixed_model`. */
  model: Schema.optional(Schema.String),
  /** The time limit, for `timeout`. */
  timeoutMillis: Schema.optional(Schema.Number),
  /**
   * For `usage_limit`: when the limit resets, in Unix seconds, where the harness says (as
   * `usage.limit.resetsAt`). The model cools until then.
   */
  resetsAt: Schema.optional(Schema.Number),
  /**
   * For `usage_limit`: which of the plan's windows ran out (`five_hour`, `seven_day_opus`), where
   * the harness says. One of the whole account cools every model of the harness.
   */
  window: Schema.optional(Schema.String),
  /** For `access_not_held`: what it could not set, in Nest's words (never the harness's). */
  issue: Schema.optional(Schema.String),
  /** For `exited` and `start_failed`: the code its process ended with, where it ended with one. */
  exitCode: Schema.optional(Schema.Int),
  /**
   * The end of what the harness said of its failure (its error, its stderr), cleaned of control
   * characters and cut to `MAX_DETAIL` (`failureDetail`): for diagnostics, in the message too.
   */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const base = this.baseMessage;
    const code = this.exitCode === undefined ? "" : ` (code ${this.exitCode})`;
    const detail = this.detail === undefined || this.detail === "" ? "" : `: ${this.detail}`;
    if (code === "" && detail === "") {
      return base;
    }
    // `Claude Code exited (code 1): <detail>`.
    return `${base.replace(/\.$/, "")}${code}${detail}`;
  }

  /** The message as the fields alone make it, without the exit code and the detail. */
  private get baseMessage(): string {
    const harness = this.harness;
    switch (this.reason) {
      case "start_failed":
        return `${harness} could not start.`;
      case "exited":
        return this.kind === "provider"
          ? `${harness} exited.`
          : `${harness} exited: it ${KIND_TEXT[this.kind]}.`;
      case "stopped":
        return `${harness} was stopped.`;
      case "unreadable":
        return `${harness} answered ${this.operation ?? "a request"} with something Nest cannot read.`;
      case "no_answer":
        return `${harness} did not answer ${this.operation ?? "a request"} in time.`;
      case "unknown_model":
        return `${harness} has no model "${this.model ?? ""}".`;
      case "fixed_model":
        return `${harness} does not let a client choose its model, so it cannot run "${this.model ?? ""}".`;
      case "no_session":
        return `${harness} gave no session ID, so the thread cannot go on later.`;
      case "refused":
        return `${harness}: the model refused to answer.`;
      case "failed":
        return `${harness} ${KIND_TEXT[this.kind]}.`;
      case "cancelled":
        return `${harness}: the turn was cancelled.`;
      case "idle":
        return `${harness} said nothing for ${Duration.format(Duration.millis(this.timeoutMillis ?? 0))}, and its turn was stopped.`;
      case "access_not_held":
        return `${harness} cannot hold the session's access: ${this.issue ?? "it could not be set up for it."}`;
      default:
        return `${harness}: the turn took longer than ${Duration.format(Duration.millis(this.timeoutMillis ?? 0))}, and was stopped.`;
    }
  }
}

/** The most of a harness's own words a `HarnessError` keeps in `detail`: its end. */
export const MAX_DETAIL = 2000;

/**
 * What a harness said of its failure, as `HarnessError.detail` keeps it: escape sequences and
 * control characters out, whitespace folded, its last `MAX_DETAIL` characters. `undefined` for
 * nothing left.
 */
export const failureDetail = (text: string | undefined): string | undefined => {
  if (text === undefined) {
    return undefined;
  }
  const clean = text
    // oxlint-disable-next-line no-control-regex -- terminal escape sequences are what is taken out.
    .replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    // oxlint-disable-next-line no-control-regex -- control characters are what is taken out.
    .replaceAll(/[\u0000-\u001f\u007f]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (clean === "") {
    return undefined;
  }
  return clean.length <= MAX_DETAIL ? clean : `...${clean.slice(-(MAX_DETAIL - 3))}`;
};

/** Nest's tools for one session, as an MCP server the agent connects to. */
export interface McpEndpoint {
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * An MCP server of the host's that a session's agent connects to itself, beside Nest's own: a
 * program it starts and talks to over stdio, or an address it reaches over Streamable HTTP. Its
 * tools are the server's, not Nest's: they run outside Nest's process. `name` is unique in a
 * session, and not `nest`, which is Nest's own server.
 */
export const McpServerConfig = Schema.Union([
  Schema.Struct({
    name: Schema.NonEmptyString,
    transport: Schema.Literal("stdio"),
    command: Schema.NonEmptyString,
    args: Schema.optional(Schema.Array(Schema.String)),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** The directory it starts in. Default: the agent's. */
    cwd: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    name: Schema.NonEmptyString,
    transport: Schema.Literal("http"),
    url: Schema.NonEmptyString,
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
]);
export type McpServerConfig = typeof McpServerConfig.Type;

// --- tools -------------------------------------------------------------------------------------

/**
 * A piece of a tool's answer, as MCP has them: text, an image or audio in base64, a resource with
 * its contents, or a link to one.
 */
export const ContentBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("image"),
    /** The bytes, in base64. */
    data: Schema.String,
    mimeType: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("audio"),
    /** The bytes, in base64. */
    data: Schema.String,
    mimeType: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("resource"),
    resource: Schema.Struct({
      uri: Schema.String,
      mimeType: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      /** The bytes, in base64, of a resource that is not text. */
      blob: Schema.optional(Schema.String),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    uri: Schema.String,
    name: Schema.String,
    description: Schema.optional(Schema.String),
    mimeType: Schema.optional(Schema.String),
  }),
]);
export type ContentBlock = typeof ContentBlock.Type;

const blockText = (block: ContentBlock): string => {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource":
      return block.resource.text ?? `[resource: ${block.resource.uri}]`;
    case "resource_link":
      return `[${block.name}: ${block.uri}]`;
    default:
      return `[${block.type}: ${block.mimeType}]`;
  }
};

/**
 * Content blocks as text, for whoever reads only an outcome's `text`: the text there is, and a
 * mention of each block that is not text. Never the bytes.
 */
export const contentText = (content: ReadonlyArray<ContentBlock>): string =>
  content.map(blockText).join("\n");

/** A tool as an agent is shown it: MCP's `tools/list` entry. */
export interface Descriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema.JsonSchema;
  /** For a tool with a typed output: what `structuredContent` holds. */
  readonly outputSchema?: JsonSchema.JsonSchema;
  /** MCP's hints: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`. */
  readonly annotations?: {
    readonly title?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

/** A tool call's answer, as the agent is told it. */
export interface Outcome {
  readonly text: string;
  readonly isError: boolean;
  /** A typed output, as JSON. */
  readonly structured?: unknown;
  /**
   * The whole answer, for a tool that answered with more than text: what the agent is given in
   * place of `text`, which is then the same as far as text can say it (`contentText`).
   */
  readonly content?: ReadonlyArray<ContentBlock>;
}

/**
 * A session's tools, with whatever services they need already provided: what a harness that runs
 * tools in-process calls directly, and what `SessionOptions.mountMcp` serves over MCP. A call
 * never fails: a failure is an `Outcome` with `isError`, for the agent to correct.
 */
export interface ToolSet {
  readonly list: ReadonlyArray<Descriptor>;
  readonly call: (name: string, input: unknown) => Effect.Effect<Outcome>;
}

// --- attachments -------------------------------------------------------------------------------

const attachmentFields = {
  /** The media type, such as `image/png`, where the caller knows it. */
  mediaType: Schema.optional(Schema.String),
  /** A name to show for it. Default: the last part of its path or URL, or its media type. */
  name: Schema.optional(Schema.String),
};

/**
 * Something a message carries or refers to:
 *
 * - `{ path }`: a file, from the agent's working directory when relative. The agent reads it.
 * - `{ url }`: a resource, which the agent reads where it runs.
 * - `{ data, mediaType }`: the bytes themselves, in base64.
 * - `{ id }`: bytes Nest keeps, by the id it gave them. `size` is in bytes.
 *
 * A session with `attachments` gets them in its own form (ACP's `resource_link` blocks); for any
 * other, Nest lists them in the prompt's text.
 */
export const Attachment = Schema.Union([
  Schema.Struct({ path: Schema.NonEmptyString, ...attachmentFields }),
  Schema.Struct({ url: Schema.NonEmptyString, ...attachmentFields }),
  Schema.Struct({
    data: Schema.NonEmptyString.check(Schema.isBase64()),
    ...attachmentFields,
    mediaType: Schema.NonEmptyString,
  }),
  Schema.Struct({
    id: Schema.NonEmptyString,
    ...attachmentFields,
    size: Schema.optional(Schema.Number),
  }),
]);
export type Attachment = typeof Attachment.Type;

/** An attachment's name: its own, or the last part of its path or URL, or what it is. */
export const attachmentName = (attachment: Attachment): string => {
  if (attachment.name !== undefined) {
    return attachment.name;
  }
  if ("data" in attachment) {
    return attachment.mediaType;
  }
  if ("id" in attachment) {
    return attachment.id;
  }
  // In a path, `#` and `?` are characters of the name.
  const where = "path" in attachment ? attachment.path : attachment.url.replace(/[?#].*$/, "");
  return where.split(/[\\/]/).findLast((part) => part !== "") ?? where;
};

/** How many bytes a base64 string holds. */
export const base64Size = (data: string): number =>
  Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

/** Where an attachment is, in words. For bytes, how many there are: never the bytes. */
const attachmentPlace = (attachment: Attachment): string => {
  if ("path" in attachment) {
    return attachment.path;
  }
  if ("url" in attachment) {
    return attachment.url;
  }
  if ("data" in attachment) {
    return `inline, ${base64Size(attachment.data)} bytes`;
  }
  return attachment.size === undefined
    ? `stored as ${attachment.id}`
    : `stored as ${attachment.id}, ${attachment.size} bytes`;
};

/**
 * Attachments as lines of text, for a session without `attachments`: a heading, then one line
 * for each, with its name, media type and where it is. Empty for none.
 */
export const attachmentLines = (attachments: ReadonlyArray<Attachment>): string =>
  attachments.length === 0
    ? ""
    : [
        "Attached:",
        ...attachments.map((attachment) => {
          const type = attachment.mediaType === undefined ? "" : ` (${attachment.mediaType})`;
          return `- ${attachmentName(attachment)}${type}: ${attachmentPlace(attachment)}`;
        }),
      ].join("\n");

// --- permission requests -----------------------------------------------------------------------

/**
 * What the agent asks leave for, as the harness reported it. `id` is the request's own, stable
 * for its life: the `permission.requested` event, the list of pending approvals and the answer
 * all name it.
 */
export const PermissionRequest = Schema.Struct({
  id: Schema.String,
  /** The tool call it is about, where the harness says: the item of its `tool.*` events. */
  toolCall: Schema.optional(Schema.String),
  /** ACP's tool kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`. */
  kind: Schema.String,
  title: Schema.String,
  /** The tool's name, where the harness tells it. */
  tool: Schema.optional(Schema.String),
  /** The tool's input, as the harness reported it. */
  input: Schema.optional(Schema.Unknown),
  /** Whether the harness can remember an `allow_always` for the rest of the session. */
  allowAlways: Schema.Boolean,
  /**
   * For a command: the harness vouches that, allowed, it still runs in its own sandbox, held to
   * the session's access. It says so only where that was seen to hold.
   */
  sandboxed: Schema.optional(Schema.Boolean),
});
export type PermissionRequest = typeof PermissionRequest.Type;

/**
 * An answer to a permission request: `allow_once`, `allow_always` (for the rest of the session,
 * where the harness can remember it; otherwise it counts as `allow_once`), or `reject`, each with
 * an optional reason.
 */
export const Decision = Schema.Struct({
  outcome: Schema.Literals(["allow_once", "allow_always", "reject"]),
  reason: Schema.optional(Schema.String),
});
export type Decision = typeof Decision.Type;

export const isAllowed = (decision: Decision): boolean => decision.outcome !== "reject";

// --- questions ---------------------------------------------------------------------------------

/** An answer a question offers. `id` is what an answer names it by. */
export const QuestionOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.String),
});
export type QuestionOption = typeof QuestionOption.Type;

/** One question of a request. Without `options`, it is answered in free text. */
export const QuestionItem = Schema.Struct({
  /** What its answer is keyed by; unique in its request. */
  id: Schema.String,
  /** A word or two to show above it. */
  header: Schema.optional(Schema.String),
  prompt: Schema.String,
  options: Schema.optional(Schema.Array(QuestionOption)),
  /** Whether several options may be chosen. Default: one. */
  multiSelect: Schema.optional(Schema.Boolean),
  /** Whether a text of one's own answers it as well as its options do. */
  allowFreeText: Schema.optional(Schema.Boolean),
  placeholder: Schema.optional(Schema.String),
});
export type QuestionItem = typeof QuestionItem.Type;

/** What the agent asks the user, as the harness reported it. `id` is the request's own. */
export const QuestionRequest = Schema.Struct({
  id: Schema.String,
  title: Schema.optional(Schema.String),
  questions: Schema.Array(QuestionItem),
});
export type QuestionRequest = typeof QuestionRequest.Type;

/**
 * The answers to a question request, by each question's `id`: an option's `id` or the text
 * written, or a list of them for `multiSelect`. With `cancelled`, the user declined to answer,
 * and `answers` holds what there was.
 */
export const QuestionAnswer = Schema.Struct({
  answers: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  cancelled: Schema.optional(Schema.Boolean),
});
export type QuestionAnswer = typeof QuestionAnswer.Type;

/**
 * An answer to a request of either kind: a `Decision` (it has `outcome`) to an approval, a
 * `QuestionAnswer` (it has `answers`) to a question. One with both is neither.
 */
export const RequestAnswer = Schema.Union([Decision, QuestionAnswer], { mode: "oneOf" });
export type RequestAnswer = typeof RequestAnswer.Type;

export const isDecision = (answer: RequestAnswer): answer is Decision => "outcome" in answer;
export const isQuestionAnswer = (answer: RequestAnswer): answer is QuestionAnswer =>
  "answers" in answer;

/** The access a session is opened with: its level, who answers prompts, and the network. */
export type Access = AccessSettings;

/**
 * Who answers the permission prompts: `auto`, the access policy at once; `ask`, a caller, later,
 * through `Run.approvals` or Nest's MCP tool `answer_request`, while the turn waits.
 */
export type Permissions = AccessPermissions;

// --- session events ----------------------------------------------------------------------------

/** A turn's answer. */
export const Reply = Schema.Struct({
  /** The agent's last message. */
  text: Schema.String,
  /** The structured result, from a harness with `structuredOutput`. */
  output: Schema.optional(Schema.Unknown),
});
export type Reply = typeof Reply.Type;

const item = Schema.String;

/**
 * The subagent an event is of, by the ID its harness gave it (`subagent.updated` names it), where
 * a harness runs subagents of its own and reports their work. Without it, the event is the
 * session's own agent's.
 */
const agent = Schema.optional(Schema.String);

/** The turn began: its ID, and the session and model it runs in. */
export const TurnStarted = Schema.Struct({
  type: Schema.Literal("turn.started"),
  turn: Schema.String,
  session: Schema.String,
  model: Schema.optional(Schema.String),
});

/** The turn ended with its reply. It is the last event of a turn that succeeded. */
export const TurnCompleted = Schema.Struct({
  type: Schema.Literal("turn.completed"),
  turn: Schema.String,
  reply: Reply,
});

/**
 * The session's model, mode or effort, as set or changed. `notice` says what the harness could
 * not do as asked, such as an effort it cannot set, in which case it runs at its default.
 *
 * One with `model` is what the session runs on, whole: the model and its effort as the agent
 * names their values, and `modelName` and `effortName` as it shows them (`Opus 5.6`, `High`),
 * where it does. A harness tells it on the first turn, asked for or the agent's default, and
 * whenever the agent changes it; without `effort`, the model has no effort setting.
 */
export const SessionUpdated = Schema.Struct({
  type: Schema.Literal("session.updated"),
  model: Schema.optional(Schema.String),
  modelName: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  effortName: Schema.optional(Schema.String),
  notice: Schema.optional(Schema.String),
});

/**
 * Where a delta's text starts in its item's whole text, in characters: Nest numbers them as they
 * come, so a reader that missed one, or has one twice, can tell.
 */
const offset = Schema.optional(Schema.Int);

const textEvents = <K extends string>(kind: K) =>
  [
    Schema.Struct({ type: Schema.Literal(`${kind}.started`), item, agent }),
    Schema.Struct({
      type: Schema.Literal(`${kind}.delta`),
      item,
      agent,
      text: Schema.String,
      offset,
    }),
    /** The whole text: what a log keeps, as deltas are for watching it come. */
    Schema.Struct({
      type: Schema.Literal(`${kind}.completed`),
      item,
      agent,
      text: Schema.String,
      /** When it began (ISO), which Nest adds: what came meanwhile is after it. */
      startedAt: Schema.optional(Schema.String),
    }),
  ] as const;

/** The assistant's message, a piece at a time. */
export const [MessageStarted, MessageDelta, MessageCompleted] = textEvents("message");
/** The model's reasoning, where the harness shows it. */
export const [ReasoningStarted, ReasoningDelta, ReasoningCompleted] = textEvents("reasoning");

/** A place in a file a tool call reads or changes. Lines count from 1. */
export const ToolLocation = Schema.Struct({
  path: Schema.String,
  line: Schema.optional(Schema.Int),
  endLine: Schema.optional(Schema.Int),
});
export type ToolLocation = typeof ToolLocation.Type;

/** A change a tool call makes to a file: no `oldText` for a new file, no `newText` for a deleted one. */
export const ToolDiff = Schema.Struct({
  path: Schema.String,
  oldText: Schema.optional(Schema.String),
  newText: Schema.optional(Schema.String),
});
export type ToolDiff = typeof ToolDiff.Type;

/** What a tool call touches, changes and shows, where the harness says. A later event replaces each. */
const toolDetails = {
  locations: Schema.optional(Schema.Array(ToolLocation)),
  diffs: Schema.optional(Schema.Array(ToolDiff)),
  content: Schema.optional(Schema.Array(ContentBlock)),
};

/**
 * A tool call, by the item the harness gave it. The call that launches a harness-native subagent
 * (Claude's Agent tool) is one of these too; `subagent.updated` reports the subagent itself.
 */
export const ToolStarted = Schema.Struct({
  type: Schema.Literal("tool.started"),
  item,
  agent,
  title: Schema.String,
  kind: Schema.String,
  tool: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Unknown),
  ...toolDetails,
});

/** What the harness learned of a tool call after it started: its title, kind, input or details. */
export const ToolUpdated = Schema.Struct({
  type: Schema.Literal("tool.updated"),
  item,
  agent,
  title: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Unknown),
  ...toolDetails,
});

/** What a tool call prints as it runs, a piece at a time. Its `tool.completed` has the output. */
export const ToolOutputDelta = Schema.Struct({
  type: Schema.Literal("tool.output.delta"),
  item,
  agent,
  stream: Schema.optional(Schema.Literals(["stdout", "stderr"])),
  text: Schema.String,
  offset,
});

export const ToolCompleted = Schema.Struct({
  type: Schema.Literal("tool.completed"),
  item,
  agent,
  title: Schema.String,
  kind: Schema.String,
  /** In a run's log: the tool's name, and its input when `tool.updated` changed it. */
  tool: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Unknown),
  status: Schema.Literals(["completed", "failed"]),
  output: Schema.optional(Schema.Unknown),
  ...toolDetails,
});

/** A step of the agent's plan. */
export const PlanStep = Schema.Struct({
  /** The harness's own, where its steps have one. */
  id: Schema.optional(Schema.String),
  text: Schema.String,
  status: Schema.Literals(["pending", "in_progress", "completed"]),
  priority: Schema.optional(Schema.Literals(["high", "medium", "low"])),
});
export type PlanStep = typeof PlanStep.Type;

/**
 * The agent's plan, whole, as it is now: its steps (a to-do list), or a document in `markdown`
 * (what Claude Code's plan mode proposes). A later one replaces it.
 */
export const PlanUpdated = Schema.Struct({
  type: Schema.Literal("plan.updated"),
  agent,
  steps: Schema.optional(Schema.Array(PlanStep)),
  markdown: Schema.optional(Schema.String),
});

/** A command the session takes as a message that starts with `/` and its `name`. */
export const SlashCommand = Schema.Struct({
  /** Without the `/`. */
  name: Schema.String,
  description: Schema.optional(Schema.String),
  /** What to write after it, in words to show: `<file>`. Left out, it takes nothing. */
  hint: Schema.optional(Schema.String),
});
export type SlashCommand = typeof SlashCommand.Type;

/** The session's commands, all of them, as they are now. */
export const CommandsUpdated = Schema.Struct({
  type: Schema.Literal("commands.updated"),
  commands: Schema.Array(SlashCommand),
});

const compactionFields = {
  /** The tokens in the context window before and after, where the harness says. */
  beforeTokens: Schema.optional(Schema.Number),
  afterTokens: Schema.optional(Schema.Number),
  /** What the session goes on with in place of what was dropped, where the harness shows it. */
  summary: Schema.optional(Schema.String),
};

/** What a compaction came to (`Session.compact`). */
export const CompactionResult = Schema.Struct(compactionFields);
export type CompactionResult = typeof CompactionResult.Type;

/** The session's context was compacted: asked for, or by the harness itself as it filled up. */
export const CompactionCompleted = Schema.Struct({
  type: Schema.Literal("compaction.completed"),
  ...compactionFields,
});

/**
 * A subagent the session's agent launched, as its harness reports it: when it starts, what it
 * was asked, and when it stops. `launch` is the tool call that launched it. `state` is `running`
 * while it works and `idle` once it stopped, with `stopReason` (`end_turn`, `cancelled`,
 * `error`) and, on an error, `error`. A later one replaces the fields it has. The subagent's
 * own messages and tool calls are events with its `agent`. One still `running` when its turn or
 * run ends is written `idle` and `cancelled` by the store.
 */
export const SubagentUpdated = Schema.Struct({
  type: Schema.Literal("subagent.updated"),
  agent: Schema.String,
  launch: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  state: Schema.optional(Schema.Literals(["running", "idle"])),
  stopReason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

/** An agent a workflow runs, by its `index` in it. */
export const WorkflowAgent = Schema.Struct({
  index: Schema.Number,
  label: Schema.String,
  /** The `index` of the phase it is in. */
  phase: Schema.optional(Schema.Number),
  state: Schema.Literals(["queued", "running", "completed", "failed", "cancelled"]),
  /** Its answer is one an earlier run of the workflow kept. */
  cached: Schema.optional(Schema.Boolean),
  model: Schema.optional(Schema.String),
  /** How often it was begun, where more than once. */
  attempt: Schema.optional(Schema.Number),
  /** The start of what it was asked, of what it answered, and why it failed. */
  prompt: Schema.optional(Schema.String),
  result: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  /** The last tool it called, with what it was called for. */
  latest: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Number),
  toolCalls: Schema.optional(Schema.Number),
  /** Unix milliseconds. */
  startedAt: Schema.optional(Schema.Number),
  durationMs: Schema.optional(Schema.Number),
});
export type WorkflowAgent = typeof WorkflowAgent.Type;

export const WorkflowPhase = Schema.Struct({ index: Schema.Number, title: Schema.String });
export type WorkflowPhase = typeof WorkflowPhase.Type;

/** How a workflow goes, or ended. */
export const WorkflowState = Schema.Literals(["running", "completed", "failed", "cancelled"]);

/**
 * A workflow the session's agent launched (Claude Code's `Workflow` tool): a script that runs many
 * agents in phases. A later one replaces the fields it has; of `agents` it has only those that
 * changed, each whole. The turn goes on until its workflows end and its agent has answered them.
 * One still `running` when its turn or run ends is written `cancelled` by the store.
 */
export const WorkflowUpdated = Schema.Struct({
  type: Schema.Literal("workflow.updated"),
  workflow: Schema.String,
  /** The tool call that launched it. */
  launch: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  phases: Schema.optional(Schema.Array(WorkflowPhase)),
  agents: Schema.optional(Schema.Array(WorkflowAgent)),
  state: Schema.optional(WorkflowState),
  error: Schema.optional(Schema.String),
  /** What its agents used together. */
  tokens: Schema.optional(Schema.Number),
  toolCalls: Schema.optional(Schema.Number),
});
export type WorkflowUpdated = typeof WorkflowUpdated.Type;

/** The agent asked leave for something, and waits for the answer. */
export const PermissionRequested = Schema.Struct({
  type: Schema.Literal("permission.requested"),
  request: PermissionRequest,
});

/** A permission request was answered. */
export const PermissionResolved = Schema.Struct({
  type: Schema.Literal("permission.resolved"),
  request: Schema.String,
  decision: Decision,
  /** In a run's log: who answered, `policy` (the agent's access) or the caller's label. */
  by: Schema.optional(Schema.String),
});

/** A permission request ended unanswered: its turn was cancelled or timed out first. */
export const PermissionCancelled = Schema.Struct({
  type: Schema.Literal("permission.cancelled"),
  request: Schema.String,
});

/** The agent asked the user something, and waits for the answer. */
export const QuestionRequested = Schema.Struct({
  type: Schema.Literal("question.requested"),
  request: QuestionRequest,
});

/** A question request was answered, or declined (its answer is `cancelled`). */
export const QuestionResolved = Schema.Struct({
  type: Schema.Literal("question.resolved"),
  request: Schema.String,
  answer: QuestionAnswer,
  /** In a run's log: who answered, by the caller's label. */
  by: Schema.optional(Schema.String),
});

/** A question request ended unanswered: its turn was cancelled or timed out first. */
export const QuestionCancelled = Schema.Struct({
  type: Schema.Literal("question.cancelled"),
  request: Schema.String,
});

/** A plan's usage limit as a turn meets it. `status`: `allowed`, `allowed_warning`, `rejected`. */
export const UsageLimit = Schema.Struct({
  status: Schema.String,
  /** Unix seconds. */
  resetsAt: Schema.optional(Schema.Number),
  /** Which limit, such as `five_hour`. */
  window: Schema.optional(Schema.String),
  /** From 0 to 1. */
  utilization: Schema.optional(Schema.Number),
});
export type UsageLimit = typeof UsageLimit.Type;

/**
 * What the turn used, as far as the harness reports it: the turn's tokens and cost so far, the
 * context window, and a usage limit's state. A later `usage` event of the turn replaces the
 * fields it has.
 */
export const Usage = Schema.Struct({
  type: Schema.Literal("usage"),
  /** The model it is of, where that is not the one the run is on: for a run on another machine. */
  model: Schema.optional(Schema.String),
  inputTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
  cachedReadTokens: Schema.optional(Schema.Number),
  cachedWriteTokens: Schema.optional(Schema.Number),
  reasoningTokens: Schema.optional(Schema.Number),
  totalTokens: Schema.optional(Schema.Number),
  /** Tokens in the context window now, and its size. */
  contextUsed: Schema.optional(Schema.Number),
  contextSize: Schema.optional(Schema.Number),
  cost: Schema.optional(Schema.Struct({ amount: Schema.Number, currency: Schema.String })),
  /** A plan's usage limit (Claude's rate limit info): `allowed`, `allowed_warning`, `rejected`. */
  limit: Schema.optional(UsageLimit),
});

/**
 * What happens in a session's turn, as every harness reports it. Items (messages, reasoning,
 * tool calls, requests) have IDs that are stable within the run; text comes in
 * started, delta and completed events, and a tool call in started, updated and completed. The
 * union is the encoded form a run's log keeps, and replays.
 */
export const SessionEvent = Schema.Union([
  TurnStarted,
  SessionUpdated,
  MessageStarted,
  MessageDelta,
  MessageCompleted,
  ReasoningStarted,
  ReasoningDelta,
  ReasoningCompleted,
  ToolStarted,
  ToolUpdated,
  ToolOutputDelta,
  ToolCompleted,
  PlanUpdated,
  CommandsUpdated,
  CompactionCompleted,
  SubagentUpdated,
  WorkflowUpdated,
  PermissionRequested,
  PermissionResolved,
  PermissionCancelled,
  QuestionRequested,
  QuestionResolved,
  QuestionCancelled,
  Usage,
  TurnCompleted,
]);
export type SessionEvent = typeof SessionEvent.Type;

const MAX_VALUE = 8000;
const CUT = / \[\.\.\. \d+ more characters\]$/;

/**
 * A tool's input or output as an event keeps it: as it is when its JSON is short, otherwise its
 * first characters as a string, so that one file read does not swell a run's log. Bounding a
 * bounded value changes nothing.
 */
// oxlint-disable-next-line quality/no-unknown-returns -- a tool's input or output is whatever JSON the agent or tool gave; it is kept, not read.
export const bounded = (value: unknown): unknown => {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  if (text.length <= MAX_VALUE) {
    return value;
  }
  if (typeof value === "string" && CUT.test(value) && text.length <= MAX_VALUE + 40) {
    return value;
  }
  return `${text.slice(0, MAX_VALUE)} [... ${text.length - MAX_VALUE} more characters]`;
};

/** How many pieces of a tool call's answer, and how many of its changes, an event keeps. */
const MAX_PIECES = 50;

/** A text cut as `bounded` cuts one. */
export const boundedText = (text: string): string => {
  const cut = bounded(text);
  return typeof cut === "string" ? cut : text;
};

/** Bytes in base64 as an event keeps them: none when they are many, as a part of them is nothing. */
const boundedBytes = (data: string): string => (data.length <= MAX_VALUE ? data : "");

/**
 * A tool call's content as an event keeps it: its texts bounded as `bounded` does, and large
 * images, audio and files without their bytes (`data`, or `blob`, is empty), by what they are.
 */
export const boundedContent = (content: ReadonlyArray<ContentBlock>): ReadonlyArray<ContentBlock> =>
  content.slice(0, MAX_PIECES).map((block): ContentBlock => {
    switch (block.type) {
      case "text":
        return { ...block, text: boundedText(block.text) };
      case "image":
      case "audio":
        return { ...block, data: boundedBytes(block.data) };
      case "resource": {
        const { text, blob } = block.resource;
        return {
          ...block,
          resource: {
            ...block.resource,
            ...(text === undefined ? {} : { text: boundedText(text) }),
            ...(blob === undefined ? {} : { blob: boundedBytes(blob) }),
          },
        };
      }
      default:
        return block;
    }
  });

/** A tool call's changes as an event keeps them: their texts bounded as `bounded` does. */
export const boundedDiffs = (diffs: ReadonlyArray<ToolDiff>): ReadonlyArray<ToolDiff> =>
  diffs.slice(0, MAX_PIECES).map((diff) => ({
    ...diff,
    ...(diff.oldText === undefined ? {} : { oldText: boundedText(diff.oldText) }),
    ...(diff.newText === undefined ? {} : { newText: boundedText(diff.newText) }),
  }));

/** Whether an event only shows text as it comes; the `completed` event that follows has it all. */
export const isDelta = (event: { readonly type: string }): boolean =>
  event.type === "message.delta" ||
  event.type === "reasoning.delta" ||
  event.type === "tool.output.delta";

// --- plan usage --------------------------------------------------------------------------------

/** One of a plan's usage windows, as its harness read it. */
export const UsageWindow = Schema.Struct({
  /**
   * Which window: `five_hour`, `seven_day`, `seven_day_<model>` for a model's own weekly window
   * (`seven_day_fable`), or Codex's `monthly` and `monthly_credits`.
   */
  id: Schema.String,
  /** The name the provider gives the window, where it gives one: `Fable`. */
  label: Schema.optional(Schema.String),
  /** How much of the window is used, from 0 to 100. */
  usedPercent: Schema.Number,
  /** When the window resets, as an ISO 8601 time. */
  resetsAt: Schema.optional(Schema.String),
});
export type UsageWindow = typeof UsageWindow.Type;

/** An amount of money, in the currency's units (dollars, not cents). */
export const Money = Schema.Struct({ amount: Schema.Number, currency: Schema.String });
export type Money = typeof Money.Type;

/** Usage paid for beyond the plan's windows, for the month, where the plan has it. */
export const ExtraUsage = Schema.Struct({
  /** Whether it is on: whether the plan goes on past its windows. */
  enabled: Schema.Boolean,
  /** How much of the monthly limit is used, from 0 to 100. */
  usedPercent: Schema.optional(Schema.Number),
  used: Schema.optional(Money),
  limit: Schema.optional(Money),
});
export type ExtraUsage = typeof ExtraUsage.Type;

/**
 * Why a harness has no plan usage to tell.
 *
 * - `unsupported`: the harness cannot read its plan's usage (one other than Claude Code and
 *   Codex, or one of them too old to say).
 * - `no_plan`: it is signed in without a plan that has usage limits (an API key, Bedrock, Vertex).
 * - `failed`: it could not answer this time: it did not start, or not in time.
 */
export const PlanUsageUnavailable = Schema.Literals(["unsupported", "no_plan", "failed"]);
export type PlanUsageUnavailable = typeof PlanUsageUnavailable.Type;

/**
 * The usage of the plan a harness is signed in with, read when asked, without a model turn: each
 * window's share used and when it resets. `checkedAt` is when it was read, as an ISO 8601 time.
 */
export const PlanUsage = Schema.Union([
  Schema.Struct({
    available: Schema.Literal(true),
    checkedAt: Schema.String,
    /** The plan, as the provider names it: `pro`, `max`, `team`, `enterprise`. */
    plan: Schema.optional(Schema.String),
    windows: Schema.Array(UsageWindow),
    extraUsage: Schema.optional(ExtraUsage),
  }),
  Schema.Struct({
    available: Schema.Literal(false),
    checkedAt: Schema.String,
    reason: PlanUsageUnavailable,
    /** Why, in words, for a person. */
    message: Schema.String,
  }),
]);
export type PlanUsage = typeof PlanUsage.Type;

/** A `PlanUsage` with none to tell, checked now. */
export const noPlanUsage = (
  reason: PlanUsageUnavailable,
  message: string,
): Effect.Effect<PlanUsage> =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    available: false as const,
    checkedAt: new Date(now).toISOString(),
    reason,
    message,
  }));

// --- discovery ---------------------------------------------------------------------------------

/** One value a model's setting takes: its ID, what the harness shows for it, and what it means. */
export const Choice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.String),
});
export type Choice = typeof Choice.Type;

/**
 * A setting a model takes, with the values it allows and its default where the harness says.
 * `effort` (the reasoning effort) is what a model ref's `effort` sets; `SessionOptions` gives a
 * session the others by `id`, in `modelOptions`.
 */
export const ModelSetting = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** `select` (one of `values`) when left out. A `boolean` is on or off, and has no `values`. */
  kind: Schema.optional(Schema.Literals(["select", "boolean"])),
  /** What it is for, so that a client can place it without knowing its `id`. */
  role: Schema.optional(Schema.Literals(["reasoning", "mode", "speed", "other"])),
  values: Schema.Array(Choice),
  /** The value the model runs at when none is asked for, where the harness says before a turn. */
  default: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
});
export type ModelSetting = typeof ModelSetting.Type;

/**
 * A model a harness can run, as the harness lists it: `id` is the `model` of a selection,
 * `label` what the harness shows for it. `aliases` are the other names the harness has for it
 * (`opus`, of `claude-opus-5-6`): a selection may use one, and is recorded by the `id`.
 */
export const ModelInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  aliases: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String),
  /** Its settings, as far as the harness tells them before a session. */
  options: Schema.Array(ModelSetting),
  /** How many tokens it holds, where its harness said, or a run on it did. */
  contextWindow: Schema.optional(Schema.Number),
  /** A person left it out of the pickers; it still runs when it is named. */
  hidden: Schema.optional(Schema.Boolean),
  /** A person added it: its harness does not list it. */
  custom: Schema.optional(Schema.Boolean),
});
export type ModelInfo = typeof ModelInfo.Type;

/** Whether the harness is signed in, where that can be known without a model turn. */
export const Auth = Schema.Literals(["signed_in", "signed_out", "unknown"]);
export type Auth = typeof Auth.Type;

/**
 * Why a harness cannot run: `not_installed` (its program is not on this machine), `signed_out`,
 * or `failed` (it did not start or answer, or answered with something Nest cannot read).
 */
export const Unavailable = Schema.Literals(["not_installed", "signed_out", "failed"]);
export type Unavailable = typeof Unavailable.Type;

/**
 * How a harness's models were read: `listing`, from the harness without a session (Claude Code's
 * and Codex's own listings, Pi's RPC, ACP's `session/options`); `session`, from a session opened
 * in a temporary directory for nothing else and closed (an ACP agent without `session/options`);
 * `none`, not at all.
 */
export const ModelsSource = Schema.Literals(["listing", "session", "none"]);
export type ModelsSource = typeof ModelsSource.Type;

/** The account a harness is signed in with, as it says: a person tells two of them apart by it. */
export const Account = Schema.Struct({
  email: Schema.optional(Schema.String),
  organization: Schema.optional(Schema.String),
  /** Its plan, by a name for a person: `Claude Max`, `ChatGPT Plus`. */
  plan: Schema.optional(Schema.String),
});
export type Account = typeof Account.Type;

/**
 * What a harness says of itself without a model turn: whether it is installed and its version,
 * whether it is signed in, why it cannot run, and its models with their settings.
 */
export const Discovery = Schema.Struct({
  installed: Schema.Boolean,
  version: Schema.optional(Schema.String),
  auth: Auth,
  account: Schema.optional(Account),
  /** Why it cannot run, when it cannot, with a message for a person. */
  unavailable: Schema.optional(Schema.Struct({ reason: Unavailable, message: Schema.String })),
  models: Schema.Array(ModelInfo),
  /** The model it runs when a ref names none (`claude`, not `claude/claude-opus-5-6`), where it says. */
  defaultModel: Schema.optional(Schema.String),
  source: ModelsSource,
});
export type Discovery = typeof Discovery.Type;

// --- sessions ----------------------------------------------------------------------------------

export interface SessionOptions {
  /** The directory the agent works in. */
  readonly cwd: string;
  /**
   * The model as this harness names it: the `model` of the selection, which Nest does not
   * read. Undefined leaves the harness's own.
   */
  readonly model: string | undefined;
  /**
   * The agent's instructions. The harness gives them as a system prompt where it can, and
   * otherwise puts them before the first prompt of a new session.
   */
  readonly instructions: string;
  /**
   * What `instructions` do to the harness's own system prompt: `append` (the default) adds to it,
   * `replace` takes its place, where the harness can.
   */
  readonly instructionsMode?: "append" | "replace" | undefined;
  /**
   * What the host knows of the moment (the file open, what is selected), for the agent to read
   * beside the instructions. It is data of the conversation, not a rule to follow.
   */
  readonly context?: string | undefined;
  /**
   * Nest's tools for this session. A harness whose agent runs in-process calls them directly; one
   * whose agent reaches tools over MCP serves them with `mountMcp`.
   */
  readonly tools: ToolSet;
  /**
   * Serves `tools` over MCP on the loopback interface, behind a bearer token of this session's
   * own, until the scope it runs in closes (`open`'s, the session's): the address and headers to
   * give the agent. `undefined` when there are no tools. Nothing is served unless it is run.
   */
  readonly mountMcp: Effect.Effect<McpEndpoint | undefined, never, Scope.Scope>;
  /**
   * MCP servers of the host's for the agent to connect to beside Nest's, for a harness with
   * `externalMcp`. Their `env` and `headers` may hold secrets.
   */
  readonly mcpServers?: ReadonlyArray<McpServerConfig> | undefined;
  /**
   * The JSON Schema every turn's result must match, for a harness with `structuredOutput` and
   * an agent with a result.
   */
  readonly output: JsonSchema.JsonSchema | undefined;
  /**
   * A session ID an earlier `open` returned, possibly in another process, to go on with if the
   * harness can. The ID alone must be enough. Where it has no such session (this name may have
   * been another harness's before Nest started) it opens a new one, with `resumed` false, rather
   * than fail: Nest then tells it the thread.
   */
  readonly resume: string | undefined;
  /**
   * What the harness's own tools may do. The harness maps it onto its sandbox and tool list by
   * its `access` table; where the table says it cannot hold it, Nest opened the session anyway
   * (the agent's `enforce` is `best`), and the harness does the nearest it can.
   */
  readonly access: Access;
  /**
   * What a harness does when it cannot set itself up to hold `access` as its table says (a mode
   * its agent lacks or will not take): `strict` (the default) fails the open with
   * `access_not_held`, so failover tries the next model; `best` opens anyway and says so with a
   * `session.updated` `notice` in the first turn.
   */
  readonly enforce?: "strict" | "best" | undefined;
  /**
   * Whether the harness's agent may launch subagents of the harness's own. `false` for never;
   * left out, the agent said nothing: none below `full`, and at `full` what the harness does by
   * itself. Given, a harness with the `subagents` capability allows them, held to `access` as
   * the agent is and to no more of Nest's tools than `tools` (names in the session's `tools`),
   * reports them (`subagent.updated`, and events with an `agent`), and ends its turn after them.
   */
  readonly subagents?: false | { readonly tools: ReadonlyArray<string> } | undefined;
  /**
   * How hard the model works, as the model list gives it. A harness sets it where its agent
   * has such a setting; one that cannot says so with a `session.updated` `notice` in the first
   * turn, and runs at its default.
   */
  readonly effort: string | undefined;
  /**
   * The mode the session starts in, as the harness names its modes (`plan`), for one with
   * `modes`. It never gives the agent more than `access` does.
   */
  readonly mode?: string | undefined;
  /**
   * The model's other settings, by the `id` its `ModelSetting` has. A harness sets those it has,
   * and says so of any other as it does of `effort`.
   */
  readonly modelOptions?: Readonly<Record<string, string | boolean | number>> | undefined;
  /**
   * The agent's skills. A harness with `nativeSkills` gives them to its agent itself; for any
   * other, Nest lists them in the instructions.
   */
  readonly skills: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly path: string;
  }>;
  /**
   * Answers a permission request: at once (the agent's access) or later (a caller). A harness
   * asks through its turn's `ask`, which also reports the request and its answer as events, and
   * interrupts the wait when the turn ends.
   */
  readonly permit: (request: PermissionRequest) => Effect.Effect<Decision>;
  /**
   * Puts the agent's questions to the user, and waits for the answers. A harness with
   * `questions` asks through its turn's `question`, as it does with `permit`. Left out, there is
   * nobody to ask: the harness gives its agent no way to, or answers it `cancelled`.
   */
  readonly ask?: ((request: QuestionRequest) => Effect.Effect<QuestionAnswer>) | undefined;
}

/** A message for a session: its text, and what it refers to. */
export interface Input {
  readonly text: string;
  /** Given only to a session with `attachments`; Nest puts them in the text for any other. */
  readonly attachments: ReadonlyArray<Attachment>;
}

/**
 * What a harness does natively, known before any session opens. Nest reads these, never a
 * harness's name.
 */
export interface Capabilities {
  /**
   * Whether the harness takes a result's JSON Schema and returns the result itself. Nest then
   * gives it `output` instead of a `submit_result` tool, and still validates what comes back.
   */
  readonly structuredOutput: boolean;
  /**
   * Whether the harness gives its agent skill folders itself (`SessionOptions.skills`), without
   * touching the workspace. Otherwise Nest lists them in the instructions.
   */
  readonly nativeSkills: boolean;
  /**
   * Whether the harness calls `SessionOptions.tools` directly, in Nest's process, so that it never
   * runs `mountMcp` and no MCP server is opened for its sessions.
   */
  readonly inProcessTools: boolean;
  /**
   * Whether its agent sends the keys of a free-form object in a tool's input as JSON string
   * literals (`"\"effort\""` for `effort`), as Antigravity's does: Nest then reads each once before
   * the tool sees it. Left out is no.
   */
  readonly quotesKeys?: boolean | undefined;
  /**
   * Whether the harness carries out `SessionOptions.subagents`: it can allow its agent
   * subagents of its own with no more than the agent has, and reports what each does. Left out
   * is no.
   */
  readonly subagents?: boolean | undefined;
  /**
   * What its sessions do, where the harness knows before one opens (`SessionCapabilities`); left
   * out where only the session can say (a generic ACP agent says in its handshake). The session's
   * own `capabilities` still decide.
   */
  readonly resume?: boolean | undefined;
  readonly steer?: boolean | undefined;
  readonly attachments?: boolean | undefined;
  readonly compaction?: boolean | undefined;
  readonly fork?: boolean | undefined;
  readonly modes?: boolean | undefined;
  readonly questions?: boolean | undefined;
  readonly externalMcp?: boolean | undefined;
}

/**
 * What a session does natively, known once it is open (an ACP agent says in its handshake). What
 * is left out, it does not do.
 */
export interface SessionCapabilities {
  /** Whether a later `open` can go on with this session by its ID (`SessionOptions.resume`). */
  readonly resume: boolean;
  /** Whether `steer` can add a message to the turn in progress. */
  readonly steer: boolean;
  /** Whether `prompt` and `steer` take `attachments` in the harness's own form. */
  readonly attachments: boolean;
  /** Whether the session can compact its context when told to (`Session.compact`). */
  readonly compaction?: boolean | undefined;
  /** Whether the session can be forked (`Session.fork`). */
  readonly fork?: boolean | undefined;
  /** Whether it takes a `mode`, and `Session.setMode` changes it. */
  readonly modes?: boolean | undefined;
  /** Whether its agent can ask the user questions (`SessionOptions.ask`). */
  readonly questions?: boolean | undefined;
  /** Whether its agent connects to the host's MCP servers (`SessionOptions.mcpServers`). */
  readonly externalMcp?: boolean | undefined;
}

/** What a session says of a message for its turn in progress (`Session.steer`). */
export type SteerAnswer = "accepted" | "declined" | "uncertain";

/**
 * What a session's agent does outside the turns it was asked for: work it left running when a turn
 * ended (a build, a watch), and the turn it begins by itself once that ends.
 */
export interface Background {
  /** What it left running, in words. A session with some is not closed for being idle. */
  readonly running: () => ReadonlyArray<string>;
  /**
   * Waits until the agent has begun a turn by itself, and gives what ended before it, in words
   * (nothing, where the harness does not say). It gives it at once until the turn is taken, by
   * `turn`, or by a `prompt`, whose turn it is then part of.
   */
  readonly begun: Effect.Effect<ReadonlyArray<string>>;
  /** That turn, from its start, as `prompt` gives one; `undefined` when there is none to take. */
  readonly turn: () => Stream.Stream<SessionEvent, HarnessError> | undefined;
}

/** One thread's context on a harness. It lives until its scope closes. */
export interface Session {
  /** The harness's own ID of the session: enough to resume it from another process. */
  readonly id: string;
  /** Whether this is the earlier session asked for with `resume`. */
  readonly resumed: boolean;
  /** The model the session runs on, as the harness names it, where it says. */
  readonly model: string | undefined;
  readonly capabilities: SessionCapabilities;
  /**
   * One turn, as its events: `turn.started` first and, when it succeeds, `turn.completed` with
   * the reply last. A failure fails the stream. Running it runs the turn; interrupting it cancels
   * the turn on the harness. `runTurn` runs it to its reply.
   */
  readonly prompt: (input: Input) => Stream.Stream<SessionEvent, HarnessError>;
  /**
   * Adds a message to the turn in progress, which the agent reads before it goes on, for a
   * session with `capabilities.steer`. `declined` when there is no turn in progress that can take
   * it (it has ended, or is ending): the message was not delivered, and Nest sends it as the next
   * message instead. `uncertain` when it was sent and no answer came (the harness's process ended,
   * or the answer cannot be read), so the turn may have it: Nest sends it nowhere else, and says
   * so. Never fails.
   */
  readonly steer?: (input: Input) => Effect.Effect<SteerAnswer>;
  /**
   * Compacts the session's context between turns, keeping what `instructions` ask for, for a
   * session with `capabilities.compaction`.
   */
  readonly compact?: (options?: {
    readonly instructions?: string;
  }) => Effect.Effect<CompactionResult, HarnessError>;
  /**
   * Copies the session as it is now, for one with `capabilities.fork`: the ID of a new session
   * that `open` goes on with (`resume`), while this one goes on as it was.
   */
  readonly fork?: () => Effect.Effect<{ readonly id: string }, HarnessError>;
  /**
   * Asks the agent to end its turn where it is. Unlike `cancel`, the turn ends by itself, with
   * `turn.completed` and what it has so far, and the session goes on. Nothing to do when there is
   * no turn in progress.
   */
  readonly interrupt?: () => Effect.Effect<void, HarnessError>;
  /** Changes the session's mode, for one with `capabilities.modes`. */
  readonly setMode?: (mode: string) => Effect.Effect<void, HarnessError>;
  /**
   * Changes the model or the effort of the open session between turns, in place: `model` as
   * `open` takes it (left out, the model stays), `effort` left out to leave it as it is. Fails
   * when it cannot, and Nest opens the thread's session again with the new ones. A harness whose
   * sessions cannot change either leaves it out.
   */
  readonly setModel?: (settings: {
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
  }) => Effect.Effect<void, HarnessError>;
  /** For a harness whose agent goes on by itself after its turn; left out, it never does. */
  readonly background?: Background | undefined;
  /** Stops the turn in progress, if there is one. */
  readonly cancel: Effect.Effect<void>;
  /** Whether this session has already closed or been abandoned and must not be reused. */
  readonly isClosed?: () => boolean;
  /** Ends the session; closing the scope `open` ran in does the same. */
  readonly close: Effect.Effect<void>;
}

/** A harness, built once in Nest's scope. */
export interface Harness {
  /** For messages: `Claude Code`, `Codex`, `Pi`, or the command. */
  readonly label: string;
  readonly capabilities: Capabilities;
  /** Opens a session, or resumes one, in the caller's scope. */
  readonly open: (options: SessionOptions) => Effect.Effect<Session, HarnessError, Scope.Scope>;
  /**
   * Reads the usage of the plan the harness is signed in with, without a model turn. It never
   * fails: what keeps it from answering is an answer with `available: false`. A harness without
   * it has none to tell (`unsupported`).
   */
  readonly planUsage?: Effect.Effect<PlanUsage>;
  /**
   * Whether, and by what, the harness holds each access (`Access.Table`): the one table its
   * `open` follows too. A harness without one holds as far as it asks (`Access.promptsOnly`).
   */
  readonly access?: AccessTable;
  /**
   * What the harness says of itself without a model turn: installed, signed in, its models.
   * It never fails: what keeps it from answering is in `unavailable`. A harness without it is
   * taken as there, with models that are whatever its agent takes.
   */
  readonly discover?: Effect.Effect<Discovery>;
  /**
   * How it is signed in and out, by its own program (`Nest.auth`). A harness without it is signed
   * in outside Nest.
   */
  readonly auth?: AuthCapability;
}

// --- building a turn's stream ------------------------------------------------------------------

/** What a harness writes a turn with: `turn` gives it to the turn's body. */
export interface Turn {
  readonly id: string;
  /** Adds an event to the turn's stream. Safe from any fiber; a no-op once the turn has ended. */
  readonly emit: (event: SessionEvent) => void;
  /**
   * A piece of the assistant's message or reasoning, or a subagent's with `agent`: opens the item
   * when none of that agent's is open.
   */
  readonly text: (kind: "message" | "reasoning", text: string, agent?: string) => void;
  /**
   * Completes the open message and reasoning items of the agent, or of a subagent with `agent`,
   * as a tool call does. The turn's end completes every one.
   */
  readonly endText: (agent?: string) => void;
  /**
   * The text of the last message the session's own agent completed, which is the reply of most
   * harnesses. A subagent's never is.
   */
  readonly lastMessage: () => string;
  /**
   * Asks `permit` about a request, reporting it (`permission.requested`) and its answer
   * (`permission.resolved`). The wait is interrupted when the turn ends; the request is then
   * released, and the result is `undefined`.
   */
  readonly ask: (
    permit: SessionOptions["permit"],
    request: Omit<PermissionRequest, "id"> & { readonly id?: string },
  ) => Effect.Effect<Decision | undefined>;
  /**
   * Puts a question request to the session's `ask`, reporting it (`question.requested`) and its
   * answer (`question.resolved`). The wait ends as `ask`'s does.
   */
  readonly question: (
    ask: NonNullable<SessionOptions["ask"]>,
    request: Omit<QuestionRequest, "id"> & { readonly id?: string },
  ) => Effect.Effect<QuestionAnswer | undefined>;
  /**
   * Releases the turn's pending requests (each wait gives `undefined`), as the turn's end does:
   * for a harness that must answer them before its turn can stop.
   */
  readonly release: Effect.Effect<void>;
}

/** An event's `agent` field: none for the session's own agent (`""`). */
const ofAgent = (agent: string) => (agent === "" ? {} : { agent });

/** A random ID, with the Web Crypto API Node and browsers have, so this module loads in both. */
const newId = (prefix: string) => {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `${prefix}_${base64.replaceAll("+", "-").replaceAll("/", "_")}`;
};

/**
 * A turn as a stream of its events: `body` runs when the stream is run, in a scope that closes
 * when it ends, and its reply becomes `turn.completed`. Interrupting the stream interrupts `body`.
 */
export const turn = (
  info: { readonly session: string; readonly model: string | undefined },
  body: (turn: Turn) => Effect.Effect<Reply, HarnessError, Scope.Scope>,
): Stream.Stream<SessionEvent, HarnessError> =>
  Stream.callback<SessionEvent, HarnessError>(
    Effect.fnUntraced(function* (queue) {
      const id = newId("turn");
      const ended = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined));
      let count = 0;
      /** The open text items, by agent (`""` is the session's own) and kind. */
      const open = new Map<string, { item: string; text: string }>();
      let last = "";
      const emit = (event: SessionEvent) => {
        Queue.offerUnsafe(queue, event);
      };
      const closeText = (kind: "message" | "reasoning", agent: string) => {
        const key = `${agent}/${kind}`;
        const current = open.get(key);
        if (current === undefined) {
          return;
        }
        open.delete(key);
        emit({
          type: `${kind}.completed`,
          item: current.item,
          ...ofAgent(agent),
          text: current.text,
        });
        if (kind === "message" && agent === "") {
          last = current.text;
        }
      };
      const closeAgent = (agent: string) => {
        closeText("reasoning", agent);
        closeText("message", agent);
      };
      const handle: Turn = {
        id,
        emit,
        text: (kind, text, agent = "") => {
          if (text === "") {
            return;
          }
          const key = `${agent}/${kind}`;
          let current = open.get(key);
          if (current === undefined) {
            current = { item: `${id}/${kind === "message" ? "m" : "r"}${++count}`, text: "" };
            open.set(key, current);
            emit({ type: `${kind}.started`, item: current.item, ...ofAgent(agent) });
          }
          current.text += text;
          emit({ type: `${kind}.delta`, item: current.item, ...ofAgent(agent), text });
        },
        endText: (agent = "") => closeAgent(agent),
        lastMessage: () => last,
        release: Deferred.succeed(ended, undefined).pipe(Effect.asVoid),
        ask: (permit, asked) =>
          Effect.suspend(() => {
            const request: PermissionRequest = { ...asked, id: asked.id ?? newId("req") };
            emit({ type: "permission.requested", request });
            return Effect.raceFirst(
              permit(request).pipe(
                Effect.tap((decision) =>
                  Effect.sync(() =>
                    emit({ type: "permission.resolved", request: request.id, decision }),
                  ),
                ),
              ),
              Deferred.await(ended).pipe(Effect.as(undefined)),
            );
          }),
        question: (ask, asked) =>
          Effect.suspend(() => {
            const request: QuestionRequest = { ...asked, id: asked.id ?? newId("req") };
            emit({ type: "question.requested", request });
            return Effect.raceFirst(
              ask(request).pipe(
                Effect.tap((answer) =>
                  Effect.sync(() =>
                    emit({ type: "question.resolved", request: request.id, answer }),
                  ),
                ),
              ),
              Deferred.await(ended).pipe(Effect.as(undefined)),
            );
          }),
      };
      emit({
        type: "turn.started",
        turn: id,
        session: info.session,
        ...(info.model === undefined ? {} : { model: info.model }),
      });
      const reply = yield* body(handle);
      for (const agent of new Set(
        [...open.keys()].map((key) => key.slice(0, key.lastIndexOf("/"))),
      )) {
        closeAgent(agent);
      }
      emit({ type: "turn.completed", turn: id, reply });
      yield* Deferred.succeed(ended, undefined);
      yield* Queue.end(queue);
    }),
  );

/**
 * Runs a turn's events to its reply, giving each event to `onEvent` as it comes. A stream that
 * ends without `turn.completed` is a harness's bug, and a defect.
 */
export const runTurn = Effect.fnUntraced(function* <E, R>(
  events: Stream.Stream<SessionEvent, E, R>,
  onEvent: (event: SessionEvent) => Effect.Effect<void> = () => Effect.void,
): Effect.fn.Return<Reply, E, R> {
  let reply: Reply | undefined;
  yield* Stream.runForEach(events, (event) => {
    if (event.type === "turn.completed") {
      reply = event.reply;
    }
    return onEvent(event);
  });
  if (reply === undefined) {
    return yield* Effect.die(new Error("A turn's events ended without turn.completed."));
  }
  return reply;
});

/** What a harness may use while it is built and while it runs. */
export type Services = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path;

/**
 * What builds a harness: Nest runs it once, in a scope that closes when Nest does, so a harness
 * that starts processes stops them then.
 */
export type Build = Effect.Effect<Harness, never, Services | Scope.Scope>;

const DefinitionTypeId = "~nest/Harness/Definition";

/**
 * A harness, as `claude()`, `codex()`, `acp()`, `pi()` or a test's `scripted()` make one: a value
 * to give Nest under `harnesses`, built when Nest starts. `define` makes one from an Effect.
 */
export interface Definition {
  readonly [DefinitionTypeId]: typeof DefinitionTypeId;
}

/**
 * Where a definition holds its `Build`: a key of the whole process, as one may hold two copies of
 * this package (a bundler's layers, another package's own), and the one may be given the other's
 * definitions. The number goes up when `Harness` changes in a way an older one does not fit.
 */
const BuildId: unique symbol = Symbol.for("nest/Harness/Build/v1");

interface Holder extends Definition {
  readonly [BuildId]: Build;
}

/** A harness definition from the Effect that builds the harness. */
export const define = (build: Build): Definition => {
  const definition: Holder = { [DefinitionTypeId]: DefinitionTypeId, [BuildId]: build };
  return definition;
};

export const isDefinition = (value: unknown): value is Definition => isHolder(value);

const isHolder = (value: unknown): value is Holder => Predicate.hasProperty(value, BuildId);

/** The Effect that builds the harness a definition names. */
export const build = (definition: Definition): Build =>
  isHolder(definition)
    ? definition[BuildId]
    : Effect.die(
        new TypeError("Not a harness: make one with claude(), acp(), pi() or Harness.define."),
      );

const USAGE_LIMIT =
  /usage.?limit|rate.?limit|quota|limit reached|hit your (usage )?limit|out of (extra )?usage|too many requests|\b429\b|credit balance/i;

const AUTH =
  /auth(entication|orization)? required|not (logged|signed) in|please (run )?\/?log ?in|invalid api key|unauthorized|\b401\b|no api key|oauth refresh failed|invalid_grant|token (has )?expired/i;

/**
 * Reads a failure's kind from its text. No harness protocol names a usage limit, so the words
 * are all there is to go on.
 */
export const classifyFailure = (
  message: string,
): Extract<FailureKind, "usage_limit" | "auth" | "provider"> => {
  if (USAGE_LIMIT.test(message)) {
    return "usage_limit";
  }
  return AUTH.test(message) ? "auth" : "provider";
};
