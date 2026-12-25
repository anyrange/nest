// What telemetry is between where it comes from (OTLP, this process) and the store: a span, a log
// or a point of a metric, whoever sent it and in whatever encoding. Times are nanoseconds since
// the epoch as bigints, which numbers cannot hold.
import * as Predicate from "effect/Predicate";

import type { Attributes, IssueStatus, SpanKind, SpanStatus } from "./Schemas.ts";
import { Severity } from "./Schemas.ts";

export interface SpanEvent {
  readonly name: string;
  readonly timeNs: bigint;
  readonly attributes: Attributes;
}

export interface SpanLink {
  readonly traceId: string;
  readonly spanId: string;
  readonly attributes: Attributes;
}

export interface SpanRecord {
  readonly signal: "span";
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly status: SpanStatus;
  readonly statusMessage?: string | undefined;
  /** The library that made it. */
  readonly scope?: string | undefined;
  readonly attributes: Attributes;
  readonly resource: Attributes;
  readonly events: ReadonlyArray<SpanEvent>;
  readonly links: ReadonlyArray<SpanLink>;
}

export interface LogRecord {
  readonly signal: "log";
  readonly timeNs: bigint;
  /** OTLP's number, 1 to 24. */
  readonly severity: number;
  readonly body: string;
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly attributes: Attributes;
  readonly resource: Attributes;
}

export type MetricKind = "gauge" | "sum" | "histogram";

/** One point of one series. */
export interface MetricRecord {
  readonly signal: "metric";
  readonly name: string;
  readonly kind: MetricKind;
  readonly unit?: string | undefined;
  /** Whether the point is what came since the one before, and not all since the start. */
  readonly delta: boolean;
  readonly timeNs: bigint;
  readonly value?: number | undefined;
  readonly count?: number | undefined;
  readonly sum?: number | undefined;
  readonly bounds?: ReadonlyArray<number> | undefined;
  readonly buckets?: ReadonlyArray<number> | undefined;
  readonly attributes: Attributes;
  readonly resource: Attributes;
}

export type TelemetryRecord = SpanRecord | LogRecord | MetricRecord;

/** An error as an issue is made of it. */
export interface ErrorSeen {
  /** The issue's id: its fingerprint. */
  readonly issue: string;
  readonly type: string;
  readonly message: string;
  readonly culprit?: string | undefined;
  readonly stack?: string | undefined;
}

/** What the store looks for by column, out of a record's attributes. */
export interface Columns {
  readonly service: string;
  readonly run?: string | undefined;
  readonly thread?: string | undefined;
  readonly project?: string | undefined;
  readonly operation?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly tool?: string | undefined;
  readonly user?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly cost?: number | undefined;
  /** What the span is a call of, for the service map: `model:...`, `tool:...` or `service:...`. */
  readonly node: string;
}

/** A record ready to be written. */
export type Entry =
  | { readonly record: SpanRecord; readonly columns: Columns; readonly error?: ErrorSeen }
  | { readonly record: LogRecord; readonly columns: Columns; readonly error?: ErrorSeen }
  | { readonly record: MetricRecord; readonly columns: Columns };

/** The latest time SQLite's integers hold. */
const LATEST = 2n ** 63n - 1n;

/** A time as the store keeps it: never one its integers cannot hold. */
export const clampNs = (time: bigint): bigint => (time < 0n ? 0n : time > LATEST ? LATEST : time);

export const nanosOf = (millis: number): bigint => BigInt(Math.trunc(millis)) * 1_000_000n;

// --- severity --------------------------------------------------------------------------------

const SEVERITIES = Severity.literals;

/** The name of OTLP's number: four numbers to a name. None (0) is `info`. */
export const severityOf = (number: number): Severity =>
  number < 1 ? "info" : (SEVERITIES[Math.min(5, Math.floor((number - 1) / 4))] ?? "info");

/** The first of a severity's four numbers. */
export const severityNumber = (severity: Severity): number => SEVERITIES.indexOf(severity) * 4 + 1;

/** From here a log is an error. */
export const ERROR = severityNumber("error");

// --- issues ----------------------------------------------------------------------------------

/** What an issue becomes when it is seen again, at a time after it was resolved. */
export const seenAgain = (status: IssueStatus): IssueStatus =>
  status === "resolved" ? "regressed" : status;

// --- columns ---------------------------------------------------------------------------------

const MAX_COLUMN = 512;

const textIn = (attributes: Attributes, ...keys: ReadonlyArray<string>): string | undefined => {
  for (const key of keys) {
    const value = attributes[key];
    if (typeof value === "string" && value !== "") {
      return value.slice(0, MAX_COLUMN);
    }
    if (typeof value === "number") {
      return String(value);
    }
  }
  return undefined;
};

const numberIn = (attributes: Attributes, ...keys: ReadonlyArray<string>): number | undefined => {
  for (const key of keys) {
    const value = attributes[key];
    const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (Predicate.isNumber(number) && Number.isFinite(number)) {
      return number;
    }
  }
  return undefined;
};

const countIn = (attributes: Attributes, ...keys: ReadonlyArray<string>): number | undefined => {
  const number = numberIn(attributes, ...keys);
  return number === undefined ? undefined : Math.max(0, Math.trunc(number));
};

/** The operations that ask a model, of `gen_ai.operation.name`. */
const MODEL_CALLS = new Set(["chat", "text_completion", "generate_content", "embeddings"]);

export const serviceOf = (resource: Attributes): string =>
  textIn(resource, "service.name") ?? "unknown";

export const columnsOf = (attributes: Attributes, resource: Attributes): Columns => {
  const service = serviceOf(resource);
  const operation = textIn(attributes, "gen_ai.operation.name");
  const provider = textIn(attributes, "gen_ai.provider.name", "gen_ai.system");
  const model = textIn(attributes, "gen_ai.request.model", "gen_ai.response.model");
  const tool = textIn(attributes, "gen_ai.tool.name");
  const node =
    tool !== undefined && (operation === undefined || operation === "execute_tool")
      ? `tool:${tool}`
      : model !== undefined && operation !== undefined && MODEL_CALLS.has(operation)
        ? `model:${provider === undefined ? "" : `${provider}/`}${model}`
        : `service:${service}`;
  return {
    service,
    operation,
    provider,
    model,
    tool,
    node,
    run: textIn(attributes, "nest.run.id"),
    thread: textIn(attributes, "gen_ai.conversation.id"),
    project: textIn(attributes, "nest.project"),
    user: textIn(attributes, "user.id", "enduser.id"),
    inputTokens: countIn(attributes, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens"),
    outputTokens: countIn(
      attributes,
      "gen_ai.usage.output_tokens",
      "gen_ai.usage.completion_tokens",
    ),
    cachedTokens: countIn(
      attributes,
      "gen_ai.usage.cached_tokens",
      "gen_ai.usage.cache_read_input_tokens",
      "gen_ai.usage.cache_read.input_tokens",
    ),
    cost: numberIn(attributes, "gen_ai.usage.cost"),
  };
};
