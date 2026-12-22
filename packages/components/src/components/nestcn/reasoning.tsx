"use client";

// What a model thinks before it speaks. While it goes on, its last lines run past a small
// window; once done it is a word that opens.
import { useEffect, useRef } from "react";
import type { ComponentProps } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { Shimmer } from "@/components/nestcn/working";
import { formatDuration } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export function Reasoning({
  text,
  live = false,
  durationMs,
  peek = true,
  preview = false,
  defaultOpen,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  text: string;
  live?: boolean | undefined;
  durationMs?: number | undefined;
  /** Shows the end of the thought as it is had. */
  peek?: boolean | undefined;
  /** Shows its first line while folded. */
  preview?: boolean | undefined;
  defaultOpen?: boolean | undefined;
}) {
  // A model often ends a thought with a line break, which would stand as an empty line.
  const thought = text.trim();
  if (live && peek) {
    return (
      <div data-slot="reasoning" className={cn("min-w-0 text-sm", className)} {...props}>
        <Shimmer>Thinking</Shimmer>
        <Peek text={thought} />
      </div>
    );
  }
  return (
    <Fold
      data-slot="reasoning"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 text-sm", className)}
      {...props}
    >
      <FoldTrigger
        disabled={thought === ""}
        className="max-w-full items-baseline py-0.5 text-muted-foreground hover:text-foreground"
      >
        {live ? (
          <Shimmer className="shrink-0">Thinking</Shimmer>
        ) : (
          <span className="shrink-0">
            {durationMs === undefined ? "Thought" : `Thought for ${formatDuration(durationMs)}`}
          </span>
        )}
        {preview && thought !== "" ? (
          <span className="min-w-0 truncate pl-1 text-[13px] opacity-75 group-aria-expanded/fold:hidden">
            {thought.split("\n", 1)[0]}
          </span>
        ) : null}
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="mt-1 ml-1.5 border-l border-border py-0.5 pl-3.5 leading-relaxed whitespace-pre-wrap text-muted-foreground">
        {thought}
      </FoldContent>
    </Fold>
  );
}

function Peek({ text }: { readonly text: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = box.current;
    element?.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [text]);
  return (
    <div
      ref={box}
      aria-hidden
      className="mt-1 h-15 overflow-hidden leading-5 whitespace-pre-wrap text-muted-foreground [mask-image:linear-gradient(to_bottom,transparent,black_65%)]"
    >
      {text}
    </div>
  );
}
