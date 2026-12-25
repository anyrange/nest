// `nest/opentelemetry`: a Nest told of in the OpenTelemetry its host has already: the SDK that is
// registered with `@opentelemetry/api`, whichever it is and wherever it sends, or a tracer and a meter
// of the host's own.
//
// ```ts
// import { createNest } from "nest";
// import { opentelemetry } from "nest/opentelemetry";
//
// const nest = createNest({ observability: opentelemetry() });
// ```
//
// What is dispatched within a span of the host is beneath it, and what a tool or a job of the host
// does is beneath the span of its call, its instrumented libraries too. Only this module loads
// `@opentelemetry/api`. A host with no SDK needs none: `nest/otlp` sends by itself.
import {
  context,
  isSpanContextValid,
  metrics,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import type {
  AttributeValue,
  Attributes,
  Context as OtelContext,
  HrTime,
  Link,
  Meter,
  Span as OtelSpan,
  Tracer as OtelTracer,
} from "@opentelemetry/api";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Tracer from "effect/Tracer";

import { make, Recorder } from "@nest/core/Observability";
import type { Instrument, Observability } from "@nest/core/Observability";

export type { Observability } from "@nest/core/Observability";

export interface OpenTelemetryOptions {
  /** Default: `nest` of the tracer provider that is registered. */
  readonly tracer?: OtelTracer;
  /** Default: `nest` of the meter provider that is registered. */
  readonly meter?: Meter;
}

/** The names of the options, for one that is misspelt to be refused. */
const OPTIONS = { tracer: true, meter: true } satisfies Record<keyof OpenTelemetryOptions, true>;

const NAME = "nest";

const KINDS = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
} satisfies Record<Tracer.SpanKind, SpanKind>;

const timeOf = (nanos: bigint): HrTime => [
  Number(nanos / 1_000_000_000n),
  Number(nanos % 1_000_000_000n),
];

/** A value as OpenTelemetry takes one: what is no text, number or boolean as JSON. */
const valueOf = (value: unknown): AttributeValue => {
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean": {
      return value;
    }
    case "object": {
      if (Array.isArray(value) && value.every(Predicate.isString)) {
        return value;
      }
      try {
        return JSON.stringify(value);
      } catch {
        return "[object]";
      }
    }
    default: {
      return String(value);
    }
  }
};

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- as Effect's spans have them.
const attributesOf = (attributes: Readonly<Record<string, unknown>> | undefined): Attributes =>
  Object.fromEntries(
    Object.entries(attributes ?? {}).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, valueOf(value)]],
    ),
  );

/** OpenTelemetry's span of each of Effect's that is one. */
const owned = new WeakMap<object, OtelSpan>();

/** OpenTelemetry's own span of `span`, or of the one a store's tells of itself as its `host`. */
const ownOf = (span: Tracer.AnySpan): OtelSpan | undefined =>
  owned.get(span) ??
  (Predicate.hasProperty(span, "host") && Predicate.isObject(span.host)
    ? owned.get(span.host)
    : undefined);

/** `span` in OpenTelemetry's context: its own span where it is one of these, or its ids. */
const within = (span: Tracer.AnySpan): OtelContext => {
  const own = ownOf(span);
  return own === undefined
    ? trace.setSpanContext(ROOT_CONTEXT, {
        traceId: span.traceId,
        spanId: span.spanId,
        traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
        isRemote: span._tag === "ExternalSpan",
      })
    : trace.setSpan(ROOT_CONTEXT, own);
};

/** An Effect's span that is one of OpenTelemetry's, by its ids. */
class HostSpan extends Tracer.NativeSpan {
  readonly span: OtelSpan;
  override readonly sampled: boolean;
  constructor(tracer: OtelTracer, options: Parameters<Tracer.Tracer["span"]>[0]) {
    super(options);
    const parent = options.root ? undefined : Option.getOrUndefined(options.parent);
    this.span = tracer.startSpan(
      options.name,
      {
        kind: KINDS[options.kind],
        startTime: timeOf(options.startTime),
        links: options.links.map(linkOf),
      },
      parent === undefined ? ROOT_CONTEXT : within(parent),
    );
    const known = this.span.spanContext();
    // With no SDK registered a span is none, or its parent again, and the ids made here do for what
    // else is told of it.
    if (isSpanContextValid(known) && known.spanId !== parent?.spanId) {
      owned.set(this, this.span);
      this._traceId = known.traceId;
      this._spanId = known.spanId;
      this.sampled = (known.traceFlags & TraceFlags.SAMPLED) !== 0;
    } else {
      this.sampled = options.sampled;
    }
  }
  override attribute(key: string, value: unknown): void {
    super.attribute(key, value);
    if (value !== undefined) {
      this.span.setAttribute(key, valueOf(value));
    }
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- as Effect's own span has it.
  override event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    super.event(name, startTime, attributes);
    this.span.addEvent(name, attributesOf(attributes), timeOf(startTime));
  }
  override addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    super.addLinks(links);
    this.span.addLinks(links.map(linkOf));
  }
  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") {
      return;
    }
    const at = timeOf(endTime);
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) {
        this.span.setAttribute("nest.interrupted", true);
      } else {
        const errors = Cause.prettyErrors(exit.cause, { includeCauseInStack: true });
        for (const error of errors) {
          this.span.recordException(error, at);
        }
        const [first] = errors;
        if (!this.attributes.has("error.type")) {
          this.span.setAttribute("error.type", first?.name ?? "Error");
        }
        this.span.setStatus({ code: SpanStatusCode.ERROR, message: first?.message ?? "" });
      }
    }
    super.end(endTime, exit);
    this.span.end(at);
  }
}

