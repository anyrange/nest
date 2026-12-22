"use client";

import { CornerDownRightIcon, MessagesSquareIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { cn } from "@/lib/utils";

/** What a person sent: a bubble at the right, folded once it is long enough to push the reply away. */
export function UserMessage({
  children,
  attachments,
  note,
  steered = false,
  maxLines = 8,
  className,
  ...props
}: ComponentProps<"div"> & {
  /** What went with it, above the bubble. */
  attachments?: ReactNode;
  /** A line under it: who sent it, when, or what changed with it. */
  note?: ReactNode;
  /** Whether a turn already in progress took it. */
  steered?: boolean | undefined;
  maxLines?: number | undefined;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (element === null) {
      return;
    }
    // Measured against the whole text, which stands in the box whether or not it is cut.
    const measure = () => {
      const line = Number.parseFloat(getComputedStyle(element).lineHeight);
      setLong(element.scrollHeight > line * (maxLines + 1.5));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children, maxLines]);
  return (
    <div
      data-slot="user-message"
      className={cn("flex min-w-0 flex-col items-end gap-1.5", className)}
      {...props}
    >
      {attachments}
      <div className="max-w-[min(85%,36rem)] min-w-0 rounded-2xl bg-message px-3.5 py-2 text-sm text-message-foreground">
        <div
          ref={body}
          className={cn(
            "overflow-hidden leading-relaxed break-words whitespace-pre-wrap",
            long && !open && "[mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
          )}
          style={long && !open ? { maxHeight: `${maxLines}lh` } : undefined}
        >
          {children}
        </div>
        {long ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
            className="mt-0.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            {open ? "Show less" : "Show more"}
          </button>
        ) : null}
      </div>
      {steered || note !== undefined ? (
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          {steered ? (
            <>
              <CornerDownRightIcon aria-hidden className="size-3" />
              Added while it worked
            </>
          ) : null}
          {note}
        </div>
      ) : null}
    </div>
  );
}

/** What another thread's agent asked, under the name of that thread: folded to its first line. */
export function ThreadMessage({
  from,
  text,
  children,
  defaultOpen,
  className,
  ...props
}: ComponentProps<"div"> & {
  /** The thread it came from: its title, or a link to it. */
  from: ReactNode;
  text: string;
  /** The message as it is shown when opened; its text without this. */
  children?: ReactNode;
  defaultOpen?: boolean | undefined;
}) {
  return (
    <Fold
      data-slot="thread-message"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 rounded-2xl bg-card text-sm", className)}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-2 py-2 pr-2 pl-3.5">
        <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="max-w-2/5 shrink-0 truncate font-medium">{from}</span>
        <FoldTrigger className="flex-1 justify-between px-1.5 py-0.5 text-muted-foreground hover:text-foreground">
          <span className="truncate group-aria-expanded/fold:invisible">
            {text.trim().split("\n", 1)[0]}
          </span>
          <FoldChevron />
        </FoldTrigger>
      </div>
      <FoldContent className="px-3.5 pb-3 leading-relaxed whitespace-pre-wrap">
        {children ?? text}
      </FoldContent>
    </Fold>
  );
}
