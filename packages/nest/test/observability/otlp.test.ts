// OTLP, as exporters send it: JSON and Protocol Buffers read alike, what is broken refused as OTLP
// says, and Effect's own exporter through the route.
import { gzipSync } from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import type * as Schema from "effect/Schema";
import * as Otlp from "effect/observability/Otlp";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as Observability from "@nest/observability";
import * as OtlpDecode from "@nest/observability/OtlpDecode";
import type { Signal } from "@nest/observability/OtlpDecode";
import * as Wire from "@nest/observability/Wire";

import { spanId, T0, traceId } from "./records.ts";

// --- a small writer of Protocol Buffers ------------------------------------------------------

type Field = Uint8Array;
const message = (field: number, ...fields: ReadonlyArray<Field>): Field =>
  Wire.bytesField(field, Wire.concat(fields));
const text = Wire.bytesField;
const varint = Wire.numberField;
const eight = (field: number, set: (view: DataView) => void): Field => {
  const bytes = new Uint8Array(9);
  bytes[0] = (field << 3) | 1;
  set(new DataView(bytes.buffer, 1));
  return bytes;
};
const fixed = (field: number, value: bigint) =>
  eight(field, (view) => view.setBigUint64(0, value, true));
const double = (field: number, value: number) =>
  eight(field, (view) => view.setFloat64(0, value, true));
const packed = (field: number, bytes: ReadonlyArray<Field>): Field =>
  // Each without its tag.
  Wire.bytesField(field, Wire.concat(bytes.map((each) => each.slice(1))));
const attribute = (field: number, key: string, value: Field) =>
  message(field, text(1, key), message(2, value));
const hex = (id: string) => Uint8Array.from(Buffer.from(id, "hex"));
/** -1, as an `int64` has it. */
const minusOne = (field: number) =>
  Uint8Array.from([field << 3, ...Array.from({ length: 9 }, () => 0xff), 1]);

const fromProto = (signal: Signal, body: Uint8Array) =>
  OtlpDecode.decode(signal, "protobuf", body, 7n);
const fromJson = (signal: Signal, body: Schema.Json) =>
  OtlpDecode.decode(signal, "json", new TextEncoder().encode(JSON.stringify(body)), 7n);

