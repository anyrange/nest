// What this process tells of itself: a tracer, a logger and the metrics of Effect, each into the
// ingest pipeline and never through HTTP. A span is handed over as it ends and made a record later,
// where the batch is written, so that what is traced waits for nothing.
//
// Telemetry does not trace itself: spans and logs of a request to its own routes, and all that is
// within one, are left out.
import * as Cause from "effect/Cause";
import { Clock } from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { CurrentLogAnnotations, CurrentLogSpans } from "effect/References";
import type * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import type * as Ingest from "./Ingest.ts";
import { severityNumber } from "./Records.ts";
import type { LogRecord, MetricRecord, SpanEvent, SpanRecord } from "./Records.ts";
import type { Attributes } from "./Schemas.ts";

/** How often the metrics are read. */
const METRICS = Duration.seconds(30);
/** How deep a value may be in another. */
const MAX_DEPTH = 8;
const MAX_ERRORS = 4;

/** The routes of telemetry and of the page that reads it, wherever they are mounted. */
const OWN = /\/(?:otlp\/v1\/(?:traces|logs|metrics)|(?:telemetry|console)(?:\/[^?#]*)?)(?:[?#]|$)/;

type JsonAttributes = { readonly [key: string]: Schema.Json };

/** One that says itself what it is as JSON: a date, a URL, a secret that hides. */
interface SaysJson {
  readonly toJSON: () => Schema.Json;
}
const saysJson = (value: unknown): value is SaysJson =>
  Predicate.hasProperty(value, "toJSON") && Predicate.isFunction(value.toJSON);

/** What an attribute may be as JSON has it. */
const plain = (value: unknown, depth = 0): Schema.Json => {
  switch (typeof value) {
    case "string":
    case "boolean": {
      return value;
    }
    case "number": {
      return Number.isFinite(value) ? value : String(value);
    }
    case "bigint": {
      return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    }
    case "undefined": {
      return null;
    }
    case "object": {
      break;
    }
    default: {
      return String(value);
    }
  }
  if (value === null) {
    return null;
  }
  if (value instanceof Error) {
    return value.message === "" ? value.name : `${value.name}: ${value.message}`;
  }
  if (depth >= MAX_DEPTH) {
    return "…";
  }
  if (Array.isArray(value)) {
    return value.map((item) => plain(item, depth + 1));
  }
  if (saysJson(value)) {
    return plain(value.toJSON(), depth + 1);
  }
  return plainAttributes(Object.entries(value), depth + 1);
};

const plainAttributes = (
  entries: Iterable<readonly [string, unknown]>,
  depth = 0,
): JsonAttributes => {
  const attributes: Array<readonly [string, Schema.Json]> = [];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      attributes.push([key, plain(value, depth)]);
    }
  }
  return Object.fromEntries(attributes);
};

/** What says whose a span is: what is within it is that one's too. */
const INHERITED = ["nest.run.id", "gen_ai.conversation.id", "nest.project"] as const;

/** A span and those it is in, the innermost first, as far as they are of this process. */
function* ancestry(from: Tracer.AnySpan | undefined): Generator<Tracer.Span> {
  let span = from;
  while (span !== undefined && span._tag === "Span") {
    yield span;
    span = Option.getOrUndefined(span.parent);
  }
}

/** Whether a span is of a request to telemetry's own routes, or within one. */
const isOwn = (span: Tracer.AnySpan | undefined): boolean => {
  for (const { kind, attributes } of ancestry(span)) {
    const path = kind === "server" ? attributes.get("url.path") : undefined;
    if (typeof path === "string" && OWN.test(path)) {
      return true;
    }
  }
  return false;
};

/** The attributes with the run, the thread and the project of the spans it is in. */
const inheriting = (attributes: Attributes, span: Tracer.AnySpan | undefined): Attributes => {
  const inherited: Array<readonly [string, unknown]> = [];
  for (const key of INHERITED) {
    if (attributes[key] !== undefined) {
      continue;
    }
    for (const { attributes: outer } of ancestry(span)) {
      const value = outer.get(key);
      if (value !== undefined) {
        inherited.push([key, plain(value)]);
        break;
      }
    }
  }
  return inherited.length === 0 ? attributes : { ...attributes, ...Object.fromEntries(inherited) };
};

const exceptionOf = (error: Error): Attributes => ({
  "exception.type": error.name,
  "exception.message": error.message,
  // One that is its heading alone tells of no place.
  ...(error.stack === undefined || error.stack.trim() === `${error.name}: ${error.message}`
    ? {}
    : { "exception.stacktrace": error.stack }),
});

/** The failures of a cause; none for one that was only interrupted. */
const errorsOf = (cause: Cause.Cause<unknown>): ReadonlyArray<Error> =>
  Cause.hasInterruptsOnly(cause)
    ? []
    : Cause.prettyErrors(cause, { includeCauseInStack: true }).slice(0, MAX_ERRORS);

const recordOf = (span: LocalSpan, resource: Attributes): SpanRecord | undefined => {
  const { status } = span;
  if (status._tag !== "Ended" || isOwn(span)) {
    return undefined;
  }
  const { exit, startTime, endTime } = status;
  const given = inheriting(plainAttributes(span.attributes), Option.getOrUndefined(span.parent));
  const errors = exit._tag === "Failure" ? errorsOf(exit.cause) : [];
  const [first] = errors;
  const interrupted = exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause);
  return {
    signal: "span",
    traceId: span.traceId.toLowerCase().padStart(32, "0"),
    spanId: span.spanId.toLowerCase(),
    ...(Option.isSome(span.parent) ? { parentSpanId: span.parent.value.spanId.toLowerCase() } : {}),
    name: span.name,
    kind: span.kind,
    startNs: startTime,
    endNs: endTime,
    status: first === undefined ? "unset" : "error",
    ...(first === undefined ? {} : { statusMessage: first.message }),
    scope: "effect",
    attributes: {
      ...(first === undefined ? {} : { "error.type": first.name }),
      ...given,
      ...(interrupted ? { "nest.interrupted": true } : {}),
    },
    resource,
    events: [
      ...span.events.map(([name, timeNs, attributes]): SpanEvent => ({
        name,
        timeNs,
        attributes: plainAttributes(Object.entries(attributes)),
      })),
      // The one that failed it last, as those who read the last exception take it for the cause.
      ...errors.toReversed().map((error) => ({
        name: "exception",
        timeNs: endTime,
        attributes: exceptionOf(error),
      })),
    ],
    links: span.links.map((link) => ({
      traceId: link.span.traceId,
      spanId: link.span.spanId,
      attributes: plainAttributes(Object.entries(link.attributes)),
    })),
  };
};

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0];

