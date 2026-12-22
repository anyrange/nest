"use client";

// A thread as a card in a sidebar: its project, its title, where it runs, and what it has made.
import { PinIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { EnvironmentIcon } from "@/components/nestcn/environment-icon";
import type { EnvironmentKind } from "@/components/nestcn/environment-icon";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { RowLink } from "@/components/nestcn/row-link";
import { ThreadMark } from "@/components/nestcn/thread-list";
import type { Thread } from "@/components/nestcn/thread-list";
import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface ThreadEnvironment {
  readonly name: string;
  readonly kind?: EnvironmentKind | undefined;
}

/** `meta` stands beside the agent on the last line: a pull request, a stack, a diff's size. */
export function ThreadCard({
  thread,
  project,
  icon,
  environment,
  active = false,
  actions,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  thread: Thread;
  project: string;
  /** The project's picture. */
  icon?: ReactNode;
  /** Where it runs. */
  environment?: ThreadEnvironment | undefined;
  active?: boolean | undefined;
  /** Buttons that take the time's place while the card is pointed at: snooze, settle. */
  actions?: ReactNode;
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
  return (
    <div
      data-slot="thread-card"
      className={cn(
        "group/thread relative min-w-0 rounded-xl px-2.5 py-2 text-[13px] hover:bg-accent/60",
        active && "bg-accent",
        className,
      )}
      {...props}
    >
      <div className="flex h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground">
        {icon === undefined ? null : (
          <span aria-hidden className="grid size-4 shrink-0 place-items-center [&>*]:max-h-full">
            {icon}
          </span>
        )}
        {pinned ? <PinIcon aria-label="Pinned" className="size-3 shrink-0" /> : null}
        <span className="min-w-0 flex-1 truncate">{project}</span>
        <span
          className={cn(
            "flex shrink-0 items-center",
            actions !== undefined &&
              "group-focus-within/thread:opacity-0 group-hover/thread:opacity-0 pointer-coarse:opacity-0",
          )}
        >
          {live || status === "failed" || unread ? (
            <ThreadMark status={status} label />
          ) : (
            <time dateTime={new Date(updatedAt).toISOString()} className="tabular-nums">
              {formatAgo(new Date(updatedAt).getTime(), now)}
            </time>
          )}
        </span>
      </div>
      {/* The button covers the card, so what stands over it can be pressed on its own. */}
      <RowLink
        href={thread.href}
        aria-current={active ? "true" : undefined}
        onPress={onSelect === undefined ? undefined : () => onSelect(thread)}
        className={cn(
          "block w-full min-w-0 truncate py-0.5 text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring/70",
          unread && "font-medium",
        )}
      >
        {title}
      </RowLink>
      <div className="flex h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground">
        {live && activity !== undefined ? (
          <span className="min-w-0 flex-1 truncate">{activity}</span>
        ) : environment === undefined ? (
          <span className="flex-1" />
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <EnvironmentIcon kind={environment.kind} className="size-3.5 shrink-0" />
            <span className="truncate">{environment.name}</span>
          </span>
        )}
        {meta === undefined ? null : (
          <span className="relative flex shrink-0 items-center gap-2">{meta}</span>
        )}
        <ProviderIcon of={agent} className="size-3.5 shrink-0" />
      </div>
      {actions === undefined ? null : (
        <span className="absolute top-1.5 right-1.5 flex items-center gap-0.5 opacity-0 group-focus-within/thread:opacity-100 group-hover/thread:opacity-100 pointer-coarse:opacity-100">
          {actions}
        </span>
      )}
    </div>
  );
}
