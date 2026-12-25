// The charts and the views, computed from what the store puts together: latency over time, what
// is particular to some spans, who calls whom, and what models and tools did.
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { Range } from "./Filters.ts";
import type { AiView, Attributes, Latency, Outliers, ServiceMap } from "./Schemas.ts";
import type { Aggregate, TelemetryError, TelemetryStore } from "./TelemetryStore.ts";

type Store = TelemetryStore["Service"];

const SECOND = 1_000_000_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The widths a chart's buckets have, in nanoseconds. */
const WIDTHS = [
  ...[1, 2, 5, 10, 20, 50, 100, 200, 500].map((millis) => (millis * SECOND) / 1000),
  ...[1, 2, 5, 10, 15, 30].map((seconds) => seconds * SECOND),
  ...[1, 2, 5, 10, 15, 30].map((minutes) => minutes * MINUTE),
  ...[1, 2, 3, 6, 12].map((hours) => hours * HOUR),
  ...[1, 2, 7, 14, 30].map((days) => days * DAY),
];
const MAX_BUCKETS = 120;

/** The narrowest that covers the range in no more than `MAX_BUCKETS`. */
export const widthOf = (rangeNs: number): number =>
  WIDTHS.find((width) => Math.ceil(rangeNs / width) + 1 <= MAX_BUCKETS) ??
  Math.ceil(rangeNs / (MAX_BUCKETS - 1));

/** The rows of the heatmap: 1, 2 and 5 of each power of ten from a millisecond, and long runs'. */
const BOUNDS = [
  ...[1, 2, 5, 10, 20, 50, 100, 200, 500].map((millis) => (millis * SECOND) / 1000),
  ...[1, 2, 5, 10, 20, 30].map((seconds) => seconds * SECOND),
  ...[1, 2, 5, 10, 30].map((minutes) => minutes * MINUTE),
  ...[1, 3].map((hours) => hours * HOUR),
];

const floorTo = (time: bigint, width: bigint): bigint => time - (time % width);

/** Every bucket of the range is there, those with no span too. */
export const latency = (store: Store, filter: Range): Effect.Effect<Latency, TelemetryError> => {
  const bucketNs = widthOf(Number(filter.toNs - filter.fromNs));
  const width = BigInt(bucketNs);
  // On whole widths, so that a chart asked again a moment later has the same buckets. The spans
  // are still those of the range alone: the first bucket begins where it does, or before.
  const origin = floorTo(filter.fromNs, width);
  const length = Number((filter.toNs - 1n - origin) / width) + 1;
  return Effect.map(
    store.aggregate(filter, { bucketNs: width, originNs: origin, bounds: BOUNDS }),
    (rows) => {
      const found = new Map(rows.map((row) => [row.bucket, row]));
      return {
        bucketNs,
        bounds: BOUNDS,
        buckets: Array.from({ length }, (_, bucket) => {
          const row = found.get(bucket);
          return {
            startNs: (origin + width * BigInt(bucket)).toString(),
            count: row?.count ?? 0,
            errors: row?.errors ?? 0,
            p50: row?.p50 ?? 0,
            p95: row?.p95 ?? 0,
            p99: row?.p99 ?? 0,
            cells: row?.cells ?? Array.from({ length: BOUNDS.length + 1 }, () => 0),
          };
        }),
      };
    },
  );
};

// --- outliers --------------------------------------------------------------------------------

/** The spans looked at of the selection, and of what it is compared with: the newest. */
const COMPARED = 20_000;
/** A value fewer spans of the selection have says nothing. */
const LEAST = 5;
const VALUES = 40;
const FACTORS = 50;
/** An attribute with more values than this is an id: those past it are not counted. */
const MAX_VALUES = 5000;
const MAX_VALUE = 200;
/** What says who made the span, and nothing of it. */
const IGNORED =
  /^(?:telemetry\.sdk\.|process\.(?:pid|command)|service\.instance\.id$|service\.name$)/;

