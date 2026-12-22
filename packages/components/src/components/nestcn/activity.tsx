"use client";

// Everything an agent did between two things it said, as one sentence: "Read 3 files, ran
// pnpm test and edited App.tsx". The sentence is the interface; the calls are inside it.
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { Shimmer } from "@/components/nestcn/working";
import { formatDuration, summarizeActivity } from "@/lib/agent-format";
import type { ActivityCall } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export type { ActivityCall };
export { summarizeActivity };

export function Activity({
  calls,
  live = false,
  durationMs,
  label,
  meta,
  defaultOpen,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  calls: ReadonlyArray<ActivityCall>;
  /** Whether it is still going on. */
  live?: boolean | undefined;
  durationMs?: number | undefined;
  /** In place of the sentence, such as "Worked for 41s". */
  label?: ReactNode;
  /** What stands at the right end of the line, such as the time it began. */
  meta?: ReactNode;
  defaultOpen?: boolean | undefined;
  /** The calls themselves, as `ToolCall`s. */
  children: ReactNode;
}) {
  const failed = calls.filter((call) => call.status === "failed").length;
  const sentence = label ?? summarizeActivity(calls);
  return (
    <Fold
      data-slot="activity"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 text-sm", className)}
      {...props}
    >
      <FoldTrigger
        className={cn(
          "items-baseline py-0.5 text-muted-foreground hover:text-foreground",
          meta === undefined ? "max-w-full" : "w-full",
        )}
      >
        {live ? (
          <Shimmer className="min-w-0 truncate">{sentence}</Shimmer>
        ) : (
          <span className="min-w-0 truncate">{sentence}</span>
        )}
        {failed === 0 ? null : (
          <span className="shrink-0 text-xs text-destructive">{failed} failed</span>
        )}
        {durationMs === undefined ? null : (
          <span className="shrink-0 text-xs tabular-nums opacity-80">
            {formatDuration(durationMs)}
          </span>
        )}
        <FoldChevron />
        {meta === undefined ? null : (
          <span className="ml-auto shrink-0 pl-2 text-xs tabular-nums">{meta}</span>
        )}
      </FoldTrigger>
      <FoldContent className="mt-1 ml-1.5 border-l border-border pl-2">{children}</FoldContent>
    </Fold>
  );
}
