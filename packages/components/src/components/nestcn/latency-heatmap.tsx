"use client";

// How long things took over time: when across, how long up on a logarithmic scale, and how many
// as the strength of a cell. An area of it, dragged or set with the keys, is given back as the
// times and the durations it spans.
import { ChartLineIcon, XIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, PointerEvent } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { ListState } from "@/components/nestcn/list-state";
import type { ListProgress } from "@/components/nestcn/list-state";
import { ScrollBox } from "@/components/nestcn/scroll-box";
import { useSize } from "@/hooks/use-size";
import { plural } from "@/lib/agent-format";
import { seriesColor } from "@/lib/series";
import { formatNs, toEpochMs } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

export interface Latency {
  /** How long a column is, in nanoseconds. */
  readonly bucketNs: number;
  /** The upper bounds of the rows, in nanoseconds, lowest first. The last row has none. */
  readonly bounds: ReadonlyArray<number>;
  readonly buckets: ReadonlyArray<{
    readonly startNs: string;
    readonly count: number;
    readonly errors: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
    /** One count for each of `bounds`, and one past the last. */
    readonly cells: ReadonlyArray<number>;
  }>;
}

export interface LatencySelection {
  /** ISO dates. */
  readonly from: string;
  readonly to: string;
  readonly minMs: number;
  /** Not there when it has no upper end. */
  readonly maxMs?: number | undefined;
}

interface Cell {
  readonly column: number;
  readonly row: number;
}

/** Two corners. */
interface Area {
  readonly start: Cell;
  readonly end: Cell;
}

const LINES = ["p50", "p95", "p99"] as const;

/** From a few to the most, in even steps of one color. */
const LEVELS = [18, 34, 50, 66, 83, 100].map(
  (part) => `color-mix(in oklab, ${seriesColor(0)} ${part}%, transparent)`,
);

const LEFT = 44;
const TOP = 6;
const ERRORS = 16;
const FOOT = 20;

const SECOND = 1e9;
const MINUTE = 60 * SECOND;
const DECADES = [
  1e3,
  1e4,
  1e5,
  1e6,
  1e7,
  1e8,
  SECOND,
  10 * SECOND,
  MINUTE,
  10 * MINUTE,
  60 * MINUTE,
  600 * MINUTE,
];

const TIMES = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10_080].map(
  (minutes) => minutes * 60_000,
);
const DAY = 86_400_000;

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The labels of the durations, at least a line apart, the round ones first. */
const durationTicks = (low: number, high: number, height: number): ReadonlyArray<number> => {
  const inside = (ns: number) => ns >= low * 0.999 && ns <= high * 1.001;
  const between = DECADES.flatMap((ns) => [ns * 2, ns * 5].filter((each) => each !== MINUTE * 5));
  const scale = height / Math.log(high / low);
  const kept: Array<number> = [];
  for (const ns of [...DECADES, 5 * MINUTE, ...between].filter(inside)) {
    if (kept.every((other) => Math.abs(Math.log(ns / other)) * scale >= 30)) {
      kept.push(ns);
    }
  }
  return kept;
};

/** The labels of the times, at round ones by the reader's own clock. */
const timeTicks = (from: number, to: number, most: number): ReadonlyArray<number> => {
  const step = TIMES.find((each) => (to - from) / each <= most) ?? to - from;
  const offset = new Date(from).getTimezoneOffset() * 60_000;
  const first = Math.ceil((from - offset) / step) * step + offset;
  return Array.from({ length: Math.max(0, Math.floor((to - first) / step) + 1) }, (_, index) => {
    const at = first + index * step;
    return at;
  });
};

