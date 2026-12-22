"use client";

// What a review found: how bad, where, and why, then what was decided about it.
import { CheckIcon, MinusIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { RowLink } from "@/components/nestcn/row-link";
import { cn } from "@/lib/utils";

export type FindingSeverity = 1 | 2 | 3;
export type FindingState = "open" | "fixed" | "dismissed";

const SEVERITY: Readonly<
  Record<FindingSeverity, { readonly label: string; readonly tone: string }>
> = {
  1: { label: "Must fix", tone: "bg-destructive/12 text-destructive" },
  2: { label: "Should fix", tone: "bg-warning/15 text-warning-foreground" },
  3: { label: "Could fix", tone: "bg-secondary text-muted-foreground" },
};

export function SeverityBadge({
  severity,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & { severity: FindingSeverity }) {
  return (
    <span
      title={SEVERITY[severity].label}
      data-slot="severity-badge"
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-xs font-medium tabular-nums",
        SEVERITY[severity].tone,
        className,
      )}
      {...props}
    >
      P{severity}
      <span className="sr-only">, {SEVERITY[severity].label.toLowerCase()}</span>
    </span>
  );
}

export function Finding({
  severity,
  title,
  path,
  line,
  state = "open",
  outcome,
  href,
  onOpenFile,
  preview,
  meta,
  actions,
  defaultOpen,
  open: shown,
  onOpenChange,
  children,
  className,
  ...props
}: Omit<ComponentProps<"article">, "title"> & {
  severity: FindingSeverity;
  title: ReactNode;
  path?: string | undefined;
  line?: number | undefined;
  state?: FindingState | undefined;
  /** Why it was dismissed, or what fixed it. */
  outcome?: ReactNode;
  /** Where the place is: a line on GitHub. */
  href?: string | undefined;
  onOpenFile?: (() => void) | undefined;
  /** What it says of itself while folded, on one line. */
  preview?: ReactNode;
  /** What stands before the chevron, such as how many replied. */
  meta?: ReactNode;
  /** What can be done about an open one. */
  actions?: ReactNode;
  defaultOpen?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Why it is wrong, and the lines it is about: text and a `DiffLines`. */
  children?: ReactNode;
}) {
  const place = path === undefined ? undefined : line === undefined ? path : `${path}:${line}`;
  const open = state === "open";
  return (
    <article
      data-slot="finding"
      data-state={state}
      className={cn("min-w-0 text-sm", className)}
      {...props}
    >
      <Fold defaultOpen={defaultOpen ?? open} open={shown} onOpenChange={onOpenChange}>
        <FoldTrigger className="w-full items-start gap-2.5 py-1">
          {open ? (
            <SeverityBadge severity={severity} />
          ) : (
            <span
              className={cn(
                "grid h-5 w-6.5 shrink-0 place-items-center rounded-md",
                state === "fixed"
                  ? "bg-success/15 text-success-foreground"
                  : "bg-secondary text-muted-foreground",
              )}
            >
              {state === "fixed" ? (
                <CheckIcon aria-label="Fixed" className="size-3.5" />
              ) : (
                <MinusIcon aria-label="Dismissed" className="size-3.5" />
              )}
            </span>
          )}
          <span
            className={cn(
              "min-w-0 flex-1 text-pretty",
              open ? "font-medium" : "text-muted-foreground",
            )}
          >
            {title}
            {preview === undefined ? null : (
              <span className="block truncate text-[13px] font-normal text-muted-foreground group-aria-expanded/fold:hidden">
                {preview}
              </span>
            )}
          </span>
          {meta === undefined ? null : (
            <span className="shrink-0 text-xs leading-5 text-muted-foreground tabular-nums">
              {meta}
            </span>
          )}
          <FoldChevron className="mt-0.75 self-start" />
        </FoldTrigger>
        {place === undefined ? null : (
          <div className="min-w-0 pl-9">
            {onOpenFile === undefined && href === undefined ? (
              <code className="block truncate font-mono text-xs text-muted-foreground">
                {place}
              </code>
            ) : (
              <RowLink
                href={href}
                onPress={onOpenFile}
                className="block max-w-full truncate rounded-sm font-mono text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/70"
              >
                {place}
              </RowLink>
            )}
          </div>
        )}
        <FoldContent className="flex min-w-0 flex-col gap-3 pt-2 pl-9">
          {children}
          {outcome === undefined ? null : (
            <p className="text-[13px] text-muted-foreground">{outcome}</p>
          )}
          {open && actions !== undefined ? (
            <div className="flex flex-wrap gap-1.5">{actions}</div>
          ) : null}
        </FoldContent>
      </Fold>
    </article>
  );
}
