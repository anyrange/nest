// `connectTelemetry`: the plain API over telemetry somewhere else (`Remote.ts`): every call runs
// one Effect as a Promise. Like the core's `connect.ts`, whose place it has here, it loads nothing
// of Node, so that a page in a browser is a client too.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { iterate, NestError, thrownBy, toNestError } from "@nest/core/plain";

import * as Remote from "./Remote.ts";
import type * as Schemas from "./Schemas.ts";

export interface ConnectTelemetryOptions {
  /** Where Nest's routes are: `http://box:3000`, or `https://box.example/nest`. */
  readonly url: string | URL;
  /** The Nest's own token, or one of its `nest.tokens`: `read` is enough to read. */
  readonly token?: string;
  /** Headers for each request beside the token. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The `fetch` to use. Default: the platform's. */
  readonly fetch?: typeof globalThis.fetch;
}

/** What a call takes beside what it asks. */
export interface CallOptions {
  /** Ends the wait for the answer. */
  readonly signal?: AbortSignal;
}

/**
 * The telemetry of a Nest, over its HTTP routes. Each call throws a `NestError` with the tag
 * `TelemetryRemoteError` where it is not answered, and the reason `unreachable`, `unauthorized` or
 * `incompatible`; what the Nest itself refused has its own tag and reason.
 */
export interface Telemetry {
  status(options?: CallOptions): Promise<Schemas.TelemetryStatus>;
  spans(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.SpanPage>;
  logs(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.LogPage>;
  metrics(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.MetricPage>;
  /** `undefined` for one there is not. */
  trace(traceId: string, options?: CallOptions): Promise<Schemas.Trace | undefined>;
  issues(filter?: Schemas.IssueFilter, options?: CallOptions): Promise<Schemas.IssuePage>;
  issue(id: string, options?: CallOptions): Promise<Schemas.IssueDetail | undefined>;
  resolve(id: string, options?: CallOptions): Promise<Schemas.Issue>;
  reopen(id: string, options?: CallOptions): Promise<Schemas.Issue>;
  ignore(id: string, options?: CallOptions): Promise<Schemas.Issue>;
  /** Of columns (`service`, `model`, ...), of `severity`, or of any attribute. */
  facets(
    filter?: Schemas.Filter,
    options?: CallOptions & { readonly keys?: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<Schemas.Facet>>;
  latency(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.Latency>;
  outliers(filter?: Schemas.OutliersFilter, options?: CallOptions): Promise<Schemas.Outliers>;
  map(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.ServiceMap>;
  ai(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.AiView>;
  scores(filter?: Schemas.Filter, options?: CallOptions): Promise<Schemas.ScorePage>;
  score(input: Schemas.ScoreInput, options?: CallOptions): Promise<Schemas.Score>;
  /**
   * What is written from now on that matches, until it is left or its signal aborts. It connects
   * again by itself; what came while it was not connected is not told again.
   */
  live(
    filter?: Schemas.IssueFilter,
    options?: CallOptions & { readonly types?: ReadonlyArray<Schemas.LiveEvent["type"]> },
  ): AsyncIterable<Schemas.LiveEvent>;
}

const isRemoteError = Schema.is(Remote.TelemetryRemoteError);

/** What the Nest refused by its own tag and reason; anything else as it is. */
const plainError = (error: unknown): NestError =>
  isRemoteError(error) && error.reason === "refused" && error.tag !== undefined
    ? new NestError(error.tag, error.message, { reason: error.problem, cause: error })
    : toNestError(error);

const run = async <A>(
  effect: Effect.Effect<A, Remote.TelemetryRemoteError>,
  { signal }: CallOptions = {},
): Promise<A> => {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(effect, signal === undefined ? {} : { signal });
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  signal?.throwIfAborted();
  throw plainError(thrownBy(exit.cause));
};

const orUndefined = <A>(asked: Effect.Effect<Option.Option<A>, Remote.TelemetryRemoteError>) =>
  Effect.map(asked, Option.getOrUndefined);

/** A client of the telemetry of the Nest at `url`. It asks nothing until one of its calls does. */
export const connectTelemetry = (options: ConnectTelemetryOptions): Telemetry => {
  const made = Effect.runSyncExit(
    Remote.make(options).pipe(
      Effect.provide(FetchHttpClient.layer),
      options.fetch === undefined
        ? (effect) => effect
        : Effect.provideService(FetchHttpClient.Fetch, options.fetch),
    ),
  );
  if (Exit.isFailure(made)) {
    throw plainError(thrownBy(made.cause));
  }
  const remote = made.value;

  return {
    status: (call) => run(remote.status, call),
    spans: (filter, call) => run(remote.spans(filter), call),
    logs: (filter, call) => run(remote.logs(filter), call),
    metrics: (filter, call) => run(remote.metrics(filter), call),
    trace: (traceId, call) => run(orUndefined(remote.trace(traceId)), call),
    issues: (filter, call) => run(remote.issues(filter), call),
    issue: (id, call) => run(orUndefined(remote.issue(id)), call),
    resolve: (id, call) => run(remote.resolve(id), call),
    reopen: (id, call) => run(remote.reopen(id), call),
    ignore: (id, call) => run(remote.ignore(id), call),
    facets: (filter, call) => run(remote.facets(filter, call?.keys), call),
    latency: (filter, call) => run(remote.latency(filter), call),
    outliers: (filter, call) => run(remote.outliers(filter), call),
    map: (filter, call) => run(remote.map(filter), call),
    ai: (filter, call) => run(remote.ai(filter), call),
    scores: (filter, call) => run(remote.scores(filter), call),
    score: (input, call) => run(remote.score(input), call),
    live: (filter, call) =>
      iterate(Context.empty(), remote.live(filter, call?.types), call?.signal),
  };
};
