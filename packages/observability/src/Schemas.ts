// What Nest's telemetry is over the wire: the answers of `/telemetry` and what they are asked with.
// Schemas alone, with nothing of Node's: a console in a browser decodes them (`Remote.ts`).
// A time is a decimal string of nanoseconds since the epoch, which a number cannot hold; a duration
// is a number of nanoseconds.
import * as Schema from "effect/Schema";

/** Nanoseconds since the epoch, in decimal. */
export const Nanos = Schema.String;

/** A span's, a log's or a resource's attributes, as OTLP has them, their values as JSON. */
export const Attributes = Schema.Record(Schema.String, Schema.Unknown);
export type Attributes = typeof Attributes.Type;

export const SpanStatus = Schema.Literals(["unset", "ok", "error"]);
export type SpanStatus = typeof SpanStatus.Type;

export const SpanKind = Schema.Literals(["internal", "server", "client", "producer", "consumer"]);
export type SpanKind = typeof SpanKind.Type;

export const SpanEvent = Schema.Struct({
  name: Schema.String,
  timeNs: Nanos,
  attributes: Attributes,
});
export type SpanEvent = typeof SpanEvent.Type;

export const SpanLink = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  attributes: Attributes,
});
export type SpanLink = typeof SpanLink.Type;

/** A span as a list has it: its columns, without its attributes. */
export const SpanRow = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optionalKey(Schema.String),
  name: Schema.String,
  kind: SpanKind,
  service: Schema.String,
  startNs: Nanos,
  durationNs: Schema.Number,
  status: SpanStatus,
  statusMessage: Schema.optionalKey(Schema.String),
  /** The issue its error is of. */
  issue: Schema.optionalKey(Schema.String),
  // Of Nest and of `gen_ai`, where the span has them.
  run: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  inputTokens: Schema.optionalKey(Schema.Number),
  outputTokens: Schema.optionalKey(Schema.Number),
  cachedTokens: Schema.optionalKey(Schema.Number),
  /** US dollars. */
  cost: Schema.optionalKey(Schema.Number),
});
export type SpanRow = typeof SpanRow.Type;

export const SpanDetail = Schema.Struct({
  ...SpanRow.fields,
  scope: Schema.optionalKey(Schema.String),
  attributes: Attributes,
  resource: Attributes,
  events: Schema.Array(SpanEvent),
  links: Schema.Array(SpanLink),
});
export type SpanDetail = typeof SpanDetail.Type;

/** `trace` (1-4), `debug` (5-8), `info` (9-12), `warn` (13-16), `error` (17-20), `fatal` (21-24). */
export const Severity = Schema.Literals(["trace", "debug", "info", "warn", "error", "fatal"]);
export type Severity = typeof Severity.Type;

export const LogRow = Schema.Struct({
  id: Schema.Number,
  timeNs: Nanos,
  severity: Severity,
  service: Schema.String,
  body: Schema.String,
  traceId: Schema.optionalKey(Schema.String),
  spanId: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  issue: Schema.optionalKey(Schema.String),
  attributes: Attributes,
});
export type LogRow = typeof LogRow.Type;

/** A page: `next` is given back as `cursor` for what follows, and is left out on the last. */
const pageOf = <S extends Schema.Top>(item: S) =>
  Schema.Struct({ items: Schema.Array(item), next: Schema.optionalKey(Schema.String) });

export const SpanPage = pageOf(SpanRow);
export type SpanPage = typeof SpanPage.Type;
export const LogPage = pageOf(LogRow);
export type LogPage = typeof LogPage.Type;

/** A whole trace: its spans by when they began, and its logs. */
export const Trace = Schema.Struct({
  traceId: Schema.String,
  startNs: Nanos,
  durationNs: Schema.Number,
  services: Schema.Array(Schema.String),
  spans: Schema.Array(SpanDetail),
  logs: Schema.Array(LogRow),
  /** Set when it has more spans than were given. */
  truncated: Schema.optionalKey(Schema.Boolean),
});
export type Trace = typeof Trace.Type;

