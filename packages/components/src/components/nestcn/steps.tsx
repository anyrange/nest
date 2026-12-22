// What has to happen before the work: a worktree cut, packages installed, a container up. Each
// step keeps its own time and, where one went wrong, its own words.
import { CheckIcon, CircleDashedIcon, MinusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { WorkingDots } from "@/components/nestcn/working";
import { formatDuration } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export type StepStatus = "pending" | "running" | "done" | "warning" | "failed" | "skipped";

const ICONS: Readonly<Record<Exclude<StepStatus, "running">, LucideIcon>> = {
  pending: CircleDashedIcon,
  done: CheckIcon,
  warning: TriangleAlertIcon,
  failed: XIcon,
  skipped: MinusIcon,
};

const LABELS: Readonly<Record<StepStatus, string>> = {
  pending: "Not started",
  running: "Running",
  done: "Done",
  warning: "Done with a warning",
  failed: "Failed",
  skipped: "Skipped",
};

export function Steps({ className, ...props }: ComponentProps<"ol">) {
  return (
    <ol
      data-slot="steps"
      className={cn("flex min-w-0 flex-col text-[13px]", className)}
      {...props}
    />
  );
}

export function Step({
  status,
  title,
  durationMs,
  children,
  className,
  ...props
}: Omit<ComponentProps<"li">, "title"> & {
  status: StepStatus;
  title: ReactNode;
  durationMs?: number | undefined;
  /** What it printed, or why it failed. */
  children?: ReactNode;
}) {
  const Icon = status === "running" ? undefined : ICONS[status];
  return (
    <li
      data-slot="step"
      data-status={status}
      className={cn(
        // A rail from this step's mark to the next one's.
        "relative flex min-w-0 gap-2.5 pb-2.5 last:pb-0 before:absolute before:top-5 before:bottom-0 before:left-[7px] before:w-px before:bg-border last:before:hidden",
        className,
      )}
      {...props}
    >
      <span className="mt-[3px] grid size-3.5 shrink-0 place-items-center">
        {Icon === undefined ? (
          <WorkingDots role="img" aria-hidden={false} aria-label={LABELS[status]} />
        ) : (
          <Icon
            role="img"
            aria-label={LABELS[status]}
            className={cn(
              "size-3.5",
              status === "done" && "text-success",
              status === "failed" && "text-destructive",
              status === "warning" && "text-warning",
              (status === "pending" || status === "skipped") && "text-muted-foreground/60",
            )}
          />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-3 leading-5">
          <span
            className={cn(
              "min-w-0 truncate",
              (status === "pending" || status === "skipped") && "text-muted-foreground",
              status === "failed" && "text-destructive",
            )}
          >
            {title}
          </span>
          {durationMs === undefined ? null : (
            <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatDuration(durationMs)}
            </span>
          )}
        </div>
        {children === undefined || children === null ? null : (
          <div className="pt-1.5 text-muted-foreground">{children}</div>
        )}
      </div>
    </li>
  );
}
