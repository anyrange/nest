// OTLP over HTTP, as a request's body has it, read into records: JSON and Protocol Buffers alike.
// A body that is not OTLP is refused whole; a span without a proper id is left out and told of, as
// OTLP's partial success has it. What it does not know is passed over, as both encodings ask.
// https://opentelemetry.io/docs/specs/otlp/
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";

import { clampNs } from "./Records.ts";
import type {
  LogRecord,
  MetricKind,
  MetricRecord,
  SpanEvent,
  SpanLink,
  SpanRecord,
  TelemetryRecord,
} from "./Records.ts";
import type { Attributes, SpanKind, SpanStatus } from "./Schemas.ts";
import * as Wire from "./Wire.ts";

export type Signal = "traces" | "logs" | "metrics";
export type Encoding = "json" | "protobuf";

/** The body is not OTLP. */
export class InvalidOtlp extends Data.TaggedError("InvalidOtlp")<{ readonly message: string }> {}

const isInvalidOtlp = (error: unknown): error is InvalidOtlp =>
  Predicate.isTagged(error, "InvalidOtlp");

export interface Decoded {
  readonly records: ReadonlyArray<TelemetryRecord>;
  /** How many were left out. */
  readonly rejected: number;
}

/** How deep a value may be in another. */
const MAX_DEPTH = 16;
/** The most attributes a record keeps, and the most events and links a span does. */
const MAX_ENTRIES = 256;

const bad = (message: string): InvalidOtlp => new InvalidOtlp({ message });

/** What the records of one body are gathered in. `now` is the time of one that has none. */
class Gathered {
  readonly records: Array<TelemetryRecord> = [];
  rejected = 0;
  readonly now: bigint;
  constructor(now: bigint) {
    this.now = now;
  }
}

type JsonAttributes = { readonly [key: string]: Schema.Json };

const NO_ATTRIBUTES: JsonAttributes = {};

const KINDS: ReadonlyArray<SpanKind> = [
  "internal",
  "internal",
  "server",
  "client",
  "producer",
  "consumer",
];
const kindOf = (kind: number): SpanKind => KINDS[kind] ?? "internal";
const statusOf = (code: number): SpanStatus => (code === 2 ? "error" : code === 1 ? "ok" : "unset");

/** A whole number as JSON can have it: as a text where a number would round it. */
const whole = (value: bigint): number | string =>
  value >= -9_007_199_254_740_991n && value <= 9_007_199_254_740_991n
    ? Number(value)
    : value.toString();

/** A trace's id is 32 hex digits and a span's 16, not all of them zeros. */
const isId = (id: string, digits: number): boolean =>
  id.length === digits && /^[0-9a-f]+$/.test(id) && !/^0+$/.test(id);

type Draft = { -readonly [K in keyof SpanRecord]: SpanRecord[K] };

const pushSpan = (into: Gathered, span: Draft): void => {
  if (!isId(span.traceId, 32) || !isId(span.spanId, 16)) {
    into.rejected += 1;
    return;
  }
  const endNs = clampNs(
    span.endNs === 0n ? (span.startNs === 0n ? into.now : span.startNs) : span.endNs,
  );
  const startNs = clampNs(span.startNs === 0n ? endNs : span.startNs);
  const { parentSpanId, ...rest } = span;
  into.records.push({
    ...rest,
    startNs,
    endNs: endNs < startNs ? startNs : endNs,
    ...(parentSpanId !== undefined && isId(parentSpanId, 16) ? { parentSpanId } : {}),
  });
};

const pushLog = (
  into: Gathered,
  log: Omit<LogRecord, "timeNs" | "signal" | "traceId" | "spanId"> & {
    readonly time: bigint;
    readonly observed: bigint;
    readonly traceId: string;
    readonly spanId: string;
    /** What kind of event it is, where it is one. */
    readonly event: string;
  },
): void => {
  const { time, observed, traceId, spanId, event, attributes, ...rest } = log;
  const correlated = isId(traceId, 32);
  into.records.push({
    signal: "log",
    ...rest,
    // As it was written before OTLP had a field for it.
    attributes: event === "" ? attributes : { "event.name": event, ...attributes },
    timeNs: clampNs(time === 0n ? (observed === 0n ? into.now : observed) : time),
    ...(correlated ? { traceId } : {}),
    ...(correlated && isId(spanId, 16) ? { spanId } : {}),
  });
};

