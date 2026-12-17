// Nest over HTTP, on `effect/http`. An app's routes are `HttpRouter` routes whose handlers
// `yield* Nest`; these helpers answer with runs and map Nest's errors to statuses.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { withCauses } from "./errorText.ts";
import { InvalidDispatch, ScheduleError, ThreadError, UnknownRun } from "./Errors.ts";
import * as Access from "./Access.ts";
import * as Agents from "./Agents.ts";
import * as Auth from "./Auth.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import { Nest } from "./Nest.ts";
import type { Run, RunResult } from "./Nest.ts";
import * as Schedules from "./Schedules.ts";
import * as Store from "./Store.ts";

/** What the dispatch routes take. */
export const DispatchBody = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1)),
  /** The thread to continue, by its id. */
  thread: Schema.optional(Schema.String),
  /** The thread's key: the thread of the agent in the project with it, made when none has it. */
  key: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  attachments: Schema.optional(Schema.Array(Harness.Attachment)),
  /** The creation data, for a thread this dispatch creates. */
  data: Schema.optional(Schema.Unknown),
  /** The thread's title, for a thread this dispatch creates. */
  title: Schema.optional(Schema.String),
  idempotencyKey: Schema.optional(Schema.String),
  /** Cancels the thread's unfinished runs dispatched with the same key. */
  supersede: Schema.optional(Schema.String),
  /** The model, as `harness/model`, with `options`: `GET /catalog` lists them. */
  model: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Struct({ effort: Schema.optional(Schema.String) })),
  /** A failover list, instead of `model`. */
  models: Schema.optional(Schema.Array(Models.EntrySchema)),
  /** Instructions for the run, after the agent's own. */
  instructions: Schema.optional(Schema.String),
  /** What the harness's own tools may do: a level, or `{ level?, network?, shell?, enforce? }`. */
  access: Schema.optional(Events.AccessChoice),
  /** How permission requests are answered: `auto`, or `ask` for an approval. */
  permissions: Schema.optional(Access.Permissions),
});

/** A time in JSON: an ISO time, or epoch milliseconds. */
const Time = Schema.Union([Schema.String, Schema.Number]);
/** A duration in JSON: milliseconds, or its words, such as `"1 hour"`. */
const Span = Schema.Union([Schema.Number, Schema.String]);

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
  options: Schema.Struct({ effort: Schema.optional(Schema.String) }),
  models: Schema.Array(Models.EntrySchema),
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
});

/** What `PATCH /schedules/:id` takes: what changes, `null` taking a setting away. */
export const ScheduleChanges = Schema.Struct(
  Struct.map(Struct.map(scheduleSettings, Schema.NullOr), Schema.optional),
);

/** What `GET /schedules` reads from its query. */
export const SchedulesQuery = Schema.Struct({
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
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
});

/** What `POST /runs/:id/cancel` takes. */
export const CancelBody = Schema.Struct({ reason: Schema.optional(Schema.String) });

/** What `POST /requests/:id` takes: the answer. */
export const AnswerBody = Harness.Decision;

/** What `GET /events` reads from its query. */
export const EventsQuery = Schema.Struct({
  after: Schema.optional(Schema.NumberFromString),
  project: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  /** Event types, separated by commas. */
  types: Schema.optional(Schema.String),
});

/**
 * Who may call Nest's routes, and what they may ask. Every route needs the token unless `token`
 * is `false`; a request that carries a browser's `Origin` is refused unless the origin is
 * allowed; one whose `Host` the server does not answer for is refused; a body that is not
 * `application/json` is refused.
 */
