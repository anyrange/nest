"use client";

import { useState } from "react";
import type { ComponentProps } from "react";

import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface ActivityDay {
  /** `2026-06-14`. */
  readonly date: string;
  readonly count: number;
}

const LEVELS = ["bg-foreground/7", "bg-primary/30", "bg-primary/50", "bg-primary/75", "bg-primary"];

const dayName = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/** Days as squares and weeks as columns, stronger the more was done: runs, reviews, tokens. */
export function ActivityGrid({
  days,
  unit = "run",
  className,
  ...props
}: Omit<ComponentProps<"figure">, "children"> & {
  /** One for each day, oldest first, none left out. */
  days: ReadonlyArray<ActivityDay>;
  /** What is counted, for one: "run", "review". */
  unit?: string | undefined;
}) {
  const [over, setOver] = useState<ActivityDay>();
  const most = Math.max(1, ...days.map((day) => day.count));
  const total = days.reduce((sum, day) => sum + day.count, 0);
  const first = days[0];
  // Weeks begin on Monday: what comes before the first day is left empty.
  const lead = first === undefined ? 0 : (new Date(`${first.date}T00:00:00Z`).getUTCDay() + 6) % 7;
  const last = days.at(-1);
  return (
    <figure
      data-slot="activity-grid"
      className={cn("flex min-w-0 flex-col gap-2.5 text-xs text-muted-foreground", className)}
      {...props}
    >
      <figcaption className="flex items-baseline gap-2">
        {over === undefined ? (
          <>
            <span className="text-sm font-medium text-foreground">{plural(total, unit)}</span>
            {first === undefined || last === undefined ? null : (
              <span>
                {dayName(first.date)} to {dayName(last.date)}
              </span>
            )}
          </>
        ) : (
          <>
            <span className="text-sm font-medium text-foreground">{plural(over.count, unit)}</span>
            <span>{dayName(over.date)}</span>
          </>
        )}
      </figcaption>
      <div
        role="img"
        aria-label={`${plural(total, unit)} over ${plural(days.length, "day")}, ${most} on the busiest`}
        onPointerLeave={() => setOver(undefined)}
        className="grid grid-flow-col grid-rows-7 gap-[3px]"
        style={{
          gridTemplateColumns: `repeat(${Math.ceil((days.length + lead) / 7)}, minmax(0, 14px))`,
        }}
      >
        {days.map((day, index) => (
          <span
            key={day.date}
            onPointerEnter={() => setOver(day)}
            className={cn(
              "aspect-square rounded-[3px] hover:ring-1 hover:ring-foreground",
              LEVELS[day.count === 0 ? 0 : Math.ceil((day.count / most) * 4)],
            )}
            style={index === 0 ? { gridRowStart: lead + 1 } : undefined}
          />
        ))}
      </div>
      <div aria-hidden className="flex items-center gap-1">
        <span className="pr-1">Less</span>
        {LEVELS.map((level) => (
          <span key={level} className={cn("size-2.5 rounded-[3px]", level)} />
        ))}
        <span className="pl-1">More</span>
      </div>
    </figure>
  );
}