/** A metric's own fields, before its points. */
interface MetricHead {
  name: string;
  unit: string;
  resource: Attributes;
}

/** A point of a metric, of whichever kind. */
interface Point {
  timeNs: bigint;
  attributes: Attributes;
  value?: number;
  count?: number;
  sum?: number;
  bounds?: ReadonlyArray<number>;
  buckets?: ReadonlyArray<number>;
}

const pushPoint = (
  into: Gathered,
  head: MetricHead,
  kind: MetricKind,
  delta: boolean,
  point: Point,
): void => {
  if (head.name === "") {
    into.rejected += 1;
    return;
  }
  into.records.push({
    signal: "metric",
    name: head.name,
    ...(head.unit === "" ? {} : { unit: head.unit }),
    resource: head.resource,
    kind,
    delta,
    ...point,
    timeNs: clampNs(point.timeNs === 0n ? into.now : point.timeNs),
  } satisfies MetricRecord);
};

/** OTLP's `AGGREGATION_TEMPORALITY_DELTA`. */
const DELTA = 1;

/** The buckets of an exponential histogram, as a plain one has them. */
const explicit = (exponential: {
  readonly scale: number;
  readonly zero: number;
  readonly offset: number;
  readonly positive: ReadonlyArray<number>;
  readonly negative: ReadonlyArray<number>;
}): Pick<Point, "bounds" | "buckets"> => {
  const { scale, zero, offset, positive, negative } = exponential;
  const base = 2 ** (2 ** -scale);
  const below = zero + negative.reduce((sum, count) => sum + count, 0);
  return {
    bounds: Array.from({ length: positive.length + 1 }, (_, index) => base ** (offset + index)),
    buckets: [below, ...positive, 0],
  };
};

// --- protobuf --------------------------------------------------------------------------------

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const protoValue = (r: Wire.Reader, depth: number): Schema.Json => {
  if (depth > MAX_DEPTH) {
    throw new Wire.Corrupt("A value is nested too deep.");
  }
  let value: Schema.Json = null;
  r.message((field) => {
    switch (field) {
      case 1: {
        value = r.string();
        break;
      }
      case 2: {
        value = r.number() !== 0;
        break;
      }
      case 3: {
        value = whole(r.int64());
        break;
      }
      case 4: {
        value = finite(r.double());
        break;
      }
      case 5: {
        const items: Array<Schema.Json> = [];
        r.message((inner) => {
          if (inner === 1) {
            items.push(protoValue(r, depth + 1));
          }
        });
        value = items;
        break;
      }
      case 6: {
        const entries = new Entries();
        r.message((inner) => {
          if (inner === 1) {
            protoEntry(r, entries, depth + 1);
          }
        });
        value = entries.done();
        break;
      }
      case 7: {
        value = Buffer.from(r.raw()).toString("base64");
        break;
      }
      default:
    }
  });
  return value;
};

/** A double as JSON can have it: `NaN` and the infinities are texts, as OTLP's JSON has them. */
const finite = (value: number): number | string => (Number.isFinite(value) ? value : String(value));

/** Attributes as they are read, up to the most a record keeps. */
class Entries {
  private readonly entries: Array<readonly [string, Schema.Json]> = [];
  add(key: string, value: Schema.Json): void {
    if (key !== "" && this.entries.length < MAX_ENTRIES) {
      this.entries.push([key, value]);
    }
  }
  /** `fromEntries` defines each key, so that one named `__proto__` is a key like another. */
  done(): JsonAttributes {
    return this.entries.length === 0 ? NO_ATTRIBUTES : Object.fromEntries(this.entries);
  }
}

const protoEntry = (r: Wire.Reader, into: Entries, depth: number): void => {
  let key = "";
  let value: Schema.Json = null;
  r.message((field) => {
    if (field === 1) {
      key = r.string();
    } else if (field === 2) {
      value = protoValue(r, depth);
    }
  });
  into.add(key, value);
};

/** The attributes a message has in field 1, and nothing else of it: a resource. */
const protoResource = (r: Wire.Reader): JsonAttributes => {
  const entries = new Entries();
  r.message((field) => {
    if (field === 1) {
      protoEntry(r, entries, 0);
    }
  });
  return entries.done();
};

