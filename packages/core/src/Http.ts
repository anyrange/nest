// Nest over HTTP, on `effect/http`. An app's routes are `HttpRouter` routes whose handlers
// `yield* Nest`; these helpers answer with runs and map Nest's errors to statuses.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";

import { withCauses } from "./errorText.ts";
import { FollowError, InvalidDispatch, ScheduleError, ThreadError, UnknownRun } from "./Errors.ts";
import type { UnknownHarness } from "./Errors.ts";
import * as Access from "./Access.ts";
import * as Agents from "./Agents.ts";
import * as Attachments from "./Attachments.ts";
import * as Auth from "./Auth.ts";
import * as Catalog from "./Catalog.ts";
import * as Checkpoints from "./Checkpoints.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Machine from "./Machine.ts";
import * as Machines from "./Machines.ts";
import * as Models from "./Models.ts";
import { Nest } from "./Nest.ts";
import type { Run, RunResult } from "./Nest.ts";
import * as ProviderRecord from "./ProviderRecord.ts";
import * as ProvidersPage from "./ProvidersPage.ts";
import * as Providers from "./Providers.ts";
import * as Tokens from "./Tokens.ts";
import type { TokenInfo } from "./Tokens.ts";
import { HEADER } from "./Environment.ts";
import * as Schedules from "./Schedules.ts";
import * as Following from "./Following.ts";
import * as Store from "./Store.ts";
import * as Usage from "./Usage.ts";
import * as Workspace from "./Workspace.ts";

/** Whether a duration's words name one Nest can wait for: finite, and not below zero. */
const isWaitable = (input: Duration.Input): boolean =>
  Option.match(Duration.fromInput(input), {
    onNone: () => false,
    onSome: (duration) => Duration.isFinite(duration) && !Duration.isNegative(duration),
  });

/**
 * A duration in JSON that a dispatch takes: milliseconds, or a number and its unit
 * (`"90 seconds"`, `"1 hour"`). One that is negative, endless or not in those words (`".5
 * seconds"`, `"1e3 seconds"`) is refused (`400`).
 */
const DurationInput = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  Schema.TemplateLiteral([
    Schema.Number,
    " ",
    Schema.Literals([
      "nano",
      "nanos",
      "micro",
      "micros",
      "milli",
      "millis",
      "second",
      "seconds",
      "minute",
      "minutes",
      "hour",
      "hours",
      "day",
      "days",
      "week",
      "weeks",
    ]),
  ]).check(
    Schema.makeFilter((text) =>
      isWaitable(text)
        ? undefined
        : 'a duration is a whole or decimal number of no less than 0 and its unit, such as "90 seconds"',
    ),
  ),
]);

/** What the dispatch routes take: `Nest.dispatch`'s options, as JSON, but its tools. */
export const DispatchBody = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1)),
  /** The thread to continue, by its id. */
  thread: Schema.optional(Schema.String),
  /** The thread's key: the thread of the agent in the project with it, made when none has it. */
  key: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  /** Files, resources, or attachments Nest keeps (`{ id }` from `POST /attachments`). */
  attachments: Schema.optional(Schema.Array(Harness.Attachment)),
  /** The creation data, for a thread this dispatch creates. */
  data: Schema.optional(Schema.Unknown),
  /** The run's own data, for its tools and its check. */
  runData: Schema.optional(Schema.Unknown),
  /** The thread's title, for a thread this dispatch creates. */
  title: Schema.optional(Schema.String),
  /** Where the run works: a worktree of Nest's repository, unless the server lets it raise. */
  workspace: Schema.optional(Events.WorkspaceChoice),
  /** Where the agent works, from the workspace's directory: within it, unless allowed. */
  cwd: Schema.optional(Schema.String),
  /** The commit, branch or tag the run's worktree is put at. */
  ref: Schema.optional(Schema.String),
  /** The host's toolkits switched on (their options, or `true`) or off (`false`). */
  toolkits: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  idempotencyKey: Schema.optional(Schema.String),
  /** `retry` (the default): a run that failed releases its key. `once`: it holds it whatever. */
  idempotency: Schema.optional(Schema.Literals(["retry", "once"])),
  /** Cancels the thread's unfinished runs dispatched with the same key. */
  supersede: Schema.optional(Schema.String),
  /** Who dispatches it. */
  actor: Schema.optional(Events.Actor),
  /** A thread to tell once the run has ended, and what to say to it first. */
  notify: Schema.optional(
    Schema.Struct({ thread: Schema.String, message: Schema.optional(Schema.String) }),
  ),
  /** The model, as `harness/model`, with `options`: `GET /catalog` lists them. */
  model: Schema.optional(Schema.String),
  /** The model's settings, as the catalog lists them: `{ effort, mode, fastMode, ... }`. */
  options: Schema.optional(Models.OptionsSchema),
  /** A failover list, or the name of a saved one, instead of `model`. */
  models: Schema.optional(Models.ListSchema),
  /** The mode the harness works in, as it names its modes. */
  mode: Schema.optional(Schema.String),
  /** Instructions for the run, after the agent's own. */
  instructions: Schema.optional(Schema.String),
  /** What the instructions do to the harness's own system prompt. */
  instructionsMode: Schema.optional(Schema.Literals(["append", "replace"])),
  /** What the host knows of the moment, for the agent to read with this message alone. */
  context: Schema.optional(Schema.String),
  /** MCP servers for the harness's agent: only where the server lets a dispatch raise access. */
  mcpServers: Schema.optional(Schema.Array(Harness.McpServerConfig)),
  /** Whether the workspace's files are kept before and after the run. */
  checkpoints: Schema.optional(Schema.Boolean),
  /** How long each turn may take. */
  turnTimeout: Schema.optional(DurationInput),
  /** How long a turn may go without a word from its harness; 0 never. */
  idleTimeout: Schema.optional(DurationInput),
  /** How long the run may wait in all for a usage limit to reset; 0 fails it at once. */
  maxPause: Schema.optional(DurationInput),
  /** What the run and all it leads to may use; the agent's own, where it is lower. */
  budget: Schema.optional(Events.Budget),
  /** The most the run, and what it causes, may do, whatever its agent may. */
  ceiling: Schema.optional(Events.Ceiling),
  /** What the harness's own tools may do: a level, or `{ level?, network?, shell?, enforce? }`. */
  access: Schema.optional(Events.AccessChoice),
  /** How permission requests are answered: `auto`, or `ask` for an approval. */
  permissions: Schema.optional(Access.Permissions),
});

/** A time in JSON: an ISO time, or epoch milliseconds. */
const Time = Schema.Union([Schema.String, Schema.Number]);
/** A duration in JSON: milliseconds, or its words, such as `"1 hour"`. */
const Span = Schema.Union([Schema.Number, Schema.String]);

/** What `POST /signals` takes. */
export const SignalBody = Schema.Struct({
  name: Schema.String,
  /** JSON. */
  payload: Schema.optional(Schema.Unknown),
  project: Schema.optional(Schema.String),
  /** The sender's name for this one: sent again with it, it is the same signal. */
  id: Schema.optional(Schema.String),
});

/** What `POST /follows` takes: what `nest.follows.create` does. */
export const FollowBody = Schema.Struct({
  runs: Schema.optional(Schema.Array(Schema.String)),
  threads: Schema.optional(Schema.Array(Schema.String)),
  signals: Schema.optional(Schema.Array(Schema.String)),
  mode: Schema.optional(Schema.Literals(["all", "any"])),
  /** The thread that is told. */
  thread: Schema.String,
  message: Schema.optional(Schema.String),
  /** Milliseconds, or a duration (`"2 hours"`). */
  timeout: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  actor: Schema.optional(Events.Actor),
});

/** What `DELETE /follows/:id` may take. */
export const ReasonBody = Schema.Struct({ reason: Schema.optional(Schema.String) });

/** What `GET /follows` reads from its query. */
export const FollowsQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  /** Some of `waiting`, `met`, `told`, `cancelled` and `dropped`, apart by commas. */
  states: Schema.optional(Schema.String),
});

/** A schedule's settings: what `nest.schedules.create` takes, as JSON. */
const scheduleSettings = {
  name: Schema.String,
  context: Store.ScheduleContext,
  thread: Schema.String,
  key: Schema.String,
  message: Schema.String.check(Schema.isMinLength(1)),
  /** Once. */
  at: Time,
  /** Every so long. */
  every: Span,
  /** By a cron expression, on the clock of an IANA time zone. */
  cron: Schema.String,
  timezone: Schema.String,
  until: Time,
  maxExecutions: Schema.Number,
  overlap: Store.Overlap,
  misfire: Store.Misfire,
  retry: Schema.Struct({ max: Schema.Number, delay: Schema.optional(Span) }),
  suspendAfter: Schema.Number,
  notify: Schema.Struct({ thread: Schema.String, on: Schema.optional(Store.NotifyOn) }),
  /** What its runs' harness may do, and how their requests are answered: as a dispatch's. */
  access: Events.AccessChoice,
  permissions: Access.Permissions,
  model: Schema.String,
  /** The model's settings, as the catalog lists them: `{ effort, mode, fastMode, ... }`. */
  options: Models.OptionsSchema,
  models: Models.ListSchema,
  instructions: Schema.String,
  workspace: Events.WorkspaceChoice,
  ref: Schema.String,
  timeout: Span,
};

/** What `POST /schedules` takes. */
export const ScheduleBody = Schema.Struct({
  ...Struct.map(scheduleSettings, Schema.optional),
  message: scheduleSettings.message,
  /** Default: Nest's own agent. */
  agent: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  actor: Schema.optional(Events.Actor),
  raiseAccess: Schema.optional(Schema.Boolean),
});

/** Of both: `false` refuses more than the agent's own access where the server would allow it. */
const ScheduleCaller = Schema.Struct({ raiseAccess: Schema.optional(Schema.Boolean) });

/** What `PATCH /schedules/:id` takes: what changes, `null` taking a setting away. */
export const ScheduleChanges = Schema.Struct(
  Struct.map(Struct.map(scheduleSettings, Schema.NullOr), Schema.optional),
);

/** A switch in a query: `true` or `1`, `false` or `0`. */
const Flag = Schema.Literals(["true", "false", "1", "0"]);
const flag = (value: typeof Flag.Type | undefined): boolean | undefined =>
  value === undefined ? undefined : value === "true" || value === "1";

/** What `GET /schedules` reads from its query. */
export const SchedulesQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  /** Only those that fire (`true`), or are stopped (`false`). */
  enabled: Schema.optional(Flag),
});

/** What `GET /schedules/:id/history` reads from its query. */
export const HistoryQuery = Schema.Struct({
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  ),
});

/** What `GET /catalog` reads from its query: `refresh=true` asks every harness again. */
export const CatalogQuery = Schema.Struct({
  refresh: Schema.optional(Schema.Literals(["true", "false", "1", "0"])),
});

/** What `POST /runs/:id/steer` takes. */
export const SteerBody = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1)),
  attachments: Schema.optional(Schema.Array(Harness.Attachment)),
  /** The caller's name for this steer, or the `Idempotency-Key` header: a retry is the same one. */
  idempotencyKey: Schema.optional(Schema.String),
  /** `false`: when no turn takes it, it is `not_taken` instead of the thread's next message. */
  queue: Schema.optional(Schema.Boolean),
  actor: Schema.optional(Events.Actor),
});

/** What `POST /runs/:id/cancel` takes. */
export const CancelBody = Schema.Struct({
  reason: Schema.optional(Schema.String),
  actor: Schema.optional(Events.Actor),
});

