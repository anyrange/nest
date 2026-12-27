"use client";

// What was used day by day, a bar for each, split between those who used it: as amounts, or as
// parts of the day's whole.
import { useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export interface UsageSeries {
  readonly id: string;
  readonly name: string;
  /** A CSS color. */
  readonly color: string;
}

export interface UsagePeriod {
  /** `2026-06-14`. */
  readonly day: string;
  /** By the series' id. */
  readonly values: Readonly<Record<string, number>>;
}

const dayName = (day: string, weekday: boolean) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    ...(weekday ? { weekday: "short" } : {}),
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/** The top of the axis and its lines: a round step that three to five of cover the most. */
const scaleOf = (most: number) => {
  if (most <= 0) {
    return { top: 1, ticks: [0] };
  }
  const rough = most / 4;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = unit * ([1, 2, 2.5, 5, 10].find((each) => each * unit >= rough) ?? 10);
  const count = Math.ceil(most / step - 1e-9);
  return { top: count * step, ticks: Array.from({ length: count + 1 }, (_, at) => at * step) };
};

const percent = (part: number) => (part > 0 && part < 0.01 ? "<1%" : `${Math.round(part * 100)}%`);

export function UsageChart({
  periods,
  series,
  share = false,
  focus,
  format,
  className,
  ...props
}: Omit<ComponentProps<"figure">, "children"> & {
  /** One for each day, oldest first, none left out. */
  periods: ReadonlyArray<UsagePeriod>;
  /** From the bottom of a bar up. */
  series: ReadonlyArray<UsageSeries>;
  /** Each day as parts of its whole. */
  share?: boolean | undefined;
  /** The series to pick out: the others are dimmed. */
  focus?: string | undefined;
  format: (value: number) => string;
}) {
  const [over, setOver] = useState<number>();
  const totals = periods.map(({ values }) =>
    series.reduce((sum, { id }) => sum + (values[id] ?? 0), 0),
  );
  const most = Math.max(0, ...totals);
  const { top, ticks } = share ? { top: 1, ticks: [0, 0.25, 0.5, 0.75, 1] } : scaleOf(most);
  const count = periods.length;
  // Counted back from the last day, which is the one people look for.
  const every = Math.max(1, Math.ceil(count / 6));
  const place = (index: number) => ((index + 0.5) / count) * 100;
  const hovered = over === undefined ? undefined : periods[over];
  const hoveredTotal = over === undefined ? 0 : (totals[over] ?? 0);
  return (
    <figure
      data-slot="usage-chart"
      aria-label={`${share ? "Share" : "Amount"} by day, ${series.map(({ name }) => name).join(", ")}. The most in a day: ${format(most)}`}
      className={cn("min-w-0 text-xs text-muted-foreground tabular-nums", className)}
      {...props}
    >
      <div className="relative ml-12 h-64" onPointerLeave={() => setOver(undefined)}>
        {ticks.map((tick) => (
          <div
            key={tick}
            aria-hidden
            className="absolute inset-x-0 border-t border-border"
            style={{ bottom: `${(tick / top) * 100}%` }}
          >
            <span className="absolute right-full mr-3 -translate-y-1/2 whitespace-nowrap">
              {share ? percent(tick) : tick === 0 ? "0" : format(tick).replace(".00", "")}
            </span>
          </div>
        ))}
        <div className="absolute inset-0 flex">
          {periods.map(({ day, values }, index) => {
            const total = totals[index] ?? 0;
            return (
              <div
                key={day}
                onPointerEnter={() => setOver(index)}
                className={cn(
                  "flex h-full min-w-0 flex-1 items-end justify-center transition-opacity duration-150 motion-reduce:transition-none",
                  over !== undefined && over !== index && "opacity-60",
                )}
              >
                {total === 0 ? null : (
                  <div
                    className={cn(
                      "flex min-h-0.5 max-w-9 flex-col-reverse overflow-hidden rounded-t-sm",
                      count > 45 ? "w-3/4 gap-px" : "w-4/5 gap-0.5",
                    )}
                    style={{ height: share ? "100%" : `${(total / top) * 100}%` }}
                  >
                    {series.map(({ id, color }) =>
                      (values[id] ?? 0) === 0 ? null : (
                        <div
                          key={id}
                          className={cn(
                            "min-h-0 basis-0 transition-opacity duration-150 motion-reduce:transition-none",
                            focus !== undefined && focus !== id && "opacity-20",
                          )}
                          style={{ flexGrow: values[id], background: color }}
                        />
                      ),
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {hovered === undefined || over === undefined || hoveredTotal === 0 ? null : (
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-2 z-10 flex min-w-44 flex-col gap-1.5 rounded-lg bg-popover px-3 py-2.5 text-popover-foreground shadow-lg ring-1 ring-foreground/10",
              place(over) > 50 ? "-translate-x-[calc(100%+1.25rem)]" : "translate-x-5",
            )}
            style={{ left: `${place(over)}%` }}
          >
            <div className="flex items-baseline justify-between gap-6">
              <span className="text-muted-foreground">{dayName(hovered.day, true)}</span>
              <span className="font-medium">{format(hoveredTotal)}</span>
            </div>
            {/* As they are stacked. */}
            {series.toReversed().map(({ id, name, color }) => {
              const value = hovered.values[id] ?? 0;
              return value === 0 ? null : (
                <div key={id} className="flex items-center gap-2">
                  <span className="h-0.5 w-2.5 rounded-full" style={{ background: color }} />
                  <span className="whitespace-nowrap text-muted-foreground">{name}</span>
                  <span className="ml-auto pl-4">{format(value)}</span>
                  <span className="w-8 text-right text-muted-foreground">
                    {percent(value / hoveredTotal)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div aria-hidden className="relative mt-2 ml-12 h-4">
        {periods.map(({ day }, index) =>
          (count - 1 - index) % every === 0 ? (
            <span
              key={day}
              // The last one ends with the chart, not past it.
              className={cn(
                "absolute whitespace-nowrap",
                index === count - 1 ? "right-0" : "-translate-x-1/2",
              )}
              style={index === count - 1 ? undefined : { left: `${place(index)}%` }}
            >
              {dayName(day, false)}
            </span>
          ) : null,
        )}
      </div>
    </figure>
  );
}
