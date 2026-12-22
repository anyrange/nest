"use client";

import { CircleAlertIcon, CircleDashedIcon, CircleDotDashedIcon, PinIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon, statusLabel } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { RowLink } from "@/components/nestcn/row-link";
import { Shimmer } from "@/components/nestcn/working";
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
  /** Its own page, which makes its row a link. */
  readonly href?: string | undefined;
  readonly updatedAt: string | number | Date;
  /** It ended, and nobody has looked. */
  readonly unread?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  /** What stands before the time: a branch, a pull request, a diff's size. */
  readonly meta?: ReactNode;
}

/** How a thread goes, as a mark for the end of its row. One that is done is a dot. */
export function ThreadMark({
  status,
  label = false,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  status: AgentStatus;
  /** Says it beside the mark. */
  label?: boolean | undefined;
}) {
  const name = statusLabel(status);
  return (
    <span
      data-slot="thread-mark"
      title={label ? undefined : name}
      className={cn("flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground", className)}
      {...props}
    >
      {status === "running" ? (
        <CircleDashedIcon
          aria-hidden
          className="size-3.5 animate-[spin_6s_linear_infinite] text-live motion-reduce:animate-none"
        />
      ) : status === "waiting" ? (
        <CircleDotDashedIcon aria-hidden className="size-3.5 text-warning-foreground" />
      ) : status === "failed" ? (
        <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />
      ) : status === "queued" ? (
        <CircleDashedIcon aria-hidden className="size-3.5" />
      ) : (
        <span aria-hidden className="grid size-3.5 place-items-center">
          <span
            className={cn(
              "size-1.5 rounded-full",
              status === "done" ? "bg-success" : "bg-muted-foreground/50",
            )}
          />
        </span>
      )}
      <span className={label ? undefined : "sr-only"}>{name}</span>
    </span>
  );
}

/** A button for a row's or a card's `actions`. It shows its icon, and `children` when it has any. */
export function ThreadAction({
  icon,
  label,
  children,
  className,
  ...props
}: ComponentProps<"button"> & { icon: ReactNode; label: string }) {
  return (
    <button
      type="button"
      data-slot="thread-action"
      aria-label={label}
      title={label}
      className={cn(
        "flex h-6 min-w-6 items-center justify-center gap-1.5 rounded-md px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 [&_svg]:size-3.5",
        className,
      )}
      {...props}
    >
      {icon}
      {children}
    </button>
  );
}

/** A thread in a word: its title, and a mark only when there is something to know. */
export function ThreadLine({
  thread,
  active = false,
  actions,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  thread: Thread;
  active?: boolean | undefined;
  /** Buttons that take the mark's place while the line is pointed at. */
  actions?: ReactNode;
  onSelect?: ((thread: Thread) => void) | undefined;
}) {
  const { title, status, unread = false, meta } = thread;
  const marked = status !== "stopped" && (status !== "done" || unread);
  return (
    <div
      data-slot="thread-line"
      className={cn(
        "group/thread flex h-8 min-w-0 items-center rounded-lg pr-2 hover:bg-accent/60",
        active && "bg-accent",
        className,
      )}
      {...props}
    >
      <RowLink
        href={thread.href}
        aria-current={active ? "true" : undefined}
        onPress={onSelect === undefined ? undefined : () => onSelect(thread)}
        className={cn(
          "h-full min-w-0 flex-1 truncate rounded-lg pr-2 pl-8.5 text-left text-[13px] leading-8 outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          // One at work needs nobody: it steps back until it does.
          status === "running" && !active && "text-muted-foreground",
          unread && "font-medium",
        )}
      >
        {title}
      </RowLink>
      {meta}
      {actions === undefined ? null : (
        <span className="hidden shrink-0 items-center group-focus-within/thread:flex group-hover/thread:flex pointer-coarse:flex">
          {actions}
        </span>
      )}
      {marked ? (
        <ThreadMark
          status={status}
          className={cn(
            "ml-1",
            actions !== undefined &&
              "group-focus-within/thread:hidden group-hover/thread:hidden pointer-coarse:flex",
          )}
        />
      ) : null}
    </div>
  );
}

