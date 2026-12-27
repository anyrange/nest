"use client";

// What is left of a plan's windows. The bar is what is left, and the tick how much of the window's time is left: a bar short of its tick runs out early.
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { useNow } from "@/hooks/use-now";
import { formatDuration } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface UsageWindow {
  readonly id: string;
  /** "Session", "Weekly". */
  readonly label: string;
  /** From 0 to 100. */
  readonly usedPercent: number;
  readonly resetsAt?: string | number | Date | undefined;
  /** How long the window is, for the tick. */
  readonly lengthMs?: number | undefined;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

/** What is left of a window, and of its time, from 0 to 100: `early` when it runs out first. */
export const useUsageLeft = (window: UsageWindow) => {
  const now = useNow(true, 30_000);
  const left = clamp(100 - window.usedPercent);
  const until =
    window.resetsAt === undefined
      ? undefined
      : Math.max(0, new Date(window.resetsAt).getTime() - now);
  const pace =
    until === undefined || window.lengthMs === undefined
      ? undefined
      : clamp((until / window.lengthMs) * 100);
  return { left, until, pace, early: pace !== undefined && left < pace };
};

export function UsageLimit({
  window,
  color,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  window: UsageWindow;
  /** A CSS color for the bar, such as its provider's. One nearly used up is red all the same. */
  color?: string | undefined;
}) {
  const { left, until, pace, early } = useUsageLeft(window);
  const reset =
    until === undefined
      ? undefined
      : until === 0
        ? "Has reset"
        : `Resets in ${formatDuration(Math.ceil(until / 60_000) * 60_000)}`;
  return (
    <div
      data-slot="usage-limit"
      className={cn("flex min-w-0 flex-col gap-1.5 text-[13px]", className)}
      {...props}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 truncate">{window.label}</span>
        <span className="font-medium tabular-nums">{Math.round(left)}% left</span>
        {reset === undefined ? null : (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
            {reset}
          </span>
        )}
      </div>
      <div
        role="meter"
        aria-label={`${window.label}, left`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(left)}
        className="relative h-2 rounded-sm bg-foreground/8"
      >
        <div
          className={cn(
            "h-full rounded-sm",
            left <= 10
              ? "bg-destructive"
              : color === undefined
                ? early
                  ? "bg-warning"
                  : "bg-foreground/75"
                : undefined,
          )}
          style={{ width: `${left}%`, ...(left <= 10 ? {} : { background: color }) }}
        />
        {pace === undefined ? null : (
          <span
            title={`${Math.round(pace)}% of its time left`}
            className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-background"
            style={{ left: `clamp(3px, ${pace}%, calc(100% - 3px))` }}
          />
        )}
      </div>
      {early && pace !== undefined ? (
        <span className="text-xs text-warning-foreground">
          Used faster than it refills. {Math.round(pace)}% of its time is left.
        </span>
      ) : null}
    </div>
  );
}

/** One plan's windows, under whose they are. */
export function UsageLimits({
  provider,
  name,
  plan,
  windows,
  unavailable,
  className,
  ...props
}: Omit<ComponentProps<"section">, "children"> & {
  /** A harness, for its icon. */
  provider: string;
  name: string;
  plan?: string | undefined;
  windows: ReadonlyArray<UsageWindow>;
  /** Why it could not be read. */
  unavailable?: ReactNode;
}) {
  return (
    <section
      aria-label={`${name} limits`}
      data-slot="usage-limits"
      className={cn("flex min-w-0 flex-col gap-4", className)}
      {...props}
    >
      <h3 className="flex items-center gap-2 text-sm font-medium">
        <ProviderIcon of={provider} />
        {name}
        {plan === undefined ? null : (
          <span className="font-normal text-muted-foreground">{plan}</span>
        )}
      </h3>
      {unavailable === undefined ? null : (
        <p className="text-[13px] text-muted-foreground">{unavailable}</p>
      )}
      {windows.map((window) => (
        <UsageLimit key={window.id} window={window} />
      ))}
    </section>
  );
}