/**
 * Who does it, where that is all a body says, or beside what else it says: `DELETE /threads/:id`,
 * `POST /schedules/:id/trigger` and `POST /requests/:id`.
 */
const MachineUpdateBody = Schema.Struct({ force: Schema.optional(Schema.Boolean) });
export const ActorBody = Schema.Struct({ actor: Schema.optional(Events.Actor) });

/**
 * What `POST /requests/:id` takes: the answer, a decision (`{ outcome, reason? }`) to an approval,
 * answers (`{ answers, cancelled? }`) to a question.
 */
export const AnswerBody = Harness.RequestAnswer;

/** The longest `GET /events` holds deltas back to join them (`coalesceMs`). */
export const MAX_COALESCE_MILLIS = 1000;

/** What `GET /events` reads from its query. */
export const EventsQuery = Schema.Struct({
  /** After this `gseq`, or `now`: the store's head, so none of what is stored is sent again. */
  after: Schema.optional(
    Schema.Union([
      Schema.Literal("now"),
      Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ]),
  ),
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  /** Event types, separated by commas. */
  types: Schema.optional(Schema.String),
  /** `false`: the stored events alone, without the live deltas. */
  live: Schema.optional(Flag),
  /**
   * Joins the deltas of a message, of reasoning or of a tool's output that come within so many
   * milliseconds, one after another, of one item of a run: 0 (the default) to 1000.
   */
  coalesceMs: Schema.optional(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 0, maximum: MAX_COALESCE_MILLIS }),
    ),
  ),
});

/** How many, in a query: a whole number, 1 or more. */
const Count = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

/** What `GET /threads` reads from its query. */
export const ThreadsQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  /** Archived threads too. */
  archived: Schema.optional(Flag),
  limit: Schema.optional(Count),
});

/** What `PATCH /threads/:id` takes: a new title, and whether it is archived. */
export const ThreadChanges = Schema.Struct({
  title: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  archived: Schema.optional(Schema.Boolean),
  actor: Schema.optional(Events.Actor),
});

/** What `DELETE /threads/:id` and `DELETE /workspaces/:id` read from their query. */
export const ForceQuery = Schema.Struct({ force: Schema.optional(Flag) });

/** What `GET /threads/:id/timeline` reads from its query. */
export const TimelineQuery = Schema.Struct({
  limit: Schema.optional(Count),
  beforeRun: Schema.optional(Schema.String),
  includeSubagentItems: Schema.optional(Flag),
});

/** What `POST /threads/:id/fork` takes. */
export const ForkBody = Schema.Struct({
  fromRun: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  actor: Schema.optional(Events.Actor),
});

/** What `POST /threads/:id/compact` takes. */
export const CompactBody = Schema.Struct({ instructions: Schema.optional(Schema.String) });

/** What `POST /threads/:id/rollback` takes. */
export const RollbackBody = Schema.Struct({
  toRun: Schema.optional(Schema.String),
  checkpoint: Schema.optional(Schema.String),
  force: Schema.optional(Schema.Boolean),
  actor: Schema.optional(Events.Actor),
});

/** What the diff routes read from their query. */
export const DiffQuery = Schema.Struct({
  fromRef: Schema.optional(Schema.String),
  toRef: Schema.optional(Schema.String),
  ignoreWhitespace: Schema.optional(Flag),
  maxPatchBytes: Schema.optional(Count),
  includeUntracked: Schema.optional(Flag),
  /** A path to leave out; given again for each. */
  excludePaths: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});

/** What `GET /runs` reads from its query. */
export const RunsQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  parentRun: Schema.optional(Schema.String),
  rootRun: Schema.optional(Schema.String),
  idempotencyKey: Schema.optional(Schema.String),
  /** Run states, separated by commas. */
  states: Schema.optional(Schema.String),
  /** Dispatched at or after this ISO time. */
  since: Schema.optional(Schema.String),
  limit: Schema.optional(Count),
});

/** What `GET /runs/:id/events` reads from its query. */
export const RunEventsQuery = Schema.Struct({
  /** After this `seq` of the run's. */
  after: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  limit: Schema.optional(Count),
});

/** What `GET /events/stored` reads from its query. */
export const StoredEventsQuery = Schema.Struct({
  /** After this `gseq`. */
  after: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  /** Event types, separated by commas. */
  types: Schema.optional(Schema.String),
  /** At most so many: 100 unless said, and 1000 at most. */
  limit: Schema.optional(Count),
});

/** What `POST /runs/:id/interrupt` takes. */
export const InterruptBody = Schema.Struct({
  actor: Schema.optional(Events.Actor),
  reason: Schema.optional(Schema.String),
});

/** What `GET /requests` reads from its query. */
export const RequestsQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
});

/** What `GET /steers` reads from its query. */
export const SteersQuery = Schema.Struct({
  ...RequestsQuery.fields,
  /** Steer statuses, separated by commas. */
  statuses: Schema.optional(Schema.String),
});

/** What `GET /workspaces` reads from its query. */
export const WorkspacesQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
});

/** What `PUT /default-model` takes. */
export const DefaultModelBody = Schema.Struct({
  model: Schema.String.check(Schema.isMinLength(1)),
  options: Schema.optional(Models.OptionsSchema),
});

/** What `PUT /models/:name` and `PUT /favorite-models` take. */
export const ModelsBody = Schema.Struct({ models: Schema.Array(Models.EntrySchema) });
export const FavoriteModelsBody = Schema.Struct({ models: Schema.Array(Schema.String) });

/** What `POST /providers` takes, and `PATCH /providers/:id` and `PUT /provider-order`. */
export const ProviderBody = Schema.Struct({ id: Schema.String, ...ProviderRecord.Added.fields });
export const ProviderChanges = ProviderRecord.Changes;
export const ProviderOrderBody = Schema.Struct({ providers: Schema.Array(Schema.String) });

/** What `POST /auth/:harness/cancel` may take: the sign-in to stop, and no other. */
export const FlowBody = Schema.Struct({ flow: Schema.optional(Schema.String) });

/** What `DELETE /cooldowns` reads from its query: a model, or a harness; without it, all of them. */
export const CooldownsQuery = Schema.Struct({ ref: Schema.optional(Schema.String) });

/** What `GET /usage` reads from its query: `nest.usage.totals`' options. */
export const UsageQuery = Schema.Struct({
  by: Schema.optional(Usage.Grouping),
  since: Schema.optional(Schema.String),
  until: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  rootRun: Schema.optional(Schema.String),
  timeZone: Schema.optional(Schema.String),
});

/** What `PUT /prices` takes, and `DELETE /prices` reads from its query. */
export const PriceBody = Schema.Struct({ model: Schema.String, price: Usage.Price });
export const PriceQuery = Schema.Struct({ model: Schema.String });

/**
 * What `POST /attachments` takes as JSON: the bytes as text (`bytes`, read as `encoding`, `utf8`
 * unless said) or in base64 (`data`), one of them. Any other body is the bytes themselves.
 */
export const AttachmentBody = Schema.Struct({
  bytes: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
  encoding: Schema.optional(Schema.Literals(["utf8", "base64"])),
  mediaType: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
});

/**
 * Who may call Nest's routes, and what they may ask. Every route needs the token unless `token`
 * is `false`; a request that carries a browser's `Origin` is refused unless the origin is
 * allowed; one whose `Host` the server does not answer for is refused; a body that is not
 * `application/json` is refused, but the bytes `POST /attachments` keeps.
 */
export interface Options {
  /**
   * The host's own bearer token (`Authorization: Bearer <token>`), compared in constant time. A
   * request must carry it, or one made with `Nest.tokens`. `false` turns authentication off: only for a host whose own server
   * authenticates every request before it reaches Nest. Not given, only
   * those of `Nest.tokens` are taken, and any other request is refused (`401`).
   */
  readonly token?: Redacted.Redacted | false | undefined;
  /**
   * The hosts a request's `Host` may name: `example.com` (any port) or `example.com:8080`, beside
   * the loopback names (`localhost`, `127.0.0.1`, `[::1]`), which are always allowed. `"all"`
   * checks no `Host`: for a host whose own server checks it.
   */
  readonly allowedHosts?: ReadonlyArray<string> | "all" | undefined;
  /**
   * The browser origins a request may come from (`https://app.example`, exactly). A request with
   * any other `Origin` is refused (`403`), so a web page cannot use Nest's routes. One that is
   * allowed is answered with CORS headers, and its preflight (`OPTIONS`) with `204` before the
   * token is looked at, as a browser sends none with it. Default: none.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
  /**
   * Whether a dispatch may ask for more than its agent's own access: a higher level, the network
   * or a shell the agent lacks, `permissions: "auto"` where it asks, or `enforce: "best"` where
   * it is `strict`. Default `false`: such a dispatch is refused (`400`). A lower access is
   * always taken.
   */
  readonly raiseAccess?: boolean | undefined;
  /**
   * Whether the routes may set up the providers (`/providers`) and the machines this Nest reaches
   * (`/machines`), sign providers in and out (`/auth`), and tell whose accounts they are (`GET /catalog`). A provider's `command` is a program Nest starts,
   * so whoever may use these may run any on this machine. Default `false`: they are not there
   * (`404`), and the catalog names no account.
   */
  readonly manage?: boolean | undefined;
  /**
   * How often `GET /events` sends a comment (`: keepalive`) to keep a quiet connection open
   * through proxies, in milliseconds. Default 15,000; 0 sends none.
   */
  readonly sseHeartbeatMillis?: number | undefined;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Whether a host name is a loopback one, as a server binds or a `Host` names it. */
export const isLoopback = (host: string): boolean =>
  LOOPBACK.has(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);

/** The host and port a request names: its `Host`, else its URL's. */
const hostOf = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const header = request.headers["host"];
  if (header !== undefined && header !== "") {
    return header.toLowerCase();
  }
  try {
    return new URL(request.originalUrl).host.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
};

/** The name of a `host[:port]`, without its port; `undefined` when malformed. */
const nameOf = (host: string): string | undefined => {
  if (host.startsWith("[")) {
    return /^(\[[^\]]+\])(?::\d+)?$/.exec(host)?.[1];
  }
  if (host.includes("[") || host.includes("]")) {
    return undefined;
  }
  return /^([^:]+)(?::\d+)?$/.exec(host)?.[1];
};

/** Normalizes an `allowedHosts` entry so bare IPv6 literals match bracketed `Host` values. */
const normalizeAllowed = (entry: string): string => {
  const lower = entry.toLowerCase();
  if (!lower.startsWith("[") && lower.indexOf(":") !== lower.lastIndexOf(":")) {
    return `[${lower}]`;
  }
  return lower;
};

const hostAllowed = (host: string | undefined, allowed: Options["allowedHosts"]) => {
  if (allowed === "all") {
    return true;
  }
  if (host === undefined) {
    return false;
  }
  const name = nameOf(host);
  if (name === undefined) {
    return false;
  }
  return (
    isLoopback(name) ||
    (allowed ?? []).some((entry) => {
      const normalized = normalizeAllowed(entry);
      return normalized === host || normalized === name;
    })
  );
};

const digest = (value: string) => createHash("sha256").update(value).digest();

/** The bearer token a request carries; empty for none. */
const bearerOf = (request: HttpServerRequest.HttpServerRequest): string =>
  /^Bearer\s+(\S+)\s*$/i.exec(request.headers["authorization"] ?? "")?.[1] ?? "";

