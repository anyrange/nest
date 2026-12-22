"use client";

// A plan's limits for a narrow panel: one line with the limit that matters most, which opens to
// a tile for each. A tile's fill is what is left, and its notches how much of the time is left.
import type { ComponentProps } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { useUsageLeft } from "@/components/nestcn/usage-limits";
import type { UsageWindow } from "@/components/nestcn/usage-limits";
import { cn } from "@/lib/utils";

const toneOf = (left: number, early: boolean) =>
  left <= 10 ? "text-destructive" : early ? "text-warning-foreground" : undefined;

export function UsageTile({
  window,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & { window: UsageWindow }) {
  const { left, pace, early } = useUsageLeft(window);
  return (
    <div
      role="meter"
      aria-label={`${window.label}, left`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(left)}
      data-slot="usage-tile"
      className={cn(
        "relative flex h-8 min-w-0 items-center justify-between gap-2 overflow-hidden rounded-md bg-foreground/5 px-2.5 text-[13px]",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-0 left-0 transition-[width] duration-300 motion-reduce:transition-none",
          left <= 10 ? "bg-destructive/25" : early ? "bg-warning/20" : "bg-foreground/10",
        )}
        style={{ width: `${left}%` }}
      />
      {pace === undefined ? null : (
        <span
          title={`${Math.round(pace)}% of its time left`}
          className="absolute inset-y-0 -ml-px w-px before:absolute before:inset-x-0 before:top-0 before:h-1 before:bg-foreground/60 after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-foreground/60"
          style={{ left: `clamp(2px, ${pace}%, calc(100% - 2px))` }}
        />
      )}
      <span className="relative truncate text-muted-foreground">{window.label}</span>
      <span className={cn("relative font-medium tabular-nums", toneOf(left, early))}>
        {Math.round(left)}%
      </span>
    </div>
  );
}

const Closest = ({ window }: { readonly window: UsageWindow }) => {
  const { left, early } = useUsageLeft(window);
  return (
    <>
      <span className="truncate text-xs text-muted-foreground group-aria-expanded/fold:hidden">
        {window.label}
      </span>
      <span
        className={cn("ml-auto tabular-nums group-aria-expanded/fold:hidden", toneOf(left, early))}
      >
        {Math.round(left)}%
      </span>
    </>
  );
};

export function UsageTiles({
  provider,
  name,
  windows,
  className,
  ...props
}: Omit<ComponentProps<typeof Fold>, "children"> & {
  /** A harness, for its icon. */
  provider: string;
  name: string;
  windows: ReadonlyArray<UsageWindow>;
}) {
  // The one with the least left is what stops the next run.
  const closest = windows.toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
  return (
    <Fold data-slot="usage-tiles" className={cn("min-w-0", className)} {...props}>
      <FoldTrigger className="h-10 w-full gap-2 px-2 text-[13px] hover:bg-accent/60">
        <ProviderIcon of={provider} />
        <span className="shrink-0">{name}</span>
        {closest === undefined ? null : <Closest window={closest} />}
        <FoldChevron className="ml-1 group-aria-expanded/fold:ml-auto" />
      </FoldTrigger>
      <FoldContent className="grid grid-cols-2 gap-1.5 px-2 pt-0.5 pb-2.5">
        {windows.map((window, index) => (
          <UsageTile
            key={window.id}
            window={window}
            // An odd one out takes the line.
            className={index === windows.length - 1 && index % 2 === 0 ? "col-span-2" : undefined}
          />
        ))}
      </FoldContent>
    </Fold>
  );
}
