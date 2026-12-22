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
  defaultOpen,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  text: string;
  live?: boolean | undefined;
  durationMs?: number | undefined;
  /** Shows the end of the thought as it is had. */
  peek?: boolean | undefined;
  defaultOpen?: boolean | undefined;
}) {
  if (live && peek) {
    return (
      <div data-slot="reasoning" className={cn("min-w-0 text-sm", className)} {...props}>
        <Shimmer>Thinking</Shimmer>
        <Peek text={text} />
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
        disabled={text === ""}
        className="py-0.5 text-muted-foreground hover:text-foreground"
      >
        {live ? (
          <Shimmer>Thinking</Shimmer>
        ) : durationMs === undefined ? (
          "Thought"
        ) : (
          `Thought for ${formatDuration(durationMs)}`
        )}
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="mt-1 ml-1.5 border-l border-border py-0.5 pl-3.5 leading-relaxed whitespace-pre-wrap text-muted-foreground">
        {text}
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
