// What stands under a list's rows: that more are on their way, that they could not be read, that
// there are none, or a button for the next ones.
import type { ComponentProps, ReactNode } from "react";

import { Notice } from "@/components/nestcn/notice";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const WIDTHS = ["72%", "54%", "81%", "46%", "63%", "58%"];

export interface ListProgress {
  /** The first rows, or the next, are being read. */
  readonly loading?: boolean | undefined;
  /** Why they could not be read. The rows there are stay. */
  readonly error?: ReactNode;
  readonly onRetry?: (() => void) | undefined;
  /** Reads the next page. Leave it out on the last. */
  readonly onMore?: (() => void) | undefined;
}

export function ListState({
  count,
  empty,
  loading = false,
  error,
  onRetry,
  onMore,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> &
  ListProgress & {
    /** How many rows there are. */
    count: number;
    /** What is said when there are none. */
    empty: ReactNode;
  }) {
  const failed = error !== undefined && error !== null;
  if (!failed && !loading && count > 0 && onMore === undefined) {
    return null;
  }
  return (
    <div data-slot="list-state" className={cn("min-w-0 py-3 text-[13px]", className)} {...props}>
      {failed ? (
        <Notice
          tone="problem"
          title={count === 0 ? "This could not be loaded" : "The rest could not be loaded"}
          actions={
            onRetry === undefined ? undefined : (
              <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
                Try again
              </Button>
            )
          }
        >
          {error}
        </Notice>
      ) : loading && count === 0 ? (
        <div role="status" className="flex flex-col gap-4 py-1">
          <span className="sr-only">Loading</span>
          {WIDTHS.map((width) => (
            <span
              key={width}
              aria-hidden
              className="h-3.5 animate-pulse rounded bg-muted motion-reduce:animate-none"
              style={{ width }}
            />
          ))}
        </div>
      ) : count === 0 ? (
        <div className="py-6 text-center text-muted-foreground">{empty}</div>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={loading}
          onClick={onMore}
          className="w-full text-muted-foreground"
        >
          {loading ? "Loading" : "Load more"}
        </Button>
      )}
    </div>
  );
}