const protoScope = (r: Wire.Reader): string => {
  let name = "";
  r.message((field) => {
    if (field === 1) {
      name = r.string();
    }
  });
  return name;
};

/**
 * The three signals' bodies are alike: resources, with scopes, with items. What follows its fields
 * in a message may be told before them, so the items wait for the resource and the scope.
 */
const protoItems = (
  bytes: Uint8Array,
  item: (reader: Wire.Reader, resource: Attributes, scope: string) => void,
): void => {
  const r = new Wire.Reader(bytes);
  r.fields((field) => {
    if (field !== 1) {
      return;
    }
    let resource = NO_ATTRIBUTES;
    const scoped: Array<{ readonly scope: string; readonly items: ReadonlyArray<Uint8Array> }> = [];
    r.message((inner) => {
      if (inner === 1) {
        resource = protoResource(r);
      } else if (inner === 2) {
        let scope = "";
        const items: Array<Uint8Array> = [];
        r.message((deepest) => {
          if (deepest === 1) {
            scope = protoScope(r);
          } else if (deepest === 2) {
            items.push(r.raw());
          }
        });
        scoped.push({ scope, items });
      }
    });
    for (const { scope, items } of scoped) {
      for (const each of items) {
        item(new Wire.Reader(each), resource, scope);
      }
    }
  });
};

const protoEvent = (r: Wire.Reader): SpanEvent => {
  let timeNs = 0n;
  let name = "";
  const entries = new Entries();
  r.message((field) => {
    if (field === 1) {
      timeNs = clampNs(r.fixed64());
    } else if (field === 2) {
      name = r.string();
    } else if (field === 3) {
      protoEntry(r, entries, 0);
    }
  });
  return { name, timeNs, attributes: entries.done() };
};

const protoLink = (r: Wire.Reader): SpanLink => {
  let traceId = "";
  let spanId = "";
  const entries = new Entries();
  r.message((field) => {
    if (field === 1) {
      traceId = hex(r.raw());
    } else if (field === 2) {
      spanId = hex(r.raw());
    } else if (field === 4) {
      protoEntry(r, entries, 0);
    }
  });
  return { traceId, spanId, attributes: entries.done() };
};

const draft = (resource: Attributes, scope: string): Draft => ({
  signal: "span",
  traceId: "",
  spanId: "",
  name: "",
  kind: "internal",
  startNs: 0n,
  endNs: 0n,
  status: "unset",
  attributes: NO_ATTRIBUTES,
  resource,
  events: [],
  links: [],
  ...(scope === "" ? {} : { scope }),
});

const protoSpan = (into: Gathered) => (r: Wire.Reader, resource: Attributes, scope: string) => {
  const span = draft(resource, scope);
  const entries = new Entries();
  const events: Array<SpanEvent> = [];
  const links: Array<SpanLink> = [];
  r.fields((field) => {
    switch (field) {
      case 1: {
        span.traceId = hex(r.raw());
        break;
      }
      case 2: {
        span.spanId = hex(r.raw());
        break;
      }
      case 4: {
        span.parentSpanId = hex(r.raw());
        break;
      }
      case 5: {
        span.name = r.string();
        break;
      }
      case 6: {
        span.kind = kindOf(r.number());
        break;
      }
      case 7: {
        span.startNs = r.fixed64();
        break;
      }
      case 8: {
        span.endNs = r.fixed64();
        break;
      }
      case 9: {
        protoEntry(r, entries, 0);
        break;
      }
      case 11: {
        const event = protoEvent(r);
        if (events.length < MAX_ENTRIES) {
          events.push(event);
        }
        break;
      }
      case 13: {
        const link = protoLink(r);
        if (links.length < MAX_ENTRIES) {
          links.push(link);
        }
        break;
      }
      case 15: {
        r.message((inner) => {
          if (inner === 2) {
            span.statusMessage = r.string() || undefined;
          } else if (inner === 3) {
            span.status = statusOf(r.number());
          }
        });
        break;
      }
      default:
    }
  });
  pushSpan(into, { ...span, attributes: entries.done(), events, links });
};