export const IssueStatus = Schema.Literals(["open", "regressed", "resolved", "ignored"]);
export type IssueStatus = typeof IssueStatus.Type;

export const Issue = Schema.Struct({
  /** Its fingerprint. */
  id: Schema.String,
  status: IssueStatus,
  type: Schema.String,
  message: Schema.String,
  service: Schema.String,
  /** The first frame of the caller's own code, where the error had a stack. */
  culprit: Schema.optionalKey(Schema.String),
  count: Schema.Number,
  /** How many users, and how many runs, it reached. */
  users: Schema.Number,
  runs: Schema.Number,
  firstSeenNs: Nanos,
  lastSeenNs: Nanos,
  lastTraceId: Schema.optionalKey(Schema.String),
  lastSpanId: Schema.optionalKey(Schema.String),
});
export type Issue = typeof Issue.Type;

export const IssueDetail = Schema.Struct({
  ...Issue.fields,
  stack: Schema.optionalKey(Schema.String),
  /** How often it was seen in each of the last buckets, oldest first. */
  trend: Schema.Array(Schema.Struct({ startNs: Nanos, count: Schema.Number })),
  /** The last places it was seen in. */
  samples: Schema.Array(SpanRow),
});
export type IssueDetail = typeof IssueDetail.Type;

/** A point of a metric. A histogram has `count`, `sum`, `bounds` and `buckets`. */
export const MetricPoint = Schema.Struct({
  timeNs: Nanos,
  value: Schema.optionalKey(Schema.Number),
  count: Schema.optionalKey(Schema.Number),
  sum: Schema.optionalKey(Schema.Number),
  bounds: Schema.optionalKey(Schema.Array(Schema.Number)),
  buckets: Schema.optionalKey(Schema.Array(Schema.Number)),
});
export type MetricPoint = typeof MetricPoint.Type;

export const MetricSeries = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["gauge", "sum", "histogram"]),
  unit: Schema.optionalKey(Schema.String),
  service: Schema.String,
  attributes: Attributes,
  points: Schema.Array(MetricPoint),
});
export type MetricSeries = typeof MetricSeries.Type;

/** How often each value of an attribute is there, for filters. */
export const Facet = Schema.Struct({
  key: Schema.String,
  values: Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.Number })),
});
export type Facet = typeof Facet.Type;

/** Latency over time: percentiles in each bucket, and how many spans are in each cell. */
export const Latency = Schema.Struct({
  bucketNs: Schema.Number,
  /** The upper bounds of the heatmap's rows, in nanoseconds, lowest first; the last has none. */
  bounds: Schema.Array(Schema.Number),
  buckets: Schema.Array(
    Schema.Struct({
      startNs: Nanos,
      count: Schema.Number,
      errors: Schema.Number,
      p50: Schema.Number,
      p95: Schema.Number,
      p99: Schema.Number,
      /** One count for each of `bounds`, and one past the last. */
      cells: Schema.Array(Schema.Number),
    }),
  ),
});
export type Latency = typeof Latency.Type;

/** What the spans of a selection have that the others do not. */
export const Outliers = Schema.Struct({
  /** Spans in the selection, and beside it. */
  selected: Schema.Number,
  baseline: Schema.Number,
  factors: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      value: Schema.String,
      selected: Schema.Number,
      baseline: Schema.Number,
      /** The value's share of each, 0 to 1. */
      selectedShare: Schema.Number,
      baselineShare: Schema.Number,
      /** `selectedShare - baselineShare`: what they are ordered by. */
      score: Schema.Number,
    }),
  ),
});
export type Outliers = typeof Outliers.Type;

/** Who calls whom, from the spans whose parent is of another service, or of another model or tool. */
export const ServiceMap = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(["service", "model", "tool"]),
      label: Schema.String,
      calls: Schema.Number,
      errors: Schema.Number,
      p95: Schema.Number,
    }),
  ),
  edges: Schema.Array(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      calls: Schema.Number,
      errors: Schema.Number,
      p95: Schema.Number,
    }),
  ),
});
export type ServiceMap = typeof ServiceMap.Type;