/** What the chart is drawn from: only the rows between the shortest and the longest there was. */
const measure = ({ bucketNs, bounds, buckets }: Latency) => {
  const step = bucketNs / 1e6;
  const [first] = buckets;
  const last = buckets.at(-1);
  const ratio = (bounds[1] ?? 2) / (bounds[0] ?? 1);
  const from = first === undefined ? 0 : toEpochMs(first.startNs);
  const columns = last === undefined ? 0 : Math.round((toEpochMs(last.startNs) - from) / step) + 1;
  const used = bounds
    .concat(Infinity)
    .flatMap((_, row) => (buckets.some(({ cells }) => (cells[row] ?? 0) > 0) ? [row] : []));
  // A chart of one duration still has something above and below it.
  const low = Math.max(0, (used[0] ?? 0) - (used.length < 4 ? 2 : 0));
  const high = Math.min(bounds.length, (used.at(-1) ?? 0) + (used.length < 4 ? 2 : 0));
  const lower = (row: number) => (row === 0 ? (bounds[0] ?? 1) / ratio : (bounds[row - 1] ?? 1));
  const upper = (row: number) => bounds[row] ?? (bounds.at(-1) ?? 1) * ratio;
  return {
    from,
    step,
    columns,
    low,
    high,
    lower,
    upper,
    most: Math.max(1, ...buckets.flatMap(({ cells }) => cells)),
    mostErrors: Math.max(1, ...buckets.map(({ errors }) => errors)),
    count: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
    errors: buckets.reduce((sum, bucket) => sum + bucket.errors, 0),
    byColumn: new Map(
      buckets.map((bucket) => [Math.round((toEpochMs(bucket.startNs) - from) / step), bucket]),
    ),
  };
};

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

const ordered = ({ start, end }: Area) => ({
  left: Math.min(start.column, end.column),
  right: Math.max(start.column, end.column),
  low: Math.min(start.row, end.row),
  high: Math.max(start.row, end.row),
});