/**
 * Effect's own span, which tells of itself as it ends. Where the host has a tracer of its own
 * (an exporter to somewhere else), each is that one's span too, by the same ids.
 */
class LocalSpan extends Tracer.NativeSpan {
  private readonly ended: (span: LocalSpan) => void;
  readonly host: Tracer.Span | undefined;
  /** As the host's tracer decides, where there is one: a trace is kept whole, or in neither. */
  override readonly sampled: boolean;
  constructor(
    options: SpanOptions,
    ended: (span: LocalSpan) => void,
    hosts: Tracer.Tracer | undefined,
  ) {
    super(options);
    locals.add(this);
    this.ended = ended;
    // The host's tracer knows its own spans, not these.
    this.host = hosts?.span({
      ...options,
      parent: Option.map(options.parent, (parent) =>
        isLocal(parent) ? (parent.host ?? parent) : parent,
      ),
    });
    this.sampled = this.host?.sampled ?? options.sampled;
    if (this.host !== undefined) {
      this._traceId = this.host.traceId;
      this._spanId = this.host.spanId;
    }
  }
  override attribute(key: string, value: unknown): void {
    super.attribute(key, value);
    this.host?.attribute(key, value);
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- as Effect's own span has it.
  override event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    super.event(name, startTime, attributes);
    this.host?.event(name, startTime, attributes);
  }
  override addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    super.addLinks(links);
    this.host?.addLinks(links);
  }
  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") {
      return;
    }
    super.end(endTime, exit);
    this.host?.end(endTime, exit);
    if (this.sampled) {
      this.ended(this);
    }
  }
}

const locals = new WeakSet<Tracer.AnySpan>();
const isLocal = (span: Tracer.AnySpan): span is LocalSpan => locals.has(span);

const tracer = (
  ingest: Ingest.Ingest,
  resource: Attributes,
  hosts: Tracer.Tracer | undefined,
): Tracer.Tracer => {
  const ended = (span: LocalSpan) => {
    ingest.tell(() => recordOf(span, resource));
  };
  return Tracer.make({
    span: (options) => new LocalSpan(options, ended, hosts),
    // The host's may have what an Effect calls know the span it is in.
    ...(hosts?.context === undefined ? {} : { context: hosts.context }),
  });
};

const SEVERITIES: Readonly<Record<LogLevel.LogLevel, number>> = {
  All: severityNumber("trace"),
  Trace: severityNumber("trace"),
  Debug: severityNumber("debug"),
  Info: severityNumber("info"),
  Warn: severityNumber("warn"),
  Error: severityNumber("error"),
  Fatal: severityNumber("fatal"),
  None: severityNumber("info"),
};

const wordsOf = (message: unknown): string => {
  const parts = Array.isArray(message) ? message : [message];
  return parts
    .map((part: unknown) => {
      // A cause among them is an exception, below.
      const value = Cause.isCause(part) ? Cause.pretty(part) : plain(part);
      return typeof value === "string" ? value : JSON.stringify(value);
    })
    .join(" ");
};

