// Telemetry as the components take it: spans and logs in OpenTelemetry's terms, as plain JSON.
// A time is a decimal string of nanoseconds since the epoch, which a number cannot hold; a duration
// is a number of nanoseconds.
import { formatDuration } from "@/lib/agent-format";

/** Whatever was recorded, by its name: the components show it and read nothing from it unchecked. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- anyone may record anything under any name
export type Attributes = { readonly [key: string]: unknown };

export type SpanStatus = "unset" | "ok" | "error";

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly service: string;
  readonly startNs: string;
  /** Without one it is still going. */
  readonly durationNs?: number | undefined;
  readonly status: SpanStatus;
  readonly statusMessage?: string | undefined;
  /** `gen_ai.operation.name`: `invoke_agent`, `chat`, `execute_tool`. */
  readonly operation?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly tool?: string | undefined;
  readonly run?: string | undefined;
  readonly thread?: string | undefined;
  readonly project?: string | undefined;
  readonly user?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  /** Of the input, what was read from the cache. */
  readonly cachedTokens?: number | undefined;
  /** US dollars. */
  readonly cost?: number | undefined;
}

export interface SpanDetail extends Span {
  readonly scope?: string | undefined;
  readonly attributes: Attributes;
  readonly resource: Attributes;
  readonly events: ReadonlyArray<{
    readonly name: string;
    readonly timeNs: string;
    readonly attributes: Attributes;
  }>;
  readonly links: ReadonlyArray<{
    readonly traceId: string;
    readonly spanId: string;
    readonly attributes: Attributes;
  }>;
}

/** From the least to the worst. */
export const SEVERITIES = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Log {
  readonly id: number | string;
  readonly timeNs: string;
  readonly severity: Severity;
  readonly service: string;
  readonly body: string;
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly run?: string | undefined;
  readonly attributes: Attributes;
}

/** Whether a log is as bad as `least`, or worse. */
export const atLeast = (severity: Severity, least: Severity): boolean =>
  SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(least);

const MS = 1_000_000n;

/** Milliseconds since the epoch, for a `Date`. */
export const toEpochMs = (ns: string): number => Number(BigInt(ns) / MS);

/** Milliseconds from one time to another, with their fraction. */
export const msBetween = (from: string, to: string): number =>
  Number(BigInt(to) - BigInt(from)) / 1e6;

/** Which of two times is the earlier, for a sort. */
export const compareNs = (left: string, right: string): number => {
  const between = BigInt(left) - BigInt(right);
  return between < 0n ? -1 : between > 0n ? 1 : 0;
};

/** "640ns", "85µs", "4.2ms", then as every other duration: "41s", "3h 2m". */
export const formatNs = (ns: number): string => {
  if (ns < 1000) {
    return `${Math.max(0, Math.round(ns))}ns`;
  }
  if (ns < 999_500) {
    return `${Math.round(ns / 1000)}µs`;
  }
  return ns < 9_950_000
    ? `${Number((ns / 1e6).toFixed(1))}ms`
    : formatDuration(ns / 1e6).replace(".0s", "s");
};

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The time of day, to the millisecond: "10:42:07.318". */
export const formatClock = (ns: string): string => clock.format(toEpochMs(ns));

/** "Dec 24", or nothing on the day of `now`. */
export const formatDay = (ns: string, now: number): string | undefined => {
  const at = day.format(toEpochMs(ns));
  return at === day.format(now) ? undefined : at;
};

/** What a span is of, which its icon and its color say. */
export type SpanKind = "run" | "model" | "tool" | "wait" | "step" | "other";

const OPERATIONS: { readonly [operation: string]: SpanKind | undefined } = {
  invoke_agent: "run",
  create_agent: "run",
  chat: "model",
  text_completion: "model",
  generate_content: "model",
  embeddings: "model",
  execute_tool: "tool",
};

/** Told from the operation `gen_ai` names, and from the span's own name without one. */
export const spanKind = ({ operation, name }: Pick<Span, "operation" | "name">): SpanKind => {
  const known = OPERATIONS[operation ?? ""] ?? OPERATIONS[name];
  if (known !== undefined) {
    return known;
  }
  if (/\b(?:wait|sleep|paused?|queued?)\b/i.test(name)) {
    return "wait";
  }
  if (/\b(?:run|attempt|agent|delegate)\b/i.test(name)) {
    return "run";
  }
  return /\b(?:step|phase|job|task|workflow)\b/i.test(name) ? "step" : "other";
};

/** What a span is called in a list: its tool, its model, or its name. */
export const spanLabel = (span: Pick<Span, "operation" | "name" | "tool" | "model">): string => {
  const kind = spanKind(span);
  return (kind === "tool" ? span.tool : kind === "model" ? span.model : undefined) ?? span.name;
};
