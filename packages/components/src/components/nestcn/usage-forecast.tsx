"use client";

// Where a plan's window ends up at the pace it is used: what is left over the window's time, a
// line to now and a dashed one on to its reset. The line to now is the average, as a provider says
// what is used and not when it was.
import type { ComponentProps, ReactNode } from "react";

import type { UsageWindow } from "@/components/nestcn/usage-limits";
import { useNow } from "@/hooks/use-now";
import { formatDuration } from "@/lib/agent-format";
import { forecastUsage } from "@/lib/usage";
import { cn } from "@/lib/utils";

const DAY = 86_400_000;

/** "14:30" today, "Mon 14:30" in the week, else a date. */
export const formatWhen = (at: number, now: number): string => {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) {
    return time;
  }
  return at - now < 6 * DAY
    ? `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const Fact = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-3">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="tabular-nums">{children}</dd>
  </div>
);

export function UsageForecast({
  window,
  color = "var(--foreground)",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  window: UsageWindow;
  /** A CSS color. */
  color?: string | undefined;
}) {
  const now = useNow(true, 30_000);
  const forecast = forecastUsage(window, now);
  const left = Math.round(Math.min(100, Math.max(0, 100 - window.usedPercent)));
  const head = (
    <div className="flex items-baseline gap-2">
      <span className="min-w-0 truncate">{window.label}</span>
      <span className="font-medium tabular-nums">{left}% left</span>
    </div>
  );
  if (forecast === undefined) {
    return (
      <div
        data-slot="usage-forecast"
        className={cn("flex min-w-0 flex-col gap-2 text-[13px]", className)}
        {...props}
      >
        {head}
        <p className="text-muted-foreground">Too early in the window to tell its pace.</p>
      </div>
    );
  }
  const { start, reset, emptyAt } = forecast;
  const x = (at: number) => ((at - start) / (reset - start)) * 100;
  const nowX = x(now);
  const y = 100 - forecast.left;
  const endX = x(emptyAt ?? reset);
  const endY = 100 - forecast.leftAtReset;
  const line = {
    fill: "none",
    stroke: color,
    strokeWidth: 2,
    vectorEffect: "non-scaling-stroke",
  } as const;
  return (
    <div
      data-slot="usage-forecast"
      className={cn("flex min-w-0 flex-col gap-2 text-[13px]", className)}
      {...props}
    >
      {head}
      <div className="relative h-28 border-y border-border">
        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
        >
          <path d={`M0 0L${nowX} ${y}V100H0Z`} fill={color} opacity="0.22" />
          <path d={`M${nowX} ${y}L${endX} ${endY}V100H${nowX}Z`} fill={color} opacity="0.08" />
          <path d={`M0 0L${nowX} ${y}`} {...line} />
          <path d={`M${nowX} ${y}L${endX} ${endY}`} {...line} strokeDasharray="4 4" />
        </svg>
        <span
          aria-hidden
          className="absolute inset-y-0 w-px bg-foreground/30"
          style={{ left: `${nowX}%` }}
        />
        <span
          aria-hidden
          className="absolute size-2.5 -translate-1/2 rounded-full ring-2 ring-background"
          style={{ left: `${nowX}%`, top: `${y}%`, background: color }}
        />
      </div>
      <div aria-hidden className="relative h-4 text-xs text-muted-foreground tabular-nums">
        {nowX < 35 ? null : <span className="absolute left-0">{formatWhen(start, now)}</span>}
        <span
          className="absolute -translate-x-1/2 text-foreground"
          style={{ left: `clamp(0.9rem, ${nowX}%, calc(100% - 0.9rem))` }}
        >
          Now
        </span>
        {nowX > 65 ? null : <span className="absolute right-0">{formatWhen(reset, now)}</span>}
      </div>
      <dl className="flex flex-col gap-1">
        <Fact label="Runs out">
          {emptyAt === undefined ? (
            "Not before it resets"
          ) : (
            <span className="text-warning-foreground">
              {emptyAt <= now ? "Used up" : formatWhen(emptyAt, now)}
            </span>
          )}
        </Fact>
        <Fact label="Resets">in {formatDuration(Math.ceil((reset - now) / 60_000) * 60_000)}</Fact>
        <Fact label="Left at reset">
          {emptyAt === undefined ? `About ${Math.round(forecast.leftAtReset)}%` : "Nothing"}
        </Fact>
        <Fact label="Average pace">
          {forecast.perHour < 0.05 && forecast.perHour > 0
            ? "<0.1"
            : Number(forecast.perHour.toFixed(1))}
          % an hour
        </Fact>
      </dl>
    </div>
  );
}
