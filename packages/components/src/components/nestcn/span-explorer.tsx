"use client";

// Spans, the newest first, and beside them what they can be narrowed by: each value of an
// attribute with how many have it.
import { CircleAlertIcon, ListFilterIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { ListState } from "@/components/nestcn/list-state";
import type { ListProgress } from "@/components/nestcn/list-state";
import { RowLink } from "@/components/nestcn/row-link";
import { useNow } from "@/hooks/use-now";
import { SpanIcon } from "@/components/nestcn/span-icon";
import { formatCost, formatTokens } from "@/lib/agent-format";
import { formatClock, formatDay, formatNs, spanKind, spanLabel, toEpochMs } from "@/lib/telemetry";
import type { Span } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

export interface Facet {
  readonly key: string;
  /** What it is called, where that is not its key. */
  readonly label?: string | undefined;
  readonly values: ReadonlyArray<{ readonly value: string; readonly count: number }>;
}

/** The value each key is narrowed to. */
export type SpanFilters = { readonly [key: string]: string | undefined };

const NO_FACETS: ReadonlyArray<Facet> = [];
const NO_FILTERS: SpanFilters = {};

/** The values of a facet that show before the rest are asked for. */
const MOST = 6;

function FacetValues({
  facet,
  chosen,
  onFilter,
}: {
  readonly facet: Facet;
  readonly chosen: string | undefined;
  readonly onFilter: (key: string, value: string | undefined) => void;
}) {
  const [all, setAll] = useState(false);
  const { key, label, values } = facet;
  return (
    <Fold defaultOpen className="min-w-0">
      <FoldTrigger className="h-7 w-full text-xs text-muted-foreground hover:text-foreground pointer-coarse:h-10">
        <FoldChevron className="size-3" />
        <span className="truncate">{label ?? key}</span>
      </FoldTrigger>
      <FoldContent className="flex flex-col pb-2 pl-3.5">
        {(all ? values : values.slice(0, MOST)).map(({ value, count }) => {
          const on = value === chosen;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={on}
              onClick={() => onFilter(key, on ? undefined : value)}
              className={cn(
                "flex h-7 min-w-0 items-center gap-2 rounded-md px-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:h-10",
                on && "bg-accent font-medium hover:bg-accent",
              )}
            >
              <span className="min-w-0 flex-1 truncate" title={value}>
                {value}
              </span>
              {on ? (
                <XIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatTokens(count)}
                </span>
              )}
            </button>
          );
        })}
        {values.length > MOST ? (
          <button
            type="button"
            onClick={() => setAll(!all)}
            className="h-7 self-start rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10"
          >
            {all ? "Show fewer" : `${values.length - MOST} more`}
          </button>
        ) : null}
      </FoldContent>
    </Fold>
  );
}

const numeric = "py-1.5 pl-4 text-right whitespace-nowrap tabular-nums";

