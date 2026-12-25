// Telemetry over HTTP: OTLP's own routes, where any OpenTelemetry exporter sends, and `/telemetry`,
// what a console asks. Neither guards itself: the host does, each by a token of its own scope.
// Nothing here is traced or logged as a request, or telemetry would tell of itself without end.
import { gunzip } from "node:zlib";

import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { definedOf } from "@nest/core/definedOf";
import * as Events from "@nest/core/Events";
import { respond } from "@nest/core/Http";

import * as Analytics from "./Analytics.ts";
import * as Filters from "./Filters.ts";
import * as Ingest from "./Ingest.ts";
import * as Live from "./Live.ts";
import * as OtlpDecode from "./OtlpDecode.ts";
import * as Schemas from "./Schemas.ts";
import { isTelemetryError } from "./TelemetryStore.ts";
import type { TelemetryStore } from "./TelemetryStore.ts";

export interface Options {
  readonly store: TelemetryStore["Service"];
  readonly ingest: Ingest.Ingest;
  readonly retentionDays: number;
}

/** A request to telemetry is no telemetry: neither its span's children nor its line in the log. */
const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  HttpMiddleware.withLoggerDisabled(Effect.withTracerEnabled(effect, false));

// --- OTLP ------------------------------------------------------------------------------------

/** The most a body may be, as it is sent and once it is unpacked: as OpenTelemetry's collector. */
const MAX_BODY = 20 * 1024 * 1024;

/** Why a request is not taken, as OTLP answers it: a status, and gRPC's code for it. */
class Refused extends Schema.TaggedError<Refused>()("Refused", {
  status: Schema.Int,
  code: Schema.Int,
  detail: Schema.String,
}) {}

const INVALID = 3;
const EXHAUSTED = 8;

const tooLarge = new Refused({
  status: 413,
  code: INVALID,
  detail: `The body is over ${MAX_BODY / 1024 / 1024} MiB: send less at a time.`,
});

const encodingOf = (type: string | undefined): OtlpDecode.Encoding | undefined => {
  const media = (type ?? "").split(";")[0]?.trim().toLowerCase();
  return media === "application/json"
    ? "json"
    : media === "application/x-protobuf"
      ? "protobuf"
      : undefined;
};

const unzip = (bytes: Uint8Array): Effect.Effect<Uint8Array, Refused> =>
  Effect.callback((resume) => {
    gunzip(bytes, { maxOutputLength: MAX_BODY }, (error, unpacked) => {
      resume(
        error === null
          ? Effect.succeed(unpacked)
          : Effect.fail(
              Predicate.hasProperty(error, "code") && error.code === "ERR_BUFFER_TOO_LARGE"
                ? tooLarge
                : new Refused({ status: 400, code: INVALID, detail: "The body is not gzip." }),
            ),
      );
    });
  });

const bodyOf = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const packing = (request.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (packing !== "gzip" && packing !== "identity") {
    return yield* new Refused({
      status: 415,
      code: INVALID,
      detail: "The body may be packed with gzip, and nothing else.",
    });
  }
  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY)),
    Effect.mapError((error) =>
      error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
        ? tooLarge
        : new Refused({ status: 400, code: INVALID, detail: "The body could not be read." }),
    ),
  );
  const sent = new Uint8Array(bytes);
  return packing === "gzip" ? yield* unzip(sent) : sent;
});

const answered = (encoding: OtlpDecode.Encoding, body: Uint8Array, status = 200) =>
  HttpServerResponse.uint8Array(body, {
    status,
    contentType: encoding === "json" ? "application/json" : "application/x-protobuf",
  });

