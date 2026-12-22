"use client";

// Something the reader has to know about a run: it failed, it was held up, it is worth a note.
import { CircleAlertIcon, HourglassIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { useNow } from "@/hooks/use-now";
import { formatElapsed } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

const TONES = {
  note: { icon: InfoIcon, box: "bg-card", mark: "text-muted-foreground" },
  warning: { icon: TriangleAlertIcon, box: "bg-warning/10", mark: "text-warning-foreground" },
  problem: { icon: CircleAlertIcon, box: "bg-destructive/8", mark: "text-destructive" },
} as const;

export function Notice({
  tone = "note",
  title,
  icon,
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  tone?: keyof typeof TONES | undefined;
  /** What happened, as a statement. */
  title: ReactNode;
  icon?: ReactNode;
  /** What can be done about it. */
  actions?: ReactNode;
  /** The details: what the tool or the provider said. */
  children?: ReactNode;
}) {
  const { icon: Icon, box, mark } = TONES[tone];
  return (
    <div
      role={tone === "problem" ? "alert" : undefined}
      data-slot="notice"
      data-tone={tone}
      className={cn(
        "flex min-w-0 flex-wrap gap-x-2.5 gap-y-2 rounded-xl px-3.5 py-2.5 text-sm",
        box,
        className,
      )}
      {...props}
    >
      <span className={cn("mt-[3px] shrink-0 [&>svg]:size-3.5", mark)}>
        {icon ?? <Icon aria-hidden />}
      </span>
      <div className="min-w-0 flex-1 basis-48">
        <div className="leading-5 font-medium break-words">{title}</div>
        {children === undefined || children === null ? null : (
          <div className="mt-0.5 leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
            {children}
          </div>
        )}
      </div>
      {actions === undefined ? null : (
        <div className="flex shrink-0 items-center gap-1.5">{actions}</div>
      )}
    </div>
  );
}

/** A run waiting out a usage limit: what it waits on, and how long is left. */
export function LimitPause({
  limit,
  resetsAt,
  actions,
  children,
  ...props
}: Omit<ComponentProps<typeof Notice>, "title" | "tone" | "icon"> & {
  /** Whose limit: "Claude's session limit". */
  limit: string;
  resetsAt: string | number | Date;
}) {
  const at = new Date(resetsAt);
  const now = useNow();
  const left = at.getTime() - now;
  return (
    <Notice
      tone="warning"
      icon={<HourglassIcon aria-hidden />}
      title={left > 0 ? `Paused by ${limit}` : "The limit has reset"}
      actions={actions}
      {...props}
    >
      {left > 0 ? (
        <>
          Goes on by itself in{" "}
          <span className="text-foreground tabular-nums">{formatElapsed(left)}</span>, at{" "}
          {at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
        </>
      ) : (
        "Starting again."
      )}
      {children}
    </Notice>
  );
}
