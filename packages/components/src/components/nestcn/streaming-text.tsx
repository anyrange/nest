"use client";

import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/**
 * Text given out evenly. A model's text comes in lumps: this shows it at a steady pace, faster
 * the further behind it is, so it never falls far back. Give what it returns to `Markdown`.
 */
export function useSmoothText(text: string, streaming: boolean): string {
  const [length, setLength] = useState(streaming ? 0 : text.length);
  const at = useRef(length);
  const target = useRef(text.length);
  useEffect(() => {
    target.current = text.length;
  }, [text]);
  const behind = length < text.length;
  useEffect(() => {
    if (!behind) {
      return;
    }
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      at.current = target.current;
      setLength(at.current);
      return;
    }
    let frame = 0;
    let last = performance.now();
    let part = 0;
    const step = (time: number) => {
      // A tenth of what is left in each 16 ms, and at least 60 characters a second.
      // A frame may have begun before this was asked for it.
      const passed = Math.min(64, Math.max(0, time - last));
      last = time;
      part += Math.max((passed * 60) / 1000, ((target.current - at.current) * passed) / 160);
      const whole = Math.floor(part);
      part -= whole;
      at.current = Math.min(target.current, at.current + whole);
      setLength(at.current);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [behind]);
  // Text that was replaced by shorter text has no more to give out.
  return text.slice(0, length);
}

/** Plain text as it is written, each word coming into focus. */
export function StreamingText({
  text,
  streaming = true,
  className,
  ...props
}: Omit<ComponentProps<"p">, "children"> & {
  text: string;
  streaming?: boolean | undefined;
}) {
  const shown = useSmoothText(text, streaming);
  const words = shown.match(/\s*\S+\s*$|\s*\S+/g) ?? [];
  // The words before the last few stand as one text: nothing of theirs moves any more.
  const settled = Math.max(0, words.length - 24);
  const live = streaming || shown.length < text.length;
  return (
    <p data-slot="streaming-text" className={cn("whitespace-pre-wrap", className)} {...props}>
      {live ? (
        <>
          {words.slice(0, settled).join("")}
          {words.slice(settled).map((word, index) => (
            <span
              key={settled + index}
              className="animate-[agent-reveal_360ms_ease-out_both] motion-reduce:animate-none"
            >
              {word}
            </span>
          ))}
        </>
      ) : (
        text
      )}
    </p>
  );
}
