"use client";

// The box a transcript scrolls in. It stays at the end while the end grows, lets go when the
// person scrolls up, and offers the way back.
import { ArrowDownIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode, RefObject } from "react";

import { cn } from "@/lib/utils";

/** Near enough to the end to still count as there. */
const NEAR = 48;

/** How long what grows after a person opened something counts as theirs, in ms: it animates, and
 * may load. */
const HOLD = 1000;

const OPENS = "summary, [aria-expanded]:not([aria-haspopup])";

/**
 * Keeps `scroller` at its end while `content` grows, until the person scrolls away from it or
 * opens something in it that does not fit: what they opened stays where it was.
 */
export function useStickToEnd(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  { startAt = "end" }: { startAt?: "end" | "top" | undefined } = {},
) {
  const [atEnd, setAtEnd] = useState(true);
  const stuck = useRef(startAt === "end");
  // One that starts at its top follows only once the person has been to its end.
  const follows = useRef(startAt === "end");
  useEffect(() => {
    const box = scroller.current;
    const inner = content.current;
    if (box === null || inner === null) {
      return;
    }
    let last = box.scrollTop;
    const near = () => box.scrollHeight - box.scrollTop - box.clientHeight < NEAR;
    let heldUntil = 0;
    const set = (next: boolean) => {
      stuck.current = next;
      setAtEnd(next);
    };
    const onClick = (event: MouseEvent) => {
      const path = event.composedPath();
      if ([...inner.querySelectorAll(OPENS)].some((opener) => path.includes(opener))) {
        heldUntil = performance.now() + HOLD;
      }
    };
    const onScroll = () => {
      // Only a move up is the person leaving: content that grew moves the end, not them.
      if (box.scrollTop < last - 1 && !near()) {
        set(false);
      } else if (near()) {
        follows.current = true;
        set(true);
      }
      last = box.scrollTop;
    };
    const follow = () => {
      if (stuck.current && performance.now() < heldUntil) {
        if (!near()) {
          set(false);
        }
      } else if (stuck.current) {
        box.scrollTo({ top: box.scrollHeight, behavior: "instant" });
        last = box.scrollTop;
      } else if (follows.current) {
        if (near()) {
          set(true);
        }
      } else {
        setAtEnd(near());
      }
    };
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    observer.observe(box);
    box.addEventListener("scroll", onScroll, { passive: true });
    // Heard on the way down, before the click opens anything.
    inner.addEventListener("click", onClick, { capture: true });
    follow();
    return () => {
      observer.disconnect();
      box.removeEventListener("scroll", onScroll);
      inner.removeEventListener("click", onClick, { capture: true });
    };
  }, [scroller, content]);
  const toEnd = useCallback(() => {
    const box = scroller.current;
    if (box === null) {
      return;
    }
    stuck.current = true;
    follows.current = true;
    setAtEnd(true);
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({ top: box.scrollHeight, behavior: still ? "instant" : "smooth" });
  }, [scroller]);
  return { atEnd, toEnd };
}

export function Conversation({
  children,
  footer,
  jumpLabel = "Latest",
  viewportRef,
  startAt,
  className,
  contentClassName,
  ...props
}: ComponentProps<"div"> & {
  /** What stays under the transcript, such as the composer. */
  footer?: ReactNode;
  jumpLabel?: ReactNode;
  /** The element that scrolls, for a minimap or to restore a place. */
  viewportRef?: RefObject<HTMLDivElement | null> | undefined;
  /** Where it opens. From its top it follows nothing until the person goes to its end. */
  startAt?: "end" | "top" | undefined;
  contentClassName?: string | undefined;
}) {
  const own = useRef<HTMLDivElement>(null);
  const scroller = viewportRef ?? own;
  const content = useRef<HTMLDivElement>(null);
  const { atEnd, toEnd } = useStickToEnd(scroller, content, { startAt });
  return (
    <div
      data-slot="conversation"
      className={cn("flex min-h-0 min-w-0 flex-col", className)}
      {...props}
    >
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          // A scroller the keyboard can reach.
          tabIndex={0}
          role="log"
          aria-label="Conversation"
          className={cn(
            // The scrollbar's room is kept at both sides, so the column stays centered when it comes.
            "size-full overflow-y-auto [scrollbar-gutter:stable_both-edges] overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            // Away from the end the browser holds the place, so what loads above does not move it.
            atEnd && "[overflow-anchor:none]",
          )}
        >
          <div ref={content} className={cn("flex min-w-0 flex-col gap-5", contentClassName)}>
            {children}
          </div>
        </div>
        <button
          type="button"
          inert={atEnd}
          onClick={toEnd}
          className={cn(
            "absolute bottom-3 left-1/2 inline-flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-xs font-medium text-popover-foreground shadow-md transition-[opacity,translate] duration-150 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            atEnd && "translate-y-2 opacity-0",
          )}
        >
          <ArrowDownIcon aria-hidden className="size-3.5" />
          {jumpLabel}
        </button>
      </div>
      {footer}
    </div>
  );
}