/** Whether a request carries the token, compared in constant time. */
export const carriesToken = (
  request: HttpServerRequest.HttpServerRequest,
  token: Redacted.Redacted,
): boolean => {
  const expected = String(Redacted.value(token));
  const given = bearerOf(request);
  if (expected === "" || given === "") {
    return false;
  }
  return timingSafeEqual(digest(given), digest(expected));
};

/**
 * The token of `Nest.tokens` a request is let in by: none where the host's own lets it in, or
 * nothing does. The `Nest` is the one its handler gets; without one there are no such tokens.
 */
const clientOf = (request: HttpServerRequest.HttpServerRequest, options: Options) =>
  options.token === false || (options.token !== undefined && carriesToken(request, options.token))
    ? Effect.succeed(Option.none<TokenInfo>())
    : Effect.flatMap(
        Effect.serviceOption(Nest),
        Option.match({
          onNone: () => Effect.succeed(Option.none<TokenInfo>()),
          onSome: (nest) => nest.tokens.verify(bearerOf(request)),
        }),
      );

/** Whose request it is, for the handlers behind `guard`: `full` where it asks nobody. */
const CurrentCaller = Context.Reference<Machine.Caller>("nest/Http/Caller", {
  defaultValue: () => ({ access: "full" }),
});

/**
 * Who makes a request: the host itself (its own token, or `token: false`), a client of
 * `Nest.tokens`, or, where another Nest passed it on (`Machine.CALLER_HEADER`), that one's client,
 * with the lesser of what the two may do. `undefined` for one to refuse.
 */
export const callerOf = (
  request: HttpServerRequest.HttpServerRequest,
  options: Options,
): Effect.Effect<Machine.Caller | undefined, Store.StoreError> =>
  Effect.map(clientOf(request, options), (client) =>
    Option.isNone(client) &&
    options.token !== false &&
    (options.token === undefined || !carriesToken(request, options.token))
      ? undefined
      : callerFrom(request, client),
  );

const callerFrom = (
  request: HttpServerRequest.HttpServerRequest,
  client: Option.Option<TokenInfo>,
): Machine.Caller => {
  const given = Option.getOrUndefined(client);
  const access = given?.access ?? "full";
  const forwarded = Machines.forwardedOf(request.headers[Machine.CALLER_HEADER]);
  if (forwarded !== undefined) {
    return { ...forwarded, access: Machine.narrower(access, forwarded.access) };
  }
  return given === undefined ? { access } : { access, id: given.id, label: given.label };
};

const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(
    { error, tag: "Refused" },
    { status, headers: { "cache-control": "no-store", ...headers } },
  );

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const hasWebBody = (source: unknown): boolean =>
  Predicate.hasProperty(source, "body") &&
  source.body !== null &&
  Predicate.hasProperty(source, "url");

/** Whether a request's body, if it has one, is JSON. */
const jsonBody = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const type = request.headers["content-type"];
  if (type !== undefined && type.trim() !== "") {
    return /^application\/json\s*(;|$)/i.test(type.trim());
  }
  if (request.headers["transfer-encoding"] !== undefined) {
    return false;
  }
  const length = request.headers["content-length"];
  if (length !== undefined) {
    return /^\s*0\s*$/.test(length);
  }
  return !hasWebBody(request.source);
};

/** What a route lets through that others refuse. */
export interface Allowances {
  /** A body of any type: the bytes `POST /attachments` keeps. */
  readonly rawBody?: boolean | undefined;
  /** The request carries a client's token (`Nest.tokens`), looked up before. */
  readonly client?: boolean | undefined;
  /** The least a caller must be allowed. Default: `read` for a `GET`, else `use`. */
  readonly access?: Machine.Access | undefined;
  /** The machine it is for, which it may name in place of this Nest. */
  readonly machine?: string | undefined;
}

/**
 * Why a request is refused, as its response, or `undefined` to let it through. `Host` and
 * `Origin` first (a browser's request goes no further), then the token, then the body's type.
 * `routes` checks all of it; an app's own routes may take `Host` and `Origin` only (`boundary`),
 * as a webhook checks its own signature.
 */
export const refusal = (
  request: HttpServerRequest.HttpServerRequest,
  options: Options,
  checks: "all" | "boundary" = "all",
  allowances: Allowances = {},
): HttpServerResponse.HttpServerResponse | undefined => {
  if (!hostAllowed(hostOf(request), options.allowedHosts)) {
    return refuse(403, "This host is not allowed: give it in allowedHosts (--allowed-host).");
  }
  const origin = request.headers["origin"];
  if (origin !== undefined && !(options.allowedOrigins ?? []).includes(origin)) {
    return refuse(403, "Requests from this origin are refused: give it in allowedOrigins.");
  }
  if (checks === "boundary") {
    return undefined;
  }
  if (allowances.client !== true) {
    if (
      options.token === undefined ||
      (options.token !== false && String(Redacted.value(options.token)) === "")
    ) {
      return refuse(
        401,
        "Nest's HTTP routes need a token: give one (http: { token }), or token: false when your own server authenticates every request.",
        { "www-authenticate": 'Bearer realm="nest"' },
      );
    }
    if (options.token !== false && !carriesToken(request, options.token)) {
      return refuse(401, "A bearer token is needed.", {
        "www-authenticate": 'Bearer realm="nest"',
      });
    }
  }
  if (allowances.rawBody !== true && BODY_METHODS.has(request.method) && !jsonBody(request)) {
    return refuse(415, "The body must be application/json.");
  }
  return undefined;
};

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

interface Checked {
  /** The answer to a request that is not let through. */
  readonly refused?: HttpServerResponse.HttpServerResponse;
  readonly caller: Machine.Caller;
  /** The client's token; none for the host's own. */
  readonly token: Option.Option<TokenInfo>;
}

const refusedWith = (refused: HttpServerResponse.HttpServerResponse): Checked => ({
  refused,
  caller: { access: "read" },
  token: Option.none(),
});

/**
 * `refusal` of a request, once its token has been looked for among those of `Nest.tokens`, and
 * who makes it where it is let through.
 */
const checked = (
  request: HttpServerRequest.HttpServerRequest,
  options: Options,
  allowances: Allowances = {},
): Effect.Effect<Checked> =>
  Effect.gen(function* () {
    const meant = request.headers[HEADER];
    const nest = yield* Effect.serviceOption(Nest);
    if (meant !== undefined && Option.isSome(nest)) {
      const { id } = yield* nest.value.environment;
      if (id !== meant && allowances.machine !== meant) {
        return refusedWith(refuse(421, `This is another Nest: ${id}, not ${meant}.`));
      }
    }
    const client = yield* clientOf(request, options);
    const refused = refusal(request, options, "all", {
      ...allowances,
      client: Option.isSome(client),
    });
    if (refused !== undefined) {
      return refusedWith(refused);
    }
    const caller = callerFrom(request, client);
    const wanted = allowances.access ?? (READS.has(request.method) ? "read" : "use");
    if (!Machine.allows(caller.access, wanted)) {
      return refusedWith(
        refuse(
          403,
          `This token may ${caller.access === "read" ? "only read" : "not manage this Nest"}.`,
        ),
      );
    }
    return { caller, token: client };
  }).pipe(Effect.catch((error) => Effect.succeed(refusedWith(errorResponse(error)))));

/** The methods and headers a browser may send to an allowed origin's routes. */
const CORS_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_HEADERS =
  "Authorization, Content-Type, Last-Event-ID, X-Attachment-Name, Idempotency-Key, Nest-Environment";

/** The CORS headers of a response to an allowed origin. */
const corsHeaders = (origin: string): Record<string, string> => ({
  "access-control-allow-origin": origin,
  vary: "Origin",
});

/** The answer to an allowed origin's preflight. */
const preflight = (origin: string) =>
  HttpServerResponse.empty({
    status: 204,
    headers: {
      ...corsHeaders(origin),
      "access-control-allow-methods": CORS_METHODS,
      "access-control-allow-headers": CORS_HEADERS,
      "access-control-max-age": "86400",
    },
  });

/**
 * Route middleware that refuses what `refusal` refuses: `checks: "all"` for Nest's routes and
 * `/mcp`, `"boundary"` (`Host` and `Origin` only) for an app's routes that authenticate
 * themselves. Provide it to the routes: `Layer.provide(myRoutes, Http.guard(options))`.
 *
 * A request from an allowed origin is answered with CORS headers, and its preflight (`OPTIONS`)
 * with `204` once `Host` and `Origin` are checked: a browser sends no token with one.
 */
export const guard = (
  options: Options,
  checks: "all" | "boundary" = "all",
  allowances: Allowances = {},
) =>
  HttpRouter.middleware((handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const outside = refusal(request, options, "boundary");
      if (outside !== undefined) {
        return outside;
      }
      // Past the boundary, an `Origin` is an allowed one.
      const origin = request.headers["origin"];
      if (origin !== undefined && request.method === "OPTIONS") {
        return preflight(origin);
      }
      const found =
        checks === "boundary" ? undefined : yield* checked(request, options, allowances);
      const response =
        found?.refused ??
        (yield* found === undefined
          ? handler
          : Effect.provideService(handler, CurrentCaller, found.caller));
      return origin === undefined
        ? response
        : HttpServerResponse.setHeaders(response, corsHeaders(origin));
    }),
  ).layer;

/** The largest body Nest's own routes read, as t3code's API routes (`API_MAX_BODY_BYTES`). */
export const MAX_BODY = ByteSize.mebibytes(1);

const STATUS: Readonly<Record<string, number>> = {
  // Every model failed: out of quota, signed out or down.
  ModelsExhausted: 503,
  // The agent did not answer with a valid result.
  NoResult: 502,
  // Someone stopped the run, or a later dispatch with its supersede key replaced it.
  RunCancelled: 409,
  // It and what it led to used what they may.
  BudgetSpent: 402,
  // Its worker stopped while it ran, and its agent does not resume.
  RunInterrupted: 503,
  UnknownAgent: 404,
  SignalError: 400,
  UnknownRequest: 404,
  UnknownRun: 404,
  InvalidDispatch: 400,
  InvalidOptions: 400,
  InvalidBody: 400,
  ThreadKeyTaken: 409,
  UnknownHarness: 404,
  SchemaError: 400,
  RequestParseError: 400,
  // An answer its request does not take: a decision to a question, or answers to an approval.
  InvalidAnswer: 400,
  // The thread's harness cannot do what was asked (compact its context, fork its session).
  UnsupportedCapability: 501,
};

/**
 * The errors whose message a client may read. Each builds it from its own fields, never from its
 * cause, which may hold an agent's stderr, a path or a command's output. Any other error is
 * answered as "Internal error".
 */
const SAFE = new Set([
  ...Object.keys(STATUS),
  "HarnessError",
  "HttpServerError",
  "ThreadError",
  "WorkspaceError",
  "StoreError",
  "ScheduleError",
  "FollowError",
  "AuthError",
  "ProviderError",
  "MachineError",
  "CheckpointError",
  "AttachmentError",
]);

const CHECKPOINT_STATUS: Readonly<Record<Checkpoints.CheckpointError["reason"], number>> = {
  missing_checkpoint: 404,
  unsafe_restore: 409,
  not_a_repo: 400,
  git_failed: 500,
};

const PROVIDER_STATUS: Readonly<Record<Providers.ProviderError["reason"], number>> = {
  not_found: 404,
  unknown_kind: 400,
  taken: 409,
  bad_name: 400,
  invalid: 400,
  no_secrets: 501,
  install_failed: 502,
  secret_failed: 502,
};