const protoLog = (into: Gathered) => (r: Wire.Reader, resource: Attributes) => {
  let time = 0n;
  let observed = 0n;
  let severity = 0;
  let severityText = "";
  let body: Schema.Json = "";
  let traceId = "";
  let spanId = "";
  let event = "";
  const entries = new Entries();
  r.fields((field) => {
    switch (field) {
      case 1: {
        time = r.fixed64();
        break;
      }
      case 2: {
        severity = r.number();
        break;
      }
      case 3: {
        severityText = r.string();
        break;
      }
      case 5: {
        body = protoValue(r, 0);
        break;
      }
      case 6: {
        protoEntry(r, entries, 0);
        break;
      }
      case 9: {
        traceId = hex(r.raw());
        break;
      }
      case 10: {
        spanId = hex(r.raw());
        break;
      }
      case 11: {
        observed = r.fixed64();
        break;
      }
      case 12: {
        event = r.string();
        break;
      }
      default:
    }
  });
  pushLog(into, {
    event,
    time,
    observed,
    severity: numbered(severity, severityText),
    body: bodyText(body),
    traceId,
    spanId,
    attributes: entries.done(),
    resource,
  });
};

/** A point of a gauge or a sum. */
const protoNumber = (r: Wire.Reader): Point => {
  const point: Point = { timeNs: 0n, attributes: NO_ATTRIBUTES };
  const entries = new Entries();
  r.message((field) => {
    if (field === 3) {
      point.timeNs = r.fixed64();
    } else if (field === 4) {
      point.value = r.double();
    } else if (field === 6) {
      point.value = Number(r.signedFixed64());
    } else if (field === 7) {
      protoEntry(r, entries, 0);
    }
  });
  return { ...point, attributes: entries.done() };
};

const protoHistogram = (r: Wire.Reader): Point => {
  const point: Point = { timeNs: 0n, attributes: NO_ATTRIBUTES };
  const entries = new Entries();
  const buckets: Array<number> = [];
  const bounds: Array<number> = [];
  r.message((field) => {
    if (field === 3) {
      point.timeNs = r.fixed64();
    } else if (field === 4) {
      point.count = Number(r.fixed64());
    } else if (field === 5) {
      point.sum = r.double();
    } else if (field === 6) {
      r.repeated(() => Number(r.fixed64()), "fixed64", buckets);
    } else if (field === 7) {
      r.repeated(() => r.double(), "fixed64", bounds);
    } else if (field === 9) {
      protoEntry(r, entries, 0);
    }
  });
  return { ...point, buckets, bounds, attributes: entries.done() };
};

const protoExponential = (r: Wire.Reader): Point => {
  const point: Point = { timeNs: 0n, attributes: NO_ATTRIBUTES };
  const entries = new Entries();
  let scale = 0;
  let zero = 0;
  const side = () => {
    let offset = 0;
    const counts: Array<number> = [];
    r.message((field) => {
      if (field === 1) {
        offset = r.signed();
      } else if (field === 2) {
        r.repeated(() => Number(r.int64()), "varint", counts);
      }
    });
    return { offset, counts };
  };
  let positive: ReturnType<typeof side> = { offset: 0, counts: [] };
  let negative = positive;
  r.message((field) => {
    if (field === 1) {
      protoEntry(r, entries, 0);
    } else if (field === 3) {
      point.timeNs = r.fixed64();
    } else if (field === 4) {
      point.count = Number(r.fixed64());
    } else if (field === 5) {
      point.sum = r.double();
    } else if (field === 6) {
      scale = r.signed();
    } else if (field === 7) {
      zero = Number(r.fixed64());
    } else if (field === 8) {
      positive = side();
    } else if (field === 9) {
      negative = side();
    }
  });
  return {
    ...point,
    ...explicit({
      scale,
      zero,
      offset: positive.offset,
      positive: positive.counts,
      negative: negative.counts,
    }),
    attributes: entries.done(),
  };
};

/** A summary has its count and its sum here, without its quantiles. */
const protoSummary = (r: Wire.Reader): Point => {
  const point: Point = { timeNs: 0n, attributes: NO_ATTRIBUTES };
  const entries = new Entries();
  r.message((field) => {
    if (field === 3) {
      point.timeNs = r.fixed64();
    } else if (field === 4) {
      point.count = Number(r.fixed64());
    } else if (field === 5) {
      point.sum = r.double();
    } else if (field === 7) {
      protoEntry(r, entries, 0);
    }
  });
  return { ...point, attributes: entries.done() };
};

