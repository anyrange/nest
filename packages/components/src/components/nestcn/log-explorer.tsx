"use client";

// Logs, the newest first, a line each. A line opens to its whole text, its attributes and the
// trace it was written in. What is searched for is the app's to keep, and to look up.
import { ArrowRightIcon, SearchIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { ListState } from "@/components/nestcn/list-state";
import type { ListProgress } from "@/components/nestcn/list-state";
import { RowLink } from "@/components/nestcn/row-link";
import { useNow } from "@/hooks/use-now";
import { AttributeList } from "@/components/nestcn/span-details";
import { formatClock, formatDay, SEVERITIES, toEpochMs } from "@/lib/telemetry";
import type { Log, Severity } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

const TONES: Readonly<Record<Severity, { readonly text: string; readonly bar: string }>> = {
  trace: { text: "text-muted-foreground", bar: "bg-foreground/10" },
  debug: { text: "text-muted-foreground", bar: "bg-foreground/15" },
  info: { text: "text-muted-foreground", bar: "bg-foreground/30" },
  warn: { text: "text-warning-foreground", bar: "bg-warning" },
  error: { text: "text-destructive", bar: "bg-destructive" },
  fatal: { text: "font-semibold text-destructive", bar: "bg-destructive" },
};

/** How bad a log is, in its word and its color. */
export function LogSeverity({
  severity,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & { severity: Severity }) {
  return (
    <span
      data-slot="log-severity"
      className={cn(
        "inline-flex w-12 shrink-0 items-baseline gap-1.5 text-xs",
        TONES[severity].text,
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className={cn("h-3 w-[3px] self-center rounded-full", TONES[severity].bar)}
      />
      {severity}
    </span>
  );
}

export function LogExplorer<L extends Log>({
  logs,
  query,
  onQueryChange,
  severity,
  onSeverityChange,
  hrefOfTrace,
  onOpenTrace,
  empty = "No logs match.",
  loading,
  error,
  onRetry,
  onMore,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> &
  ListProgress & {
    /** The newest first. */
    logs: ReadonlyArray<L>;
    /** Words in their text. */
    query?: string | undefined;
    onQueryChange?: ((query: string) => void) | undefined;
    /** Only those as bad as this, or worse. Without one, all. */
    severity?: Severity | undefined;
    onSeverityChange?: ((severity: Severity | undefined) => void) | undefined;
    /** Where the trace of a log is, for those that have one. */
    hrefOfTrace?: ((log: L) => string) | undefined;
    onOpenTrace?: ((log: L) => void) | undefined;
    empty?: ReactNode;
  }) {
  const now = useNow(true, 60_000);
  // Where some are of another day, the times of all take the same room.
  const days = logs.some(({ timeNs }) => formatDay(timeNs, now) !== undefined);
  const links = hrefOfTrace !== undefined || onOpenTrace !== undefined;
  return (
    <div data-slot="log-explorer" className={cn("@container min-w-0", className)} {...props}>
      {onQueryChange === undefined && onSeverityChange === undefined ? null : (
        <div className="flex min-w-0 gap-2 pb-2 text-[13px]">
          {onQueryChange === undefined ? null : (
            <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-muted px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/70 pointer-coarse:h-10">
              <SearchIcon aria-hidden className="size-3.5 shrink-0" />
              <input
                type="search"
                aria-label="Search logs"
                placeholder="Search logs"
                value={query ?? ""}
                onChange={(event) => onQueryChange(event.target.value)}
                className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
              />
            </label>
          )}
          {onSeverityChange === undefined ? null : (
            <select
              aria-label="Severity"
              value={severity ?? ""}
              onChange={(event) =>
                onSeverityChange(SEVERITIES.find((each) => each === event.target.value))
              }
              className="h-8 shrink-0 rounded-lg border-r-8 border-transparent bg-muted pl-2.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10 pointer-coarse:text-base"
            >
              <option value="">All levels</option>
              {SEVERITIES.slice(1).map((each) => (
                <option key={each} value={each}>
                  {each === "fatal" ? "fatal" : `${each} and worse`}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      <ul className="border-t border-border">
        {logs.map((log) => {
          const day = formatDay(log.timeNs, now);
          return (
            <li
              key={log.id}
              // What is off the screen is laid out when it is scrolled to.
              className="border-b border-border/60 [contain-intrinsic-size:auto_2rem] [content-visibility:auto]"
            >
              <Fold>
                <FoldTrigger className="w-full flex-wrap gap-x-3 gap-y-0.5 px-1.5 py-1.5 hover:bg-accent/60 focus-visible:ring-inset @lg:flex-nowrap @lg:items-baseline">
                  <FoldChevron className="size-3" />
                  <time
                    dateTime={new Date(toEpochMs(log.timeNs)).toISOString()}
                    className={cn(
                      "shrink-0 font-mono text-xs text-muted-foreground",
                      days && "@lg:min-w-[19ch] @lg:text-right",
                    )}
                  >
                    {day === undefined ? null : `${day} `}
                    {formatClock(log.timeNs)}
                  </time>
                  <LogSeverity severity={log.severity} />
                  <span className="ml-auto max-w-32 truncate text-xs text-muted-foreground @lg:order-last">
                    {log.service}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 basis-full truncate pl-6 text-[13px] @lg:flex-1 @lg:basis-0 @lg:pl-0",
                      (log.severity === "trace" || log.severity === "debug") &&
                        "text-muted-foreground",
                    )}
                  >
                    {log.body}
                  </span>
                </FoldTrigger>
                <FoldContent className="flex min-w-0 flex-col gap-2 pt-1 pr-1.5 pb-3 pl-6">
                  <p className="text-[13px] leading-5 wrap-anywhere whitespace-pre-wrap">
                    {log.body}
                  </p>
                  {log.traceId === undefined || !links ? null : (
                    <RowLink
                      href={hrefOfTrace?.(log)}
                      onPress={onOpenTrace === undefined ? undefined : () => onOpenTrace(log)}
                      className="inline-flex items-center gap-1 self-start rounded-sm text-[13px] underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
                    >
                      Open its trace
                      <ArrowRightIcon aria-hidden className="size-3.5" />
                    </RowLink>
                  )}
                  <AttributeList attributes={log.attributes} />
                </FoldContent>
              </Fold>
            </li>
          );
        })}
      </ul>
      <ListState
        count={logs.length}
        empty={empty}
        loading={loading}
        error={error}
        onRetry={onRetry}
        onMore={onMore}
      />
    </div>
  );
}