/** A project and its threads, a line each. Folded, it says how many there are. */
export function ThreadProject({
  name,
  icon,
  count,
  defaultOpen = true,
  children,
  className,
  ...props
}: ComponentProps<"section"> & {
  name: ReactNode;
  icon?: ReactNode;
  count: number;
  defaultOpen?: boolean | undefined;
}) {
  return (
    <section data-slot="thread-project" className={cn("min-w-0", className)} {...props}>
      <Fold defaultOpen={defaultOpen}>
        <FoldTrigger className="group/project h-8 w-full gap-2.5 px-2.5 text-[13px]">
          <span aria-hidden className="grid size-4 shrink-0 place-items-center [&>*]:max-h-full">
            {icon}
          </span>
          <span className="min-w-0 truncate">{name}</span>
          <span className="ml-auto text-xs text-muted-foreground tabular-nums group-aria-expanded/project:hidden">
            {count}
          </span>
        </FoldTrigger>
        <FoldContent className="flex flex-col gap-0.5 p-0.5">{children}</FoldContent>
      </Fold>
    </section>
  );
}

/** A thread in a sidebar: who works in it, how it goes, and since when. */
export function ThreadRow({
  thread,
  active = false,
  actions,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  thread: Thread;
  active?: boolean | undefined;
  /** Buttons that take the time's place while the row is pointed at: archive, more. */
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
  // A dot says there is something to know: one that is done and read has none.
  const dot = status === "done" && !unread ? undefined : status;
  return (
    <div
      data-slot="thread-row"
      className={cn(
        "group/thread relative min-w-0 rounded-lg hover:bg-accent/60",
        active && "bg-accent",
        className,
      )}
      {...props}
    >
      <RowLink
        href={thread.href}
        aria-current={active ? "true" : undefined}
        onPress={onSelect === undefined ? undefined : () => onSelect(thread)}
        className="flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <AgentIcon of={agent} status={dot} className="mt-0.5" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                unread && "font-medium",
                !unread && !live && !active && "text-muted-foreground",
              )}
            >
              {title}
            </span>
            <span
              className={cn(
                "flex shrink-0 items-baseline gap-2",
                actions !== undefined &&
                  "group-focus-within/thread:opacity-0 group-hover/thread:opacity-0",
              )}
            >
              {pinned ? (
                <PinIcon
                  aria-label="Pinned"
                  className="size-3 shrink-0 self-center text-muted-foreground"
                />
              ) : null}
              {meta}
              <time
                dateTime={new Date(updatedAt).toISOString()}
                className="shrink-0 text-xs text-muted-foreground tabular-nums"
              >
                {formatAgo(new Date(updatedAt).getTime(), now)}
              </time>
            </span>
          </span>
          {live && activity !== undefined ? (
            status === "running" ? (
              <Shimmer className="truncate text-xs">{activity}</Shimmer>
            ) : (
              <span className="truncate text-xs text-warning-foreground">{activity}</span>
            )
          ) : null}
        </span>
      </RowLink>
      {actions === undefined ? null : (
        <span className="absolute top-1 right-1.5 flex items-center gap-0.5 opacity-0 group-focus-within/thread:opacity-100 group-hover/thread:opacity-100 pointer-coarse:opacity-100">
          {actions}
        </span>
      )}
    </div>
  );
}

/** Threads under one name: a project, "Waiting for you", "Earlier". */
export function ThreadGroup({
  title,
  threads,
  activeId,
  actions,
  onSelect,
  defaultOpen = true,
  className,
  ...props
}: Omit<ComponentProps<"section">, "children" | "title" | "onSelect"> & {
  title: ReactNode;
  threads: ReadonlyArray<Thread>;
  activeId?: string | undefined;
  /** Each row's buttons. */
  actions?: ((thread: Thread) => ReactNode) | undefined;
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
              actions={actions?.(thread)}
              onSelect={onSelect}
            />
          ))}
        </FoldContent>
      </Fold>
    </section>
  );
}