export interface Options {
  /**
   * The bearer token every request must carry (`Authorization: Bearer <token>`), compared in
   * constant time. `false` turns authentication off: only for a host whose own server
   * authenticates every request before it reaches Nest. Not given, every request is refused
   * (`401`) with what to set.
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
   * any other `Origin` is refused (`403`), so a web page cannot use Nest's routes. Default: none.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
  /**
   * Whether a dispatch may ask for more than its agent's own access: a higher level, the network
   * or a shell the agent lacks, `permissions: "auto"` where it asks, or `enforce: "best"` where
   * it is `strict`. Default `false`: such a dispatch is refused (`400`). A lower access is
   * always taken.
   */
  readonly raiseAccess?: boolean | undefined;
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

/** Whether a request carries the token, compared in constant time. */
export const carriesToken = (
  request: HttpServerRequest.HttpServerRequest,
  token: Redacted.Redacted,
): boolean => {
  const expected = String(Redacted.value(token));
  const given = /^Bearer\s+(\S+)\s*$/i.exec(request.headers["authorization"] ?? "")?.[1] ?? "";
  if (expected === "" || given === "") {
    return false;
  }
  return timingSafeEqual(digest(given), digest(expected));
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
  if (BODY_METHODS.has(request.method) && !jsonBody(request)) {
    return refuse(415, "The body must be application/json.");
  }
  return undefined;
};

/**
 * Route middleware that refuses what `refusal` refuses: `checks: "all"` for Nest's routes and
 * `/mcp`, `"boundary"` (`Host` and `Origin` only) for an app's routes that authenticate
 * themselves. Provide it to the routes: `Layer.provide(myRoutes, Http.guard(options))`.
 */
export const guard = (options: Options, checks: "all" | "boundary" = "all") =>
  HttpRouter.middleware((handler) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const refused = refusal(request, options, checks);
      return refused === undefined ? handler : Effect.succeed(refused);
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
  // Its worker stopped while it ran, and its agent does not resume.
  RunInterrupted: 503,
  UnknownAgent: 404,
  UnknownRequest: 404,
  UnknownRun: 404,
  InvalidDispatch: 400,
  ThreadKeyTaken: 409,
  UnknownHarness: 404,
  SchemaError: 400,
  RequestParseError: 400,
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
  "AuthError",
]);

const isThreadError = Schema.is(ThreadError);
const isScheduleError = Schema.is(ScheduleError);
const isAuthError = Schema.is(Auth.AuthError);
const isHarnessError = Schema.is(Harness.HarnessError);

/** The status and JSON body Nest answers an error with: `{ error, tag }`. */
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
  if (isScheduleError(error)) {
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
  return HttpServerResponse.jsonUnsafe(
    safe ? { error: error.message, tag } : { error: "Internal error" },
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

/** Answers at once with the run's and its thread's ids: `202 { run, thread }`. */
export const accepted = (run: Run) =>
  HttpServerResponse.jsonUnsafe({ run: run.id, thread: run.thread }, { status: 202 });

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

const bodyOf = <A, RD>(schema: Schema.ConstraintDecoder<A, RD>) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
  );

const param = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? "");

/**
 * Refuses a request that asks for more than the agent's own access, unless the server allows it
 * (`raiseAccess`): `POST /dispatch`'s rule. A schedule is held to it as it is in all, by
 * `Schedules`.
 */
const checkRaise = (
  options: Options,
  nest: Nest["Service"],
  agent: string,
  body: {
    readonly access?: Events.AccessChoice | undefined;
    readonly permissions?: Access.Permissions | undefined;
  },
) => {
  if (
    options.raiseAccess === true ||
    (body.access === undefined && body.permissions === undefined)
  ) {
    return Effect.void;
  }
  const named = nest.agents.get(agent);
  const raised =
    named === undefined
      ? undefined
      : Agents.raisedBy(named, {
          access: Events.runAccessOf(body.access),
          permissions: body.permissions,
        });
  return raised === undefined
    ? Effect.void
    : Effect.fail(
        new InvalidDispatch({
          reason: "access_raised",
          agent,
          issues: `${raised} A request over HTTP may lower an agent's access, not raise it, unless the server allows it (raiseAccess).`,
        }),
      );
};

const dispatchFromRequest = (options: Options) =>
  Effect.gen(function* () {
    const nest = yield* Nest;
    const agent = (yield* param("agent")) || Agents.DEFAULT;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* bodyOf(DispatchBody);
    const idempotencyKey = body.idempotencyKey ?? request.headers["idempotency-key"];
    yield* checkRaise(options, nest, agent, body);
    return yield* nest.dispatch(agent, {
      message: body.message,
      ...(body.thread === undefined ? {} : { thread: body.thread }),
      ...(body.key === undefined ? {} : { key: body.key }),
      ...(body.project === undefined ? {} : { project: body.project }),
      ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
      ...(body.data === undefined ? {} : { data: body.data }),
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(body.supersede === undefined ? {} : { supersede: body.supersede }),
      ...(body.model === undefined ? {} : { model: body.model }),
      ...(body.options === undefined ? {} : { options: body.options }),
      ...(body.models === undefined ? {} : { models: body.models }),
      ...(body.instructions === undefined ? {} : { instructions: body.instructions }),
      ...(body.access === undefined ? {} : { access: body.access }),
      ...(body.permissions === undefined ? {} : { permissions: body.permissions }),
    });
  });

const runFromRequest = Effect.gen(function* () {
  const nest = yield* Nest;
  const id = yield* param("id");
  const found = yield* nest.run(id);
  return Option.isNone(found) ? yield* new UnknownRun({ run: id }) : found.value;
});

