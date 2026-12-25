// Where telemetry is kept: the seam for another database. A store takes batches of entries that
// were scrubbed and given their columns and fingerprints before (`Ingest.ts`), and answers what
// the explorer, the charts (`Analytics.ts`) and the agents' tools ask. `storage/sqlite.ts` keeps it
// in a file, `storage/memory.ts` in memory.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { Entry } from "./Records.ts";
import type {
  Attributes,
  Facet,
  Issue,
  IssueDetail,
  IssuePage,
  IssueStatus,
  LogPage,
  LogRow,
  MetricPage,
  Score,
  ScoreInput,
  ScorePage,
  Severity,
  SpanPage,
  SpanRow,
  SpanStatus,
  TelemetryStatus,
  Trace,
} from "./Schemas.ts";

/**
 * Why the store did not do what it was asked:
 *
 * - `busy`: another process held its lock for longer than a write waits.
 * - `version`: a later Nest wrote the file.
 * - `invalid`: what it was asked is not something it can be: a cursor, a time, a score of nothing.
 * - `not_found`: a run it has no trace of.
 * - `failed`: the database's own failure.
 */
export class TelemetryError extends Schema.TaggedError<TelemetryError>()("TelemetryError", {
  operation: Schema.String,
  reason: Schema.Literals(["busy", "version", "invalid", "not_found", "failed"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail ?? `Telemetry: ${this.operation} ${this.reason}.`;
  }
}

export const isTelemetryError = Schema.is(TelemetryError);

/** `Schemas.Filter` with its times and durations read. `from` is in it, and `to` is not. */
export interface Filter {
  readonly fromNs?: bigint | undefined;
  readonly toNs?: bigint | undefined;
  readonly service?: string | undefined;
  readonly name?: string | undefined;
  readonly status?: SpanStatus | undefined;
  /** The least a log's severity is. */
  readonly severity?: Severity | undefined;
  readonly q?: string | undefined;
  readonly traceId?: string | undefined;
  readonly run?: string | undefined;
  readonly thread?: string | undefined;
  readonly project?: string | undefined;
  readonly operation?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly tool?: string | undefined;
  readonly issue?: string | undefined;
  readonly minNs?: number | undefined;
  readonly maxNs?: number | undefined;
  readonly attr?: ReadonlyArray<readonly [key: string, value: string]> | undefined;
  /** An issue's state. */
  readonly state?: IssueStatus | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;

/** How many a page has. */
export const limitOf = (filter: Filter): number =>
  Math.min(MAX_LIMIT, Math.max(1, Math.trunc(filter.limit ?? DEFAULT_LIMIT)));

/** Where a span's page goes on after it: its time and its ids. */
export const cursorOfSpan = (span: Pick<SpanRow, "startNs" | "traceId" | "spanId">): string =>
  `${span.startNs}.${span.traceId}.${span.spanId}`;
export const cursorOfLog = (log: Pick<LogRow, "timeNs" | "id">): string =>
  `${log.timeNs}.${log.id}`;

/** What spans are put together by. `caller` is the `node` of a span's parent. */
export type Group = "service" | "node" | "caller" | "provider" | "model" | "tool";

export interface AggregateOptions {
  readonly by?: ReadonlyArray<Group> | undefined;
  /** Puts them together by when they began too: so many nanoseconds each, from `originNs`. */
  readonly bucketNs?: bigint | undefined;
  readonly originNs?: bigint | undefined;
  /** Counts those of a duration up to each of these, and past the last. */
  readonly bounds?: ReadonlyArray<number> | undefined;
  /** Only the calls of models, or of tools, or those that came from another node. */
  readonly only?: "models" | "tools" | "entries" | undefined;
}

export interface Aggregate {
  /** One for each of `by`. */
  readonly keys: ReadonlyArray<string | undefined>;
  /** Which bucket, from 0. */
  readonly bucket: number;
  readonly count: number;
  readonly errors: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cost: number;
  readonly cells: ReadonlyArray<number>;
}

/** What a batch came to: what a live tail is told. */
export type Written =
  | { readonly type: "span"; readonly span: SpanRow; readonly attributes: Attributes }
  | {
      readonly type: "log";
      readonly log: LogRow;
      readonly thread?: string;
      readonly project?: string;
    }
  | { readonly type: "issue"; readonly issue: Issue };

export interface PruneOptions {
  /** What is older goes. */
  readonly before: bigint;
  /** The most spans, logs and points of metrics kept, each, whatever their age. */
  readonly keep?: number | undefined;
}

export class TelemetryStore extends Context.Service<
  TelemetryStore,
  {
    /** Writes a batch in one transaction. A span it has already is left as it is. */
    readonly insert: (
      batch: ReadonlyArray<Entry>,
    ) => Effect.Effect<ReadonlyArray<Written>, TelemetryError>;
    /** The newest first, as every page is. A page may have fewer than its limit and a `next`. */
    readonly spans: (filter: Filter) => Effect.Effect<SpanPage, TelemetryError>;
    readonly trace: (traceId: string) => Effect.Effect<Option.Option<Trace>, TelemetryError>;
    readonly logs: (filter: Filter) => Effect.Effect<LogPage, TelemetryError>;
    /**
     * Series, with their points where the filter names a metric, else with their last. Of many
     * points, those of each stretch of time are made one.
     */
    readonly metrics: (filter: Filter) => Effect.Effect<MetricPage, TelemetryError>;
    readonly issues: (filter: Filter) => Effect.Effect<IssuePage, TelemetryError>;
    /** `now` is where its trend ends. */
    readonly issue: (
      id: string,
      now: bigint,
    ) => Effect.Effect<Option.Option<IssueDetail>, TelemetryError>;
    readonly setIssue: (
      id: string,
      status: IssueStatus,
      now: bigint,
    ) => Effect.Effect<Option.Option<Issue>, TelemetryError>;
    readonly score: (
      input: ScoreInput & { readonly id: string; readonly timeNs: bigint },
    ) => Effect.Effect<Score, TelemetryError>;
    readonly scores: (filter: Filter) => Effect.Effect<ScorePage, TelemetryError>;
    /** How often each value of the keys, columns or attributes, is there. */
    readonly facets: (
      filter: Filter,
      keys: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Facet>, TelemetryError>;
    /** Counts, percentiles and sums of the newest spans that match. */
    readonly aggregate: (
      filter: Filter,
      options: AggregateOptions,
    ) => Effect.Effect<ReadonlyArray<Aggregate>, TelemetryError>;
    /**
     * All that is known of each of the newest `limit` spans that match, and do not match `except`,
     * as attributes, a few hundred at a time.
     */
    readonly attributes: (
      filter: Filter,
      options: { readonly except?: Filter | undefined; readonly limit: number },
    ) => Stream.Stream<ReadonlyArray<Attributes>, TelemetryError>;
    readonly count: Effect.Effect<
      Pick<TelemetryStatus, "spans" | "logs" | "metrics" | "issues">,
      TelemetryError
    >;
    /** Deletes what is too old, a few thousand rows at a time: how many there were. */
    readonly prune: (options: PruneOptions) => Effect.Effect<number, TelemetryError>;
  }
>()("@nest/observability/TelemetryStore") {}