const ATTACHMENT_STATUS: Readonly<Record<Attachments.AttachmentProblem, number>> = {
  not_found: 404,
  too_large: 413,
  invalid_id: 400,
  invalid_data: 400,
  io_failed: 500,
};

const WORKSPACE_STATUS: Readonly<Partial<Record<Workspace.WorkspaceError["reason"], number>>> = {
  not_found: 404,
  in_use: 409,
  uncommitted: 409,
  not_git: 400,
  invalid_ref: 400,
  invalid_repository: 400,
};

/**
 * What a client reads of a checkpoint's, an attachment's or a workspace's error: words of its
 * reason alone. Their own messages name the directory, the attachment store's or the
 * workspace's path on the server, which a request over HTTP is not told.
 */
const CHECKPOINT_MESSAGE: Readonly<Record<Checkpoints.CheckpointError["reason"], string>> = {
  missing_checkpoint: "There is no such checkpoint.",
  unsafe_restore:
    "Restoring the checkpoint would overwrite or delete files no checkpoint holds (ignored ones, or a nested repository): restore it with force to lose them. A path the checkpoint excluded is never deleted, forced or not.",
  not_a_repo: "The workspace is not in a git working tree, so it has no checkpoints.",
  git_failed: "Git failed on a checkpoint.",
};

const ATTACHMENT_MESSAGE: Readonly<Record<Attachments.AttachmentProblem, string>> = {
  not_found: "There is no such attachment.",
  too_large: "The attachment is larger than the store takes.",
  invalid_id: "That is not an attachment's id (att_...).",
  invalid_data:
    "The attachment's data is not valid: give its bytes as text in `bytes`, or in base64 in `data` (one of them), and its media type as type/subtype.",
  io_failed: "The attachment could not be read or kept.",
};

const WORKSPACE_MESSAGE: Readonly<Record<Workspace.WorkspaceError["reason"], string>> = {
  not_found: "There is no such workspace.",
  not_git: "The directory is not in a git repository, so it cannot have worktrees.",
  command_failed: "A command the workspace needs failed.",
  uncommitted:
    "Its worktree has uncommitted changes, so it was kept (remove it with force to lose them).",
  in_use: "A run that has not ended works in it.",
  invalid_ref: "That is not a ref the worktree can be put at.",
  invalid_repository:
    "A repository URL must not carry a credential; give it with `auth`, or let git's credential helper or the environment give it.",
  auth: "The credential for its repository could not be had.",
  io: "A directory could not be read or made.",
};

const isProviderError = Schema.is(Providers.ProviderError);
const isThreadError = Schema.is(ThreadError);
const isCheckpointError = Schema.is(Checkpoints.CheckpointError);
const isAttachmentError = Schema.is(Attachments.AttachmentError);
const isWorkspaceError = Schema.is(Workspace.WorkspaceError);
const isScheduleError = Schema.is(ScheduleError);
const isFollowError = Schema.is(FollowError);
const isFollowState = Schema.is(Store.FollowState);
const isAuthError = Schema.is(Auth.AuthError);
const isHarnessError = Schema.is(Harness.HarnessError);

/** What an error of a `reason` says it is, in a word a client can act on. */
const reasonOf = (error: unknown): { readonly reason?: string } =>
  Predicate.hasProperty(error, "reason") && typeof error.reason === "string"
    ? { reason: error.reason }
    : {};

/** The status and JSON body Nest answers an error with: `{ error, tag, reason? }`. */
export const errorResponse = (error: unknown): HttpServerResponse.HttpServerResponse => {
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  const safe = SAFE.has(tag) && error instanceof Error;
  let status = STATUS[tag] ?? 500;
  if (HttpServerError.isHttpServerError(error)) {
    // A body that cannot be read or parsed is the client's mistake.
    const reason = error.reason;
    status =
      reason._tag !== "RequestParseError" ? 500 : reason.reason === "BodyTooLarge" ? 413 : 400;
  }
  if (isThreadError(error)) {
    status = error.reason === "not_found" ? 404 : 409;
  }
  if (isScheduleError(error) || isFollowError(error)) {
    status = error.reason === "not_found" ? 404 : 400;
  }
  if (isAuthError(error)) {
    const { reason } = error;
    status =
      reason === "failed" ? 502 : reason === "in_progress" || reason === "not_waiting" ? 409 : 400;
  }
  if (isHarnessError(error)) {
    const kind = error.kind;
    status = kind === "cancelled" ? 503 : kind === "timeout" || kind === "idle" ? 504 : 502;
  }
  if (isCheckpointError(error)) {
    status = CHECKPOINT_STATUS[error.reason];
  }
  if (isAttachmentError(error)) {
    status = ATTACHMENT_STATUS[error.reason];
  }
  if (isWorkspaceError(error)) {
    status = WORKSPACE_STATUS[error.reason] ?? 500;
  }
  if (Machines.isMachineError(error)) {
    status = Machines.STATUS[error.reason];
  }
  if (isProviderError(error)) {
    status = PROVIDER_STATUS[error.reason];
  }
  const message = isCheckpointError(error)
    ? CHECKPOINT_MESSAGE[error.reason]
    : isAttachmentError(error)
      ? ATTACHMENT_MESSAGE[error.reason]
      : isWorkspaceError(error)
        ? WORKSPACE_MESSAGE[error.reason]
        : safe
          ? error.message
          : "Internal error";
  return HttpServerResponse.jsonUnsafe(
    safe ? { error: message, tag, ...reasonOf(error) } : { error: message },
    { status },
  );
};

/**
 * Answers a handler's failure with `errorResponse`, and a defect with a 500. A failure the server
 * is to blame for (5xx) is logged here with its causes, which the response leaves out.
 */
export const respond = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  handler.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const failure = Cause.findErrorOption(cause);
      if (Option.isNone(failure)) {
        return Effect.logError("Nest: a handler failed", cause).pipe(
          Effect.as(errorResponse(new Error("Internal error"))),
        );
      }
      const response = errorResponse(failure.value);
      return response.status < 500
        ? Effect.succeed(response)
        : Effect.logWarning(`Nest: a request failed: ${withCauses(failure.value)}`).pipe(
            Effect.as(response),
          );
    }),
  );

const resultBody = (run: Run, result: RunResult) => ({
  run: run.id,
  thread: run.thread,
  ...result,
});

/** Waits for the run, and answers with its result. */
export const awaitRun = (run: Run) =>
  run.await.pipe(Effect.map((result) => HttpServerResponse.jsonUnsafe(resultBody(run, result))));

/** Answers at once with whose run it is: `202 { run, thread, agent, project }`. */
export const accepted = (run: Run) =>
  HttpServerResponse.jsonUnsafe(
    { run: run.id, thread: run.thread, agent: run.agent, project: run.project },
    { status: 202 },
  );

/** The run's state: `202 { run, thread, state }` until it ends, then its result or its error. */
export const runState = (run: Run) =>
  Effect.gen(function* () {
    const settled = yield* run.poll;
    if (Option.isNone(settled)) {
      const status = yield* run.status;
      return HttpServerResponse.jsonUnsafe(
        { run: run.id, thread: run.thread, state: status.state },
        { status: 202 },
      );
    }
    const exit = settled.value;
    return Exit.isSuccess(exit)
      ? HttpServerResponse.jsonUnsafe(resultBody(run, exit.value))
      : yield* Effect.failCause(exit.cause);
  });

/** Whoever has a client's token is who asked, unless the body says. */
const byCaller = (body: unknown): Effect.Effect<unknown> =>
  Effect.map(CurrentCaller, ({ id, label }) =>
    id === undefined ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    Predicate.hasProperty(body, "actor")
      ? body
      : {
          ...body,
          actor: {
            kind: "user",
            id,
            ...(label === undefined ? {} : { label }),
          } satisfies Events.Actor,
        },
  );

const bodyOf = <A, RD>(schema: Schema.ConstraintDecoder<A, RD>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* Schema.decodeUnknownEffect(schema)(yield* byCaller(yield* request.json));
  }).pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY));

/** A body that may be left out, or empty: `{}` then. */
const optionalBodyOf = <S extends Schema.Top>(schema: S) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const text = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
      text.trim() === "" ? "{}" : text,
    );
    return yield* Schema.decodeUnknownEffect(schema)(yield* byCaller(body));
  });

const param = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? "");

/** The refusal of a request that asks for more than the agent's own access. */
const accessRaised = (agent: string, raised: string) =>
  new InvalidDispatch({
    reason: "access_raised",
    agent,
    issues: `${raised} A request over HTTP may lower an agent's access, not raise it, unless the server allows it (raiseAccess).`,
  });

/**
 * Refuses a request that asks for more than the agent's own access, unless the server allows it
 * (`raiseAccess`): `POST /dispatch`'s rule. It may not send the run elsewhere either: another
 * directory, a worktree of another repository, a `cwd` outside its workspace, MCP servers or
 * toolkits of its own. A schedule is held to it as it is in all, by `Schedules`.
 */
const checkRaise = (
  options: Options,
  nest: Nest["Service"],
  agent: string,
  body: Agents.Reach & {
    readonly access?: Events.AccessChoice | undefined;
    readonly permissions?: Access.Permissions | undefined;
  },
) => {
  const named = nest.agents.get(agent);
  if (options.raiseAccess === true || named === undefined) {
    return Effect.void;
  }
  const raised = Agents.raisedOver(agent, named, {
    ...body,
    access: Events.runAccessOf(body.access),
  });
  return raised === undefined ? Effect.void : Effect.fail(accessRaised(agent, raised));
};

/**
 * Refuses a steer, unless the server allows raising access, to a run that has more than its
 * agent's own: its words would reach a session (or, once it has ended, a follow-up that keeps its
 * settings) that a request over HTTP could not have dispatched. A run whose agent is gone is
 * refused as well, as nothing is left to hold it to.
 */
const checkSteer = (options: Options, nest: Nest["Service"], run: Store.Run) => {
  const raised =
    options.raiseAccess === true ? undefined : Agents.steerRaised(nest.agents.get(run.agent), run);
  return raised === undefined ? Effect.void : Effect.fail(accessRaised(run.agent, raised));
};

