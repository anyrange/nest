"use client";

// Errors that are the same error, a row each: how often and to how many, whether it is getting
// worse, and what was decided about it.
import {
  BellOffIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleSlashIcon,
  RotateCcwIcon,
  UndoIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ListState } from "@/components/nestcn/list-state";
import type { ListProgress } from "@/components/nestcn/list-state";
import { RowLink } from "@/components/nestcn/row-link";
import { useNow } from "@/hooks/use-now";
import { formatAgo, plural } from "@/lib/agent-format";
import { toEpochMs } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

export type IssueStatus = "open" | "regressed" | "resolved" | "ignored";

export interface Issue {
  readonly id: string;
  readonly status: IssueStatus;
  readonly type: string;
  readonly message: string;
  readonly service: string;
  /** The first frame of the caller's own code. */
  readonly culprit?: string | undefined;
  readonly count: number;
  readonly users: number;
  readonly runs?: number | undefined;
  readonly firstSeenNs: string;
  readonly lastSeenNs: string;
  /** How often it was seen in each of the last buckets, oldest first. */
  readonly trend?: ReadonlyArray<{ readonly startNs: string; readonly count: number }> | undefined;
}

const STATUS: Readonly<
  Record<IssueStatus, { readonly label: string; readonly Icon: LucideIcon; readonly tone: string }>
> = {
  open: { label: "Open", Icon: CircleAlertIcon, tone: "text-destructive" },
  regressed: { label: "Regressed", Icon: RotateCcwIcon, tone: "text-warning-foreground" },
  resolved: { label: "Resolved", Icon: CircleCheckIcon, tone: "text-success-foreground" },
  ignored: { label: "Ignored", Icon: CircleSlashIcon, tone: "text-muted-foreground" },
};