describe("OTLP", () => {
  it.effect("reads a trace alike from JSON and from Protocol Buffers", () =>
    Effect.gen(function* () {
      const proto = message(
        1,
        // The spans before the resource they are of, and a field from a later version.
        message(
          2,
          message(
            2,
            text(1, hex(traceId(1))),
            text(2, hex(spanId(2))),
            text(4, hex(spanId(1))),
            text(5, "chat"),
            varint(6, 3),
            fixed(7, T0),
            fixed(8, T0 + 5n),
            attribute(9, "text", text(1, "é")),
            attribute(9, "yes", varint(2, 1)),
            attribute(9, "int", minusOne(3)),
            attribute(9, "half", double(4, 0.5)),
            attribute(9, "list", message(5, message(1, text(1, "a")), message(1, varint(3, 2)))),
            attribute(9, "map", message(6, attribute(1, "deep", text(1, "b")))),
            attribute(9, "raw", text(7, Uint8Array.from([1, 2]))),
            message(11, fixed(1, T0 + 1n), text(2, "exception"), attribute(3, "k", text(1, "v"))),
            message(13, text(1, hex(traceId(3))), text(2, hex(spanId(3)))),
            message(15, text(2, "broke"), varint(3, 2)),
            text(99, "later"),
          ),
          message(1, text(1, "lib")),
        ),
        message(1, attribute(1, "service.name", text(1, "api"))),
      );
      const value = (key: string, is: Schema.Json) => ({ key, value: is });
      const json = {
        resourceSpans: [
          {
            resource: { attributes: [value("service.name", { stringValue: "api" })] },
            scopeSpans: [
              {
                scope: { name: "lib" },
                spans: [
                  {
                    // Hex, of either case; times as texts.
                    traceId: traceId(1).toUpperCase(),
                    spanId: spanId(2),
                    parentSpanId: spanId(1),
                    name: "chat",
                    kind: 3,
                    startTimeUnixNano: String(T0),
                    endTimeUnixNano: String(T0 + 5n),
                    attributes: [
                      value("text", { stringValue: "é" }),
                      value("yes", { boolValue: true }),
                      value("int", { intValue: "-1" }),
                      value("half", { doubleValue: 0.5 }),
                      value("list", {
                        arrayValue: { values: [{ stringValue: "a" }, { intValue: 2 }] },
                      }),
                      value("map", {
                        kvlistValue: { values: [value("deep", { stringValue: "b" })] },
                      }),
                      value("raw", { bytesValue: "AQI=" }),
                    ],
                    events: [
                      {
                        timeUnixNano: String(T0 + 1n),
                        name: "exception",
                        attributes: [value("k", { stringValue: "v" })],
                      },
                    ],
                    links: [{ traceId: traceId(3), spanId: spanId(3) }],
                    status: { code: 2, message: "broke" },
                    later: { anything: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };
      const read = yield* fromProto("traces", proto);
      assert.deepStrictEqual(read, yield* fromJson("traces", json));
      const [span] = read.records;
      assert.strictEqual(span?.signal, "span");
      assert.deepInclude(span, {
        traceId: traceId(1),
        parentSpanId: spanId(1),
        kind: "client",
        startNs: T0,
        endNs: T0 + 5n,
        status: "error",
        statusMessage: "broke",
        scope: "lib",
        resource: { "service.name": "api" },
      });
      assert.deepStrictEqual(span?.attributes, {
        text: "é",
        yes: true,
        int: -1,
        half: 0.5,
        list: ["a", 2],
        map: { deep: "b" },
        raw: "AQI=",
      });
    }),
  );

  it.effect("reads logs and metrics alike", () =>
    Effect.gen(function* () {
      const logs = message(
        1,
        message(
          2,
          message(
            2,
            fixed(1, T0),
            varint(2, 17),
            message(5, text(1, "no")),
            text(9, hex(traceId(1))),
            text(12, "checkout.failed"),
          ),
          // No time of its own, only when it was seen; a body that is a map.
          message(2, fixed(11, T0 + 1n), message(5, message(6, attribute(1, "a", varint(3, 1))))),
        ),
      );
      const logsJson = {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: String(T0),
                    severityNumber: 17,
                    body: { stringValue: "no" },
                    traceId: traceId(1),
                    eventName: "checkout.failed",
                  },
                  {
                    observedTimeUnixNano: String(T0 + 1n),
                    body: {
                      kvlistValue: { values: [{ key: "a", value: { intValue: "1" } }] },
                    },
                  },
                ],
              },
            ],
          },
        ],
      };
      const read = yield* fromProto("logs", logs);
      assert.deepStrictEqual(read, yield* fromJson("logs", logsJson));
      assert.deepStrictEqual(read.records[0]?.attributes, { "event.name": "checkout.failed" });
      assert.deepStrictEqual(
        read.records.map((each) => (each.signal === "log" ? [each.body, each.timeNs] : [])),
        [
          ["no", T0],
          ['{"a":1}', T0 + 1n],
        ],
      );

      const metrics = message(
        1,
        message(
          2,
          message(
            2,
            text(1, "g"),
            text(3, "By"),
            message(5, message(1, fixed(3, T0), double(4, 1.5))),
          ),
          message(
            2,
            text(1, "h"),
            message(
              9,
              message(
                1,
                fixed(3, T0),
                fixed(4, 3n),
                double(5, 6),
                packed(6, [fixed(1, 1n), fixed(1, 2n)]),
                packed(7, [double(1, 10)]),
              ),
              varint(2, 1),
            ),
          ),
        ),
      );
      const metricsJson = {
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: "g",
                    unit: "By",
                    gauge: { dataPoints: [{ timeUnixNano: String(T0), asDouble: 1.5 }] },
                  },
                  {
                    name: "h",
                    histogram: {
                      aggregationTemporality: 1,
                      dataPoints: [
                        {
                          timeUnixNano: String(T0),
                          count: "3",
                          sum: 6,
                          bucketCounts: ["1", "2"],
                          explicitBounds: [10],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      };
      const points = yield* fromProto("metrics", metrics);
      assert.deepStrictEqual(points, yield* fromJson("metrics", metricsJson));
      assert.deepInclude(points.records[1], {
        delta: true,
        count: 3,
        bounds: [10],
        buckets: [1, 2],
      });
    }),
  );

  it.effect("fails on what is broken, however it is, and never throws", () =>
    Effect.gen(function* () {
      const whole = message(
        1,
        message(
          2,
          message(2, text(1, hex(traceId(1))), text(2, hex(spanId(1))), text(5, "a long name")),
        ),
      );
      for (let length = 1; length < whole.length; length++) {
        const error = yield* Effect.flip(fromProto("traces", whole.slice(0, length)));
        assert.include(error.message, "not OTLP");
      }
      let deep: Field = text(1, "x");
      for (let depth = 0; depth < 5000; depth++) {
        deep = message(5, message(1, deep));
      }
      const nested = message(1, message(1, attribute(1, "k", deep)));
      assert.include((yield* Effect.flip(fromProto("traces", nested))).message, "deep");
      for (const body of ["", "{", "[]", "3", '{"resourceSpans":3}']) {
        const bytes = new TextEncoder().encode(body);
        const error = yield* Effect.flip(OtlpDecode.decode("traces", "json", bytes, 1n));
        assert.strictEqual(error._tag, "InvalidOtlp", body);
      }
    }),
  );
});

// --- the routes ------------------------------------------------------------------------------

const serving = (options: Observability.Options = {}) =>
  Effect.gen(function* () {
    const opened = yield* Observability.open(options);
    const web = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(opened.ingestRoutes, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    const send = (
      body: string | Uint8Array<ArrayBuffer>,
      headers: Record<string, string> = {},
      signal = "traces",
    ) =>
      Effect.promise(() =>
        web.handler(
          new Request(`http://nest/otlp/v1/${signal}`, {
            method: "POST",
            body,
            headers: { "content-type": "application/json", ...headers },
          }),
        ),
      );
    return { ...opened, handler: web.handler, send };
  });

const bodyOf = (...ids: ReadonlyArray<string>) =>
  JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          { spans: ids.map((id, n) => ({ traceId: id, spanId: spanId(n), name: "s" })) },
        ],
      },
    ],
  });

