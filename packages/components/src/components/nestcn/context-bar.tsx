"use client";

// A context window as one line of cells, colored by what put them there, with the mark where it
// compacts. Pointing at a source picks out its cells.
import { PinIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { formatTokens } from "@/lib/agent-format";
import { allocate } from "@/lib/context-layout";
import { seriesColor } from "@/lib/series";
import { cn } from "@/lib/utils";

export interface ContextSource {
  readonly id: string;
  readonly name: string;
  readonly tokens: number;
  /** Kept when the window compacts. */
  readonly pinned?: boolean | undefined;
}

export function ContextBar({
  sources,
  limit,
  compactAt,
  reading,
  cells = 80,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** In the order they stand in the window. */
  sources: ReadonlyArray<ContextSource>;
  /** The size of the window, in tokens. */
  limit: number;
  /** Where older turns are compacted, in tokens. */
  compactAt?: number | undefined;
  /** The id of the source being read into the window right now. */
  reading?: string | undefined;
  /** How many cells the line has. */
  cells?: number | undefined;
}) {
  const [pointed, setPointed] = useState<string>();
  const used = sources.reduce((total, { tokens }) => total + tokens, 0);
  const free = Math.max(0, limit - used);
  const shares = allocate([...sources.map(({ tokens }) => tokens), free], cells);
  const line = shares.flatMap((share, index) =>
    Array.from({ length: share }, (_, cell) => ({
      key: `${index}:${cell}`,
      index,
      source: sources[index],
      last: cell === share - 1,
    })),
  );
  return (
    <div data-slot="context-bar" className={cn("min-w-0 text-xs", className)} {...props}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 tabular-nums">
        <span>
          {formatTokens(used)}{" "}
          <span className="text-muted-foreground">of {formatTokens(limit)}</span>
        </span>
        {compactAt === undefined ? null : (
          <span className="text-muted-foreground">
            {used >= compactAt
              ? "Compacts older turns next"
              : `Compacts older turns at ${formatTokens(compactAt)}`}
          </span>
        )}
      </div>
      <div className="relative py-1.5">
        <div
          role="img"
          aria-label={`${formatTokens(used)} of ${formatTokens(limit)} tokens used`}
          className="flex h-7 gap-px @container sm:gap-[2px]"
        >
          {line.map(({ key, index, source, last }) => (
            <span
              key={key}
              onPointerEnter={() => setPointed(source?.id)}
              onPointerLeave={() => setPointed(undefined)}
              className={cn(
                "min-w-0 flex-1 rounded-[1.5px] transition-opacity motion-reduce:transition-none",
                source === undefined && "bg-foreground/10",
                pointed !== undefined && pointed !== source?.id && "opacity-25",
                source !== undefined &&
                  source.id === reading &&
                  last &&
                  "animate-[agent-pulse_1.2s_ease-in-out_infinite] motion-reduce:animate-none",
              )}
              style={source === undefined ? undefined : { background: seriesColor(index) }}
            />
          ))}
        </div>
        {compactAt === undefined ? null : (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 -ml-px w-0.5 rounded-full bg-foreground ring-2 ring-background"
            style={{ left: `${Math.min(1, compactAt / limit) * 100}%` }}
          />
        )}
      </div>
      <ul className="mt-2 flex flex-wrap gap-1.5">
        {sources.map((source, index) => (
          <li
            key={source.id}
            onPointerEnter={() => setPointed(source.id)}
            onPointerLeave={() => setPointed(undefined)}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded-md border px-2 transition-colors",
              pointed === source.id && "bg-accent",
            )}
          >
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full"
              style={{ background: seriesColor(index) }}
            />
            {source.name}
            <span className="text-muted-foreground tabular-nums">
              {formatTokens(source.tokens)}
            </span>
            {source.pinned === true ? (
              <PinIcon aria-label="Pinned" className="size-3 text-muted-foreground" />
            ) : null}
            {source.id === reading ? <span className="text-live-foreground">Reading</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
