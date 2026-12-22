"use client";

// Where a run's time went: every call as a bar on one clock, so what ran together stands
// together and what everything waited on is the long one.
import { useMemo, useState } from "react";
import type { ComponentProps } from "react";

import { formatDuration } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface TraceSpan {
  readonly id: string;
  readonly label: string;
  /** `model` for the model's own time; a tool's kind otherwise. */
  readonly kind: string;
  /** Milliseconds from the start of the run. */
  readonly start: number;
  /** Without one it is still going. */
  readonly end?: number | undefined;
  readonly failed?: boolean | undefined;
  /** How deep it stands under what called it. */
  readonly depth?: number | undefined;
}

/** A round number of ticks a person can read: 1, 2 or 5 of some power of ten, or minutes. */
const tickEvery = (total: number) => {
  const steps = [
    10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000,
    600_000, 1_800_000, 3_600_000,
  ];
  return steps.find((step) => total / step <= 5) ?? total / 4;
};

export function Trace({
  spans,
  now,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  spans: ReadonlyArray<TraceSpan>;
  /** Milliseconds from the start of the run, where a span still going ends for now. */
  now?: number | undefined;
  onSelect?: ((span: TraceSpan) => void) | undefined;
}) {
  const [active, setActive] = useState<string>();
  const total = useMemo(
    () => Math.max(1, now ?? 0, ...spans.map((span) => span.end ?? span.start)),
    [spans, now],
  );
  const step = tickEvery(total);
  const ticks = Array.from({ length: Math.floor(total / step) }, (_, index) => (index + 1) * step)
    // One against the right edge would run into the total.
    .filter((tick) => tick < total * 0.93);
  const at = (ms: number) => `${(ms / total) * 100}%`;
  return (
    <div
      data-slot="trace"
      className={cn(
        "grid min-w-0 grid-cols-[minmax(6rem,2fr)_minmax(0,5fr)] gap-x-3 text-xs",
        className,
      )}
      onPointerLeave={() => setActive(undefined)}
      {...props}
    >
      <span />
      <div className="relative mb-1.5 h-4 text-muted-foreground tabular-nums">
        <span className="absolute left-0">0</span>
        {ticks.map((tick) => (
          <span key={tick} className="absolute -translate-x-1/2" style={{ left: at(tick) }}>
            {formatDuration(tick).replace(".0", "")}
          </span>
        ))}
        <span className="absolute right-0 bg-background pl-1 text-foreground">
          {formatDuration(total)}
        </span>
      </div>
      <ol className="col-span-2 grid grid-cols-subgrid">
        {spans.map((span) => {
          const running = span.end === undefined;
          const end = span.end ?? total;
          const lit = active === span.id;
          const wide = (end - span.start) / total > 0.7;
          return (
            <li key={span.id} className="col-span-2 grid grid-cols-subgrid">
              <button
                type="button"
                disabled={onSelect === undefined}
                aria-label={`${span.label}, ${running ? "running" : formatDuration(end - span.start)}, from ${formatDuration(span.start)}${span.failed === true ? ", failed" : ""}`}
                onPointerEnter={() => setActive(span.id)}
                onFocus={() => setActive(span.id)}
                onBlur={() => setActive(undefined)}
                onClick={() => onSelect?.(span)}
                className="col-span-2 grid h-6 grid-cols-subgrid items-center rounded-md text-left outline-none enabled:hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/70"
              >
                <span
                  className={cn(
                    "truncate pl-1 text-muted-foreground",
                    lit && "text-foreground",
                    span.failed === true && "text-destructive",
                  )}
                  style={{ paddingLeft: `${0.25 + (span.depth ?? 0) * 0.75}rem` }}
                >
                  {span.label}
                </span>
                <span className="relative h-full">
                  {ticks.map((tick) => (
                    <span
                      key={tick}
                      className="absolute inset-y-0 w-px bg-border/60"
                      style={{ left: at(tick) }}
                    />
                  ))}
                  <span
                    className={cn(
                      "absolute inset-y-1.5 min-w-[3px] rounded-[3px] transition-[filter]",
                      span.kind === "model" ? "bg-foreground/20" : "bg-foreground/55",
                      span.failed === true && "bg-destructive",
                      running &&
                        "animate-[agent-pulse_1.6s_ease-in-out_infinite] bg-live motion-reduce:animate-none",
                    )}
                    style={{ left: at(span.start), width: at(end - span.start) }}
                  />
                  {lit ? (
                    <span
                      className={cn(
                        "absolute top-1/2 z-10 -translate-y-1/2 rounded-md bg-popover px-1.5 py-0.5 text-popover-foreground tabular-nums shadow-sm ring-1 ring-foreground/10",
                        // Beside the bar, on whichever side has the room.
                        wide ? "" : end / total > 0.75 ? "-translate-x-full -ml-1.5" : "ml-1.5",
                      )}
                      style={{
                        left: at(wide ? span.start : end / total > 0.75 ? span.start : end),
                      }}
                    >
                      {formatDuration(end - span.start)}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
