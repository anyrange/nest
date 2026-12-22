"use client";

// One thing an agent did, on one line: what kind it was, what it was done to, and how it went.
// It opens to whatever is given as its children, and is not a button when nothing is.
import {
  ArrowRightLeftIcon,
  FilePenIcon,
  FileTextIcon,
  GlobeIcon,
  SearchIcon,
  SquareTerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { WorkingDots } from "@/components/nestcn/working";
import { basename, dirname, formatDuration } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export type ToolStatus = "running" | "completed" | "failed";

const ICONS: Readonly<Record<string, LucideIcon>> = {
  read: FileTextIcon,
  edit: FilePenIcon,
  delete: Trash2Icon,
  move: ArrowRightLeftIcon,
  search: SearchIcon,
  execute: SquareTerminalIcon,
  fetch: GlobeIcon,
};

/** The icon of a tool's kind, by ACP's names for them; a wrench for any other. */
export function ToolIcon({
  kind,
  className,
  ...props
}: ComponentProps<LucideIcon> & { kind: string }) {
  const Icon = ICONS[kind] ?? WrenchIcon;
  return <Icon aria-hidden className={cn("size-4 shrink-0", className)} {...props} />;
}

export function ToolCall({
  kind,
  title,
  target,
  status = "completed",
  durationMs,
  meta,
  defaultOpen,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  /** ACP's tool kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`. */
  kind: string;
  /** The verb: "Read", "Ran", "Searched for". */
  title: ReactNode;
  /** What it was done to, as a machine writes it: a path, a command, a pattern. */
  target?: string | undefined;
  status?: ToolStatus | undefined;
  durationMs?: number | undefined;
  /** What stands before the time, such as the lines an edit changed. */
  meta?: ReactNode;
  defaultOpen?: boolean | undefined;
}) {
  const failed = status === "failed";
  const isPath = target !== undefined && kind !== "execute" && /^[^\s]*\/[^\s]*$/.test(target);
  const line = (
    <>
      <span className="grid size-5 shrink-0 place-items-center self-center text-muted-foreground">
        {status === "running" ? (
          <WorkingDots />
        ) : (
          <ToolIcon kind={kind} className={cn("size-3.5", failed && "text-destructive")} />
        )}
      </span>
      <span
        className={cn(
          "shrink-0 text-muted-foreground group-hover/fold:text-foreground",
          failed && "text-destructive group-hover/fold:text-destructive",
        )}
      >
        {title}
      </span>
      {target === undefined ? null : (
        <span
          title={target}
          className="flex min-w-0 items-baseline gap-1.5 font-mono text-[0.92em] leading-4 text-foreground/85"
        >
          <span className="truncate">{isPath ? basename(target) : target}</span>
          {isPath && dirname(target) !== "" ? (
            // Cut from its start, so the folder nearest the file is what is left.
            <span className="min-w-0 shrink-[4] truncate text-muted-foreground/80 [direction:rtl]">
              <bdi>{dirname(target)}</bdi>
            </span>
          ) : null}
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-baseline gap-2 pl-2 text-xs text-muted-foreground tabular-nums">
        {meta}
        {failed ? <span className="text-destructive">Failed</span> : null}
        {durationMs === undefined ? null : formatDuration(durationMs)}
      </span>
    </>
  );
  // One baseline for its three sizes of text. The title alone sets the height.
  const row = "w-full items-baseline gap-1.5 px-1 py-1 text-[13px] leading-5";
  if (children === undefined || children === null) {
    return (
      <div
        data-slot="tool-call"
        data-status={status}
        className={cn("flex min-w-0", row, className)}
        {...props}
      >
        {line}
        {/* Holds the chevron's place, so times line up down a list. */}
        <span aria-hidden className="size-3.5 shrink-0" />
      </div>
    );
  }
  return (
    <Fold
      data-slot="tool-call"
      data-status={status}
      defaultOpen={defaultOpen}
      className={cn("min-w-0", className)}
      {...props}
    >
      <FoldTrigger className={cn(row, "hover:bg-accent/60")}>
        {line}
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="py-1.5 pl-7.5">{children}</FoldContent>
    </Fold>
  );
}
