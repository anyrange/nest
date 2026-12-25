// One metric over time: a line for each of its series, on one axis from zero.
import { useId, useRef, useState } from "react";

import { useSize } from "@/hooks/use-size";
import { formatTokens } from "@/lib/agent-format";
import { formatNs, toEpochMs } from "@/lib/telemetry";
import type { MetricSeries } from "@nest/observability/Schemas";

const COLORS = [1, 2, 3, 4, 5, 6].map((step) => `var(--series-${step})`);
/** The lines that can be told apart. */
export const DRAWN = COLORS.length;

const HEIGHT = 220;
const TOP = 10;
const RIGHT = 10;
const FOOT = 22;

/** What a point comes to: its value, or, of a histogram, the average. */
export const valueOf = (point: MetricSeries["points"][number]): number | undefined =>
  point.value ??
  (point.sum === undefined || point.count === undefined || point.count === 0
    ? undefined
    : point.sum / point.count);

const LENGTHS: { readonly [unit: string]: number | undefined } = {
  ns: 1,
  us: 1000,
  ms: 1e6,
  s: 1e9,
  min: 6e10,
  h: 3.6e12,
};
const BYTES = ["B", "KiB", "MiB", "GiB", "TiB"];

/** A value in its unit, as OpenTelemetry names units: `ms`, `By`, `USD`, `{run}`, `1`. */
export const formatValue = (value: number, unit = ""): string => {
  const length = LENGTHS[unit];
  if (length !== undefined && value >= 0) {
    return value === 0 ? "0" : formatNs(value * length);
  }
  if (unit === "By" && value >= 0) {
    const step = Math.min(BYTES.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
    return `${Number((value / 1024 ** step).toFixed(1))} ${BYTES[step] ?? ""}`;
  }
  const number =
    Number.isInteger(value) && value >= 0
      ? formatTokens(value)
      : Number(value.toPrecision(3)).toLocaleString();
  const name = unit === "1" || unit.startsWith("{") ? "" : unit;
  return name === "" ? number : `${number} ${name}`;
};

/** What tells one series of a metric from another. */
export const nameOf = ({ service, attributes }: MetricSeries): string => {
  const said = Object.entries(attributes).map(
    ([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
  return said.length === 0 ? service : `${service}, ${said.join(", ")}`;
};

/** What each is called among the others: only what they do not all have. */
export const namesOf = (series: ReadonlyArray<MetricSeries>): ReadonlyArray<string> => {
  const parts = series.map(({ service, attributes }) => [
    ["service", service] as const,
    ...Object.entries(attributes).map(
      ([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)] as const,
    ),
  ]);
  const differ = [...new Set(parts.flatMap((each) => each.map(([key]) => key)))].filter(
    (key) => new Set(parts.map((each) => each.find(([name]) => name === key)?.[1])).size > 1,
  );
  return parts.map((each, index) => {
    const own = each.filter(([key]) => differ.includes(key));
    if (own.length === 0) {
      const [one] = series.slice(index);
      return one === undefined ? "" : nameOf(one);
    }
    return own
      .map(([key, value]) => (differ.length === 1 || key === "service" ? value : `${key}=${value}`))
      .join(", ");
  });
};

/** A round number no less than `most`, and the steps up to it. */
export const scaleOf = (total: number, unit?: string) => {
  // Bytes are round in the unit they are written in.
  const base = unit === "By" ? 1024 ** Math.max(0, Math.floor(Math.log2(total) / 10)) : 1;
  return stepsOf(total / base).map((tick) => tick * base);
};

const stepsOf = (most: number) => {
  const step = 10 ** Math.floor(Math.log10(most / 3));
  const width = [1, 2, 5, 10].map((times) => times * step).find((each) => most / each <= 4) ?? most;
  const count = Math.ceil(most / width - 1e-9);
  return Array.from({ length: count + 1 }, (_, index) => index * width);
};

const MINUTE = 60_000;
const TIMES = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10_080].map(
  (minutes) => minutes * MINUTE,
);

/** Round times by the reader's own clock, no more than `most` of them. */
export const timesOf = (start: number, end: number, most: number): ReadonlyArray<number> => {
  const step = TIMES.find((each) => (end - start) / each <= most) ?? end - start;
  const offset = new Date(start).getTimezoneOffset() * MINUTE;
  const first = Math.ceil((start - offset) / step) * step + offset;
  return Array.from(
    { length: Math.max(0, Math.floor((end - first) / step) + 1) },
    (_, index) => first + index * step,
  );
};

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dayTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const MetricChart = ({
  series,
  unit,
  start,
  end,
}: {
  readonly series: ReadonlyArray<MetricSeries>;
  readonly unit: string | undefined;
  /** Milliseconds since the epoch. */
  readonly start: number;
  readonly end: number;
}) => {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const { width: full } = useSize(box);
  const [over, setOver] = useState<number>();
  const names = namesOf(series);
  const lines = series.slice(0, DRAWN).map((each, index) => ({
    name: names[index] ?? nameOf(each),
    color: COLORS[index] ?? "currentColor",
    points: each.points.flatMap((point) => {
      const value = valueOf(point);
      return value === undefined ? [] : [{ at: toEpochMs(point.timeNs), value }];
    }),
  }));
  const values = lines.flatMap(({ points }) => points.map(({ value }) => value));
  const least = Math.min(0, ...values);
  const ticks = scaleOf(Math.max(...values, least + 1e-9, 1e-9), unit);
  const top = ticks.at(-1) ?? 1;
  // As much room as the longest of the figures beside it takes.
  const left = 14 + 6.6 * Math.max(...ticks.map((tick) => formatValue(tick, unit).length));
  const width = Math.max(0, full - left - RIGHT);
  const x = (at: number) => left + ((at - start) / Math.max(1, end - start)) * width;
  const y = (value: number) => TOP + HEIGHT * (1 - (value - least) / (top - least));
  const times = [...new Set(lines.flatMap(({ points }) => points.map(({ at }) => at)))].toSorted(
    (left, right) => left - right,
  );
  const format = end - start > 86_400_000 * 1.5 ? day : time;
  const marks = width < 1 ? [] : timesOf(start, end, Math.max(1, width / 90));

  const nearest = (at: number) =>
    times.reduce<number | undefined>(
      (best, each) =>
        best === undefined || Math.abs(each - at) < Math.abs(best - at) ? each : best,
      undefined,
    );
  /** What each line was at a time: its last point up to then. */
  const at =
    over === undefined ? [] : lines.map((line) => line.points.findLast((p) => p.at <= over));

  return (
    <figure className="min-w-0 text-xs">
      {lines.length < 2 ? null : (
        <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 pb-2">
          {lines.map(({ name, color }) => (
            <li key={name} className="flex max-w-full min-w-0 items-center gap-1.5">
              <span
                aria-hidden
                className="h-0.5 w-3 shrink-0 rounded-full"
                style={{ background: color }}
              />
              <span className="truncate" title={name}>
                {name}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div
        ref={box}
        tabIndex={0}
        role="group"
        aria-label="Chart. The arrow keys read its points."
        aria-describedby={id}
        className="relative rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        style={{ height: TOP + HEIGHT + FOOT }}
        onPointerMove={(event) => {
          const place = event.clientX - event.currentTarget.getBoundingClientRect().left;
          setOver(nearest(start + ((place - left) / Math.max(1, width)) * (end - start)));
        }}
        onPointerLeave={() => setOver(undefined)}
        onBlur={() => setOver(undefined)}
        onKeyDown={(event) => {
          const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (step !== 0) {
            event.preventDefault();
            const from = over === undefined ? (step > 0 ? -1 : times.length) : times.indexOf(over);
            setOver(times[Math.min(times.length - 1, Math.max(0, from + step))]);
          } else if (event.key === "Escape") {
            setOver(undefined);
          }
        }}
      >
        <svg aria-hidden width={full} height={TOP + HEIGHT + FOOT} className="block">
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={left}
                x2={left + width}
                y1={y(tick)}
                y2={y(tick)}
                className="stroke-border"
              />
              <text
                x={left - 8}
                y={y(tick)}
                dy="0.32em"
                textAnchor="end"
                className="fill-muted-foreground tabular-nums"
              >
                {formatValue(tick, unit)}
              </text>
            </g>
          ))}
          {marks.map((moment) => (
            <text
              key={moment}
              // One at an end stays inside.
              x={Math.min(left + width - 14, x(moment))}
              y={TOP + HEIGHT + 16}
              textAnchor="middle"
              className="fill-muted-foreground tabular-nums"
            >
              {format.format(moment)}
            </text>
          ))}
          {over === undefined ? null : (
            <line
              x1={x(over)}
              x2={x(over)}
              y1={TOP}
              y2={TOP + HEIGHT}
              className="stroke-foreground/40"
            />
          )}
          {lines.map(({ name, color, points }, index) => {
            const [only] = points;
            const spot = at[index];
            return (
              <g key={name} style={{ color }}>
                <polyline
                  points={points.map((point) => `${x(point.at)},${y(point.value)}`).join(" ")}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {points.length === 1 && only !== undefined ? (
                  <circle cx={x(only.at)} cy={y(only.value)} r={4} fill="currentColor" />
                ) : null}
                {spot === undefined ? null : (
                  <circle
                    cx={x(spot.at)}
                    cy={y(spot.value)}
                    r={4}
                    fill="currentColor"
                    strokeWidth={2}
                    className="stroke-background"
                  />
                )}
              </g>
            );
          })}
        </svg>
        {over === undefined ? null : (
          <div
            className="pointer-events-none absolute top-1 z-10 max-w-72 rounded-lg bg-popover px-2.5 py-2 text-popover-foreground shadow-md ring-1 ring-foreground/10"
            style={x(over) > full / 2 ? { right: full - x(over) + 10 } : { left: x(over) + 10 }}
          >
            <p className="pb-1 text-muted-foreground tabular-nums">{dayTime.format(over)}</p>
            <ul className="flex flex-col gap-0.5">
              {lines.map(({ name, color }, index) => {
                const spot = at[index];
                return spot === undefined ? null : (
                  <li key={name} className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden
                      className="h-0.5 w-3 shrink-0 rounded-full"
                      style={{ background: color }}
                    />
                    <span className="font-medium tabular-nums">
                      {formatValue(spot.value, unit)}
                    </span>
                    {lines.length < 2 ? null : (
                      <span className="truncate text-muted-foreground">{name}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
      <p id={id} aria-live="polite" className="sr-only">
        {over === undefined
          ? ""
          : `${dayTime.format(over)}: ${lines
              .map(({ name }, index) => {
                const spot = at[index];
                return spot === undefined ? "" : `${name} ${formatValue(spot.value, unit)}`;
              })
              .join(", ")}`}
      </p>
    </figure>
  );
};
