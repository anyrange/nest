"use client";

// How full a session's context is: a ring at the size of an icon, and what fills it on a click.
import type { ComponentProps, ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface ContextPart {
  readonly name: string;
  readonly tokens: number;
}

const share = (part: number, whole: number) =>
  whole <= 0 ? 0 : Math.min(1, Math.max(0, part / whole));

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** A ring filled as far as `value`, from 0 to 1. It warns from 80% and is red from 95%. */
export function ContextRing({
  value,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children" | "values"> & { value: number }) {
  const full = Math.min(1, Math.max(0, value));
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      data-slot="context-ring"
      className={cn(
        "size-4 shrink-0 -rotate-90",
        full >= 0.95 ? "text-destructive" : full >= 0.8 ? "text-warning" : "text-foreground/70",
        className,
      )}
      {...props}
    >
      <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.5" className="stroke-foreground/12" />
      {full === 0 ? null : (
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray={`${full * 100} 100`}
          className="transition-[stroke-dasharray] duration-300 motion-reduce:transition-none"
        />
      )}
    </svg>
  );
}

// One hue in steps, largest first: the list under the bar names each.
const STEPS = ["opacity-100", "opacity-75", "opacity-55", "opacity-40", "opacity-25"];

/** What the context holds, as a bar and a list. */
export function ContextBreakdown({
  used,
  limit,
  parts = [],
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  used: number;
  limit: number;
  parts?: ReadonlyArray<ContextPart> | undefined;
  /** What can be done about it: compact now. */
  children?: ReactNode;
}) {
  const sorted = parts.toSorted((a, b) => b.tokens - a.tokens);
  const shown =
    sorted.length <= STEPS.length
      ? sorted
      : [
          ...sorted.slice(0, STEPS.length - 1),
          {
            name: "Other",
            tokens: sorted.slice(STEPS.length - 1).reduce((sum, part) => sum + part.tokens, 0),
          },
        ];
  const segments = shown.length === 0 ? [{ name: "Used", tokens: used }] : shown;
  return (
    <div
      data-slot="context-breakdown"
      className={cn("flex min-w-0 flex-col gap-3 text-[13px]", className)}
      {...props}
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium">{percent(share(used, limit))} of the context used</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatTokens(used)} of {formatTokens(limit)}
        </span>
      </div>
      <div aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full bg-foreground/8">
        {segments.map((part, index) => (
          <span
            key={part.name}
            title={`${part.name}, ${formatTokens(part.tokens)}`}
            className={cn("h-full bg-primary", STEPS[index])}
            style={{ width: percent(share(part.tokens, limit)) }}
          />
        ))}
      </div>
      {shown.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {shown.map((part, index) => (
            <li key={part.name} className="flex items-center gap-2">
              <span aria-hidden className={cn("size-2 rounded-[3px] bg-primary", STEPS[index])} />
              <span className="min-w-0 truncate">{part.name}</span>
              <span className="ml-auto text-muted-foreground tabular-nums">
                {formatTokens(part.tokens)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {children}
    </div>
  );
}

/** The ring as a button, for a composer's row. */
export function ContextMeter({
  used,
  limit,
  parts,
  children,
  className,
  ...props
}: ComponentProps<"button"> & {
  used: number;
  limit: number;
  parts?: ReadonlyArray<ContextPart> | undefined;
}) {
  const label = `${percent(share(used, limit))} of the context used`;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        title={label}
        data-slot="context-meter"
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-full outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/70 aria-expanded:bg-foreground/8",
          className,
        )}
        {...props}
      >
        <ContextRing value={share(used, limit)} />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-4">
        <ContextBreakdown used={used} limit={limit} parts={parts}>
          {children}
        </ContextBreakdown>
      </PopoverContent>
    </Popover>
  );
}
