// The pieces the views are laid out with, in the manner of nestcn's own components.
import type { ReactNode } from "react";

import { Notice } from "@/components/nestcn/notice";
import { RowLink } from "@/components/nestcn/row-link";
import { Button } from "@/components/ui/button";
import { formatCost, formatTokens } from "@/lib/agent-format";
import { formatNs } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

import type { NestError } from "@nest/core/plain";
import { useSession } from "./session.tsx";

export const linkStyle =
  "rounded-sm underline decoration-border underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/70";

export const Section = ({
  title,
  note,
  actions,
  stale = false,
  className,
  children,
}: {
  readonly title: string;
  readonly note?: ReactNode;
  readonly actions?: ReactNode;
  /** What is in it is of what was asked before. */
  readonly stale?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) => (
  <section aria-label={title} aria-busy={stale} className={cn("min-w-0", className)}>
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 pb-2">
      <h2 className="font-medium">{title}</h2>
      {note === undefined ? null : (
        <span className="min-w-0 text-[13px] text-muted-foreground">{note}</span>
      )}
      {actions === undefined ? null : <span className="ml-auto text-[13px]">{actions}</span>}
    </div>
    <div
      className={cn(
        "min-w-0 transition-opacity motion-reduce:transition-none",
        stale && "opacity-50",
      )}
    >
      {children}
    </div>
  </section>
);

const TITLES: { readonly [reason: string]: string | undefined } = {
  unreachable: "Nest did not answer",
  unauthorized: "The token may not do this",
  incompatible: "This page cannot read what was answered",
};

/** Why something could not be read, or done. */
export const Problem = ({
  error,
  onRetry,
  children,
}: {
  readonly error: NestError | undefined;
  readonly onRetry?: () => void;
  readonly children?: ReactNode;
}) =>
  error === undefined ? null : (
    <Notice
      tone="problem"
      title={TITLES[error.reason ?? ""] ?? "Nest could not answer this"}
      actions={
        onRetry === undefined ? undefined : (
          <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      {error.message}
      {children}
    </Notice>
  );

/** One for all of a view's questions: they mostly fail for one reason. */
export const Problems = ({ errors }: { readonly errors: ReadonlyArray<NestError | undefined> }) => {
  const { reload } = useSession();
  return <Problem error={errors.find((error) => error !== undefined)} onRetry={reload} />;
};

/** Bars where something is on its way. */
export const Waiting = ({ className }: { readonly className?: string }) => (
  <div
    role="status"
    className={cn("animate-pulse rounded-lg bg-muted motion-reduce:animate-none", className)}
  >
    <span className="sr-only">Loading</span>
  </div>
);

export const Nothing = ({ children }: { readonly children: ReactNode }) => (
  <p className="border-t border-border py-6 text-center text-[13px] text-muted-foreground">
    {children}
  </p>
);

export const Choice = ({
  label,
  value,
  all,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string | undefined;
  /** What no choice is called. */
  readonly all: string;
  readonly options: ReadonlyArray<string>;
  readonly onChange: (value: string | undefined) => void;
}) => (
  <select
    aria-label={label}
    value={value ?? ""}
    onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
    className="h-8 max-w-44 min-w-0 truncate rounded-lg border-r-8 border-transparent bg-muted pl-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70 max-sm:max-w-none max-sm:flex-1 pointer-coarse:h-10 pointer-coarse:text-base"
  >
    <option value="">{all}</option>
    {/* One from a link may have nothing in this time. */}
    {(value === undefined || options.includes(value) ? options : [value, ...options]).map(
      (option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ),
    )}
  </select>
);

export interface TotalRow {
  readonly id: string;
  readonly name: string;
  readonly note?: string | undefined;
  readonly href: string;
  readonly onPress: () => void;
  readonly calls: number;
  readonly errors: number;
  readonly p95?: number | undefined;
  readonly tokens?: number | undefined;
  readonly cost?: number | undefined;
}

const number = "py-2 pl-3 text-right tabular-nums";

const share = (part: number, whole: number) => {
  const percent = whole === 0 ? 0 : (part / whole) * 100;
  return percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
};

/** What calls came to, by what they were of. A row opens its spans. */
export const Totals = ({
  heading,
  rows,
  empty,
}: {
  readonly heading: string;
  readonly rows: ReadonlyArray<TotalRow>;
  readonly empty: string;
}) => {
  if (rows.length === 0) {
    return <Nothing>{empty}</Nothing>;
  }
  const spends = rows.some(({ cost }) => cost !== undefined);
  const timed = rows.some(({ p95 }) => p95 !== undefined);
  const head = "py-1.5 pl-3 text-right font-normal";
  return (
    <div className="@container min-w-0">
      <table className="w-full table-fixed border-collapse border-t border-border text-[13px]">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b border-border">
            <th className="py-1.5 pl-1.5 text-left font-normal">{heading}</th>
            <th className={cn(head, "w-16")}>Calls</th>
            <th className={cn(head, "w-24")}>Errors</th>
            {timed ? <th className={cn(head, "hidden w-20 @lg:table-cell")}>p95</th> : null}
            {spends ? (
              <>
                <th className={cn(head, "hidden w-20 @lg:table-cell")}>Tokens</th>
                <th className={cn(head, "w-20")}>Cost</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.id}
              className="relative border-b border-border/60 align-baseline hover:bg-accent/60"
            >
              <th scope="row" className="py-2 pl-1.5 text-left font-normal">
                <RowLink
                  href={row.href}
                  onPress={row.onPress}
                  title={row.name}
                  className="flex w-full min-w-0 items-baseline gap-1.5 outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring/70 focus-visible:after:ring-inset"
                >
                  <span className="truncate">{row.name}</span>
                  {row.note === undefined ? null : (
                    <span className="hidden truncate text-xs text-muted-foreground @sm:inline">
                      {row.note}
                    </span>
                  )}
                </RowLink>
              </th>
              <td className={number}>{formatTokens(row.calls)}</td>
              <td className={cn(number, row.errors === 0 && "text-muted-foreground")}>
                {row.errors === 0 ? (
                  "0"
                ) : (
                  <>
                    {formatTokens(row.errors)}{" "}
                    <span className="text-destructive">{share(row.errors, row.calls)}</span>
                  </>
                )}
              </td>
              {timed ? (
                <td className={cn(number, "hidden text-muted-foreground @lg:table-cell")}>
                  {row.p95 === undefined ? null : formatNs(row.p95)}
                </td>
              ) : null}
              {spends ? (
                <>
                  <td className={cn(number, "hidden text-muted-foreground @lg:table-cell")}>
                    {row.tokens === undefined ? null : formatTokens(row.tokens)}
                  </td>
                  <td className={number}>{row.cost === undefined ? null : formatCost(row.cost)}</td>
                </>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
