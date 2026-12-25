// Records of telemetry for the tests, and what they are asked with. Times are of one day, so that
// what a test counts does not turn on when it runs.
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { definedOf } from "@nest/core/definedOf";
import * as Fingerprint from "@nest/observability/Fingerprint";
import * as Ingest from "@nest/observability/Ingest";
import { columnsOf } from "@nest/observability/Records";
import type {
  Entry,
  LogRecord,
  MetricRecord,
  SpanRecord,
  TelemetryRecord,
} from "@nest/observability/Records";
import * as Scrub from "@nest/observability/Scrub";
import * as Memory from "@nest/observability/storage/memory";
import type { TelemetryStore } from "@nest/observability/TelemetryStore";

export type Store = TelemetryStore["Service"];

export const SECOND = 1_000_000_000n;
export const MILLI = 1_000_000n;
/** 2026-01-02T03:04:05.678901234Z, which a number cannot hold. */
export const T0 = 1_767_323_045_678_901_234n;

/** The nth trace's id, and the nth span's. */
export const traceId = (n: number): string => (n + 1).toString(16).padStart(32, "a");
export const spanId = (n: number): string => (n + 1).toString(16).padStart(16, "b");

export const span = (
  n: number,
  extra: Partial<SpanRecord> & { readonly ms?: number; readonly service?: string } = {},
): SpanRecord => {
  const { ms = 10, service = "api", ...rest } = extra;
  const startNs = extra.startNs ?? T0 + BigInt(n);
  return {
    signal: "span",
    traceId: traceId(n),
    spanId: spanId(n),
    name: "GET /pay",
    kind: "server",
    startNs,
    endNs: startNs + BigInt(ms) * MILLI,
    status: "unset",
    attributes: {},
    resource: { "service.name": service },
    events: [],
    links: [],
    ...rest,
  };
};

export const failure = (type: string, message: string, stack?: string) =>
  ({
    status: "error",
    statusMessage: message,
    events: [
      {
        name: "exception",
        timeNs: T0,
        attributes: definedOf({
          "exception.type": type,
          "exception.message": message,
          "exception.stacktrace": stack,
        }),
      },
    ],
  }) satisfies Partial<SpanRecord>;

export const log = (n: number, body: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  signal: "log",
  timeNs: T0 + BigInt(n),
  severity: 9,
  body,
  attributes: {},
  resource: { "service.name": "api" },
  ...extra,
});

export const point = (n: number, extra: Partial<MetricRecord> = {}): MetricRecord => ({
  signal: "metric",
  name: "requests",
  kind: "sum",
  delta: false,
  timeNs: T0 + BigInt(n) * SECOND,
  value: n,
  attributes: {},
  resource: { "service.name": "api" },
  ...extra,
});

/** A record as the store takes it: what `Ingest` makes of it. */
export const entry = (record: TelemetryRecord): Entry => {
  const columns = columnsOf(record.attributes, record.resource);
  if (record.signal === "metric") {
    return { record, columns };
  }
  return record.signal === "span"
    ? { record, columns, ...definedOf({ error: Fingerprint.ofSpan(record, columns.service) }) }
    : { record, columns, ...definedOf({ error: Fingerprint.ofLog(record, columns.service) }) };
};

export const insert = (store: Store, ...records: ReadonlyArray<TelemetryRecord>) =>
  store.insert(records.map(entry));

/** A pipeline over a store in memory. */
export const pipeline = (
  options: Partial<Ingest.Options> = {},
): Effect.Effect<{ readonly store: Store; readonly ingest: Ingest.Ingest }, never, Scope.Scope> =>
  Effect.gen(function* () {
    const store = options.store ?? (yield* Effect.orDie(Memory.open));
    const ingest = yield* Ingest.make({
      scrubber: Scrub.make(),
      captureContent: "none",
      sample: 1,
      maxQueue: 1000,
      ...options,
      store,
    });
    return { store, ingest };
  });
