"use client";

// A plan's limits at the size of an icon: an arc for each, filled by what is left of it. Its
// first limit is said beside it on hover, and all of them on a click.
import type { ComponentProps, ReactNode } from "react";

import type { UsageWindow } from "@/components/nestcn/usage-limits";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const leftOf = ({ usedPercent }: UsageWindow) =>
  Math.round(Math.min(100, Math.max(0, 100 - usedPercent)));

const toneOf = (left: number) =>
  left <= 10 ? "text-destructive" : left <= 20 ? "text-warning" : "text-foreground/85";

/** The ring alone. */
export function UsageRing({
  windows,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children"> & { windows: ReadonlyArray<UsageWindow> }) {
  const slot = 100 / Math.max(1, windows.length);
  // The caps are round, so a gap is this less a stroke's width.
  const arc = slot - (windows.length > 1 ? 9 : 0);
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="2"
      strokeLinecap="round"
      data-slot="usage-ring"
      className={cn("size-6 shrink-0 -rotate-90", className)}
      {...props}
    >
      {windows.map((window, index) => {
        const left = leftOf(window);
        const turn = `rotate(${(index * slot + (slot - arc) / 2) * 3.6} 12 12)`;
        return (
          <g key={window.id} transform={turn} className={toneOf(left)}>
            <circle
              cx="12"
              cy="12"
              r="10"
              pathLength={100}
              strokeDasharray={`${arc} 100`}
              className="stroke-foreground/20"
            />
            {left === 0 ? null : (
              <circle
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                pathLength={100}
                strokeDasharray={`${(arc * left) / 100} 100`}
                className="transition-[stroke-dasharray] duration-300 motion-reduce:transition-none"
              />
            )}
          </g>
        );
      })}
      <rect
        x="9.25"
        y="9.25"
        width="5.5"
        height="5.5"
        rx="1.25"
        transform="rotate(45 12 12)"
        className="fill-foreground/45"
      />
    </svg>
  );
}

const Row = ({ label, children }: { readonly label: ReactNode; readonly children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-6">
    <dt>{label}</dt>
    <dd className="tabular-nums">{children}</dd>
  </div>
);

export function UsageGauge({
  windows,
  source,
  credits,
  children,
  className,
  ...props
}: Omit<ComponentProps<typeof PopoverTrigger>, "children"> & {
  /** The one said on hover first. */
  windows: ReadonlyArray<UsageWindow>;
  /** Whose limits they are, such as "Your Plus plan". */
  source?: ReactNode;
  /** What is left beyond the plan, such as "0 credits". */
  credits?: ReactNode;
  /** What can be done about it, under the limits. */
  children?: ReactNode;
}) {
  const [first] = windows;
  return (
    <Popover>
      <PopoverTrigger
        data-slot="usage-gauge"
        aria-label={`Usage: ${windows.map((each) => `${each.label}, ${leftOf(each)}% left`).join("; ")}`}
        className={cn(
          "group/gauge relative grid size-9 shrink-0 place-items-center rounded-full outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 aria-expanded:bg-accent",
          className,
        )}
        {...props}
      >
        <UsageRing windows={windows} />
        {first === undefined ? null : (
          <span
            aria-hidden
            className="pointer-events-none absolute left-full z-10 ml-1.5 flex h-7 items-center gap-2 rounded-full bg-popover px-3 text-[13px] whitespace-nowrap text-popover-foreground opacity-0 shadow-sm ring-1 ring-foreground/10 transition-opacity group-hover/gauge:opacity-100 group-focus-visible/gauge:opacity-100 group-aria-expanded/gauge:opacity-0"
          >
            {first.label}
            <span className="tabular-nums">{leftOf(first)}% left</span>
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 gap-0 p-0 text-[13px]">
        {source === undefined ? null : (
          <p className="border-b px-3.5 py-2.5 text-muted-foreground">{source}</p>
        )}
        <dl className="flex flex-col gap-2.5 px-3.5 py-3">
          {windows.map((window) => {
            const left = leftOf(window);
            return (
              <Row key={window.id} label={window.label}>
                <span
                  className={cn(
                    left <= 10
                      ? "text-destructive"
                      : left <= 20
                        ? "text-warning-foreground"
                        : undefined,
                  )}
                >
                  {left}% left
                </span>
              </Row>
            );
          })}
          {credits === undefined ? null : <Row label="Credits">{credits}</Row>}
        </dl>
        {children === undefined ? null : <div className="border-t p-1.5">{children}</div>}
      </PopoverContent>
    </Popover>
  );
}
