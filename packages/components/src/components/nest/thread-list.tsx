"use client";

import { PinIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon } from "@/components/nest/provider-icon";
import type { AgentStatus } from "@/components/nest/provider-icon";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nest/fold";
import { Shimmer } from "@/components/nest/working";
import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface Thread {
  readonly id: string;
  readonly title: string;
  /** A harness or a model, for its icon. */
  readonly agent?: string | undefined;
  readonly status: AgentStatus;
  /** What it does now, or what it waits for: under the title while it runs or waits. */
  readonly activity?: string | undefined;
  readonly updatedAt: string | number | Date;
  /** It ended, and nobody has looked. */
  readonly unread?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  /** What stands before the time: a branch, a pull request, a diff's size. */
  readonly meta?: ReactNode;
}

/** A thread in a sidebar: who works in it, how it goes, and since when. */
export function ThreadRow({
  thread,
  active = false,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children" | "onSelect"> & {
  thread: Thread;
  active?: boolean | undefined;
  onSelect?: ((thread: Thread) => void) | undefined;
}) {
  const now = useNow(true, 30_000);
  const {
    title,
    agent,
    status,
    activity,
    updatedAt,
    unread = false,
    pinned = false,
    meta,
  } = thread;
  const live = status === "running" || status === "waiting";
  // A dot says there is something to know: one that is done and read has none.
  const dot = status === "done" && !unread ? undefined : status;
  return (
    <button
      type="button"
      data-slot="thread-row"
      aria-current={active ? "true" : undefined}
      onClick={() => onSelect?.(thread)}
      className={cn(
        "flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70",
        active && "bg-accent",
        className,
      )}
      {...props}
    >
      <AgentIcon of={agent} status={dot} className="mt-0.5" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              unread && "font-medium",
              !unread && !live && !active && "text-muted-foreground",
            )}
          >
            {title}
          </span>
          {pinned ? (
            <PinIcon aria-label="Pinned" className="size-3 shrink-0 text-muted-foreground" />
          ) : null}
          {meta}
          <time
            dateTime={new Date(updatedAt).toISOString()}
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
          >
            {formatAgo(new Date(updatedAt).getTime(), now)}
          </time>
        </span>
        {live && activity !== undefined ? (
          status === "running" ? (
            <Shimmer className="truncate text-xs">{activity}</Shimmer>
          ) : (
            <span className="truncate text-xs text-warning-foreground">{activity}</span>
          )
        ) : null}
      </span>
    </button>
  );
}

/** Threads under one name: a project, "Waiting for you", "Earlier". */
export function ThreadGroup({
  title,
  threads,
  activeId,
  onSelect,
  defaultOpen = true,
  className,
  ...props
}: Omit<ComponentProps<"section">, "children" | "title" | "onSelect"> & {
  title: ReactNode;
  threads: ReadonlyArray<Thread>;
  activeId?: string | undefined;
  onSelect?: ((thread: Thread) => void) | undefined;
  defaultOpen?: boolean | undefined;
}) {
  return (
    <section data-slot="thread-group" className={cn("min-w-0", className)} {...props}>
      <Fold defaultOpen={defaultOpen}>
        <FoldTrigger className="w-full px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
          <span className="min-w-0 truncate">{title}</span>
          <span className="tabular-nums opacity-70">{threads.length}</span>
          <FoldChevron className="ml-auto size-3" />
        </FoldTrigger>
        <FoldContent className="flex flex-col gap-0.5 p-0.5">
          {threads.map((thread) => (
            <ThreadRow
              key={thread.id}
              thread={thread}
              active={thread.id === activeId}
              onSelect={onSelect}
            />
          ))}
        </FoldContent>
      </Fold>
    </section>
  );
}