/** How many spans have each value of each attribute. */
class Counted {
  spans = 0;
  readonly keys = new Map<string, Map<string, number>>();
  add(page: ReadonlyArray<Attributes>): void {
    for (const attributes of page) {
      this.spans += 1;
      for (const key in attributes) {
        const value = attributes[key];
        if (
          (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") ||
          IGNORED.test(key)
        ) {
          continue;
        }
        let values = this.keys.get(key);
        if (values === undefined) {
          values = new Map();
          this.keys.set(key, values);
        }
        const text = String(value).slice(0, MAX_VALUE);
        const count = values.get(text);
        if (count !== undefined || values.size < MAX_VALUES) {
          values.set(text, (count ?? 0) + 1);
        }
      }
    }
  }
}

const share = (count: number, of: number) => (of === 0 ? 0 : count / of);

export const outliers = Effect.fnUntraced(function* (
  store: Store,
  { selection, base }: { readonly selection: Range; readonly base: Range },
  limit?: number,
): Effect.fn.Return<Outliers, TelemetryError> {
  const selected = new Counted();
  const others = new Counted();
  yield* Stream.runForEach(store.attributes(selection, { limit: COMPARED }), (page) =>
    Effect.sync(() => {
      selected.add(page);
    }),
  );
  yield* Stream.runForEach(store.attributes(base, { except: selection, limit: COMPARED }), (page) =>
    Effect.sync(() => {
      others.add(page);
    }),
  );
  const factors = [...selected.keys].flatMap(([key, values]) =>
    [...values]
      .filter(([, count]) => count >= LEAST)
      .toSorted(([, left], [, right]) => right - left)
      .slice(0, VALUES)
      .map(([value, count]) => {
        const beside = others.keys.get(key)?.get(value) ?? 0;
        const selectedShare = share(count, selected.spans);
        const baselineShare = share(beside, others.spans);
        return {
          key,
          value,
          selected: count,
          baseline: beside,
          selectedShare,
          baselineShare,
          score: selectedShare - baselineShare,
        };
      }),
  );
  return {
    selected: selected.spans,
    baseline: others.spans,
    factors: factors
      .filter(({ score }) => score > 0)
      .toSorted((left, right) => right.score - left.score || (left.key < right.key ? -1 : 1))
      .slice(0, limit ?? FACTORS),
  };
});

// --- the map ---------------------------------------------------------------------------------

const MAP_NODES = 200;

const isKind = (kind: string): kind is ServiceMap["nodes"][number]["kind"] =>
  kind === "service" || kind === "model" || kind === "tool";

/** `model:anthropic/claude` as its kind and its name. */
const nodeOf = (id: string) => {
  const at = id.indexOf(":");
  const kind = id.slice(0, at);
  return { id, kind: isKind(kind) ? kind : ("service" as const), label: id.slice(at + 1) };
};

const totalsOf = ({ count, errors, p95 }: Aggregate) => ({ calls: count, errors, p95 });

/** A node's calls are those that came to it from another, or from outside. */
export const map = Effect.fnUntraced(function* (
  store: Store,
  filter: Range,
): Effect.fn.Return<ServiceMap, TelemetryError> {
  const nodes = yield* store.aggregate(filter, { by: ["node"], only: "entries" });
  const edges = yield* store.aggregate(filter, { by: ["caller", "node"], only: "entries" });
  const known = nodes
    .slice(0, MAP_NODES)
    .flatMap((row) =>
      row.keys[0] === undefined ? [] : [{ ...nodeOf(row.keys[0]), ...totalsOf(row) }],
    );
  const ids = new Set(known.map(({ id }) => id));
  const between = edges.flatMap((row) => {
    const [from, to] = row.keys;
    return from === undefined || to === undefined || !ids.has(to)
      ? []
      : [{ from, to, ...totalsOf(row) }];
  });
  // One that calls and was never called in this time: what began before it.
  const callers = new Set(between.map(({ from }) => from).filter((from) => !ids.has(from)));
  return {
    nodes: [
      ...known,
      ...[...callers].map((id) => ({ ...nodeOf(id), calls: 0, errors: 0, p95: 0 })),
    ],
    edges: between,
  };
});

// --- models and tools ------------------------------------------------------------------------

export const ai = Effect.fnUntraced(function* (
  store: Store,
  filter: Range,
): Effect.fn.Return<AiView, TelemetryError> {
  const models = yield* store.aggregate(filter, { by: ["provider", "model"], only: "models" });
  const tools = yield* store.aggregate(filter, { by: ["tool"], only: "tools" });
  return {
    models: models.map((row) => ({
      provider: row.keys[0] ?? "",
      model: row.keys[1] ?? "",
      calls: row.count,
      errors: row.errors,
      p50: row.p50,
      p95: row.p95,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cachedTokens: row.cachedTokens,
      cost: row.cost,
    })),
    tools: tools.map((row) => ({
      tool: row.keys[0] ?? "",
      calls: row.count,
      errors: row.errors,
      p50: row.p50,
      p95: row.p95,
    })),
  };
});