const linkOf = ({ span, attributes }: Tracer.SpanLink): Link => ({
  context: {
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
  },
  attributes: attributesOf(attributes),
});

const tracerOf = (given: OtelTracer | undefined): Tracer.Tracer => {
  const tracer = given ?? trace.getTracer(NAME);
  const contexts = new WeakMap<Tracer.AnySpan, OtelContext>();
  return Tracer.make({
    span: (options) => new HostSpan(tracer, options),
    // What an Effect calls has its span as the active one: the host's own code, in a tool or a
    // job, and the libraries that are instrumented. The rest of what is active is not kept, for
    // fibers take turns in one task, and it may be another's.
    context(primitive, fiber) {
      const span = fiber.cache.span;
      const run = () => primitive["~effect/Effect/evaluate"](fiber);
      if (span === undefined) {
        return run();
      }
      let inner = contexts.get(span);
      if (inner === undefined) {
        inner = within(span);
        contexts.set(span, inner);
      }
      return inner === context.active() ? run() : context.with(inner, run);
    },
  });
};

/** The host's active span, for what it calls Nest within. */
const active = (): Tracer.AnySpan | undefined => {
  const known = trace.getSpanContext(context.active());
  return known === undefined || !isSpanContextValid(known)
    ? undefined
    : Tracer.externalSpan({
        traceId: known.traceId,
        spanId: known.spanId,
        sampled: (known.traceFlags & TraceFlags.SAMPLED) !== 0,
      });
};

type Taker = (value: number, attributes: Attributes) => void;

const recorderOf = (given: Meter | undefined) => {
  // The meter that is registered is asked for with the first value: an SDK may start after Nest.
  let meter = given;
  const instruments = new Map<string, Taker>();
  const begin = ({ name, kind, unit, description, boundaries }: Instrument): Taker => {
    meter ??= metrics.getMeter(NAME);
    const options = { unit, description };
    switch (kind) {
      case "counter": {
        const counter = meter.createCounter(name, options);
        return (value, attributes) => {
          counter.add(value, attributes);
        };
      }
      case "gauge": {
        const gauge = meter.createGauge(name, options);
        return (value, attributes) => {
          gauge.record(value, attributes);
        };
      }
      case "histogram": {
        const histogram = meter.createHistogram(name, {
          ...options,
          ...(boundaries === undefined
            ? {}
            : { advice: { explicitBucketBoundaries: [...boundaries] } }),
        });
        return (value, attributes) => {
          histogram.record(value, attributes);
        };
      }
    }
  };
  return (instrument: Instrument, value: number, labels: Readonly<Record<string, string>>) => {
    let record = instruments.get(instrument.name);
    if (record === undefined) {
      record = begin(instrument);
      instruments.set(instrument.name, record);
    }
    record(value, labels);
  };
};

/** Telemetry for `createNest({ observability })`, or `Nest.layer`'s, beside a store or alone. */
export const opentelemetry = (options: OpenTelemetryOptions = {}): Observability => {
  const unknown = Object.keys(options).find((name) => !Object.hasOwn(OPTIONS, name));
  if (unknown !== undefined) {
    throw new TypeError(
      `opentelemetry() has no option ${unknown}: it takes ${Object.keys(OPTIONS).join(", ")}.`,
    );
  }
  return make("exporter", () =>
    Effect.sync(() => ({
      local: Layer.mergeAll(
        Layer.succeed(Tracer.Tracer, tracerOf(options.tracer)),
        Layer.succeed(Recorder, recorderOf(options.meter)),
      ),
      active,
    })),
  );
};