const protoMetric = (into: Gathered) => (r: Wire.Reader, resource: Attributes) => {
  const head: MetricHead = { name: "", unit: "", resource };
  const kinds: Array<{ readonly kind: MetricKind; delta: boolean; readonly points: Array<Point> }> =
    [];
  const points = (kind: MetricKind, read: (reader: Wire.Reader) => Point) => {
    const of = { kind, delta: false, points: new Array<Point>() };
    kinds.push(of);
    r.message((field) => {
      if (field === 1) {
        of.points.push(read(r));
      } else if (field === 2) {
        of.delta = r.number() === DELTA;
      }
    });
  };
  r.fields((field) => {
    switch (field) {
      case 1: {
        head.name = r.string();
        break;
      }
      case 3: {
        head.unit = r.string();
        break;
      }
      case 5: {
        points("gauge", protoNumber);
        break;
      }
      case 7: {
        points("sum", protoNumber);
        break;
      }
      case 9: {
        points("histogram", protoHistogram);
        break;
      }
      case 10: {
        points("histogram", protoExponential);
        break;
      }
      case 11: {
        points("histogram", protoSummary);
        break;
      }
      default:
    }
  });
  for (const { kind, delta, points: each } of kinds) {
    for (const point of each) {
      pushPoint(into, head, kind, delta, point);
    }
  }
};

// --- JSON ------------------------------------------------------------------------------------

// oxlint-disable-next-line quality/no-unknown-returns -- a field of a body: the readers below hold it to the type it must have.
const fieldOf = (value: unknown, key: string): unknown =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

const isNone = (value: unknown): value is null | undefined => value === undefined || value === null;

const listOf = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const list = fieldOf(value, key);
  if (isNone(list)) {
    return [];
  }
  if (!Array.isArray(list)) {
    throw bad(`${key} is not a list.`);
  }
  return list;
};

const textOf = (value: unknown, key: string): string => {
  const text = fieldOf(value, key);
  if (isNone(text)) {
    return "";
  }
  if (typeof text !== "string") {
    throw bad(`${key} is not a text.`);
  }
  return text;
};

/** A 64-bit whole number: a number, or its digits in a text. */
const bigOf = (value: unknown, key: string): bigint => {
  const number = fieldOf(value, key);
  if (isNone(number) || number === "") {
    return 0n;
  }
  if (typeof number === "number" && Number.isFinite(number)) {
    return BigInt(Math.trunc(number));
  }
  if (typeof number === "string" && /^-?\d{1,20}$/.test(number)) {
    return BigInt(number);
  }
  throw bad(`${key} is not a whole number.`);
};

/** A double: a number, or `"NaN"` and the infinities in a text. */
const doubleOf = (value: unknown, key: string): number | undefined => {
  const number = fieldOf(value, key);
  if (isNone(number)) {
    return undefined;
  }
  const read = typeof number === "string" ? Number(number) : number;
  if (typeof read !== "number") {
    throw bad(`${key} is not a number.`);
  }
  return read;
};

const numbersOf = (value: unknown, key: string): Array<number> =>
  listOf(value, key).map((item) => {
    const number = Number(item);
    if (Number.isNaN(number)) {
      throw bad(`${key} has what is not a number.`);
    }
    return number;
  });

const jsonValue = (value: unknown, depth: number): Schema.Json => {
  if (depth > MAX_DEPTH) {
    throw bad("A value is nested too deep.");
  }
  if (!isNone(fieldOf(value, "stringValue"))) {
    return textOf(value, "stringValue");
  }
  const flag = fieldOf(value, "boolValue");
  if (!isNone(flag)) {
    return flag === true;
  }
  if (!isNone(fieldOf(value, "intValue"))) {
    return whole(bigOf(value, "intValue"));
  }
  const double = doubleOf(value, "doubleValue");
  if (double !== undefined) {
    return finite(double);
  }
  const list = fieldOf(value, "arrayValue");
  if (!isNone(list)) {
    return listOf(list, "values").map((item) => jsonValue(item, depth + 1));
  }
  const entries = fieldOf(value, "kvlistValue");
  if (!isNone(entries)) {
    return jsonAttributes(entries, "values", depth + 1);
  }
  return isNone(fieldOf(value, "bytesValue")) ? null : textOf(value, "bytesValue");
};

const jsonAttributes = (value: unknown, key = "attributes", depth = 0): JsonAttributes => {
  const entries = new Entries();
  for (const entry of listOf(value, key)) {
    entries.add(textOf(entry, "key"), jsonValue(fieldOf(entry, "value"), depth));
  }
  return entries.done();
};

