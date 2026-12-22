"use client";

// A box of limited height whose content fades out at an edge that has more past it, so a line cut
// through its middle reads as "there is more" and not as a mistake.
import { useEffect, useRef, useState } from "react";
import type { ComponentProps, RefObject } from "react";

import { cn } from "@/lib/utils";

export function ScrollBox({
  ref,
  className,
  children,
  ...props
}: Omit<ComponentProps<"div">, "ref"> & {
  /** The element that scrolls. */
  ref?: RefObject<HTMLDivElement | null> | undefined;
}) {
  const own = useRef<HTMLDivElement>(null);
  const box = ref ?? own;
  const inner = useRef<HTMLDivElement>(null);
  const [above, setAbove] = useState(false);
  const [below, setBelow] = useState(false);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const element = box.current;
    const content = inner.current;
    if (element === null || content === null) {
      return;
    }
    const look = () => {
      const { scrollTop, scrollHeight, clientHeight, scrollWidth, clientWidth } = element;
      setAbove(scrollTop > 1);
      setBelow(scrollHeight - scrollTop - clientHeight > 1);
      setWide(scrollWidth > clientWidth);
    };
    const observer = new ResizeObserver(look);
    observer.observe(element);
    observer.observe(content);
    element.addEventListener("scroll", look, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", look);
    };
  }, [box]);
  return (
    <div
      ref={box}
      data-slot="scroll-box"
      // Reached by keyboard only when there is something to scroll.
      tabIndex={above || below || wide ? 0 : undefined}
      className={cn(
        "min-w-0 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
        above && "mask-t-from-[calc(100%-1.75rem)]",
        below && "mask-b-from-[calc(100%-1.75rem)]",
        // The fade would take the focus ring with it.
        "focus-visible:mask-none",
        className,
      )}
      {...props}
    >
      <div ref={inner}>{children}</div>
    </div>
  );
}