const receive = ({ ingest }: Options, signal: OtlpDecode.Signal) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const encoding = encodingOf(request.headers["content-type"]);
    const taken = Effect.gen(function* () {
      if (encoding === undefined) {
        return yield* new Refused({
          status: 415,
          code: INVALID,
          detail: "The body must be application/json or application/x-protobuf.",
        });
      }
      const body = yield* bodyOf(request);
      const { records, rejected } = yield* OtlpDecode.decode(
        signal,
        encoding,
        body,
        yield* Ingest.now,
      ).pipe(
        Effect.mapError(
          ({ message }) => new Refused({ status: 400, code: INVALID, detail: message }),
        ),
      );
      if (records.length > ingest.maxQueue) {
        return yield* new Refused({
          status: 413,
          code: INVALID,
          detail: `More than ${ingest.maxQueue} records in one body: send fewer at a time.`,
        });
      }
      if (!ingest.offer(records)) {
        return yield* new Refused({
          status: 429,
          code: EXHAUSTED,
          detail: "Too much waits to be written: nothing of this was taken.",
        });
      }
      return answered(encoding, OtlpDecode.accepted(signal, encoding, rejected));
    });
    return yield* Effect.catchTag(taken, "Refused", ({ status, code, detail }) => {
      const asked = encoding ?? "json";
      const response = answered(asked, OtlpDecode.refused(asked, code, detail), status);
      return Effect.succeed(
        status === 429 ? HttpServerResponse.setHeader(response, "retry-after", "1") : response,
      );
    });
  });

/** `POST /otlp/v1/{traces,logs,metrics}`. */
export const ingestRoutes = (options: Options): Layer.Layer<never, never, HttpRouter.HttpRouter> =>
  Layer.mergeAll(
    HttpRouter.add("POST", "/otlp/v1/traces", quiet(receive(options, "traces"))),
    HttpRouter.add("POST", "/otlp/v1/logs", quiet(receive(options, "logs"))),
    HttpRouter.add("POST", "/otlp/v1/metrics", quiet(receive(options, "metrics"))),
  );

// --- /telemetry ------------------------------------------------------------------------------

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const refused = (status: number, tag: string, error: string, reason?: string) =>
  json({ error, tag, ...(reason === undefined ? {} : { reason }) }, status);

const STATUS = { busy: 503, version: 500, invalid: 400, not_found: 404, failed: 500 } as const;

/** Answers what the store says, and leaves any other failure to Nest's own routes' answer. */
const answer = <E, R>(handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  quiet(
    respond(
      handler.pipe(
        Effect.catchIf(isTelemetryError, (error) => {
          const status = STATUS[error.reason];
          return status === 500
            ? Effect.fail(error)
            : Effect.succeed(refused(status, "TelemetryError", error.message, error.reason));
        }),
      ),
    ),
  );

const Texts = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const listOf = (value: typeof Texts.Type | undefined): ReadonlyArray<string> | undefined =>
  typeof value === "string" ? [value] : value;

/** `Schemas.OutliersFilter` and `IssueFilter`, as a query has them: all of it text. */
const Query = Schema.Struct({
  ...Struct.omit(Schemas.OutliersFilter.fields, ["minMs", "maxMs", "attr", "limit"]),
  state: Schemas.IssueFilter.fields.state,
  minMs: Schema.optionalKey(Schema.FiniteFromString),
  maxMs: Schema.optionalKey(Schema.FiniteFromString),
  limit: Schema.optionalKey(Schema.FiniteFromString.check(Schema.isInt())),
  attr: Schema.optionalKey(Texts),
  /** Which facets: a column, `severity`, or an attribute. Given again for each. */
  keys: Schema.optionalKey(Texts),
  /** What to follow, separated by commas: `span`, `log`, `issue`. */
  types: Schema.optionalKey(Schema.String),
});

/** What the facets are of when it is not said. */
const FACETS = [
  "service",
  "name",
  "status",
  "operation",
  "provider",
  "model",
  "tool",
  "project",
  "severity",
];
const MAX_FACETS = 20;

const asked = Effect.map(HttpServerRequest.schemaSearchParams(Query), (query) => {
  const { attr, keys, types, baseFrom, baseTo, ...filter } = query;
  return {
    filter: { ...filter, ...definedOf({ attr: listOf(attr) }) } satisfies Schemas.IssueFilter,
    base: definedOf({ baseFrom, baseTo }),
    keys: listOf(keys)?.flatMap((key) => key.split(",")),
    types: types?.split(","),
  };
});

const filterOf = Effect.flatMap(asked, ({ filter }) => Filters.of(filter));
const rangeOf = Effect.flatMap(asked, ({ filter }) => Filters.range(filter));

const param = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? "");

const found = <A>(what: string, value: Option.Option<A>) =>
  Option.isSome(value)
    ? json(value.value)
    : refused(404, "TelemetryError", `There is no such ${what}.`, "not_found");

const encoder = new TextEncoder();
const HEARTBEAT = "15 seconds";