const jsonItems = (
  body: unknown,
  [resources, scopes, items]: readonly [string, string, string],
  item: (item: unknown, resource: Attributes, scope: string) => void,
): void => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw bad("The body is not an object.");
  }
  for (const each of listOf(body, resources)) {
    const resource = jsonAttributes(fieldOf(each, "resource"));
    for (const scoped of listOf(each, scopes)) {
      const scope = textOf(fieldOf(scoped, "scope"), "name");
      for (const one of listOf(scoped, items)) {
        item(one, resource, scope);
      }
    }
  }
};

const jsonSpan = (into: Gathered) => (span: unknown, resource: Attributes, scope: string) => {
  const status = fieldOf(span, "status");
  const parentSpanId = textOf(span, "parentSpanId").toLowerCase();
  pushSpan(into, {
    ...draft(resource, scope),
    traceId: textOf(span, "traceId").toLowerCase(),
    spanId: textOf(span, "spanId").toLowerCase(),
    parentSpanId,
    name: textOf(span, "name"),
    kind: kindOf(Number(bigOf(span, "kind"))),
    startNs: bigOf(span, "startTimeUnixNano"),
    endNs: bigOf(span, "endTimeUnixNano"),
    status: statusOf(Number(bigOf(status, "code"))),
    statusMessage: textOf(status, "message") || undefined,
    attributes: jsonAttributes(span),
    events: listOf(span, "events")
      .slice(0, MAX_ENTRIES)
      .map((event) => ({
        name: textOf(event, "name"),
        timeNs: clampNs(bigOf(event, "timeUnixNano")),
        attributes: jsonAttributes(event),
      })),
    links: listOf(span, "links")
      .slice(0, MAX_ENTRIES)
      .map((link) => ({
        traceId: textOf(link, "traceId").toLowerCase(),
        spanId: textOf(link, "spanId").toLowerCase(),
        attributes: jsonAttributes(link),
      })),
  });
};

const jsonLog = (into: Gathered) => (log: unknown, resource: Attributes) => {
  const body = fieldOf(log, "body");
  pushLog(into, {
    event: textOf(log, "eventName"),
    time: bigOf(log, "timeUnixNano"),
    observed: bigOf(log, "observedTimeUnixNano"),
    severity: numbered(Number(bigOf(log, "severityNumber")), textOf(log, "severityText")),
    body: isNone(body) ? "" : bodyText(jsonValue(body, 0)),
    traceId: textOf(log, "traceId").toLowerCase(),
    spanId: textOf(log, "spanId").toLowerCase(),
    attributes: jsonAttributes(log),
    resource,
  });
};

const jsonPoint = (point: unknown): Point => ({
  timeNs: bigOf(point, "timeUnixNano"),
  attributes: jsonAttributes(point),
});

const jsonNumber = (point: unknown): Point => {
  const value = isNone(fieldOf(point, "asInt"))
    ? doubleOf(point, "asDouble")
    : Number(bigOf(point, "asInt"));
  return { ...jsonPoint(point), ...(value === undefined ? {} : { value }) };
};

const jsonTotals = (point: unknown): Point => {
  const sum = doubleOf(point, "sum");
  return {
    ...jsonPoint(point),
    count: Number(bigOf(point, "count")),
    ...(sum === undefined ? {} : { sum }),
  };
};

const jsonHistogram = (point: unknown): Point => ({
  ...jsonTotals(point),
  bounds: numbersOf(point, "explicitBounds"),
  buckets: numbersOf(point, "bucketCounts"),
});

const jsonExponential = (point: unknown): Point => {
  const positive = fieldOf(point, "positive");
  return {
    ...jsonTotals(point),
    ...explicit({
      scale: Number(bigOf(point, "scale")),
      zero: Number(bigOf(point, "zeroCount")),
      offset: Number(bigOf(positive, "offset")),
      positive: numbersOf(positive, "bucketCounts"),
      negative: numbersOf(fieldOf(point, "negative"), "bucketCounts"),
    }),
  };
};

const JSON_POINTS: ReadonlyArray<readonly [string, MetricKind, (point: unknown) => Point]> = [
  ["gauge", "gauge", jsonNumber],
  ["sum", "sum", jsonNumber],
  ["histogram", "histogram", jsonHistogram],
  ["exponentialHistogram", "histogram", jsonExponential],
  ["summary", "histogram", jsonTotals],
];