/** An object without its `undefined` fields, as an optional field must be left out. */
const definedOf = <T extends Record<string, unknown>>(
  fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the entries left are those whose value is not undefined.
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const dispatchFromRequest = (options: Options) =>
  Effect.gen(function* () {
    const nest = yield* Nest;
    const agent = (yield* param("agent")) || Agents.DEFAULT;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* bodyOf(DispatchBody);
    const idempotencyKey = body.idempotencyKey ?? request.headers["idempotency-key"];
    yield* checkRaise(options, nest, agent, body);
    // The worker holds a `cwd` to the workspace it acquires, through any link in it, as the check
    // above can only look at its words.
    const restrictCwd = options.raiseAccess !== true && body.cwd !== undefined ? true : undefined;
    return yield* nest.dispatch(agent, {
      ...definedOf({ ...body, idempotencyKey, restrictCwd }),
      message: body.message,
    });
  });

const runFromRequest = Effect.gen(function* () {
  const nest = yield* Nest;
  const id = yield* param("id");
  const found = yield* nest.run(id);
  return Option.isNone(found) ? yield* new UnknownRun({ run: id }) : found.value;
});

/** The words a query has, separated by commas; `undefined` for none. */
const wordsOf = (query: string | undefined): ReadonlyArray<string> | undefined => {
  const words = query
    ?.split(",")
    .map((word) => word.trim())
    .filter((word) => word !== "");
  return words === undefined || words.length === 0 ? undefined : words;
};

/** How often a feed opened with a client's token looks whether it was revoked. */
const REVOKED_CHECK = Duration.seconds(2);

/** Succeeds once the token a feed was opened with is revoked: never, for the host's own. */
const revokedFor = (
  nest: Nest["Service"],
  request: HttpServerRequest.HttpServerRequest,
  options: Options,
) =>
  Effect.gen(function* () {
    if (
      options.token === false ||
      (options.token !== undefined && carriesToken(request, options.token))
    ) {
      return yield* Effect.never;
    }
    const token = bearerOf(request);
    while (true) {
      yield* Effect.sleep(REVOKED_CHECK);
      const known = yield* nest.tokens.verify(token).pipe(
        Effect.map(Option.isSome),
        // A store that cannot be read now says nothing of the token.
        Effect.orElseSucceed(() => true),
      );
      if (!known) {
        return;
      }
    }
  });

const encoder = new TextEncoder();

/** An event as a server-sent event: its `gseq` as the id, for a stored one. */
const sse = (event: Events.FeedEvent): Uint8Array =>
  encoder.encode(
    `${Events.isLive(event) ? "" : `id: ${event.gseq}\n`}event: ${event.event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  );

/** The comment `GET /events` sends to keep a quiet connection open. */
const KEEPALIVE = encoder.encode(": keepalive\n\n");

const DEFAULT_HEARTBEAT_MILLIS = 15_000;

/**
 * A feed answered as server-sent events, kept open by a comment while it is quiet, and ended once
 * the client's token it was opened with is revoked.
 */
const sseResponse = (
  feed: Stream.Stream<Uint8Array, Store.StoreError | UnknownHarness>,
  {
    nest,
    request,
    options,
  }: {
    readonly nest: Nest["Service"];
    readonly request: HttpServerRequest.HttpServerRequest;
    readonly options: Options;
  },
): HttpServerResponse.HttpServerResponse => {
  const told = Stream.catch(feed, (error) =>
    Stream.fromEffect(
      Effect.as(
        Effect.logWarning(`Nest: an event feed failed: ${withCauses(error)}`),
        encoder.encode(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`),
      ),
    ),
  );
  const heartbeat = options.sseHeartbeatMillis ?? DEFAULT_HEARTBEAT_MILLIS;
  const body =
    heartbeat > 0
      ? Stream.merge(
          told,
          Stream.tick(heartbeat).pipe(
            Stream.drop(1),
            Stream.map(() => KEEPALIVE),
          ),
          { haltStrategy: "left" },
        )
      : told;
  return HttpServerResponse.stream(Stream.interruptWhen(body, revokedFor(nest, request, options)), {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache", connection: "keep-alive" },
  });
};

/** The event types `coalesceMs` joins. */
const DELTAS = new Set(["message.delta", "reasoning.delta", "tool.output.delta"]);

/** What a delta joins another by: its run, type, item, agent and stream; none for another event. */
const deltaKey = (event: Events.FeedEvent): string | undefined => {
  if (!Events.isLive(event) || !DELTAS.has(event.event.type)) {
    return undefined;
  }
  const { type, item, agent, stream, text } = event.event;
  return typeof text === "string"
    ? JSON.stringify([event.run, type, item, agent, stream])
    : undefined;
};

/** How many stored events `GET /events` reads at a time while it catches up. */
const CATCH_UP_PAGE = 1000;

/**
 * The stored events that match, after `after` up to `head` (the store's head when the feed was
 * asked for), page by page: what the feed sends before it says it is in sync.
 */
const storedUntil = (
  nest: Nest["Service"],
  filter: Omit<Store.EventFilter, "after">,
  after: number,
  head: number,
): Stream.Stream<Events.FeedEvent, Store.StoreError> =>
  after >= head
    ? Stream.empty
    : Stream.paginate(after, (from) =>
        Effect.map(
          nest.readEvents({ ...filter, after: from, limit: CATCH_UP_PAGE }),
          (page): readonly [ReadonlyArray<Events.FeedEvent>, Option.Option<number>] => {
            const kept = page.filter((event) => event.gseq <= head);
            const next = page.at(-1)?.gseq;
            return [
              kept,
              next !== undefined && next < head && page.length === CATCH_UP_PAGE
                ? Option.some(next)
                : Option.none(),
            ];
          },
        ),
      );

/** Joins the deltas that follow one another of one item: one event, with all their text. */
const coalesce = (events: ReadonlyArray<Events.FeedEvent>): Array<Events.FeedEvent> => {
  const joined: Array<Events.FeedEvent> = [];
  let lastKey: string | undefined;
  for (const event of events) {
    const key = deltaKey(event);
    const last = joined.at(-1);
    if (key !== undefined && key === lastKey && last !== undefined && Events.isLive(last)) {
      joined[joined.length - 1] = {
        ...event,
        event: {
          ...last.event,
          text: `${String(last.event["text"])}${String(event.event["text"])}`,
        },
      };
    } else {
      joined.push(event);
    }
    lastKey = key;
  }
  return joined;
};

/** The longest file name a download's `Content-Disposition` gives, in characters. */
const MAX_FILENAME = 200;

/**
 * A file name as `Content-Disposition`'s `filename*` takes it: well formed (a lone surrogate, which
 * `encodeURIComponent` throws on, made U+FFFD) and no longer than `MAX_FILENAME`.
 */
const dispositionName = (name: string): string =>
  encodeURIComponent(Array.from(name.toWellFormed()).slice(0, MAX_FILENAME).join(""));

/** The headers of an attachment's bytes: never rendered as a page of Nest's origin. */
const attachmentHeaders = (meta: Attachments.AttachmentMeta): Record<string, string> => {
  const type = (meta.mediaType.split(";")[0] ?? "").trim().toLowerCase();
  const active =
    type === "image/svg+xml" ||
    type === "text/html" ||
    type === "application/xhtml+xml" ||
    type === "application/xml" ||
    type === "text/xml" ||
    type.endsWith("+xml");
  return {
    "x-content-type-options": "nosniff",
    "cache-control": "private, immutable",
    ...(active
      ? {
          "content-disposition":
            meta.name === undefined
              ? "attachment"
              : `attachment; filename*=UTF-8''${dispositionName(meta.name)}`,
          "content-security-policy": "sandbox",
        }
      : {}),
  };
};

/** The largest JSON body `POST /attachments` reads: the largest attachment, in base64. */
const MAX_ATTACHMENT_JSON = ByteSize.bytes(
  Math.ceil(Attachments.DEFAULT_MAX_BYTES / 3) * 4 + 64 * 1024,
);

/** What `POST /attachments` keeps: a JSON body's, or the body's bytes themselves. */
const attachmentFromRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const type = (request.headers["content-type"] ?? "").trim();
  if (/^application\/json\s*(;|$)/i.test(type)) {
    const body = yield* HttpServerRequest.schemaBodyJson(AttachmentBody).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_ATTACHMENT_JSON),
    );
    const about = definedOf({ mediaType: body.mediaType, name: body.name });
    if (body.data !== undefined && body.bytes === undefined) {
      return { ...about, bytes: body.data, encoding: "base64" } satisfies Attachments.PutInput;
    }
    if (body.bytes !== undefined && body.data === undefined) {
      return {
        ...about,
        bytes: body.bytes,
        encoding: body.encoding ?? "utf8",
      } satisfies Attachments.PutInput;
    }
    return yield* new Attachments.AttachmentError({
      reason: "invalid_data",
      detail:
        "Give the attachment's bytes as text in `bytes`, or in base64 in `data`: one of them.",
    });
  }
  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(Attachments.DEFAULT_MAX_BYTES),
    ),
  );
  const header = request.headers["x-attachment-name"];
  let name = header;
  try {
    name = header === undefined ? undefined : decodeURIComponent(header);
  } catch {
    // Not percent-encoded: the header as it is.
  }
  const mediaType = type === "" || /^application\/octet-stream\s*$/i.test(type) ? undefined : type;
  return {
    ...definedOf({ mediaType, name }),
    bytes: new Uint8Array(bytes),
  } satisfies Attachments.PutInput;
});

/** What is asked of the schedule `:id`: `204`, or what came of it. */
const scheduleFromRequest = (
  change: (
    nest: Nest["Service"],
    id: string,
  ) => Effect.Effect<unknown, ScheduleError | Store.StoreError>,
  status: "schedule" | 204,
) =>
  respond(
    Effect.gen(function* () {
      const nest = yield* Nest;
      const id = yield* param("id");
      const changed = yield* change(nest, id);
      return status === 204
        ? HttpServerResponse.empty({ status: 204 })
        : HttpServerResponse.jsonUnsafe(changed);
    }),
  );

/** A diff's options, from its query. */
const diffFromQuery = Effect.map(
  HttpServerRequest.schemaSearchParams(DiffQuery),
  (query): Workspace.DiffOptions =>
    definedOf({
      fromRef: query.fromRef,
      toRef: query.toRef,
      ignoreWhitespace: flag(query.ignoreWhitespace),
      maxPatchBytes: query.maxPatchBytes,
      includeUntracked: flag(query.includeUntracked),
      excludePaths:
        typeof query.excludePaths === "string" ? [query.excludePaths] : query.excludePaths,
    }),
);

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });
const noContent = () => HttpServerResponse.empty({ status: 204 });

/** The thread `:id`, with its runs and transcript; `ThreadError` `not_found` when there is none. */
const threadFromRequest = Effect.gen(function* () {
  const nest = yield* Nest;
  const id = yield* param("id");
  const found = yield* nest.threads.read(id);
  return Option.isNone(found)
    ? yield* new ThreadError({ thread: id, reason: "not_found" })
    : found.value;
});

const decodeStates = Schema.decodeUnknownEffect(Schema.Array(Events.RunState));
const decodeStatuses = Schema.decodeUnknownEffect(Schema.Array(Store.Steer.fields.status));

const threadRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/threads",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const query = yield* HttpServerRequest.schemaSearchParams(ThreadsQuery);
        return json(
          yield* nest.threads.list(
            definedOf({
              project: query.project,
              agent: query.agent,
              archived: flag(query.archived),
              limit: query.limit,
            }),
          ),
        );
      }),
    ),
  ),
  HttpRouter.add("GET", "/threads/:id", respond(Effect.map(threadFromRequest, (one) => json(one)))),
  HttpRouter.add(
    "PATCH",
    "/threads/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const changes = yield* bodyOf(ThreadChanges);
        const by = definedOf({ actor: changes.actor });
        if (changes.title !== undefined) {
          yield* nest.threads.rename(id, changes.title, by);
        }
        if (changes.archived !== undefined) {
          yield* (changes.archived ? nest.threads.archive : nest.threads.unarchive)(id, by);
        }
        return json((yield* threadFromRequest).thread);
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/threads/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const query = yield* HttpServerRequest.schemaSearchParams(ForceQuery);
        const { actor } = yield* optionalBodyOf(ActorBody);
        yield* nest.threads.remove(id, definedOf({ force: flag(query.force), actor }));
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/threads/:id/timeline",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const query = yield* HttpServerRequest.schemaSearchParams(TimelineQuery);
        return json(
          yield* nest.threads.timeline(
            id,
            definedOf({
              limit: query.limit,
              beforeRun: query.beforeRun,
              includeSubagentItems: flag(query.includeSubagentItems),
            }),
          ),
        );
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/threads/:id/fork",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const body = yield* optionalBodyOf(ForkBody);
        return json(yield* nest.threads.fork(id, definedOf(body)), 201);
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/threads/:id/compact",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const body = yield* optionalBodyOf(CompactBody);
        return json(yield* nest.threads.compact(id, definedOf(body)));
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/threads/:id/rollback",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const body = yield* optionalBodyOf(RollbackBody);
        return json(yield* nest.threads.rollback(id, definedOf(body)));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/threads/:id/events",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        return json(yield* nest.export({ thread: yield* param("id") }));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/threads/:id/diff",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        return json(yield* nest.threads.diff(id, yield* diffFromQuery));
      }),
    ),
  ),
);

const runRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/runs",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const query = yield* HttpServerRequest.schemaSearchParams(RunsQuery);
        const states =
          query.states === undefined
            ? undefined
            : yield* decodeStates(
                query.states
                  .split(",")
                  .map((state) => state.trim())
                  .filter((state) => state !== ""),
              );
        return json(
          yield* nest.runs.list(
            definedOf({
              project: query.project,
              agent: query.agent,
              thread: query.thread,
              parentRun: query.parentRun,
              rootRun: query.rootRun,
              idempotencyKey: query.idempotencyKey,
              states,
              since: query.since,
              limit: query.limit,
            }),
          ),
        );
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/runs/:id/record",
    respond(Effect.flatMap(runFromRequest, (run) => Effect.map(run.status, (one) => json(one)))),
  ),
  HttpRouter.add(
    "GET",
    "/runs/:id/events",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const query = yield* HttpServerRequest.schemaSearchParams(RunEventsQuery);
        if (Option.isNone(yield* nest.runs.read(id))) {
          return yield* new UnknownRun({ run: id });
        }
        return json(yield* nest.runs.events(id, definedOf(query)));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/runs/:id/diff",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        return json(yield* nest.runs.diff(id, yield* diffFromQuery));
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/runs/:id/interrupt",
    respond(
      Effect.gen(function* () {
        const run = yield* runFromRequest;
        const body = yield* optionalBodyOf(InterruptBody);
        return json({ interrupted: yield* run.interrupt(definedOf(body)) });
      }),
    ),
  ),
);

const workspaceRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/workspaces",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const query = yield* HttpServerRequest.schemaSearchParams(WorkspacesQuery);
        return json(yield* nest.workspaces.list(definedOf(query)));
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/workspaces/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const query = yield* HttpServerRequest.schemaSearchParams(ForceQuery);
        yield* nest.workspaces.remove(id, definedOf({ force: flag(query.force) }));
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/workspaces/:id/diff",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        return json(yield* nest.workspaces.diff(id, yield* diffFromQuery));
      }),
    ),
  ),
);

const modelRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/default-model",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const saved = yield* nest.defaultModel.get;
        return Option.isNone(saved)
          ? json({ error: "No default model is saved.", tag: "NoDefaultModel" }, 404)
          : json(saved.value);
      }),
    ),
  ),
  HttpRouter.add(
    "PUT",
    "/default-model",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const body = yield* bodyOf(DefaultModelBody);
        return json(yield* nest.defaultModel.set(body.model, body.options));
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/default-model",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        yield* nest.defaultModel.clear;
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/harnesses",
    respond(
      Effect.flatMap(Nest, (nest) => Effect.map(nest.harnesses.names, (names) => json(names))),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/models",
    respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.models.list, json))),
  ),
  HttpRouter.add(
    "GET",
    "/models/:name",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const name = yield* param("name");
        const saved = yield* nest.models.get(name);
        return Option.isNone(saved)
          ? json({ error: "No list of models is saved by that name.", tag: "NoModels" }, 404)
          : json(saved.value);
      }),
    ),
  ),
  HttpRouter.add(
    "PUT",
    "/models/:name",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const name = yield* param("name");
        const { models } = yield* bodyOf(ModelsBody);
        return json(yield* nest.models.set(name, models));
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/models/:name",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        yield* nest.models.remove(yield* param("name"));
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/favorite-models",
    respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.models.favorites, json))),
  ),
  HttpRouter.add(
    "PUT",
    "/favorite-models",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { models } = yield* bodyOf(FavoriteModelsBody);
        return json(yield* nest.models.setFavorites(models));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/cooldowns",
    respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.cooldowns.list, json))),
  ),
  HttpRouter.add(
    "DELETE",
    "/cooldowns",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { ref } = yield* HttpServerRequest.schemaSearchParams(CooldownsQuery);
        return json({ cleared: yield* nest.cooldowns.clear(ref) });
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/limits",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { refresh } = yield* HttpServerRequest.schemaSearchParams(CatalogQuery);
        return json(yield* nest.usage.limits(definedOf({ refresh: flag(refresh) })));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/usage",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const query = yield* HttpServerRequest.schemaSearchParams(UsageQuery);
        return json(yield* nest.usage.totals(definedOf(query)));
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/prices",
    respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.usage.prices, json))),
  ),
  HttpRouter.add(
    "PUT",
    "/prices",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { model, price } = yield* bodyOf(PriceBody);
        yield* nest.usage.setPrice(model, price);
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/prices",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { model } = yield* HttpServerRequest.schemaSearchParams(PriceQuery);
        yield* nest.usage.clearPrice(model);
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/plan-usage/:harness",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        return json(yield* nest.planUsage(yield* param("harness")));
      }),
    ),
  ),
);

/** A body that is not what its route takes, where to say more could quote a secret. */
class InvalidBody extends Schema.TaggedError<InvalidBody>()("InvalidBody", {}) {
  override get message(): string {
    return "The body is not what this route takes.";
  }
}

/** The body of a request that may have a secret in it: what is wrong with one quotes none of it. */
const secretBodyOf = <A, RD>(schema: Schema.ConstraintDecoder<A, RD>) =>
  Effect.mapError(bodyOf(schema), (error) =>
    Predicate.isTagged(error, "SchemaError") ? new InvalidBody() : error,
  );