export function LatencyHeatmap({
  latency,
  selection,
  onSelect,
  defaultLines = true,
  height = 200,
  unit = "span",
  empty = "No spans in this time.",
  loading = false,
  error,
  onRetry,
  className,
  ...props
}: Omit<ComponentProps<"figure">, "children" | "onSelect"> &
  Omit<ListProgress, "onMore"> & {
    latency: Latency;
    /** The area that is selected. */
    selection?: LatencySelection | undefined;
    /** An area was dragged, or selected with the keys; nothing, when it was let go. */
    onSelect?: ((selection: LatencySelection | undefined) => void) | undefined;
    /** Whether the percentiles start out drawn. */
    defaultLines?: boolean | undefined;
    /** Of the cells, in pixels. */
    height?: number | undefined;
    /** What is counted, for one. */
    unit?: string | undefined;
    empty?: string | undefined;
  }) {
  const box = useRef<HTMLDivElement>(null);
  const { width: full } = useSize(box);
  const [lines, setLines] = useState(defaultLines);
  const [over, setOver] = useState<Cell>();
  const [area, setArea] = useState<Area>();
  const [dragging, setDragging] = useState(false);
  const chart = useMemo(() => measure(latency), [latency]);
  const { from, step, columns, low, high, lower, upper, most, byColumn } = chart;

  const right = lines ? 30 : 6;
  const width = Math.max(0, full - LEFT - right);
  const columnWidth = width / Math.max(1, columns);
  const [floor, ceiling] = [lower(low), upper(high)];
  const y = (ns: number) =>
    TOP + height * (1 - Math.log(clamp(ns, floor, ceiling) / floor) / Math.log(ceiling / floor));
  const x = (column: number) => LEFT + column * columnWidth;
  const foot = TOP + height;

  const cells = useMemo(
    () =>
      [...byColumn].flatMap(([column, bucket]) =>
        bucket.cells.flatMap((count, row) =>
          count === 0
            ? []
            : [
                {
                  column,
                  row,
                  level: Math.ceil(Math.sqrt(count / most) * LEVELS.length) - 1,
                },
              ],
        ),
      ),
    [byColumn, most],
  );

  const select = (chosen: Area) => {
    const box = ordered(chosen);
    onSelect?.({
      from: new Date(from + box.left * step).toISOString(),
      to: new Date(from + (box.right + 1) * step).toISOString(),
      minMs: box.low === 0 ? 0 : lower(box.low) / 1e6,
      ...(box.high >= latency.bounds.length ? {} : { maxMs: upper(box.high) / 1e6 }),
    });
  };
  const clear = () => {
    setArea(undefined);
    onSelect?.(undefined);
  };

  const cellAt = (event: PointerEvent<SVGSVGElement>): Cell => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const height = event.clientY - bounds.top;
    const row = Array.from({ length: high - low + 1 }, (_, index) => low + index).find(
      (each) => y(upper(each)) <= height,
    );
    return {
      column: clamp(Math.floor((event.clientX - bounds.left - LEFT) / columnWidth), 0, columns - 1),
      row: row ?? high,
    };
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      clear();
      return;
    }
    const cell = area?.end ?? over ?? { column: columns - 1, row: low };
    if ((event.key === "Enter" || event.key === " ") && onSelect !== undefined) {
      event.preventDefault();
      select(area ?? { start: cell, end: cell });
      return;
    }
    const moves: { readonly [key: string]: Cell | undefined } = {
      ArrowLeft: { column: -1, row: 0 },
      ArrowRight: { column: 1, row: 0 },
      ArrowUp: { column: 0, row: 1 },
      ArrowDown: { column: 0, row: -1 },
      Home: { column: -columns, row: 0 },
      End: { column: columns, row: 0 },
    };
    const move = moves[event.key];
    if (move !== undefined) {
      event.preventDefault();
      const next = {
        column: clamp(cell.column + move.column, 0, columns - 1),
        row: clamp(cell.row + move.row, low, high),
      };
      setArea({ start: event.shiftKey ? (area?.start ?? cell) : next, end: next });
      setOver(next);
    }
  };

  // What is being drawn, or else what was selected before.
  const drawn =
    area === undefined
      ? selection === undefined
        ? undefined
        : {
            left: LEFT + ((Date.parse(selection.from) - from) / step) * columnWidth,
            right: LEFT + ((Date.parse(selection.to) - from) / step) * columnWidth,
            top: y(selection.maxMs === undefined ? ceiling : selection.maxMs * 1e6),
            bottom: y(Math.max(floor, selection.minMs * 1e6)),
          }
      : {
          left: x(ordered(area).left),
          right: x(ordered(area).right + 1),
          top: y(upper(ordered(area).high)),
          bottom: y(lower(ordered(area).low)),
        };

  // The lines in stretches: a column with nothing in it breaks them.
  const pathOf = (line: (typeof LINES)[number]) =>
    Array.from({ length: columns }, (_, column) => {
      const bucket = byColumn.get(column);
      if (bucket === undefined || bucket.count === 0) {
        return "";
      }
      const joined = (byColumn.get(column - 1)?.count ?? 0) > 0;
      const point = `${x(column + 0.5).toFixed(1)} ${y(bucket[line]).toFixed(1)}`;
      return joined ? `L${point}` : `M${point}h0.01`;
    }).join("");
  const final = latency.buckets.findLast(({ count }) => count > 0);
  // Longest first, each at least a line under the one above it.
  const labels: Array<{ readonly line: string; readonly at: number }> = [];
  for (const line of LINES.toReversed()) {
    labels.push({
      line,
      at: Math.max(y(final?.[line] ?? floor), (labels.at(-1)?.at ?? -20) + 13),
    });
  }

  const told = over === undefined ? undefined : byColumn.get(over.column);
  const timeOf = (column: number) => {
    const at = from + column * step;
    return `${columns * step > DAY ? `${day.format(at)}, ` : ""}${clock.format(at)}`;
  };
  const rangeOf = (row: number) =>
    row === 0
      ? `under ${formatNs(upper(0))}`
      : row >= latency.bounds.length
        ? `over ${formatNs(lower(row))}`
        : `${formatNs(lower(row))} to ${formatNs(upper(row))}`;
  // Not so low that it would touch what stands under the axis.
  const yTicks = durationTicks(floor, ceiling, height).filter((ns) => y(ns) < foot - 10);
  const ticks = timeTicks(from, from + columns * step, Math.max(1, width / 72));

  const shows = chart.count > 0 && (error === undefined || error === null);

  return (
    <figure
      data-slot="latency-heatmap"
      aria-busy={loading}
      className={cn("flex min-w-0 flex-col gap-2 text-xs text-muted-foreground", className)}
      {...props}
    >
      <div className={cn("flex min-h-6 min-w-0 items-start gap-2", !shows && "hidden")}>
        <figcaption
          aria-live={area === undefined ? "off" : "polite"}
          className="flex min-h-10 min-w-0 flex-1 flex-wrap content-start items-baseline gap-x-3 gap-y-0.5 tabular-nums sm:min-h-6"
        >
          {over === undefined ? (
            <>
              <span className="text-sm font-medium text-foreground">
                {plural(chart.count, unit)}
              </span>
              <span>{plural(chart.errors, "error")}</span>
            </>
          ) : (
            <>
              <span className="text-sm font-medium text-foreground">
                {plural(told?.cells[over.row] ?? 0, unit)}
              </span>
              <span>
                {rangeOf(over.row)} at {timeOf(over.column)}
              </span>
              {told === undefined || told.count === 0 ? null : (
                <span>
                  p50 {formatNs(told.p50)}, p95 {formatNs(told.p95)}, p99 {formatNs(told.p99)}
                  {told.errors === 0 ? "" : `, ${plural(told.errors, "error")}`}
                </span>
              )}
            </>
          )}
        </figcaption>
        {selection === undefined && area === undefined ? null : (
          <button
            type="button"
            onClick={clear}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-accent px-1.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-9"
          >
            <XIcon aria-hidden className="size-3.5" />
            Clear selection
          </button>
        )}
        <button
          type="button"
          aria-pressed={lines}
          aria-label="Percentiles"
          title="Percentiles"
          onClick={() => setLines(!lines)}
          className={cn(
            "grid size-6 shrink-0 place-items-center rounded-md outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:size-9",
            lines && "bg-accent text-foreground",
          )}
        >
          <ChartLineIcon aria-hidden className="size-3.5" />
        </button>
      </div>

      <div ref={box} className="min-w-0">
        {!shows ? (
          <ListState count={0} empty={empty} loading={loading} error={error} onRetry={onRetry} />
        ) : width === 0 ? (
          <div style={{ height: foot + ERRORS + FOOT }} />
        ) : (
          <svg
            width={full}
            height={foot + ERRORS + FOOT}
            role="application"
            aria-roledescription="heatmap"
            aria-label={`How long ${plural(chart.count, unit)} took over time. Arrow keys move, Shift and an arrow select an area, Enter confirms it, Escape clears it.`}
            tabIndex={0}
            className={cn(
              "block touch-pan-y rounded-md outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/70",
              onSelect !== undefined && "cursor-crosshair",
              loading && "opacity-50",
            )}
            onKeyDown={onKeyDown}
            onBlur={() => {
              setArea(undefined);
              setOver(undefined);
            }}
            onPointerDown={(event) => {
              if (onSelect === undefined || event.button !== 0) {
                return;
              }
              event.currentTarget.setPointerCapture(event.pointerId);
              const cell = cellAt(event);
              setDragging(true);
              setArea({ start: cell, end: cell });
            }}
            onPointerMove={(event) => {
              const cell = cellAt(event);
              setOver(cell);
              if (dragging) {
                setArea((was) => ({ start: was?.start ?? cell, end: cell }));
              }
            }}
            onPointerUp={() => {
              if (dragging && area !== undefined) {
                select(area);
              }
              setDragging(false);
              setArea(undefined);
            }}
            // The page is being scrolled with this finger instead.
            onPointerCancel={() => {
              setDragging(false);
              setArea(undefined);
            }}
            onPointerLeave={() => {
              if (!dragging) {
                setOver(undefined);
              }
            }}
          >
            {yTicks.map((ns) => (
              <g key={ns}>
                <line x1={LEFT} x2={LEFT + width} y1={y(ns)} y2={y(ns)} className="stroke-border" />
                <text
                  x={LEFT - 6}
                  y={y(ns)}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-muted-foreground tabular-nums"
                >
                  {formatNs(ns)}
                </text>
              </g>
            ))}
            <g>
              {cells.map(({ column, row, level }) => (
                <rect
                  key={`${column}:${row}`}
                  x={x(column) + 0.5}
                  y={y(upper(row)) + 0.5}
                  width={Math.max(1, columnWidth - 1)}
                  height={Math.max(1, y(lower(row)) - y(upper(row)) - 1)}
                  rx={1.5}
                  fill={LEVELS[level]}
                />
              ))}
            </g>
            {over === undefined ? null : (
              <rect
                x={x(over.column)}
                y={y(upper(over.row))}
                width={columnWidth}
                height={y(lower(over.row)) - y(upper(over.row))}
                rx={2}
                className="pointer-events-none fill-none stroke-foreground"
              />
            )}
            {lines
              ? LINES.map((line) => (
                  <g key={line} fill="none" strokeLinecap="round" strokeLinejoin="round">
                    <path d={pathOf(line)} strokeWidth={4.5} className="stroke-background/80" />
                    <path d={pathOf(line)} strokeWidth={1.5} className="stroke-foreground" />
                  </g>
                ))
              : null}
            {lines
              ? labels.map(({ line, at }) => (
                  <text
                    key={line}
                    x={LEFT + width + 4}
                    y={at}
                    dy="0.32em"
                    className="fill-foreground"
                  >
                    {line}
                  </text>
                ))
              : null}
            {drawn === undefined ? null : (
              <rect
                x={drawn.left}
                y={drawn.top}
                width={Math.max(2, drawn.right - drawn.left)}
                height={Math.max(2, drawn.bottom - drawn.top)}
                rx={3}
                strokeWidth={1.5}
                className="pointer-events-none fill-foreground/8 stroke-foreground"
              />
            )}
            <line
              x1={LEFT}
              x2={LEFT + width}
              y1={foot + 0.5}
              y2={foot + 0.5}
              className="stroke-border"
            />
            {chart.errors === 0 ? null : (
              <>
                <text
                  x={LEFT - 6}
                  y={foot + ERRORS / 2 + 1}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-muted-foreground"
                >
                  Errors
                </text>
                {[...byColumn].map(([column, { errors }]) => {
                  const tall = 4 + (errors / chart.mostErrors) * (ERRORS - 7);
                  return errors === 0 ? null : (
                    <rect
                      key={column}
                      x={x(column) + 0.5}
                      y={foot + 3}
                      width={Math.max(2, columnWidth - 1)}
                      height={tall}
                      rx={1}
                      className="fill-destructive"
                    />
                  );
                })}
              </>
            )}
            {ticks.map((at) => {
              const place = LEFT + ((at - from) / step) * columnWidth;
              // One at an edge would be cut by it.
              return place > full - 18 ? null : (
                <text
                  key={at}
                  x={place}
                  y={foot + ERRORS + 14}
                  textAnchor="middle"
                  className="fill-muted-foreground tabular-nums"
                >
                  {(ticks[1] ?? 0) - (ticks[0] ?? 0) >= DAY ? day.format(at) : clock.format(at)}
                </text>
              );
            })}
          </svg>
        )}
      </div>

      {!shows ? null : (
        <Fold className="min-w-0">
          <div className="flex items-center justify-between gap-3">
            <FoldTrigger className="h-6 rounded-md pr-1 hover:text-foreground pointer-coarse:h-9">
              <FoldChevron />
              As a table
            </FoldTrigger>
            <span aria-hidden className="flex items-center gap-1">
              <span className="pr-1">Fewer</span>
              {LEVELS.map((level) => (
                <span
                  key={level}
                  className="size-2.5 rounded-[2px]"
                  style={{ background: level }}
                />
              ))}
              <span className="pl-1">More</span>
            </span>
          </div>
          <FoldContent className="pt-2">
            <ScrollBox className="max-h-64">
              <table className="w-full text-right tabular-nums">
                <thead>
                  <tr className="border-b border-border">
                    <th className="py-1 text-left font-normal">From</th>
                    <th className="py-1 pl-3 font-normal">Count</th>
                    <th className="py-1 pl-3 font-normal">Errors</th>
                    {LINES.map((line) => (
                      <th key={line} className="py-1 pl-3 font-normal">
                        {line}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="text-foreground">
                  {[...byColumn].map(([column, bucket]) => (
                    <tr key={column} className="border-b border-border/60">
                      <th className="py-1 text-left font-normal">{timeOf(column)}</th>
                      <td className="py-1 pl-3">{bucket.count.toLocaleString()}</td>
                      <td className="py-1 pl-3">{bucket.errors.toLocaleString()}</td>
                      {LINES.map((line) => (
                        <td key={line} className="py-1 pl-3">
                          {bucket.count === 0 ? "" : formatNs(bucket[line])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollBox>
          </FoldContent>
        </Fold>
      )}
    </figure>
  );
}
