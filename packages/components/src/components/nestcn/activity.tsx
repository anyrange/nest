"use client";

// Everything an agent did between two things it said, as one sentence: "Read 3 files, ran
// pnpm test and edited App.tsx". The sentence is the interface; the calls are inside it.
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { Shimmer } from "@/components/nestcn/working";
import { basename, formatDuration, plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface ActivityCall {
  /** ACP's tool kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`. */
  readonly kind: string;
  /** The file or command it was about. */
  readonly target?: string | undefined;
  readonly status?: "running" | "completed" | "failed" | undefined;
}

const named = (targets: ReadonlySet<string>, verb: string, noun: string) => {
  const names = [...targets].map(basename);
  return names.length <= 2
    ? `${verb} ${names.join(" and ")}`
    : `${verb} ${plural(names.length, noun)}`;
};

/** The sentence. A file read twice is one file; past two, names give way to a count. */
export const summarizeActivity = (calls: ReadonlyArray<ActivityCall>): string => {
  const read = new Set<string>();
  const edited = new Set<string>();
  const ran: Array<string> = [];
  let searches = 0;
  let pages = 0;
  let others = 0;
  for (const [index, { kind, target }] of calls.entries()) {
    switch (kind) {
      case "read":
        read.add(target ?? `a file ${index}`);
        break;
      case "edit":
      case "delete":
      case "move":
        edited.add(target ?? `a file ${index}`);
        break;
      case "execute":
        ran.push(target ?? "a command");
        break;
      case "search":
        searches++;
        break;
      case "fetch":
        pages++;
        break;
      default:
        others++;
    }
  }
  const [command = ""] = ran;
  const parts = [
    read.size === 0 ? undefined : named(read, "read", "file"),
    searches === 0 ? undefined : searches === 1 ? "searched once" : `searched ${searches} times`,
    ran.length === 0
      ? undefined
      : ran.length === 1 && command.length <= 40
        ? `ran ${command}`
        : `ran ${plural(ran.length, "command")}`,
    pages === 0 ? undefined : `opened ${plural(pages, "page")}`,
    edited.size === 0 ? undefined : named(edited, "edited", "file"),
    others === 0 ? undefined : `used ${plural(others, "tool")}`,
  ].filter((part) => part !== undefined);
  const sentence =
    parts.length < 2
      ? (parts[0] ?? "worked")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
};

export function Activity({
  calls,
  live = false,
  durationMs,
  label,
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
      <FoldTrigger className="max-w-full py-0.5 text-muted-foreground hover:text-foreground">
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
      </FoldTrigger>
      <FoldContent className="mt-1 ml-1.5 border-l border-border pl-2">{children}</FoldContent>
    </Fold>
  );
}
