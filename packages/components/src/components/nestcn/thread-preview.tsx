"use client";

// What a sidebar row leaves out, beside it while it is pointed at.
import type { ComponentProps, ReactNode } from "react";

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";

/** One line of a thread's details: an icon and what it says. */
export function ThreadFact({
  icon,
  children,
  className,
  ...props
}: ComponentProps<"li"> & { icon?: ReactNode }) {
  return (
    <li
      data-slot="thread-fact"
      className={cn("flex min-w-0 items-center gap-2.5 [&_svg]:size-3.5", className)}
      {...props}
    >
      <span aria-hidden className="grid size-4 shrink-0 place-items-center">
        {icon}
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </li>
  );
}

/** A thread's title, its facts, and under a line what it made. */
export function ThreadDetails({
  title,
  children,
  footer,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & { title: ReactNode; footer?: ReactNode }) {
  return (
    <div
      data-slot="thread-details"
      className={cn("flex min-w-0 flex-col gap-2 text-xs", className)}
      {...props}
    >
      <span className="text-[13px] font-medium text-pretty">{title}</span>
      <ul className="flex min-w-0 flex-col gap-1.5 text-muted-foreground">{children}</ul>
      {footer === undefined ? null : (
        <div className="min-w-0 border-t border-border pt-2 text-muted-foreground">{footer}</div>
      )}
    </div>
  );
}

/** Shows `details` beside the row in it. */
export function ThreadPreview({
  details,
  children,
  className,
  ...props
}: ComponentProps<"div"> & { details: ReactNode }) {
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <div data-slot="thread-preview" className={cn("min-w-0", className)} {...props}>
          {children}
        </div>
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" className="w-72 p-3">
        {details}
      </HoverCardContent>
    </HoverCard>
  );
}
