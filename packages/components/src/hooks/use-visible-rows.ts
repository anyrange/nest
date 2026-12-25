"use client";

import { useEffect, useState } from "react";
import type { RefObject } from "react";

/** Drawn past each edge, so a scroll does not outrun what is there. */
const SPARE = 8;

/**
 * Of `count` rows of one height, those a scroller shows, as `from` up to `to`: the only ones that
 * need drawing, however many there are.
 */
export function useVisibleRows(
  ref: RefObject<HTMLElement | null>,
  count: number,
  rowHeight: number,
): { readonly from: number; readonly to: number } {
  const [seen, setSeen] = useState({ from: 0, to: 40 });
  useEffect(() => {
    const element = ref.current;
    if (element === null) {
      return;
    }
    const look = () => {
      const from = Math.max(0, Math.floor(element.scrollTop / rowHeight) - SPARE);
      const to = Math.ceil((element.scrollTop + element.clientHeight) / rowHeight) + SPARE;
      setSeen((was) => (was.from === from && was.to === to ? was : { from, to }));
    };
    const observer = new ResizeObserver(look);
    observer.observe(element);
    element.addEventListener("scroll", look, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", look);
    };
  }, [ref, rowHeight]);
  return { from: Math.min(seen.from, count), to: Math.min(seen.to, count) };
}