/** Setting the providers up, and signing them in: there with `manage` alone. */
const manageRoutes = (options: Options) => {
  const auth = <E>(
    act: (
      nest: Nest["Service"],
      harness: string,
    ) => Effect.Effect<Auth.State, E, HttpServerRequest.HttpServerRequest>,
  ) =>
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        return json(yield* act(nest, yield* param("harness")));
      }),
    );
  return Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/provider-kinds",
      respond(Effect.map(Nest, (nest) => json(nest.providers.kinds))),
    ),
    HttpRouter.add(
      "GET",
      "/providers",
      respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.providers.list, json))),
    ),
    HttpRouter.add(
      "POST",
      "/providers",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const { id, ...settings } = yield* secretBodyOf(ProviderBody);
          return json(yield* nest.providers.add(id, settings), 201);
        }),
      ),
    ),
    HttpRouter.add(
      "PATCH",
      "/providers/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          return json(yield* nest.providers.update(id, yield* secretBodyOf(ProviderChanges)));
        }),
      ),
    ),
    HttpRouter.add(
      "DELETE",
      "/providers/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          yield* nest.providers.remove(yield* param("id"));
          return noContent();
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/providers/:id/check",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const entry = yield* nest.providers.check(yield* param("id"));
          return json({ entry: Option.getOrNull(entry) });
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/providers/:id/install",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          return json(yield* nest.providers.install(yield* param("id")));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/provider-registry",
      respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.providers.registry, json))),
    ),
    HttpRouter.add(
      "POST",
      "/provider-registry/:agent",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          return json(yield* nest.providers.addFromRegistry(yield* param("agent")), 201);
        }),
      ),
    ),
    HttpRouter.add(
      "PUT",
      "/provider-order",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const { providers } = yield* bodyOf(ProviderOrderBody);
          yield* nest.providers.reorder(providers);
          return noContent();
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/providers-page",
      respond(Effect.flatMap(Nest, (nest) => Effect.map(nest.providers.page, json))),
    ),
    HttpRouter.add(
      "POST",
      "/providers-page",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          return json(yield* nest.providers.save(yield* secretBodyOf(ProvidersPage.Change)));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/auth/:harness",
      auth((nest, harness) => nest.auth.state(harness)),
    ),
    HttpRouter.add(
      "GET",
      "/auth/:harness/watch",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const harness = yield* param("harness");
          // One it does not have is refused before the feed begins.
          yield* nest.auth.state(harness);
          return sseResponse(
            Stream.map(nest.auth.watch(harness), (state) =>
              encoder.encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`),
            ),
            { nest, request, options },
          );
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/auth/:harness/sign-in",
      auth((nest, harness) =>
        Effect.flatMap(optionalBodyOf(Auth.SignInOptions), (body) =>
          nest.auth.signIn(harness, body),
        ),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/auth/:harness/respond",
      auth((nest, harness) =>
        Effect.flatMap(secretBodyOf(Auth.Answer), (answer) => nest.auth.respond(harness, answer)),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/auth/:harness/cancel",
      auth((nest, harness) =>
        Effect.flatMap(optionalBodyOf(FlowBody), (body) => nest.auth.cancel(harness, body)),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/auth/:harness/sign-out",
      auth((nest, harness) => nest.auth.signOut(harness)),
    ),
  );
};

/** What is asked of an attachment Nest does not have. */
const noAttachment = (id: string) =>
  new Attachments.AttachmentError({
    reason: "not_found",
    detail: `There is no attachment ${id}.`,
    id,
  });

const attachmentRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/attachments",
    respond(
      Effect.flatMap(Nest, (nest) => Effect.map(nest.attachments.list(), (all) => json(all))),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/attachments/:id/meta",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const found = yield* nest.attachments.meta(id);
        return Option.isNone(found) ? yield* noAttachment(id) : json(found.value);
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/attachments/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        const found = yield* nest.attachments.get(id);
        if (Option.isNone(found)) {
          return yield* noAttachment(id);
        }
        const { meta, bytes } = found.value;
        return HttpServerResponse.uint8Array(bytes, {
          contentType: meta.mediaType,
          headers: attachmentHeaders(meta),
        });
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/attachments/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const id = yield* param("id");
        if (yield* nest.attachments.remove(id)) {
          return noContent();
        }
        return yield* noAttachment(id);
      }),
    ),
  ),
);

const machineManageRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/machine-kinds",
    respond(Effect.map(Nest, (nest) => json(nest.machines.kinds))),
  ),
  HttpRouter.add(
    "POST",
    "/machines",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const { name, ...input } = yield* bodyOf(Machine.MachineBody);
        return HttpServerResponse.jsonUnsafe(yield* nest.machines.add(name, input), {
          status: 201,
        });
      }),
    ),
  ),
  HttpRouter.add(
    "DELETE",
    "/machines/:id",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        yield* nest.machines.remove(yield* param("id"));
        return noContent();
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/machines/:id/update",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const body = yield* optionalBodyOf(MachineUpdateBody);
        yield* nest.machines.update(yield* param("id"), body);
        return noContent();
      }),
    ),
  ),
);

/** The machine a caller may ask for by its name or id; one it may not is as one there is not. */
const machineFor = (machine: string, token: Option.Option<TokenInfo>) =>
  Effect.gen(function* () {
    const nest = yield* Nest;
    const found = yield* nest.machines.read(machine);
    if (
      Option.isNone(found) ||
      (Option.isSome(token) && !Tokens.reaches(token.value, found.value.id))
    ) {
      return yield* new Machines.MachineError({
        reason: "not_found",
        machine,
        detail: `There is no machine ${machine}, or this token does not reach it.`,
      });
    }
    return found.value;
  });

/** A machine as a caller reads it: how it is reached is for those who may set that. */
const machineAs = (options: Options, caller: Machine.Caller) => (machine: Machine.Machine) => {
  const { settings, ...rest } = machine;
  return options.manage === true && caller.access === "full" ? { ...rest, settings } : rest;
};

const PASSED_BODY = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Passes a request on to the machine its path names, and the answer back as it comes. */
const passOn = (options: Options) =>
  Effect.gen(function* () {
    const nest = yield* Nest;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://nest.internal");
    const found = Machines.targetOf(`${url.pathname}${url.search}`);
    if (found === undefined) {
      return yield* new Machines.MachineError({
        reason: "not_found",
        machine: "",
        detail: "That is no machine's address.",
      });
    }
    const { target } = found;
    if (
      request.headers[Machine.CALLER_HEADER] !== undefined ||
      (target.of === "nest" && Machines.targetOf(`/${target.path}`) !== undefined)
    ) {
      return refuse(403, "A request another Nest passed on is not passed on again.");
    }
    // Which Nest answers is told to anyone, as it is of this one: a client looks before it sends
    // its token, and while it waits for a slow answer.
    const isBare =
      options.token !== false &&
      request.method === "GET" &&
      request.headers["authorization"] === undefined &&
      target.of === "nest" &&
      /^\/*environment$/.test(target.path);
    let caller: Machine.Caller | undefined;
    if (isBare) {
      yield* machineFor(found.machine, Option.none());
    } else {
      const who = yield* checked(request, options, { rawBody: true, machine: found.machine });
      if (who.refused !== undefined) {
        return who.refused;
      }
      yield* machineFor(found.machine, who.token);
      caller = who.caller;
    }
    const { response, gone } = yield* nest.machines.send(
      found.machine,
      target,
      HttpClientRequest.makeWith(
        request.method,
        url.href,
        UrlParams.empty,
        Option.none(),
        request.headers,
        PASSED_BODY.has(request.method)
          ? HttpBody.stream(
              request.stream,
              request.headers["content-type"] ?? "application/octet-stream",
              lengthOf(request.headers["content-length"]),
            )
          : HttpBody.empty,
      ),
      caller,
    );
    // It ends with the token it came with, as a feed of this Nest's does.
    const body = response.stream.pipe(
      Stream.interruptWhen(Effect.raceFirst(gone, revokedFor(nest, request, options))),
    );
    const headers = Machines.passedOn(response.headers);
    return NO_BODY.has(response.status) || request.method === "HEAD"
      ? HttpServerResponse.empty({ status: response.status, headers })
      : HttpServerResponse.stream(body, {
          status: response.status,
          headers,
          contentType: response.headers["content-type"],
        });
  });

const NO_BODY = new Set([204, 205, 304]);
const lengthOf = (header: string | undefined): number | undefined =>
  header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined;

/** The machines a caller reaches through this Nest, and the way to each. Part of `routes`. */
export const machineRoutes = (options: Options = {}) => {
  const listed = <A, E, R>(
    answer: (token: Option.Option<TokenInfo>, caller: Machine.Caller) => Effect.Effect<A, E, R>,
  ) =>
    respond(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = yield* clientOf(request, options);
        return json(yield* answer(token, yield* CurrentCaller));
      }),
    );
  const told = Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/machines",
      listed((token, caller) =>
        Effect.gen(function* () {
          const nest = yield* Nest;
          const all = yield* nest.machines.list;
          return all
            .filter(({ id }) => Option.isNone(token) || Tokens.reaches(token.value, id))
            .map(machineAs(options, caller));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/machines/:id",
      listed((token, caller) =>
        Effect.gen(function* () {
          const found = yield* machineFor(yield* param("id"), token);
          return machineAs(options, caller)(found);
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/machines/:id/status",
      listed((token) =>
        Effect.gen(function* () {
          const nest = yield* Nest;
          const { id } = yield* machineFor(yield* param("id"), token);
          return yield* nest.machines.status(id);
        }),
      ),
    ),
  ).pipe(Layer.provide(guard(options)));
  // Who asks is looked at in `passOn`: a machine's own routes have other rules for a body.
  const passed = Layer.mergeAll(
    HttpRouter.add("*", "/machines/:id/nest/*", respond(passOn(options))),
    HttpRouter.add("*", "/machines/:id/app/*", respond(passOn(options))),
  ).pipe(Layer.provide(guard(options, "boundary")));
  return Layer.mergeAll(told, passed);
};

/**
 * Nest's own routes, for any agent, behind `guard(options)`: the token, the allowed hosts and
 * origins, JSON bodies.
 *
 * - `GET /environment`: which Nest this is, `{ id, protocol }` without a token, and with one its
 *   `project`, `agents`, `role` and `head` too (`EnvironmentDetails`).
 * - `POST /agents/:agent/dispatch` `{ message, thread?, key?, project?, attachments?, data?,
 *   title?, idempotencyKey?, supersede? }` waits for the answer: `{ run, thread, output, text,
 *   model }`.
 *   The body may also name the model (`model` with `options`, or `models`), `instructions` and
 *   `access`.
 * - `POST /agents/:agent/runs`, the same body, answers at once: `202 { run, thread, agent, project }`.
 * - `POST /dispatch` and `POST /runs`: the same, for Nest's own agent (`default`).
 * - `GET /catalog?refresh`: the harnesses, their models and the access they hold.
 * - `GET /schedules?project&thread&name&enabled`, `POST /schedules` `{ message, at? | every? | cron?,
 *   agent?, ... }` (`ScheduleBody`), `GET`, `PATCH` (`ScheduleChanges`) and `DELETE
 *   /schedules/:id`, `GET /schedules/:id/history?limit`, and `POST /schedules/:id/pause`,
 *   `/resume` and `/trigger` (`/disable` and `/enable` are the first two, by their first names).
 * - `POST /signals` `{ name, payload?, project?, id? }`: something that happened outside Nest.
 *   `GET /follows?project&thread&states`, `POST /follows` `{ runs?, threads?, signals?, mode?,
 *   thread, message?, timeout? }`, `GET` and `DELETE /follows/:id`, which cancels it.
 * - `GET /runs/:id`: `202 { run, thread, state }` until the run ends, then its result or error.
 *   `GET /runs/:id/record`: the run as the store has it, whatever its state.
 * - `POST /runs/:id/steer` `{ message, attachments?, idempotencyKey?, queue?, actor? }`: `{ outcome, steer }`,
 *   and `run` for `queued`; refused (`400`), unless `raiseAccess`, for a run dispatched with more
 *   than its agent's own. `GET /steers?project&thread&run&statuses`, `GET /runs/:id/steers` and `GET
 *   /steers/:id`: the steers as stored.
 * - `POST /runs/:id/cancel` `{ reason?, actor? }`: `204` once it is cancelled.
 * - `POST /runs/:id/interrupt` `{ actor?, reason? }`: ends the turn in progress where it is,
 *   `{ interrupted }`.
 * - `GET /runs?project&agent&thread&parentRun&rootRun&idempotencyKey&states&since&limit`, `GET
 *   /runs/:id/events?after&limit` (its stored events), `GET /runs/:id/diff` (`DiffQuery`).
 * - `GET /threads?project&agent&archived&limit`, `GET /threads/:id` (with its runs and its
 *   transcript), `PATCH /threads/:id` `{ title?, archived? }`, `DELETE /threads/:id?force`,
 *   `GET /threads/:id/timeline?limit&beforeRun&includeSubagentItems`, `POST
 *   /threads/:id/fork` `{ fromRun?, title? }` (`201`), `/compact` `{ instructions? }` and
 *   `/rollback` `{ toRun?, checkpoint?, force? }`, and `GET /threads/:id/diff?fromRef&toRef&
 *   ignoreWhitespace&maxPatchBytes&includeUntracked&excludePaths`. `GET /threads/:id/events`: its events and
 *   its runs', oldest first.
 * - `GET /requests?project&thread&run`: the requests waiting. `POST /requests/:id` answers one,
 *   an approval with `{ outcome, reason? }`, a question with `{ answers, cancelled? }`: `204`.
 * - `GET /workspaces?project&thread`, `DELETE /workspaces/:id?force`, `GET
 *   /workspaces/:id/diff` (`DiffQuery`).
 * - `GET`, `PUT` `{ model, options? }` and `DELETE /default-model`; `GET /harnesses` (their
 *   names); `GET /plan-usage/:harness`.
 * - `GET /models`, and `GET`, `PUT` `{ models }` and `DELETE /models/:name`: the saved lists of
 *   models; `GET` and `PUT` `{ models }` `/favorite-models`.
 * - `GET /cooldowns`, `DELETE /cooldowns?ref` (a model, a harness, or all of them): `{ cleared }`.
 * - `GET /limits?refresh`: how much of its plan each harness has used. `GET /usage?by&since&until&
 *   project&agent&thread&rootRun&timeZone`: what the runs used. `GET`, `PUT` `{ model, price }` and
 *   `DELETE /prices?model`.
 * - With `manage`: `GET /provider-kinds`, `GET` and `POST` `{ id, kind, ... }` `/providers`, `PATCH`
 *   and `DELETE /providers/:id`, `POST /providers/:id/check` (`{ entry }`) and `/install`, `GET
 *   /provider-registry` and `POST /provider-registry/:agent` (`201` the provider), `PUT /provider-order`
 *   `{ providers }`; `GET /providers-page`, what a settings page of them shows, and `POST` a change
 *   it makes (`ProvidersPage.Change`), which answers with the page; `GET /auth/:harness`, `GET /auth/:harness/watch` (server-sent `state` events),
 *   and `POST /auth/:harness/sign-in` `{ method?, browser? }`, `/respond` (`Auth.Answer`),
 *   `/cancel` `{ flow? }` and `/sign-out`.
 * - `GET /machines`, the other machines the caller reaches through this one, `GET /machines/:id`
 *   and `GET /machines/:id/status`. `/machines/:id/nest/*` is the routes of the Nest there, and
 *   `/machines/:id/app/*` its server's own: each request goes on with this Nest's token for that
 *   machine. With `manage`: `GET /machine-kinds`, `POST /machines` `{ name, kind?, settings, token? }`,
 *   `DELETE /machines/:id` and `POST /machines/:id/update` `{ force? }`.
 * - `GET /changes`: as server-sent events (`change`), which of these changed.
 * - `POST /attachments`: JSON (`AttachmentBody`), or the bytes themselves with their
 *   `Content-Type` and an `X-Attachment-Name`: `201` with what is kept. `GET /attachments`, `GET
 *   /attachments/:id` (the bytes, never rendered as a page of Nest's) and `DELETE
 *   /attachments/:id`; `GET /attachments/:id/meta`, what is known of it.
 * - `GET /events?after&project&thread&run&types&live&coalesceMs`: the events as server-sent events,
 *   each stored one with its `gseq` as its id, so a client that reconnects with `Last-Event-ID`
 *   misses none, a comment (`: sync <gseq>`) once it has sent what was stored when it was asked
 *   for, and a comment every so often (`sseHeartbeatMillis`) to keep it open. `after=now` starts
 *   at the store's head. `GET /events/head`: `{ gseq }`, the store's head. `GET
 *   /events/stored?after&project&thread&run&types&limit`: a page of the stored ones, as JSON.
 */
export const routes = (options: Options = {}) => {
  const dispatched = dispatchFromRequest(options);
  const own = Layer.mergeAll(
    HttpRouter.add(
      "POST",
      "/agents/:agent/dispatch",
      respond(Effect.flatMap(dispatched, awaitRun)),
    ),
    HttpRouter.add("POST", "/agents/:agent/runs", respond(Effect.map(dispatched, accepted))),
    HttpRouter.add("POST", "/dispatch", respond(Effect.flatMap(dispatched, awaitRun))),
    HttpRouter.add("POST", "/runs", respond(Effect.map(dispatched, accepted))),
    HttpRouter.add(
      "GET",
      "/catalog",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const query = yield* HttpServerRequest.schemaSearchParams(CatalogQuery);
          const refresh = query.refresh === "true" || query.refresh === "1";
          const entries = yield* nest.catalog({ refresh });
          return HttpServerResponse.jsonUnsafe(
            options.manage === true ? entries : entries.map(Catalog.withoutAccount),
          );
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/signals",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const { name, ...signal } = yield* bodyOf(SignalBody);
          return HttpServerResponse.jsonUnsafe(yield* nest.signal(name, signal), { status: 201 });
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/follows",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const { states, project, thread } =
            yield* HttpServerRequest.schemaSearchParams(FollowsQuery);
          return HttpServerResponse.jsonUnsafe(
            yield* nest.follows.list(
              definedOf({ project, thread, states: states?.split(",").filter(isFollowState) }),
            ),
          );
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/follows",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const body = yield* bodyOf(FollowBody);
          return HttpServerResponse.jsonUnsafe(
            yield* nest.follows.create(Following.fromPlain(body)),
            { status: 201 },
          );
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/follows/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          const found = yield* nest.follows.read(id);
          return Option.isSome(found)
            ? HttpServerResponse.jsonUnsafe(found.value)
            : yield* new FollowError({ reason: "not_found", follow: id });
        }),
      ),
    ),
    HttpRouter.add(
      "DELETE",
      "/follows/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const why = yield* optionalBodyOf(ReasonBody);
          return HttpServerResponse.jsonUnsafe(
            yield* nest.follows.cancel(yield* param("id"), definedOf(why)),
          );
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/schedules",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const query = yield* HttpServerRequest.schemaSearchParams(SchedulesQuery);
          return HttpServerResponse.jsonUnsafe(
            yield* nest.schedules.list({
              ...(query.project === undefined ? {} : { project: query.project }),
              ...(query.thread === undefined ? {} : { thread: query.thread }),
              ...(query.name === undefined ? {} : { name: query.name }),
              ...(query.enabled === undefined ? {} : { enabled: flag(query.enabled) === true }),
            }),
          );
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/schedules",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const body = yield* bodyOf(ScheduleBody);
          const made = yield* nest.schedules.create({
            ...Schedules.fromPlain(body),
            raiseAccess: options.raiseAccess === true && body.raiseAccess !== false,
          });
          return HttpServerResponse.jsonUnsafe(made, { status: 201 });
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/schedules/:id",
      scheduleFromRequest(
        (nest, id) =>
          Effect.flatMap(nest.schedules.read(id), (found) =>
            Option.isSome(found)
              ? Effect.succeed(found.value)
              : Effect.fail(new ScheduleError({ reason: "not_found", schedule: id })),
          ),
        "schedule",
      ),
    ),
    HttpRouter.add(
      "PATCH",
      "/schedules/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          const changes = yield* bodyOf(ScheduleChanges);
          const { raiseAccess } = yield* bodyOf(ScheduleCaller);
          return HttpServerResponse.jsonUnsafe(
            yield* nest.schedules.update(id, Schedules.fromPlain(changes), {
              raiseAccess: options.raiseAccess === true && raiseAccess !== false,
            }),
          );
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/schedules/:id/history",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          const query = yield* HttpServerRequest.schemaSearchParams(HistoryQuery);
          return HttpServerResponse.jsonUnsafe(yield* nest.schedules.history(id, query));
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/schedules/:id/pause",
      scheduleFromRequest((nest, id) => nest.schedules.pause(id), "schedule"),
    ),
    HttpRouter.add(
      "POST",
      "/schedules/:id/resume",
      scheduleFromRequest((nest, id) => nest.schedules.resume(id), "schedule"),
    ),
    HttpRouter.add(
      "POST",
      "/schedules/:id/trigger",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          const by = yield* optionalBodyOf(ActorBody);
          return json(yield* nest.schedules.trigger(id, definedOf(by)));
        }),
      ),
    ),
    HttpRouter.add(
      "DELETE",
      "/schedules/:id",
      scheduleFromRequest((nest, id) => nest.schedules.remove(id), 204),
    ),
    HttpRouter.add(
      "POST",
      "/schedules/:id/enable",
      scheduleFromRequest((nest, id) => nest.schedules.enable(id), "schedule"),
    ),
    HttpRouter.add(
      "POST",
      "/schedules/:id/disable",
      scheduleFromRequest((nest, id) => nest.schedules.disable(id), "schedule"),
    ),
    HttpRouter.add("GET", "/runs/:id", respond(Effect.flatMap(runFromRequest, runState))),
    HttpRouter.add(
      "POST",
      "/runs/:id/steer",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const run = yield* runFromRequest;
          const body = yield* bodyOf(SteerBody);
          const stored = yield* nest.runs.read(run.id);
          if (Option.isNone(stored)) {
            return yield* new UnknownRun({ run: run.id });
          }
          yield* checkSteer(options, nest, stored.value);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const idempotencyKey = body.idempotencyKey ?? request.headers["idempotency-key"];
          const outcome = yield* run.steer(body.message, {
            ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
            ...(body.queue === undefined ? {} : { queue: body.queue }),
            ...(body.actor === undefined ? {} : { actor: body.actor }),
          });
          return HttpServerResponse.jsonUnsafe(
            outcome.outcome === "queued" ? { ...outcome, run: outcome.run.id } : outcome,
          );
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/runs/:id/steers",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const run = yield* runFromRequest;
          return HttpServerResponse.jsonUnsafe(yield* nest.steers.list({ run: run.id }));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/steers",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const query = yield* HttpServerRequest.schemaSearchParams(SteersQuery);
          const named = wordsOf(query.statuses);
          const statuses = named === undefined ? undefined : yield* decodeStatuses(named);
          return json(yield* nest.steers.list(definedOf({ ...query, statuses })));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/steers/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const found = yield* nest.steers.read(yield* param("id"));
          return Option.isNone(found)
            ? HttpServerResponse.jsonUnsafe(
                { error: "There is no such steer.", tag: "UnknownSteer" },
                { status: 404 },
              )
            : HttpServerResponse.jsonUnsafe(found.value);
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/runs/:id/cancel",
      respond(
        Effect.gen(function* () {
          const run = yield* runFromRequest;
          const body = yield* bodyOf(CancelBody);
          yield* run.cancel(definedOf(body));
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/requests/:id",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const id = yield* param("id");
          const body = yield* bodyOf(AnswerBody);
          const by = yield* bodyOf(ActorBody);
          yield* nest.requests.answer(id, body, definedOf(by));
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/requests",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const query = yield* HttpServerRequest.schemaSearchParams(RequestsQuery);
          return HttpServerResponse.jsonUnsafe(yield* nest.requests.list(definedOf(query)));
        }),
      ),
    ),
    threadRoutes,
    runRoutes,
    workspaceRoutes,
    modelRoutes,
    attachmentRoutes,
    // A preflight is answered by the guard; this is for an `OPTIONS` without an `Origin`.
    HttpRouter.add(
      "OPTIONS",
      "*",
      HttpServerResponse.empty({ status: 204, headers: { allow: CORS_METHODS } }),
    ),
    HttpRouter.add(
      "GET",
      "/events/head",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          return json({ gseq: yield* nest.eventsHead });
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/events/stored",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const query = yield* HttpServerRequest.schemaSearchParams(StoredEventsQuery);
          return json(yield* nest.readEvents(definedOf({ ...query, types: wordsOf(query.types) })));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/events",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const query = yield* HttpServerRequest.schemaSearchParams(EventsQuery);
          // What is stored now: the feed says when it has sent all of it that matches.
          const head = yield* nest.eventsHead;
          const last = Number(request.headers["last-event-id"]);
          const after =
            Number.isSafeInteger(last) && last >= 0
              ? last
              : query.after === "now"
                ? head
                : (query.after ?? 0);
          const filter = definedOf({
            project: query.project,
            thread: query.thread,
            run: query.run,
            types: wordsOf(query.types),
          });
          const coalesceMs = query.coalesceMs ?? 0;
          const joined = (events: Stream.Stream<Events.FeedEvent, Store.StoreError>) =>
            coalesceMs === 0
              ? events
              : events.pipe(
                  Stream.groupedWithin(256, coalesceMs),
                  Stream.map(coalesce),
                  Stream.flattenIterable,
                );
          const feed = Stream.concat(
            Stream.map(storedUntil(nest, filter, after, head), sse),
            Stream.concat(
              Stream.make(encoder.encode(`: sync ${head}\n\n`)),
              Stream.map(
                joined(
                  nest.events({
                    ...filter,
                    after: Math.max(after, head),
                    live: flag(query.live) !== false,
                  }),
                ),
                sse,
              ),
            ),
          );
          return sseResponse(feed, { nest, request, options });
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/changes",
      respond(
        Effect.gen(function* () {
          const nest = yield* Nest;
          const request = yield* HttpServerRequest.HttpServerRequest;
          return sseResponse(
            Stream.map(nest.changes, (change) =>
              encoder.encode(`event: change\ndata: ${JSON.stringify(change)}\n\n`),
            ),
            { nest, request, options },
          );
        }),
      ),
    ),
  ).pipe(Layer.provide(guard(options)));
  const manage =
    options.manage === true
      ? [
          Layer.mergeAll(manageRoutes(options), machineManageRoutes).pipe(
            Layer.provide(guard(options, "all", { access: "full" })),
          ),
        ]
      : [];
  // The bytes it keeps are the body, of whatever type.
  const upload = HttpRouter.add(
    "POST",
    "/attachments",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const input = yield* attachmentFromRequest;
        return HttpServerResponse.jsonUnsafe(yield* nest.attachments.put(input), { status: 201 });
      }),
    ),
  ).pipe(Layer.provide(guard(options, "all", { rawBody: true })));
  // Which Nest answers is told to anyone who can reach it: a client looks whether it is the one it
  // means before it sends a token.
  const environment = HttpRouter.add(
    "GET",
    "/environment",
    respond(
      Effect.gen(function* () {
        const nest = yield* Nest;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const known = yield* nest.environment;
        if (options.token !== false && request.headers["authorization"] === undefined) {
          return json({ id: known.id, protocol: known.protocol });
        }
        const found = yield* checked(request, options);
        return found.refused ?? json(known);
      }),
    ),
  ).pipe(Layer.provide(guard(options, "boundary")));
  return Layer.mergeAll(own, upload, environment, machineRoutes(options), ...manage);
};

/** Serves `routes` on Node's HTTP server, with `Nest` in context. */
export const serve = <E, R>(
  app: Layer.Layer<never, E, R>,
  options: { readonly port: number; readonly host?: string },
) =>
  HttpRouter.serve(app, { disableListenLog: true }).pipe(
    Layer.provide(
      NodeHttpServer.layer(() => createServer(), {
        port: options.port,
        host: options.host ?? "127.0.0.1",
      }),
    ),
  );
