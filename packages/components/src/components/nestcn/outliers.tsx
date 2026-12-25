"use client";

// What the spans that were picked out have that the others do not: each value's share of both,
// as a pair of bars.
import { useState } from "react";
import type { ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { seriesColor } from "@/lib/series";
import { cn } from "@/lib/utils";

export interface OutlierFactor {
  readonly key: string;
  readonly value: string;
  /** How many spans have it, in the selection and beside it. */
  readonly selected: number;
  readonly baseline: number;
  /** Its share of each, 0 to 1. */
  readonly selectedShare: number;
  readonly baselineShare: number;
}

const SELECTED = seriesColor(1);
const BASELINE = "color-mix(in oklab, var(--muted-foreground) 65%, transparent)";

const percent = (share: number) =>
  share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;

const Share = ({ share, color }: { readonly share: number; readonly color: string }) => (
  <span className="flex items-center gap-2">
    <span className="h-2 min-w-0 flex-1">
      <span
        className="block h-full rounded-r-[3px]"
        style={{ width: `${share * 100}%`, minWidth: share > 0 ? 2 : 0, background: color }}
      />
    </span>
    <span className="w-8 shrink-0 text-right tabular-nums">{percent(share)}</span>
  </span>
);

export function Outliers({
  factors,
  selected,
  baseline,
  onFilter,
  most = 8,
  loading = false,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** The one that sets the selection apart the most first. */
  factors: ReadonlyArray<OutlierFactor>;
  /** How many spans are in the selection, and beside it. */
  selected: number;
  baseline: number;
  /** Narrows to the spans that have this value. */
  onFilter?: ((factor: OutlierFactor) => void) | undefined;
  /** How many show before the rest are asked for. */
  most?: number | undefined;
  /** Others are being worked out: those here stay, and step back. */
  loading?: boolean | undefined;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? factors : factors.slice(0, most);
  return (
    <div
      data-slot="outliers"
      aria-busy={loading}
      className={cn(
        "@container min-w-0 text-xs transition-opacity motion-reduce:transition-none",
        loading && "opacity-50",
        className,
      )}
      {...props}
    >
      <ul className="flex flex-wrap gap-x-4 gap-y-1 pb-2 text-muted-foreground">
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-[2px]" style={{ background: SELECTED }} />
          Selected
          <span className="text-foreground tabular-nums">{selected.toLocaleString()}</span>
        </li>
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-[2px]" style={{ background: BASELINE }} />
          The rest
          <span className="text-foreground tabular-nums">{baseline.toLocaleString()}</span>
        </li>
      </ul>
      {factors.length === 0 ? (
        <p className="border-t border-border py-6 text-center text-[13px] text-muted-foreground">
          {selected === 0
            ? "Select an area of the chart to compare it with the rest."
            : "Nothing sets these spans apart."}
        </p>
      ) : (
        <ul className="border-t border-border">
          {shown.map((factor) => (
            <li
              key={`${factor.key}=${factor.value}`}
              className="border-b border-border/60 last:border-b-0"
            >
              <button
                type="button"
                disabled={onFilter === undefined}
                title={onFilter === undefined ? undefined : "Show only the spans with this value"}
                onClick={() => onFilter?.(factor)}
                className="grid w-full min-w-0 items-center gap-x-4 gap-y-1.5 rounded-md px-1.5 py-2 text-left outline-none enabled:hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70 @md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-[13px]" title={factor.value}>
                    {factor.value}
                  </span>
                  <span className="truncate text-muted-foreground" title={factor.key}>
                    {factor.key}
                  </span>
                </span>
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="sr-only">Selected</span>
                  <Share share={factor.selectedShare} color={SELECTED} />
                  <span className="sr-only">The rest</span>
                  <Share share={factor.baselineShare} color={BASELINE} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {factors.length > most ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setAll(!all)}
          className="mt-1 w-full text-muted-foreground"
        >
          {all ? "Show fewer" : `Show ${factors.length - most} more`}
        </Button>
      ) : null}
    </div>
  );
}
