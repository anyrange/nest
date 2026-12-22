"use client";

// Pull requests that stand on each other, or that one thread opened: a count that lists them.
import { LayersIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { PullRequestMark } from "@/components/nestcn/pull-request";
import type { PullRequestState } from "@/components/nestcn/pull-request";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface StackedPullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: PullRequestState;
  readonly href?: string | undefined;
  /** Its checks failed: it is red however else it stands. */
  readonly failing?: boolean | undefined;
}

/** One pull request on a line. */
export function PullRequestLine({
  pull,
  className,
  ...props
}: Omit<ComponentProps<"a">, "children" | "href"> & { pull: StackedPullRequest }) {
  const { number, title, state, href, failing } = pull;
  return (
    <a
      href={href}
      // One of the app's own pages stays in its tab.
      {...(/^https?:/.test(href ?? "") ? { target: "_blank", rel: "noreferrer" } : {})}
      data-slot="pull-request-line"
      className={cn(
        "flex h-7 min-w-0 items-center gap-2 rounded-md px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
        href !== undefined && "hover:bg-accent",
        className,
      )}
      {...props}
    >
      <PullRequestMark state={state} failing={failing} className="size-3.5" />
      <span className="shrink-0 font-mono tabular-nums">#{number}</span>
      <span className="min-w-0 truncate text-muted-foreground">{title}</span>
    </a>
  );
}

/** The pull requests, the lowest of the stack first. */
export function PullRequestStack({
  pulls,
  title = "Stack",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title"> & {
  pulls: ReadonlyArray<StackedPullRequest>;
  title?: ReactNode;
}) {
  return (
    <div
      data-slot="pull-request-stack"
      className={cn("flex min-w-0 flex-col text-xs", className)}
      {...props}
    >
      <span className="flex h-7 items-center gap-2 px-1.5">
        <LayersIcon aria-hidden className="size-3.5 text-muted-foreground" />
        {title}
        <span className="text-muted-foreground">{plural(pulls.length, "pull request")}</span>
      </span>
      {pulls.map((pull) => (
        <PullRequestLine key={pull.number} pull={pull} />
      ))}
    </div>
  );
}

/** How many there are, for a thread's row. Pointing at it lists them. */
export function PullRequestStackChip({
  pulls,
  title,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children" | "title"> & {
  pulls: ReadonlyArray<StackedPullRequest>;
  title?: ReactNode;
}) {
  const failing = pulls.some((pull) => pull.failing === true);
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <button
          type="button"
          data-slot="pull-request-stack-chip"
          aria-label={`${plural(pulls.length, "pull request")}${failing ? ", checks failed" : ""}`}
          className={cn(
            "flex h-5 items-center gap-1 rounded-md text-xs text-muted-foreground tabular-nums outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70",
            failing && "text-destructive hover:text-destructive",
            className,
          )}
          {...props}
        >
          <LayersIcon aria-hidden className="size-3.5" />
          {pulls.length}
        </button>
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" className="w-80 p-1.5">
        <PullRequestStack pulls={pulls} title={title} />
      </HoverCardContent>
    </HoverCard>
  );
}