/** Counts over time as thin columns, each against the highest. */
export function Trend({
  points,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & { points: NonNullable<Issue["trend"]> }) {
  const most = Math.max(1, ...points.map(({ count }) => count));
  const total = points.reduce((sum, { count }) => sum + count, 0);
  return (
    <span
      role="img"
      aria-label={`${total.toLocaleString()} over time, ${most.toLocaleString()} at most`}
      data-slot="trend"
      className={cn("flex h-5 w-20 items-end gap-px border-b border-border", className)}
      {...props}
    >
      {points.map(({ startNs, count }) => (
        <span
          key={startNs}
          className="min-w-0 flex-1 rounded-t-[1px] bg-foreground/45"
          style={{ height: `${(count / most) * 100}%`, minHeight: count > 0 ? 2 : 0 }}
        />
      ))}
    </span>
  );
}

const Action = ({
  label,
  busy,
  onClick,
  children,
}: {
  readonly label: string;
  readonly busy: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    disabled={busy}
    onClick={(event) => {
      // The button goes with the status it changes: the keyboard stays on the row.
      event.currentTarget.closest("li")?.querySelector<HTMLElement>("a, button")?.focus();
      onClick();
    }}
    className="grid size-7 place-items-center rounded-md text-muted-foreground outline-none hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 disabled:opacity-50 pointer-coarse:size-10 [&_svg]:size-3.5"
  >
    {children}
  </button>
);

const Figure = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <span className="flex flex-col items-end tabular-nums">
    <span className="text-[13px]">{children}</span>
    <span className="text-xs text-muted-foreground">{label}</span>
  </span>
);

export function IssuesList<I extends Issue>({
  issues,
  selectedId,
  hrefOf,
  onSelect,
  onResolve,
  onReopen,
  onIgnore,
  busyId,
  empty = "No issues.",
  loading,
  error,
  onRetry,
  onMore,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> &
  ListProgress & {
    issues: ReadonlyArray<I>;
    selectedId?: string | undefined;
    /** An issue's own page, which makes its row a link. */
    hrefOf?: ((issue: I) => string) | undefined;
    onSelect?: ((issue: I) => void) | undefined;
    onResolve?: ((issue: I) => void) | undefined;
    /** Of one that was resolved or ignored. */
    onReopen?: ((issue: I) => void) | undefined;
    onIgnore?: ((issue: I) => void) | undefined;
    /** The one whose status is being changed. */
    busyId?: string | undefined;
    /** What is said when there are none. */
    empty?: ReactNode;
  }) {
  const now = useNow(true, 30_000);
  // Of what serves nobody by name, that nobody is known to be affected says nothing.
  const known = issues.some(({ users }) => users > 0);
  return (
    <div
      data-slot="issues-list"
      className={cn("@container min-w-0 text-[13px]", className)}
      {...props}
    >
      <ul>
        {issues.map((issue) => {
          const { label, Icon, tone } = STATUS[issue.status];
          const settled = issue.status === "resolved" || issue.status === "ignored";
          const busy = issue.id === busyId;
          const first = formatAgo(toEpochMs(issue.firstSeenNs), now);
          const last = formatAgo(toEpochMs(issue.lastSeenNs), now);
          return (
            <li
              key={issue.id}
              className={cn(
                "flex min-w-0 items-start gap-2 border-b border-border/60 px-2 hover:bg-accent/60 @2xl:items-center",
                issue.id === selectedId && "bg-accent hover:bg-accent",
              )}
            >
              <RowLink
                href={hrefOf?.(issue)}
                aria-current={issue.id === selectedId ? "true" : undefined}
                onPress={onSelect === undefined ? undefined : () => onSelect(issue)}
                className="flex min-w-0 flex-1 flex-col gap-x-5 gap-y-1.5 rounded-md py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 @2xl:flex-row @2xl:items-center"
              >
                <span className="flex min-w-0 flex-1 items-start gap-2.5">
                  <Icon
                    role="img"
                    aria-label={label}
                    className={cn("mt-[3px] size-3.5 shrink-0", tone)}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span
                      className={cn(
                        "line-clamp-2 leading-5 wrap-anywhere @2xl:line-clamp-1",
                        settled && "text-muted-foreground",
                      )}
                      title={`${issue.type}: ${issue.message}`}
                    >
                      <span className="font-medium">{issue.type}</span> {issue.message}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {issue.status === "regressed" ? (
                        <span className="text-warning-foreground">Regressed, </span>
                      ) : null}
                      {issue.service}
                      {issue.culprit === undefined ? null : `, ${issue.culprit}`}
                    </span>
                  </span>
                </span>
                {issue.trend === undefined ? null : (
                  <Trend points={issue.trend} className="hidden shrink-0 @2xl:flex" />
                )}
                <span
                  className={cn(
                    "hidden shrink-0 @2xl:grid",
                    known ? "grid-cols-[4rem_4rem_6.5rem]" : "grid-cols-[4rem_6.5rem]",
                  )}
                >
                  <Figure label={issue.count === 1 ? "event" : "events"}>
                    {issue.count.toLocaleString()}
                  </Figure>
                  {known ? (
                    <Figure label={issue.users === 1 ? "user" : "users"}>
                      {issue.users.toLocaleString()}
                    </Figure>
                  ) : null}
                  <Figure label={`since ${first}`}>{last}</Figure>
                </span>
                {/* The same in a line, where there is no room for columns. */}
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-xs text-muted-foreground tabular-nums @2xl:hidden">
                  {issue.trend === undefined ? null : (
                    <Trend points={issue.trend} className="h-4 w-14" />
                  )}
                  <span>{plural(issue.count, "event")}</span>
                  {known ? <span>{plural(issue.users, "user")}</span> : null}
                  <span>
                    {last}, since {first}
                  </span>
                </span>
              </RowLink>
              <span
                className={cn(
                  "flex shrink-0 justify-end pt-1.5 @2xl:pt-0",
                  [onResolve, onReopen, onIgnore].some((act) => act !== undefined) && "@2xl:w-14",
                )}
              >
                {settled ? (
                  onReopen === undefined ? null : (
                    <Action label="Reopen" busy={busy} onClick={() => onReopen(issue)}>
                      <UndoIcon aria-hidden />
                    </Action>
                  )
                ) : (
                  <>
                    {onResolve === undefined ? null : (
                      <Action label="Resolve" busy={busy} onClick={() => onResolve(issue)}>
                        <CheckIcon aria-hidden />
                      </Action>
                    )}
                    {onIgnore === undefined ? null : (
                      <Action label="Ignore" busy={busy} onClick={() => onIgnore(issue)}>
                        <BellOffIcon aria-hidden />
                      </Action>
                    )}
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <ListState
        count={issues.length}
        empty={empty}
        loading={loading}
        error={error}
        onRetry={onRetry}
        onMore={onMore}
      />
    </div>
  );
}