const logger = (ingest: Ingest.Ingest, resource: Attributes): Logger.Logger<unknown, void> =>
  Logger.make(({ cause, date, fiber, logLevel, message }) => {
    // Not `date`, which has milliseconds alone: a log would come before the span whose failure it
    // tells of, and the failure be counted for both.
    const timeNs = fiber.getRef(Clock).currentTimeNanosUnsafe();
    const span = fiber.cache.span;
    const annotations = fiber.getRef(CurrentLogAnnotations);
    const logSpans = fiber.getRef(CurrentLogSpans);
    const at = date.getTime();
    ingest.tell((): LogRecord | undefined => {
      const path = annotations["http.url"];
      if ((typeof path === "string" && OWN.test(path)) || isOwn(span)) {
        return undefined;
      }
      const parts: ReadonlyArray<unknown> = Array.isArray(message) ? message : [message];
      const causes = [cause, ...parts.filter(Cause.isCause)];
      const [error] = causes.flatMap(errorsOf);
      return {
        signal: "log",
        timeNs,
        severity: SEVERITIES[logLevel],
        body: wordsOf(message),
        ...(span === undefined
          ? {}
          : {
              traceId: span.traceId.toLowerCase().padStart(32, "0"),
              spanId: span.spanId.toLowerCase(),
            }),
        attributes: inheriting(
          {
            ...plainAttributes(Object.entries(annotations)),
            ...Object.fromEntries(
              logSpans.map(([label, since]) => [`log.span.${label}`, at - since]),
            ),
            ...(error === undefined ? {} : exceptionOf(error)),
          },
          span,
        ),
        resource,
      };
    });
  });

const UNITS: Readonly<Record<string, string>> = {
  nanoseconds: "ns",
  microseconds: "us",
  milliseconds: "ms",
  seconds: "s",
  bytes: "By",
};

/** What each metric of the registry comes to now. */
const pointsOf = (
  snapshot: Metric.Metric.Snapshot,
  timeNs: bigint,
  resource: Attributes,
): ReadonlyArray<MetricRecord> => {
  const { unit = "", ...attributes } = snapshot.attributes ?? {};
  const base = {
    signal: "metric",
    name: snapshot.id,
    ...(unit === "" ? {} : { unit: UNITS[unit] ?? unit }),
    delta: false,
    timeNs,
    attributes,
    resource,
  } as const;
  switch (snapshot.type) {
    case "Counter": {
      return [{ ...base, kind: "sum", value: Number(snapshot.state.count) }];
    }
    case "Gauge": {
      return [{ ...base, kind: "gauge", value: Number(snapshot.state.value) }];
    }
    case "Frequency": {
      return [...snapshot.state.occurrences].map(([key, count]) => ({
        ...base,
        kind: "sum",
        value: count,
        attributes: { ...attributes, key },
      }));
    }
    case "Histogram": {
      const { count, sum } = snapshot.state;
      const buckets = snapshot.state.buckets.filter(([bound]) => Number.isFinite(bound));
      // Each has all up to its bound: what is between two is their difference.
      const upTo = [...buckets.map(([, seen]) => seen), count];
      return [
        {
          ...base,
          kind: "histogram",
          count,
          sum,
          bounds: buckets.map(([bound]) => bound),
          buckets: upTo.map((seen, index) => seen - (upTo[index - 1] ?? 0)),
        },
      ];
    }
    case "Summary": {
      const { count, sum } = snapshot.state;
      return [{ ...base, kind: "histogram", count, sum }];
    }
  }
};

/** Reads the metrics every so often, and once more at the end; one that stands still is left out. */
const metrics = (ingest: Ingest.Ingest, resource: Attributes) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const clock = yield* Clock;
    const last = new Map<string, string>();
    const tell = Effect.sync(() => {
      const timeNs = clock.currentTimeNanosUnsafe();
      for (const snapshot of Metric.snapshotUnsafe(context)) {
        for (const point of pointsOf(snapshot, timeNs, resource)) {
          const series = JSON.stringify([point.name, point.kind, point.attributes]);
          const state = JSON.stringify([point.value, point.count, point.sum]);
          if (last.get(series) !== state) {
            last.set(series, state);
            ingest.tell(() => point);
          }
        }
      }
    });
    yield* Effect.addFinalizer(() => tell);
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(METRICS), tell)));
  });

/**
 * The tracer of this process, with the one it has, a logger beside those it has, and its metrics. `service` is what it
 * goes by.
 */
export const layer = (ingest: Ingest.Ingest, service: string): Layer.Layer<never> => {
  const resource: Attributes = { "service.name": service, "telemetry.sdk.name": "effect" };
  return Layer.mergeAll(
    Layer.effect(
      Tracer.Tracer,
      Effect.map(Effect.tracer, (current) =>
        tracer(ingest, resource, current === Tracer.nativeTracer ? undefined : current),
      ),
    ),
    Logger.layer([logger(ingest, resource)], { mergeWithExisting: true }),
    Layer.effectDiscard(metrics(ingest, resource)),
  );
};
