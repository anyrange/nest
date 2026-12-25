// The arithmetic behind a trace on a clock: the tree of its spans, and an axis that shortens the
// stretches in which nothing ran.
import { compareNs, msBetween, spanKind } from "@/lib/telemetry";
import type { Span } from "@/lib/telemetry";

export interface PlacedSpan<S extends Span = Span> {
  readonly span: S;
  readonly depth: number;
  /** How many spans are inside it, however deep: they are the ones that follow it. */
  readonly inside: number;
  /** It names a parent that is not here, and so stands at the top. */
  readonly orphan: boolean;
  /** Milliseconds from the start of the trace. */
  readonly start: number;
  /** One still going ends where the trace does for now. */
  readonly end: number;
}

export interface TraceLayout<S extends Span = Span> {
  readonly startNs: string;
  /** Milliseconds. */
  readonly total: number;
  /** Each under its parent, siblings by when they began. */
  readonly rows: ReadonlyArray<PlacedSpan<S>>;
}

/** Sets the spans in a tree and on one clock. Built without recursion: a trace may be deep. */
export const layoutTrace = <S extends Span>(
  spans: ReadonlyArray<S>,
  nowNs?: string,
): TraceLayout<S> => {
  const sorted = spans.toSorted((left, right) => compareNs(left.startNs, right.startNs));
  const startNs = sorted[0]?.startNs ?? "0";
  const starts = new Map(sorted.map((span) => [span, msBetween(startNs, span.startNs)]));
  const known = new Set(sorted.map(({ spanId }) => spanId));
  const under = new Map<string, Array<S>>();
  const tops: Array<S> = [];
  let total = nowNs === undefined ? 0 : msBetween(startNs, nowNs);
  for (const span of sorted) {
    total = Math.max(total, (starts.get(span) ?? 0) + (span.durationNs ?? 0) / 1e6);
    const parent = span.parentSpanId;
    if (parent === undefined || parent === span.spanId || !known.has(parent)) {
      tops.push(span);
    } else {
      const beside = under.get(parent);
      if (beside === undefined) {
        under.set(parent, [span]);
      } else {
        beside.push(span);
      }
    }
  }
  const rows: Array<PlacedSpan<S>> = [];
  const depths: Array<number> = [];
  const seen = new Set<S>();
  const walk = (top: S) => {
    const waiting = [{ span: top, depth: 0 }];
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      const { span, depth } = next;
      if (seen.has(span)) {
        continue;
      }
      seen.add(span);
      depths.push(depth);
      const start = starts.get(span) ?? 0;
      rows.push({
        span,
        depth,
        inside: 0,
        orphan: depth === 0 && (span.parentSpanId ?? "") !== "",
        start,
        end: span.durationNs === undefined ? total : start + span.durationNs / 1e6,
      });
      for (const child of (under.get(span.spanId) ?? []).toReversed()) {
        waiting.push({ span: child, depth: depth + 1 });
      }
    }
  };
  tops.forEach(walk);
  // What is left names itself as its own ancestor: it is shown all the same.
  sorted.forEach((span) => {
    if (!seen.has(span)) {
      walk(span);
    }
  });
  // A row's own end is the next row that is no deeper: read from the last, each is found once.
  const open: Array<number> = [];
  const insides = new Array<number>(rows.length).fill(0);
  for (let index = rows.length - 1; index >= 0; index--) {
    const depth = depths[index] ?? 0;
    while (open.length > 0 && (depths[open.at(-1) ?? 0] ?? 0) > depth) {
      open.pop();
    }
    insides[index] = (open.at(-1) ?? rows.length) - index - 1;
    open.push(index);
  }
  return {
    startNs,
    total,
    rows: rows.map((row, index) => ({ ...row, inside: insides[index] ?? 0 })),
  };
};

/** What is spent in a trace. A span that has it from those inside it is not counted twice. */
export const totalOf = (
  rows: ReadonlyArray<PlacedSpan>,
  read: (span: Span) => number | undefined,
): number => {
  // Of the spans open at a row, the deepest last: what is inside each says it, or it itself does.
  const sums = new Array<number>(rows.length).fill(0);
  let sum = 0;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row === undefined) {
      continue;
    }
    let inside = 0;
    for (let at = index + 1; at <= index + row.inside; at += (rows[at]?.inside ?? 0) + 1) {
      inside += sums[at] ?? 0;
    }
    sums[index] = inside > 0 ? inside : (read(row.span) ?? 0);
    sum += row.depth === 0 ? (sums[index] ?? 0) : 0;
  }
  return sum;
};

