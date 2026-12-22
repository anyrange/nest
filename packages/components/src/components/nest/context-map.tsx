"use client";

// What fills a context window, by area: a tile for each thing in it and the room that is left.
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { formatTokens } from "@/lib/agent-format";
import { squarify } from "@/lib/context-layout";
import type { Rect } from "@/lib/context-layout";
import { seriesColor } from "@/lib/series";
import { cn } from "@/lib/utils";

export interface ContextItem {
  readonly id: string;
  readonly name: string;
  /** What sort of thing it is: tiles of one sort share a color. */
  readonly kind: string;
  readonly tokens: number;
  /** What is in it, largest first. */
  readonly contents?: ReadonlyArray<{ readonly name: string; readonly tokens: number }> | undefined;
}

// The picture is laid out at this shape and drawn at any size of it.
const FRAME = { width: 160, height: 90 };

const place = ({ x, y, width, height }: Rect) => ({
  left: `${(x / FRAME.width) * 100}%`,
  top: `${(y / FRAME.height) * 100}%`,
  width: `${(width / FRAME.width) * 100}%`,
  height: `${(height / FRAME.height) * 100}%`,
});

const percent = (part: number, whole: number) => {
  const value = (part / whole) * 100;
  return value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
};

export function ContextMap({
  items,
  limit,
  title,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title"> & {
  items: ReadonlyArray<ContextItem>;
  /** The size of the window, in tokens. */
  limit: number;
  title?: ReactNode;
}) {
  const [active, setActive] = useState<string>();
  const used = items.reduce((total, { tokens }) => total + tokens, 0);
  const free = Math.max(0, limit - used);
  const kinds = [...new Set(items.map(({ kind }) => kind))];
  const colorOf = (kind: string) => seriesColor(kinds.indexOf(kind));
  // Sorts stand together, the largest first, so a color is one region.
  const totals = new Map(
    kinds.map((kind) => [
      kind,
      items.reduce((total, item) => total + (item.kind === kind ? item.tokens : 0), 0),
    ]),
  );
  const width = FRAME.width * (used / Math.max(limit, used, 1));
  const regions = kinds.toSorted((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0));
  const frames = squarify(
    regions.map((kind) => totals.get(kind) ?? 0),
    { x: 0, y: 0, width, height: FRAME.height },
  );
  const tiles = regions.flatMap((kind, index) => {
    const own = items.filter((item) => item.kind === kind).toSorted((a, b) => b.tokens - a.tokens);
    const frame = frames[index];
    return frame === undefined
      ? []
      : squarify(
          own.map(({ tokens }) => tokens),
          frame,
        ).flatMap((rect, at) => {
          const item = own[at];
          return item === undefined ? [] : [{ item, rect }];
        });
  });
  const shown = items.find(({ id }) => id === active);

  return (
    <div data-slot="context-map" className={cn("min-w-0 text-xs", className)} {...props}>
      <div className="mb-3 flex items-baseline gap-3 tabular-nums">
        <span className="truncate text-[13px] font-medium">{title ?? "Context"}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">
          {formatTokens(used)} of {formatTokens(limit)}
        </span>
        <span className="shrink-0">{percent(used, limit)}</span>
      </div>
      <ul
        className="relative -m-px aspect-video min-h-52 w-[calc(100%+2px)]"
        onPointerLeave={() => setActive(undefined)}
      >
        {tiles.map(({ item, rect }) => (
          <li key={item.id} className="absolute p-px" style={place(rect)}>
            <button
              type="button"
              aria-label={`${item.name}, ${item.kind}, ${formatTokens(item.tokens)} tokens, ${percent(item.tokens, limit)}`}
              aria-pressed={active === item.id}
              onPointerEnter={() => setActive(item.id)}
              onFocus={() => setActive(item.id)}
              onBlur={() => setActive(undefined)}
              onClick={() => setActive(item.id)}
              className={cn(
                "@container-[size] relative block size-full overflow-hidden rounded-[4px] text-left transition-opacity outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active !== undefined && active !== item.id && "opacity-35",
              )}
              style={{
                background: `color-mix(in oklab, ${colorOf(item.kind)} 32%, var(--background))`,
              }}
            >
              <span
                aria-hidden
                className="absolute inset-x-0 top-0 h-[3px]"
                style={{ background: colorOf(item.kind) }}
              />
              {/* A name only where it fits. The rest is under the map. */}
              <span className="absolute inset-x-2 top-2 hidden flex-col [@container_(min-width:4rem)_and_(min-height:2.75rem)]:flex">
                <span className="truncate font-medium text-foreground">{item.name}</span>
                <span className="truncate text-foreground/70 tabular-nums">
                  {formatTokens(item.tokens)}
                </span>
              </span>
            </button>
          </li>
        ))}
        {free === 0 ? null : (
          <li
            className="absolute p-px"
            style={place({
              x: width,
              y: 0,
              width: FRAME.width - width,
              height: FRAME.height,
            })}
          >
            <div className="@container-[size] relative size-full overflow-hidden rounded-[4px] border border-border bg-[repeating-linear-gradient(135deg,var(--border)_0_1px,transparent_1px_7px)]">
              <span className="absolute top-2 left-2 hidden flex-col rounded bg-background px-1 [@container_(min-width:3.5rem)_and_(min-height:2.75rem)]:flex">
                <span className="font-medium">Free</span>
                <span className="text-muted-foreground tabular-nums">{formatTokens(free)}</span>
              </span>
            </div>
          </li>
        )}
      </ul>
      {/* One height for both, so the page does not move under the pointer. */}
      <div className="mt-3 min-h-24">
        {shown === undefined ? (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-6 gap-y-1.5">
            {regions.map((kind) => (
              <li key={kind} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-[2px]"
                  style={{ background: colorOf(kind) }}
                />
                <span className="truncate">{kind}</span>
                <span className="ml-auto text-muted-foreground tabular-nums">
                  {formatTokens(totals.get(kind) ?? 0)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-[2px]"
                style={{ background: colorOf(shown.kind) }}
              />
              <span className="truncate font-medium">{shown.name}</span>
              <span className="shrink-0 text-muted-foreground">{shown.kind}</span>
              <span className="ml-auto shrink-0 tabular-nums">{formatTokens(shown.tokens)}</span>
              <span className="w-8 shrink-0 text-right text-muted-foreground tabular-nums">
                {percent(shown.tokens, limit)}
              </span>
            </div>
            <ul className="mt-1.5 flex flex-col gap-0.5 pl-4 text-muted-foreground">
              {shown.contents?.slice(0, 3).map(({ name, tokens }) => (
                <li key={name} className="flex gap-3">
                  <span className="truncate">{name}</span>
                  <span className="ml-auto pr-10 tabular-nums">{formatTokens(tokens)}</span>
                </li>
              ))}
              {(shown.contents?.length ?? 0) > 3 ? (
                <li>and {(shown.contents?.length ?? 0) - 3} more</li>
              ) : null}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
