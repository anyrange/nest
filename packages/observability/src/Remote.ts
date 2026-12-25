// Telemetry somewhere else, over its HTTP routes (`Http.routes`): one call for each, and the live
// tail, which connects again when its connection drops. Like the core's `Remote.ts` it loads
// nothing of Node, so that a page in a browser is a client too.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Schemas from "./Schemas.ts";

/**
 * Why telemetry over HTTP could not be asked, or refused:
 *
 * - `unreachable`: no answer, or the connection broke before it came.
 * - `unauthorized`: the token is not one it takes, or not for this.
 * - `incompatible`: what answered is not what this client reads.
 * - `refused`: it answered with an error: `tag` is its kind and `problem` its reason.
 */
export class TelemetryRemoteError extends Schema.TaggedError<TelemetryRemoteError>()(
  "TelemetryRemoteError",
  {
    reason: Schema.Literals(["unreachable", "unauthorized", "incompatible", "refused"]),
    detail: Schema.String,
    tag: Schema.optional(Schema.String),
    problem: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Where telemetry is, and how to be let in. */
export interface Options {
  /** Where Nest's routes are: `http://box:3000`, or `https://box.example/nest`. */
  readonly url: string | URL;
  readonly token?: Redacted.Redacted | string | undefined;
  /** Headers for each request beside the token. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Where the routes are under `url`. Default: `telemetry`. */
  readonly prefix?: string | undefined;
}

type Asked<A> = Effect.Effect<A, TelemetryRemoteError>;

export interface Telemetry {
  readonly status: Asked<Schemas.TelemetryStatus>;
  readonly spans: (filter?: Schemas.Filter) => Asked<Schemas.SpanPage>;
  readonly logs: (filter?: Schemas.Filter) => Asked<Schemas.LogPage>;
  readonly metrics: (filter?: Schemas.Filter) => Asked<Schemas.MetricPage>;
  /** `None` for one there is not. */
  readonly trace: (traceId: string) => Asked<Option.Option<Schemas.Trace>>;
  readonly issues: (filter?: Schemas.IssueFilter) => Asked<Schemas.IssuePage>;
  readonly issue: (id: string) => Asked<Option.Option<Schemas.IssueDetail>>;
  readonly resolve: (id: string) => Asked<Schemas.Issue>;
  readonly reopen: (id: string) => Asked<Schemas.Issue>;
  readonly ignore: (id: string) => Asked<Schemas.Issue>;
  /** Of columns (`service`, `model`, ...), of `severity`, or of any attribute. */
  readonly facets: (
    filter?: Schemas.Filter,
    keys?: ReadonlyArray<string>,
  ) => Asked<ReadonlyArray<Schemas.Facet>>;
  readonly latency: (filter?: Schemas.Filter) => Asked<Schemas.Latency>;
  readonly outliers: (filter?: Schemas.OutliersFilter) => Asked<Schemas.Outliers>;
  readonly map: (filter?: Schemas.Filter) => Asked<Schemas.ServiceMap>;
  readonly ai: (filter?: Schemas.Filter) => Asked<Schemas.AiView>;
  readonly scores: (filter?: Schemas.Filter) => Asked<Schemas.ScorePage>;
  readonly score: (input: Schemas.ScoreInput) => Asked<Schemas.Score>;
  /**
   * What is written from now on that matches, for as long as it is read. What came while it was
   * not connected is not told again: read the lists for it.
   */
  readonly live: (
    filter?: Schemas.IssueFilter,
    types?: ReadonlyArray<Schemas.LiveEvent["type"]>,
  ) => Stream.Stream<Schemas.LiveEvent, TelemetryRemoteError>;
}

const ErrorBody = Schema.Struct({
  error: Schema.String,
  tag: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});

/** How long the live tail has to begin. */
const ANSWER_TIMEOUT = Duration.seconds(20);
/** How long it may be silent before its connection is taken for dead: the server speaks each 15. */
const SILENCE = Duration.seconds(60);

const isRemoteError = Schema.is(TelemetryRemoteError);

/** Whether asking again may do. */
const isTransient = (error: unknown): boolean =>
  isRemoteError(error) &&
  (error.reason === "unreachable" ||
    (error.status !== undefined && (error.status >= 500 || error.status === 429)));

/** From a quarter of a second to ten between tries; from the first again once an event came. */
const again = Schedule.while(
  Schedule.jittered(Schedule.min([Schedule.exponential(250), Schedule.spaced(10_000)])),
  ({ input }) => isTransient(input),
);

const baseOf = (options: Options): Asked<URL> =>
  Effect.try({
    try: () => {
      const url = new URL(options.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new TypeError("not http");
      }
      url.search = "";
      url.hash = "";
      const under = (options.prefix ?? "telemetry").replaceAll(/^\/+|\/+$/g, "");
      url.pathname = `${url.pathname.replace(/\/*$/, "/")}${under === "" ? "" : `${under}/`}`;
      return url;
    },
    catch: (cause) =>
      new TelemetryRemoteError({
        reason: "unreachable",
        detail: `"${String(options.url)}" is not a URL to reach Nest at: give http://host:port, or https.`,
        cause,
      }),
  });

const headersOf = ({ headers, token }: Options): Record<string, string> => ({
  ...headers,
  ...(token === undefined
    ? {}
    : { authorization: `Bearer ${typeof token === "string" ? token : Redacted.value(token)}` }),
});

type Query = Readonly<Record<string, string | number | ReadonlyArray<string> | undefined>>;

/** The `None` for what there is not, from the server's `404`. */
const orNone = <A>(effect: Asked<A>): Asked<Option.Option<A>> =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.status === 404 && error.problem === "not_found",
      () => Effect.succeed(Option.none<A>()),
    ),
  );