const following = ({ ingest }: Options) =>
  Effect.gen(function* () {
    const { filter: given, types } = yield* asked;
    const filter = yield* Filters.of(given);
    const feed = ingest.live.pipe(
      Stream.filter(
        (written) =>
          (types === undefined || types.includes(written.type)) && Live.matches(filter, written),
      ),
      Stream.map((written) =>
        encoder.encode(
          `event: ${written.type}\ndata: ${JSON.stringify(Live.eventOf(written))}\n\n`,
        ),
      ),
    );
    // Said at once, and while it is quiet, so that whoever follows knows that it does.
    const alive = Stream.map(Stream.tick(HEARTBEAT), () => encoder.encode(": alive\n\n"));
    return HttpServerResponse.stream(Stream.merge(feed, alive, { haltStrategy: "left" }), {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-cache", connection: "keep-alive" },
    });
  });

const ScoreBody = Schema.Struct({
  ...Schemas.ScoreInput.fields,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  value: Schema.Finite,
  comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
});

const ACTIONS = { resolve: "resolved", reopen: "open", ignore: "ignored" } as const;

/** `/telemetry/*`: what there is, and what was made of the issues and the scores. */
export const routes = (options: Options): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  const { store, ingest } = options;
  const get = <E, R>(path: HttpRouter.PathInput, handler: Effect.Effect<unknown, E, R>) =>
    HttpRouter.add("GET", path, answer(Effect.map(handler, (body) => json(body))));

  return Layer.mergeAll(
    get(
      "/telemetry/status",
      Effect.map(
        store.count,
        (counts) =>
          ({
            ...counts,
            queued: ingest.queued(),
            dropped: ingest.dropped(),
            retentionDays: options.retentionDays,
          }) satisfies Schemas.TelemetryStatus,
      ),
    ),
    get("/telemetry/spans", Effect.flatMap(filterOf, store.spans)),
    get("/telemetry/logs", Effect.flatMap(filterOf, store.logs)),
    get("/telemetry/metrics", Effect.flatMap(filterOf, store.metrics)),
    get("/telemetry/issues", Effect.flatMap(filterOf, store.issues)),
    get("/telemetry/scores", Effect.flatMap(filterOf, store.scores)),
    get(
      "/telemetry/facets",
      Effect.gen(function* () {
        const { filter, keys = FACETS } = yield* asked;
        return yield* store.facets(yield* Filters.range(filter), keys.slice(0, MAX_FACETS));
      }),
    ),
    get(
      "/telemetry/latency",
      Effect.flatMap(rangeOf, (range) => Analytics.latency(store, range)),
    ),
    get(
      "/telemetry/outliers",
      Effect.gen(function* () {
        const { filter, base } = yield* asked;
        return yield* Analytics.outliers(
          store,
          yield* Filters.outliers({ ...filter, ...base }),
          filter.limit,
        );
      }),
    ),
    get(
      "/telemetry/map",
      Effect.flatMap(rangeOf, (range) => Analytics.map(store, range)),
    ),
    get(
      "/telemetry/ai",
      Effect.flatMap(rangeOf, (range) => Analytics.ai(store, range)),
    ),
    HttpRouter.add("GET", "/telemetry/stream", answer(following(options))),
    HttpRouter.add(
      "GET",
      "/telemetry/traces/:id",
      answer(
        Effect.gen(function* () {
          return found("trace", yield* store.trace(yield* param("id")));
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/telemetry/issues/:id",
      answer(
        Effect.gen(function* () {
          return found("issue", yield* store.issue(yield* param("id"), yield* Ingest.now));
        }),
      ),
    ),
    ...Struct.keys(ACTIONS).map((action) =>
      HttpRouter.add(
        "POST",
        `/telemetry/issues/:id/${action}`,
        answer(
          Effect.gen(function* () {
            const id = yield* param("id");
            return found("issue", yield* store.setIssue(id, ACTIONS[action], yield* Ingest.now));
          }),
        ),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/telemetry/scores",
      answer(
        Effect.gen(function* () {
          const body = yield* HttpServerRequest.schemaBodyJson(ScoreBody).pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(64 * 1024)),
          );
          // What was just told of a run may still wait to be written.
          yield* ingest.flush;
          const score = { ...body, id: Events.makeId("scr"), timeNs: yield* Ingest.now };
          return json(yield* store.score(score), 201);
        }),
      ),
    ),
  );
};