const jsonMetric = (into: Gathered) => (metric: unknown, resource: Attributes) => {
  const head = { name: textOf(metric, "name"), unit: textOf(metric, "unit"), resource };
  for (const [key, kind, read] of JSON_POINTS) {
    const of = fieldOf(metric, key);
    const delta = Number(bigOf(of, "aggregationTemporality")) === DELTA;
    for (const point of listOf(of, "dataPoints")) {
      pushPoint(into, head, kind, delta, read(point));
    }
  }
};

// --- both ------------------------------------------------------------------------------------

const TEXTS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:fatal|crit|emerg|alert|panic)/i, 21],
  [/^err/i, 17],
  [/^warn/i, 13],
  [/^(?:info|notice)/i, 9],
  [/^debug/i, 5],
  [/^(?:trace|verbose)/i, 1],
];

/** A log's severity, by its number, or by its name where it came without one. */
const numbered = (number: number, text: string): number =>
  number > 0 ? Math.min(24, number) : (TEXTS.find(([name]) => name.test(text))?.[1] ?? 9);

const bodyText = (value: Schema.Json): string =>
  typeof value === "string" ? value : value === null ? "" : JSON.stringify(value);

const readJson = (signal: Signal, bytes: Uint8Array, into: Gathered): void => {
  const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
  switch (signal) {
    case "traces": {
      jsonItems(body, ["resourceSpans", "scopeSpans", "spans"], jsonSpan(into));
      return;
    }
    case "logs": {
      jsonItems(body, ["resourceLogs", "scopeLogs", "logRecords"], jsonLog(into));
      return;
    }
    case "metrics": {
      jsonItems(body, ["resourceMetrics", "scopeMetrics", "metrics"], jsonMetric(into));
    }
  }
};

const readProtobuf = (signal: Signal, bytes: Uint8Array, into: Gathered): void => {
  switch (signal) {
    case "traces": {
      protoItems(bytes, protoSpan(into));
      return;
    }
    case "logs": {
      protoItems(bytes, protoLog(into));
      return;
    }
    case "metrics": {
      protoItems(bytes, protoMetric(into));
    }
  }
};

/** The records of a body. `now` is when it came: the time of a record that has none. */
export const decode = (
  signal: Signal,
  encoding: Encoding,
  bytes: Uint8Array,
  now: bigint,
): Effect.Effect<Decoded, InvalidOtlp> =>
  Effect.try({
    try: () => {
      const into = new Gathered(now);
      (encoding === "json" ? readJson : readProtobuf)(signal, bytes, into);
      return { records: into.records, rejected: into.rejected };
    },
    catch: (error) =>
      isInvalidOtlp(error)
        ? error
        : bad(
            Wire.isCorrupt(error)
              ? `The body is not OTLP in Protocol Buffers: ${error.message}`
              : "The body is not OTLP in JSON.",
          ),
  });

// --- answers ---------------------------------------------------------------------------------

const REJECTED: Readonly<Record<Signal, string>> = {
  traces: "rejectedSpans",
  logs: "rejectedLogRecords",
  metrics: "rejectedDataPoints",
};

/** What OTLP answers a body it took: nothing, or how many of its records it did not. */
export const accepted = (signal: Signal, encoding: Encoding, rejected: number): Uint8Array => {
  const message =
    signal === "traces" ? "A span needs a trace id and a span id." : "It has no name.";
  if (encoding === "protobuf") {
    return rejected === 0
      ? new Uint8Array(0)
      : Wire.bytesField(
          1,
          Wire.concat([Wire.numberField(1, rejected), Wire.bytesField(2, message)]),
        );
  }
  return Buffer.from(
    JSON.stringify(
      rejected === 0
        ? {}
        : { partialSuccess: { [REJECTED[signal]]: String(rejected), errorMessage: message } },
    ),
  );
};

/** What OTLP answers a request it refuses with: a `google.rpc.Status`. */
export const refused = (encoding: Encoding, code: number, message: string): Uint8Array =>
  encoding === "protobuf"
    ? Wire.concat([Wire.numberField(1, code), Wire.bytesField(2, message)])
    : Buffer.from(JSON.stringify({ code, message }));
