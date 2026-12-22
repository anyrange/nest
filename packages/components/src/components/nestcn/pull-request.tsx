"use client";

import {
  CheckIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  XIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { DiffStat } from "@/components/nestcn/diff";
import { WorkingDots } from "@/components/nestcn/working";
import { cn } from "@/lib/utils";

const STATE = {
  open: { label: "Open", icon: GitPullRequestArrowIcon, tone: "text-success-foreground" },
  draft: { label: "Draft", icon: GitPullRequestDraftIcon, tone: "text-muted-foreground" },
  merged: { label: "Merged", icon: GitMergeIcon, tone: "text-merged" },
  closed: { label: "Closed", icon: GitPullRequestClosedIcon, tone: "text-destructive" },
} as const;

export type PullRequestState = keyof typeof STATE;

export interface PullRequestChecks {
  readonly passed: number;
  readonly failed: number;
  readonly running: number;
}

const checksText = ({ passed, failed, running }: PullRequestChecks): string => {
  const total = passed + failed + running;
  if (failed > 0) {
    return `${failed} of ${total} checks failed`;
  }
  return running > 0 ? `${passed} of ${total} checks passed` : `${total} checks passed`;
};

/** A pull request's icon, colored by how it stands. Checks that failed make it red. */
export function PullRequestMark({
  state,
  failing = false,
  className,
  ...props
}: ComponentProps<"svg"> & { state: PullRequestState; failing?: boolean | undefined }) {
  const { icon: Icon, label, tone } = STATE[state];
  return (
    <Icon
      aria-label={failing ? `${label}, checks failed` : label}
      data-slot="pull-request-mark"
      className={cn("size-4 shrink-0", failing ? "text-destructive" : tone, className)}
      {...props}
    />
  );
}

/** A pull request in a word of text or a row: its number, colored by how it stands. */
export function PullRequestChip({
  number,
  state,
  href,
  className,
  ...props
}: Omit<ComponentProps<"a">, "children"> & { number: number; state: PullRequestState }) {
  const { icon: Icon, label, tone } = STATE[state];
  return (
    // Without an `href` it is no link, so it can stand in a row that is a button.
    <a
      {...(href === undefined ? {} : { href, target: "_blank", rel: "noreferrer" })}
      title={`Pull request ${number}, ${label.toLowerCase()}`}
      data-slot="pull-request-chip"
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-secondary px-1.5 text-xs tabular-nums outline-none hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring/70",
        tone,
        className,
      )}
      {...props}
    >
      <Icon aria-label={label} className="size-3" />
      {number}
    </a>
  );
}

/** A pull request an agent opened: what it is, how its checks and review go, and what is next. */
export function PullRequest({
  number,
  title,
  state,
  href,
  repository,
  branch,
  additions,
  deletions,
  checks,
  review,
  actions,
  className,
  ...props
}: Omit<ComponentProps<"div">, "title" | "children"> & {
  number: number;
  title: string;
  state: PullRequestState;
  href?: string | undefined;
  repository?: string | undefined;
  branch?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  checks?: PullRequestChecks | undefined;
  /** "Approved", "Changes requested". */
  review?: ReactNode;
  actions?: ReactNode;
}) {
  const { icon: Icon, label, tone } = STATE[state];
  return (
    <div
      data-slot="pull-request"
      className={cn("flex min-w-0 flex-col rounded-xl border border-border text-[13px]", className)}
      {...props}
    >
      <div className="flex min-w-0 items-start gap-2.5 p-3">
        <Icon aria-label={label} className={cn("mt-0.5 size-4 shrink-0", tone)} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-sm font-medium text-pretty underline-offset-4 outline-none hover:underline focus-visible:underline"
          >
            {title}{" "}
            <span className="font-normal text-muted-foreground tabular-nums">#{number}</span>
          </a>
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            {repository === undefined ? null : <span>{repository}</span>}
            {branch === undefined ? null : (
              <code className="min-w-0 truncate font-mono">{branch}</code>
            )}
            {additions === undefined || deletions === undefined ? null : (
              <DiffStat additions={additions} deletions={deletions} />
            )}
          </span>
        </div>
      </div>
      {checks === undefined && review === undefined && actions === undefined ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-3 py-2 text-xs">
          {checks === undefined ? null : (
            <span className="flex items-center gap-1.5">
              {checks.failed > 0 ? (
                <XIcon aria-hidden className="size-3.5 text-destructive" />
              ) : checks.running > 0 ? (
                <WorkingDots className="size-3" />
              ) : (
                <CheckIcon aria-hidden className="size-3.5 text-success-foreground" />
              )}
              {checksText(checks)}
            </span>
          )}
          {review === undefined ? null : <span className="text-muted-foreground">{review}</span>}
          {actions === undefined ? null : <span className="ml-auto flex gap-1.5">{actions}</span>}
        </div>
      )}
    </div>
  );
}
