"use client";

// A thread's messages as short marks at its edge. The one on screen is lit, and hovering or
// focusing one says what was asked there.
import { useEffect, useState } from "react";
import type { ComponentProps, RefObject } from "react";

import { cn } from "@/lib/utils";

export interface MinimapEntry {
  /** The `id` of the element it scrolls to. */
  readonly id: string;
  /** What was asked. */
  readonly label: string;
  /** What came of it, in a line. */
  readonly detail?: string | undefined;
  /** How much there is after it, from 0 to 1: a longer mark. */
  readonly weight?: number | undefined;
}

/** The last of `ids` whose element has passed the top of `scroller`, or, at its end, the last. */
export function useCurrentEntry(
  scroller: RefObject<HTMLElement | null>,
  ids: ReadonlyArray<string>,
): string | undefined {
  const [current, setCurrent] = useState<string | undefined>(ids[0]);
  const key = ids.join("\n");
  useEffect(() => {
    const box = scroller.current;
    if (box === null) {
      return;
    }
    const read = () => {
      const all = key.split("\n");
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 2) {
        setCurrent(all.at(-1));
        return;
      }
      const top = box.getBoundingClientRect().top + box.clientHeight / 3;
      const passed = all.filter((id) => {
        const element = document.getElementById(id);
        return element !== null && element.getBoundingClientRect().top <= top;
      });
      setCurrent(passed.at(-1) ?? all[0]);
    };
    read();
    box.addEventListener("scroll", read, { passive: true });
    return () => box.removeEventListener("scroll", read);
  }, [scroller, key]);
  return current;
}

export function TranscriptMinimap({
  entries,
  current,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"nav">, "children" | "onSelect"> & {
  entries: ReadonlyArray<MinimapEntry>;
  /** The id of the one on screen: `useCurrentEntry` has it. */
  current?: string | undefined;
  /** Without one, it scrolls the entry's element into view. */
  onSelect?: ((entry: MinimapEntry) => void) | undefined;
}) {
  return (
    <nav
      aria-label="Messages in this thread"
      data-slot="transcript-minimap"
      className={cn("flex w-10 flex-col items-stretch", className)}
      {...props}
    >
      {entries.map((entry) => (
        <button
          key={entry.id}
          type="button"
          aria-label={entry.label}
          aria-current={entry.id === current ? "true" : undefined}
          onClick={() => {
            if (onSelect !== undefined) {
              onSelect(entry);
              return;
            }
            const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
            document
              .getElementById(entry.id)
              ?.scrollIntoView({ block: "start", behavior: still ? "instant" : "smooth" });
          }}
          className="group/mark relative flex h-3.5 max-h-3.5 min-h-1.5 flex-1 items-center outline-none"
        >
          <span
            aria-hidden
            className="h-0.5 rounded-full bg-muted-foreground/40 transition-[width,background-color] duration-150 group-hover/mark:bg-foreground group-focus-visible/mark:bg-foreground group-aria-[current]/mark:bg-foreground motion-reduce:transition-none"
            style={{ width: `${40 + 60 * Math.min(1, Math.max(0, entry.weight ?? 0))}%` }}
          />
          <span className="pointer-events-none absolute top-1/2 left-full z-20 ml-2 hidden w-60 -translate-y-1/2 flex-col rounded-lg border border-border bg-popover px-3 py-2 text-left text-popover-foreground shadow-md group-hover/mark:flex group-focus-visible/mark:flex">
            <span className="line-clamp-2 text-[13px]">{entry.label}</span>
            {entry.detail === undefined ? null : (
              <span className="line-clamp-2 text-xs text-muted-foreground">{entry.detail}</span>
            )}
          </span>
        </button>
      ))}
    </nav>
  );
}