/** A stretch of the clock in which nothing ran. */
export interface Break {
  readonly from: number;
  readonly to: number;
}

/**
 * The stretches so long, beside the time in which something ran, that they would leave no room for
 * it. A span that waits is not something running, nor is one whose children say what it did.
 */
export const findBreaks = ({ rows, total }: TraceLayout): ReadonlyArray<Break> => {
  const busy = rows
    .filter(({ span, inside }) => inside === 0 && spanKind(span) !== "wait")
    .toSorted((left, right) => left.start - right.start);
  const gaps: Array<Break> = [];
  let until = 0;
  for (const { start, end } of busy) {
    if (start > until) {
      gaps.push({ from: until, to: start });
    }
    until = Math.max(until, end);
  }
  if (until < total && busy.length > 0) {
    gaps.push({ from: until, to: total });
  }
  let rest = total;
  const breaks: Array<Break> = [];
  for (const gap of gaps.toSorted((left, right) => right.to - right.from - (left.to - left.from))) {
    const length = gap.to - gap.from;
    if (length < (rest - length) / 2) {
      break;
    }
    rest -= length;
    breaks.push(gap);
  }
  return breaks.toSorted((left, right) => left.from - right.from);
};

export interface Axis {
  /** Where a moment is, from 0 to 1. */
  readonly at: (ms: number) => number;
  readonly breaks: ReadonlyArray<Break>;
  readonly ticks: ReadonlyArray<{
    readonly ms: number;
    /** Milliseconds since the start, or since the break before it. */
    readonly since: number;
    readonly resumed: boolean;
  }>;
}

const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000].concat(
  [1, 2, 5, 10, 15, 30, 60, 120, 240, 720, 1440].map((minutes) => minutes * 60_000),
);

const stepOf = (length: number, most: number): number => {
  // Under a millisecond the same steps, a thousandth or a millionth of the size.
  const scale = length < 1e-3 * most ? 1e-6 : length < most ? 1e-3 : 1;
  return (STEPS.find((step) => step * scale * most >= length) ?? length / scale / most) * scale;
};

/** The axis of a trace, with each break drawn at one short width whatever its length. */
export const axisOf = (
  total: number,
  breaks: ReadonlyArray<Break>,
  /** How many ticks there is room for. */
  most: number,
): Axis => {
  const width = Math.min(0.09, 0.36 / Math.max(1, breaks.length));
  const idle = breaks.reduce((sum, { from, to }) => sum + to - from, 0);
  const ran = Math.max(total - idle, Number.EPSILON);
  const scale = (1 - width * breaks.length) / ran;
  // The stretches between the breaks, each with where on the axis it begins.
  const stretches: Array<{ readonly from: number; readonly to: number; readonly left: number }> =
    [];
  let left = 0;
  let from = 0;
  for (const gap of [...breaks, { from: total, to: total }]) {
    stretches.push({ from, to: gap.from, left });
    left += (gap.from - from) * scale + width;
    from = gap.to;
  }
  const at = (ms: number) => {
    const index = Math.max(
      0,
      stretches.findLastIndex((stretch) => stretch.from <= ms),
    );
    const stretch = stretches[index] ?? { from: 0, to: total, left: 0 };
    const gap = breaks[index];
    if (gap === undefined || ms <= gap.from) {
      return Math.min(
        1,
        Math.max(0, stretch.left + (Math.min(ms, stretch.to) - stretch.from) * scale),
      );
    }
    return (
      stretch.left +
      (gap.from - stretch.from) * scale +
      ((ms - gap.from) / (gap.to - gap.from)) * width
    );
  };
  const step = stepOf(ran, Math.max(1, most));
  const ticks = stretches.flatMap((stretch, index) =>
    // The start of the trace has a tick, and what resumes begins at its break.
    Array.from({ length: Math.floor((stretch.to - stretch.from) / step) + 1 }, (_, nth) => ({
      ms: stretch.from + nth * step,
      since: nth * step,
      resumed: index > 0,
    })).filter(
      ({ ms, since, resumed }) =>
        (!resumed || since > 0) && (stretch.to - ms > step * 0.45 || (since === 0 && !resumed)),
    ),
  );
  return { at, breaks, ticks };
};