export function SpanExplorer<S extends Span>({
  spans,
  facets = NO_FACETS,
  filters = NO_FILTERS,
  onFilter,
  query,
  onQueryChange,
  selectedId,
  hrefOf,
  onSelect,
  empty = "No spans match.",
  loading,
  error,
  onRetry,
  onMore,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> &
  ListProgress & {
    /** The newest first. */
    spans: ReadonlyArray<S>;
    facets?: ReadonlyArray<Facet> | undefined;
    /** What the spans are narrowed to, by key. */
    filters?: SpanFilters | undefined;
    /** A value was chosen, or let go. */
    onFilter?: ((key: string, value: string | undefined) => void) | undefined;
    /** Words in their names. */
    query?: string | undefined;
    onQueryChange?: ((query: string) => void) | undefined;
    selectedId?: string | undefined;
    /** Where a span is, which makes its row a link. */
    hrefOf?: ((span: S) => string) | undefined;
    onSelect?: ((span: S) => void) | undefined;
    empty?: ReactNode;
  }) {
  const [filtering, setFiltering] = useState(false);
  const now = useNow(true, 60_000);
  const chosen = Object.entries(filters).flatMap(([key, value]) =>
    value === undefined ? [] : [{ key, value }],
  );
  const labelOf = (key: string) => facets.find((facet) => facet.key === key)?.label ?? key;
  const narrows = onFilter !== undefined && facets.length > 0;
  const counted = spans.some(
    ({ inputTokens, outputTokens }) => inputTokens !== undefined || outputTokens !== undefined,
  );
  const costs = spans.some(({ cost }) => cost !== undefined);
  return (
    <div
      data-slot="span-explorer"
      className={cn("@container min-w-0 text-[13px]", className)}
      {...props}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 pb-2 empty:hidden">
        {onQueryChange === undefined ? null : (
          <label className="flex h-8 min-w-48 flex-1 items-center gap-2 rounded-lg bg-muted px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/70 pointer-coarse:h-10">
            <SearchIcon aria-hidden className="size-3.5 shrink-0" />
            <input
              type="search"
              aria-label="Search spans by name"
              placeholder="Search spans by name"
              value={query ?? ""}
              onChange={(event) => onQueryChange(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
            />
          </label>
        )}
        {narrows ? (
          <button
            type="button"
            aria-expanded={filtering}
            onClick={() => setFiltering(!filtering)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-muted px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/70 aria-expanded:bg-accent pointer-coarse:h-10 @3xl:hidden"
          >
            <ListFilterIcon aria-hidden className="size-3.5 text-muted-foreground" />
            Filters
          </button>
        ) : null}
        {chosen.length === 0 ? null : (
          <ul aria-label="Filters" className="flex min-w-0 basis-full flex-wrap gap-1.5">
            {chosen.map(({ key, value }) => (
              <li key={key} className="min-w-0">
                <button
                  type="button"
                  disabled={onFilter === undefined}
                  aria-label={`Remove ${labelOf(key)} ${value}`}
                  onClick={() => onFilter?.(key, undefined)}
                  className="flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md bg-accent px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-9"
                >
                  <span className="shrink-0 text-muted-foreground">{labelOf(key)}</span>
                  <span className="truncate">{value}</span>
                  <XIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-x-6 @3xl:flex-row">
        {narrows ? (
          <aside
            aria-label="Filter by"
            className={cn(
              "w-full shrink-0 border-t border-border pt-1 @3xl:block @3xl:w-52",
              !filtering && "hidden",
            )}
          >
            {facets.map((facet) => (
              <FacetValues
                key={facet.key}
                facet={facet}
                chosen={filters[facet.key]}
                onFilter={onFilter}
              />
            ))}
          </aside>
        ) : null}
        <div className="min-w-0 flex-1">
          <table className="w-full table-fixed border-collapse border-t border-border">
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="w-18 py-1.5 pl-1.5 font-normal @2xl:w-36">Time</th>
                <th className="py-1.5 pl-3 font-normal">Span</th>
                <th className="hidden w-36 py-1.5 pl-4 font-normal @2xl:table-cell">Service</th>
                <th className="w-20 py-1.5 pl-4 text-right font-normal">Duration</th>
                {counted ? (
                  <th className="hidden w-20 py-1.5 pl-4 text-right font-normal @2xl:table-cell">
                    Tokens
                  </th>
                ) : null}
                {costs ? (
                  <th className="hidden w-18 py-1.5 pl-4 text-right font-normal @2xl:table-cell">
                    Cost
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {spans.map((span) => {
                const label = spanLabel(span);
                const day = formatDay(span.startNs, now);
                const time = formatClock(span.startNs);
                const failed = span.status === "error";
                const selected = span.spanId === selectedId;
                const tokens =
                  span.inputTokens === undefined && span.outputTokens === undefined
                    ? undefined
                    : (span.inputTokens ?? 0) + (span.outputTokens ?? 0);
                return (
                  <tr
                    key={`${span.traceId}:${span.spanId}`}
                    className={cn(
                      "relative border-b border-border/60 align-baseline hover:bg-accent/60",
                      selected && "bg-accent hover:bg-accent",
                    )}
                  >
                    <td className="truncate py-1.5 pl-1.5 text-xs text-muted-foreground tabular-nums">
                      <time dateTime={new Date(toEpochMs(span.startNs)).toISOString()}>
                        {day === undefined ? null : (
                          <span className="block @2xl:inline">{day} </span>
                        )}
                        {time.slice(0, 8)}
                        {day === undefined ? (
                          <span className="hidden @2xl:inline">{time.slice(8)}</span>
                        ) : null}
                      </time>
                    </td>
                    <td className="py-1.5 pl-3">
                      <RowLink
                        href={hrefOf?.(span)}
                        aria-current={selected ? "true" : undefined}
                        onPress={onSelect === undefined ? undefined : () => onSelect(span)}
                        // It covers its row, so all of it can be pressed.
                        className="flex w-full min-w-0 items-baseline gap-1.5 text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring/70 focus-visible:after:ring-inset"
                      >
                        <SpanIcon kind={spanKind(span)} className="self-center" />
                        <span
                          className={cn("truncate", failed && "text-destructive")}
                          title={label}
                        >
                          {label}
                        </span>
                        {failed ? (
                          <CircleAlertIcon
                            role="img"
                            aria-label="Error"
                            className="size-3 shrink-0 self-center text-destructive"
                          />
                        ) : null}
                        {label === span.name ? null : (
                          <span className="hidden min-w-0 truncate text-xs text-muted-foreground @xl:inline">
                            {span.name}
                          </span>
                        )}
                      </RowLink>
                      {failed && span.statusMessage !== undefined ? (
                        <span className="block truncate pl-5 text-xs text-muted-foreground">
                          {span.statusMessage}
                        </span>
                      ) : null}
                    </td>
                    <td className="hidden truncate py-1.5 pl-4 text-muted-foreground @2xl:table-cell">
                      {span.service}
                    </td>
                    <td className={numeric}>
                      {span.durationNs === undefined ? (
                        <span className="text-live-foreground">Running</span>
                      ) : (
                        formatNs(span.durationNs)
                      )}
                    </td>
                    {counted ? (
                      <td className={cn(numeric, "hidden text-muted-foreground @2xl:table-cell")}>
                        {tokens === undefined ? null : formatTokens(tokens)}
                      </td>
                    ) : null}
                    {costs ? (
                      <td className={cn(numeric, "hidden text-muted-foreground @2xl:table-cell")}>
                        {span.cost === undefined ? null : formatCost(span.cost)}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ListState
            count={spans.length}
            empty={empty}
            loading={loading}
            error={error}
            onRetry={onRetry}
            onMore={onMore}
          />
        </div>
      </div>
    </div>
  );
}