const AiTotals = {
  calls: Schema.Number,
  errors: Schema.Number,
  p50: Schema.Number,
  p95: Schema.Number,
};

/** What models and tools did. */
export const AiView = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      model: Schema.String,
      ...AiTotals,
      inputTokens: Schema.Number,
      outputTokens: Schema.Number,
      cachedTokens: Schema.Number,
      cost: Schema.Number,
    }),
  ),
  tools: Schema.Array(Schema.Struct({ tool: Schema.String, ...AiTotals })),
});
export type AiView = typeof AiView.Type;

/** A judgement of a span, a run or a trace: a check's, a person's, an evaluation's. */
export const Score = Schema.Struct({
  id: Schema.String,
  traceId: Schema.String,
  spanId: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  name: Schema.String,
  value: Schema.Number,
  comment: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  timeNs: Nanos,
});
export type Score = typeof Score.Type;

export const ScoreInput = Schema.Struct({
  /** The trace, or a run, whose trace it is. */
  traceId: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  spanId: Schema.optionalKey(Schema.String),
  name: Schema.String,
  value: Schema.Number,
  comment: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
});
export type ScoreInput = typeof ScoreInput.Type;

/** What was kept, and what was not: how full the store is, and what was let go. */
export const TelemetryStatus = Schema.Struct({
  spans: Schema.Number,
  logs: Schema.Number,
  metrics: Schema.Number,
  issues: Schema.Number,
  queued: Schema.Number,
  /** Records let go of since the process began, because the queue was full. */
  dropped: Schema.Number,
  retentionDays: Schema.Number,
});
export type TelemetryStatus = typeof TelemetryStatus.Type;

/** One frame of `/telemetry/stream`. */
export const LiveEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("span"), span: SpanRow }),
  Schema.Struct({ type: Schema.Literal("log"), log: LogRow }),
  Schema.Struct({ type: Schema.Literal("issue"), issue: Issue }),
]);
export type LiveEvent = typeof LiveEvent.Type;

/**
 * What the lists, the charts and the outliers take, as a query string's text. A time is an ISO
 * date, or how long ago (`1h`, `15m`, `7d`). `attr` is `key=value`, as often as wanted.
 */
export const Filter = Schema.Struct({
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  service: Schema.optionalKey(Schema.String),
  /** A span's name. */
  name: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(SpanStatus),
  severity: Schema.optionalKey(Severity),
  /** Words in a log's text, or in a span's name. */
  q: Schema.optionalKey(Schema.String),
  traceId: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  issue: Schema.optionalKey(Schema.String),
  /** Durations, in milliseconds. */
  minMs: Schema.optionalKey(Schema.Number),
  maxMs: Schema.optionalKey(Schema.Number),
  attr: Schema.optionalKey(Schema.Array(Schema.String)),
  limit: Schema.optionalKey(Schema.Int),
  cursor: Schema.optionalKey(Schema.String),
});
export type Filter = typeof Filter.Type;

// --- beside the contract the components are built on -------------------------------------------

export const IssuePage = pageOf(Issue);
export type IssuePage = typeof IssuePage.Type;
export const MetricPage = pageOf(MetricSeries);
export type MetricPage = typeof MetricPage.Type;
export const ScorePage = pageOf(Score);
export type ScorePage = typeof ScorePage.Type;

/** What the issues are asked with: `state` is an issue's, as `status` is a span's. */
export const IssueFilter = Schema.Struct({
  ...Filter.fields,
  state: Schema.optionalKey(IssueStatus),
});
export type IssueFilter = typeof IssueFilter.Type;

/**
 * What the outliers are asked with. The filter is the selection; it is compared with the other
 * spans from `baseFrom` to `baseTo` that are of the same service, name and the like, whatever their
 * time, duration or status. Without them: the selection's own time and as much on each side of it.
 */
export const OutliersFilter = Schema.Struct({
  ...Filter.fields,
  baseFrom: Schema.optionalKey(Schema.String),
  baseTo: Schema.optionalKey(Schema.String),
});
export type OutliersFilter = typeof OutliersFilter.Type;