describe("POST /otlp/v1", () => {
  it.live("answers as OTLP says, in the encoding it was asked in", () =>
    Effect.gen(function* () {
      const { send, store, flush } = yield* serving();
      const taken = yield* send(bodyOf(traceId(1)));
      assert.strictEqual(taken.status, 200);
      assert.strictEqual(yield* Effect.promise(() => taken.text()), "{}");

      const partly = yield* send(bodyOf(traceId(2), "nothing", "0".repeat(32)));
      assert.strictEqual(partly.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => partly.json()), {
        partialSuccess: {
          rejectedSpans: "2",
          errorMessage: "A span needs a trace id and a span id.",
        },
      });

      const packedBody = new Uint8Array(gzipSync(bodyOf(traceId(3))));
      const unpacked = yield* send(packedBody, { "content-encoding": "gzip" });
      assert.strictEqual(unpacked.status, 200);
      yield* flush;
      assert.strictEqual((yield* store.count).spans, 3);

      const proto = { "content-type": "application/x-protobuf" };
      const corrupt = yield* send("nonsense", proto);
      assert.strictEqual(corrupt.status, 400);
      assert.strictEqual(corrupt.headers.get("content-type"), "application/x-protobuf");
      assert.strictEqual((yield* send("{")).status, 400);
      assert.strictEqual((yield* send("x", { "content-type": "text/plain" })).status, 415);
      assert.strictEqual((yield* send("x", { "content-encoding": "br" })).status, 415);
      assert.strictEqual((yield* send("x", { "content-encoding": "gzip" })).status, 400);
    }),
  );

  it.live("refuses what is too large, also once it is unpacked", () =>
    Effect.gen(function* () {
      const { send } = yield* serving();
      const large = " ".repeat(21 * 1024 * 1024);
      assert.strictEqual((yield* send(large)).status, 413);
      const bomb = new Uint8Array(gzipSync(large));
      assert.isBelow(bomb.length, 100_000);
      assert.strictEqual((yield* send(bomb, { "content-encoding": "gzip" })).status, 413);
    }),
  );

  it.live("asks to be tried again when full, and takes nothing of the request", () =>
    Effect.gen(function* () {
      const { send, store, flush } = yield* serving({ maxQueue: 3 });
      const [first, second] = [
        yield* send(bodyOf(traceId(1), traceId(2))),
        yield* send(bodyOf(traceId(3), traceId(4))),
      ];
      assert.strictEqual(first.status, 200);
      assert.strictEqual(second.status, 429);
      assert.isNotNull(second.headers.get("retry-after"));
      yield* flush;
      assert.strictEqual((yield* store.count).spans, 2);
      assert.strictEqual((yield* send(bodyOf(traceId(3), traceId(4)))).status, 200);
      const never = yield* send(bodyOf(...[1, 2, 3, 4].map(traceId)));
      assert.strictEqual(never.status, 413);
    }),
  );

  for (const [name, exporter] of [
    ["JSON", Otlp.layerJson],
    ["Protocol Buffers, packed", Otlp.layerProtobuf],
  ] as const) {
    it.live(`takes what Effect's own exporter sends as ${name}`, () =>
      Effect.gen(function* () {
        const { handler, store, flush } = yield* serving();
        const fetch: typeof globalThis.fetch = (input, init) => handler(new Request(input, init));
        const app = Effect.gen(function* () {
          yield* Metric.update(Metric.counter(`jobs ${name}`), 2);
          yield* Effect.logError("it broke");
          return yield* Effect.fail(new RangeError("too far"));
        }).pipe(
          Effect.withSpan("outer", {
            attributes: { "nest.run.id": "run_1", long: "x".repeat(2000) },
          }),
          Effect.exit,
        );
        yield* app.pipe(
          Effect.provide(
            exporter({
              baseUrl: "http://nest/otlp",
              resource: { serviceName: "worker" },
              compression: "gzip",
              loggerMergeWithExisting: false,
            }).pipe(
              Layer.provide(FetchHttpClient.layer),
              Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
            ),
          ),
        );
        yield* flush;
        const [span] = (yield* store.spans({})).items;
        assert.deepInclude(span, {
          name: "outer",
          service: "worker",
          status: "error",
          run: "run_1",
        });
        const [log] = (yield* store.logs({ q: "broke" })).items;
        assert.strictEqual(log?.traceId, span?.traceId);
        assert.strictEqual(log?.severity, "error");
        const metrics = yield* store.metrics({ name: `jobs ${name}` });
        assert.strictEqual(metrics.items[0]?.points[0]?.value, 2);
        const issues = yield* store.issues({ q: "RangeError" });
        assert.strictEqual(issues.items[0]?.message, "too far");
      }),
    );
  }
});
