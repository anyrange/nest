"use client";

import type { ComponentProps, ReactNode } from "react";

import { useNow } from "@/hooks/use-now";
import { formatElapsed } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

/** Text with a light passing over it: something is happening, and this is what. */
export function Shimmer({ className, ...props }: ComponentProps<"span">) {
  return <span data-slot="shimmer" className={cn("agent-shimmer", className)} {...props} />;
}

/** The time since `since`, by the second. It stops, and keeps its tenths, once `until` is known. */
export function Elapsed({
  since,
  until,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  since: string | number | Date;
  until?: string | number | Date | undefined;
}) {
  const now = useNow(until === undefined);
  const end = until === undefined ? now : new Date(until).getTime();
  return (
    <span className={cn("whitespace-nowrap tabular-nums", className)} {...props}>
      {formatElapsed(end - new Date(since).getTime())}
    </span>
  );
}

const DOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8];

/** Nine dots a wave crosses, at the size of the text beside them. */
export function WorkingDots({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      aria-hidden
      className={cn("grid size-3.5 shrink-0 grid-cols-3 place-items-center text-live", className)}
      {...props}
    >
      {DOTS.map((dot) => (
        <span
          key={dot}
          className="size-[3px] rounded-full bg-current animate-[agent-pulse_1.2s_ease-in-out_infinite] motion-reduce:animate-none"
          style={{ animationDelay: `${((dot % 3) + Math.floor(dot / 3)) * 120}ms` }}
        />
      ))}
    </span>
  );
}

/**
 * The last row of a run in progress: that it works, on what, and for how long. It is as tall as
 * the `RunFooter` that takes its place, so nothing above it moves when the run ends.
 */
export function Working({
  since,
  children = "Working",
  detail,
  className,
  ...props
}: ComponentProps<"div"> & {
  since?: string | number | Date | undefined;
  /** What it does now, in a word or two: "Thinking", "Running tests". */
  children?: ReactNode;
  /** What stands after the time, such as a hint that Esc stops it. */
  detail?: ReactNode;
}) {
  return (
    <div
      role="status"
      data-slot="working"
      className={cn("flex min-w-0 items-baseline gap-2 text-sm leading-6", className)}
      {...props}
    >
      <WorkingDots className="self-center" />
      <Shimmer className="min-w-0 truncate">{children}</Shimmer>
      {since === undefined ? null : (
        // Out of the live region, or a screen reader would say every second.
        <Elapsed aria-hidden since={since} className="shrink-0 text-xs text-muted-foreground" />
      )}
      {detail === undefined ? null : (
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{detail}</span>
      )}
    </div>
  );
}