const encoder = new TextEncoder();

/** An event as a server-sent event: its `gseq` as the id, for a stored one. */
const sse = (event: Events.FeedEvent): Uint8Array =>
  encoder.encode(
    `${Events.isLive(event) ? "" : `id: ${event.gseq}\n`}event: ${event.event.type}\ndata: ${JSON.stringify(event)}\n\n`,
  );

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

/**
 * Nest's own routes, for any agent, behind `guard(options)`: the token, the allowed hosts and
 * origins, JSON bodies.
 *
 * - `POST /agents/:agent/dispatch` `{ message, thread?, key?, project?, attachments?, data?,
 *   title?, idempotencyKey?, supersede? }` waits for the answer: `{ run, thread, output, text,
 *   model }`.
 *   The body may also name the model (`model` with `options`, or `models`), `instructions` and
 *   `access`.
 * - `POST /agents/:agent/runs`, the same body, answers at once: `202 { run, thread }`.
 * - `POST /dispatch` and `POST /runs`: the same, for Nest's own agent (`default`).
 * - `GET /catalog?refresh`: the harnesses, their models and the access they hold.
 * - `GET /schedules?project&thread&name`, `POST /schedules` `{ message, at? | every? | cron?,
 *   agent?, ... }` (`ScheduleBody`), `GET`, `PATCH` (`ScheduleChanges`) and `DELETE
 *   /schedules/:id`, `GET /schedules/:id/history?limit`, and `POST /schedules/:id/pause`,
 *   `/resume` and `/trigger` (`/disable` and `/enable` are the first two, by their first names).
 * - `GET /runs/:id`: `202 { run, thread, state }` until the run ends, then its result or error.
 * - `POST /runs/:id/steer` `{ message, attachments?, idempotencyKey? }`: `{ outcome, steer }`,
 *   and `run` for `queued`. `GET /runs/:id/steers` and `GET /steers/:id`: the steers as stored.
 * - `POST /runs/:id/cancel` `{ reason? }`: `204` once it is cancelled.
 * - `POST /requests/:id` `{ outcome, reason? }` answers a request: `204`.
 * - `GET /events?after&project&thread&run&types`: the events as server-sent events, each stored
 *   one with its `gseq` as its id, so a client that reconnects with `Last-Event-ID` misses none.
 */
export const routes = (options: Options = {}) => {
  const dispatched = dispatchFromRequest(options);
  return Layer.mergeAll(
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
          return HttpServerResponse.jsonUnsafe(yield* nest.catalog({ refresh }));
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
            raiseAccess: options.raiseAccess === true,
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
          return HttpServerResponse.jsonUnsafe(
            yield* nest.schedules.update(id, Schedules.fromPlain(changes), {
              raiseAccess: options.raiseAccess === true,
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
      scheduleFromRequest((nest, id) => nest.schedules.trigger(id), "schedule"),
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
          const run = yield* runFromRequest;
          const body = yield* bodyOf(SteerBody);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const idempotencyKey = body.idempotencyKey ?? request.headers["idempotency-key"];
          const outcome = yield* run.steer(body.message, {
            ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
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
          yield* run.cancel(body.reason === undefined ? {} : { reason: body.reason });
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
          yield* nest.requests.answer(id, body);
          return HttpServerResponse.empty({ status: 204 });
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
          const last = Number(request.headers["last-event-id"]);
          const after = Number.isSafeInteger(last) && last >= 0 ? last : query.after;
          const types = query.types
            ?.split(",")
            .map((type) => type.trim())
            .filter((type) => type !== "");
          const feed = nest
            .events({
              ...(after === undefined ? {} : { after }),
              ...(query.project === undefined ? {} : { project: query.project }),
              ...(query.thread === undefined ? {} : { thread: query.thread }),
              ...(query.run === undefined ? {} : { run: query.run }),
              ...(types === undefined || types.length === 0 ? {} : { types }),
            })
            .pipe(
              Stream.map(sse),
              Stream.catch((error) =>
                Stream.fromEffect(
                  Effect.as(
                    Effect.logWarning(`Nest: an event feed failed: ${withCauses(error)}`),
                    encoder.encode(
                      `event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`,
                    ),
                  ),
                ),
              ),
            );
          return HttpServerResponse.stream(feed, {
            contentType: "text/event-stream",
            headers: { "cache-control": "no-cache", connection: "keep-alive" },
          });
        }),
      ),
    ),
  ).pipe(Layer.provide(guard(options)));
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