/** A client of the telemetry at `url`. Nothing is asked until one of its calls is. */
export const make: (
  options: Options,
) => Effect.Effect<Telemetry, TelemetryRemoteError, HttpClient.HttpClient> = Effect.fnUntraced(
  function* (options: Options) {
    const base = yield* baseOf(options);
    const headers = headersOf(options);
    const init = Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit));
    const http = HttpClient.transformResponse(yield* HttpClient.HttpClient, (response) =>
      response.pipe(
        // A trace's headers would be refused by a browser's preflight.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // Followed, a redirect would take the headers to another address.
        Effect.provideService(FetchHttpClient.RequestInit, { ...init, redirect: "manual" }),
      ),
    );

    const unreachable = (cause?: unknown) =>
      new TelemetryRemoteError({
        reason: "unreachable",
        detail: `Nest at ${base.origin} did not answer, or its connection broke.`,
        ...(cause === undefined ? {} : { cause }),
      });

    const errorOf = (response: HttpClientResponse.HttpClientResponse) =>
      response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
        Effect.option,
        Effect.map((body) => {
          const { status } = response;
          const said = Option.getOrUndefined(body);
          return new TelemetryRemoteError({
            reason:
              status === 401 || status === 403
                ? "unauthorized"
                : said === undefined && status >= 502 && status <= 504
                  ? "unreachable"
                  : "refused",
            detail:
              said?.error ?? `${base.origin} answered with status ${status}, and not as Nest does.`,
            status,
            ...(said?.tag === undefined ? {} : { tag: said.tag }),
            ...(said?.reason === undefined ? {} : { problem: said.reason }),
          });
        }),
      );

    const send = (
      method: "GET" | "POST",
      path: string,
      sent: { readonly query?: Query; readonly body?: unknown } = {},
    ) =>
      http
        .execute(
          HttpClientRequest.make(method)(new URL(path, base)).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.setUrlParams(sent.query ?? {}),
            method === "GET"
              ? (request) => request
              : HttpClientRequest.bodyJsonUnsafe(sent.body ?? {}),
          ),
        )
        .pipe(
          Effect.mapError(unreachable),
          Effect.flatMap((response) =>
            response.status >= 200 && response.status < 300
              ? Effect.succeed(response)
              : Effect.flatMap(errorOf(response), Effect.fail),
          ),
        );

    const read = <A>(schema: Schema.ConstraintDecoder<A>, text: string) =>
      Effect.mapError(
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text),
        (cause) =>
          new TelemetryRemoteError({
            reason: "incompatible",
            detail: `What ${base.origin} answered is not what this client reads: is it a Nest with observability, of a version near this one?`,
            cause,
          }),
      );

    const ask = <A>(
      schema: Schema.ConstraintDecoder<A>,
      method: "GET" | "POST",
      path: string,
      sent?: { readonly query?: Query; readonly body?: unknown },
    ): Asked<A> =>
      send(method, path, sent).pipe(
        Effect.flatMap((response) => Effect.mapError(response.text, unreachable)),
        Effect.flatMap((text) => read(schema, text)),
      );

    const list =
      <A>(schema: Schema.ConstraintDecoder<A>, path: string) =>
      (filter: Schemas.OutliersFilter & Schemas.IssueFilter = {}) =>
        ask(schema, "GET", path, { query: filter });

    const set = (action: string) => (id: string) =>
      ask(Schemas.Issue, "POST", `issues/${encodeURIComponent(id)}/${action}`);

    return {
      status: ask(Schemas.TelemetryStatus, "GET", "status"),
      spans: list(Schemas.SpanPage, "spans"),
      logs: list(Schemas.LogPage, "logs"),
      metrics: list(Schemas.MetricPage, "metrics"),
      trace: (traceId) =>
        orNone(ask(Schemas.Trace, "GET", `traces/${encodeURIComponent(traceId)}`)),
      issues: list(Schemas.IssuePage, "issues"),
      issue: (id) => orNone(ask(Schemas.IssueDetail, "GET", `issues/${encodeURIComponent(id)}`)),
      resolve: set("resolve"),
      reopen: set("reopen"),
      ignore: set("ignore"),
      facets: (filter = {}, keys = undefined) =>
        ask(Schema.Array(Schemas.Facet), "GET", "facets", { query: { ...filter, keys } }),
      latency: list(Schemas.Latency, "latency"),
      outliers: list(Schemas.Outliers, "outliers"),
      map: list(Schemas.ServiceMap, "map"),
      ai: list(Schemas.AiView, "ai"),
      scores: list(Schemas.ScorePage, "scores"),
      score: (input) => ask(Schemas.Score, "POST", "scores", { body: input }),
      live: (filter = {}, types = undefined) =>
        Stream.unwrap(
          Effect.map(
            Effect.timeoutOrElse(
              send("GET", "stream", { query: { ...filter, types: types?.join(",") } }),
              { duration: ANSWER_TIMEOUT, orElse: () => Effect.fail(unreachable()) },
            ),
            (response) =>
              response.stream.pipe(
                Stream.mapError(unreachable),
                Stream.timeoutOrElse({
                  duration: SILENCE,
                  orElse: () => Stream.fail(unreachable()),
                }),
                Stream.decodeText,
                Stream.pipeThroughChannel(Sse.decode<TelemetryRemoteError, unknown>()),
                Stream.mapError((error) => (isRemoteError(error) ? error : unreachable(error))),
                Stream.mapEffect(({ data }) => read(Schemas.LiveEvent, data)),
              ),
          ),
        ).pipe(
          // The server never ends one: it stopped, or something between did.
          Stream.concat(Stream.fail(unreachable())),
          Stream.retry(again),
        ),
    };
  },
);
