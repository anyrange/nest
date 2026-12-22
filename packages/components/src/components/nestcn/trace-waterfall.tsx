"use client";

// A run as a tree of spans against one clock, with what each cost. A folded span keeps the marks
// of what is inside it, so where the time went still shows.
import { ChevronRightIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { formatCost, formatDuration, formatTokens } from "@/lib/agent-format";
import { seriesColor } from "@/lib/series";
import { cn } from "@/lib/utils";

export type SpanKind = "agent" | "model" | "tool" | "retrieval" | "other";

export interface WaterfallSpan {
  readonly id: string;
  /** The id of the span it is in. */
  readonly parent?: string | undefined;
  readonly label: string;
  readonly kind: SpanKind;
  /** The model or service behind it. */
  readonly detail?: string | undefined;
  /** Its harness or model, for an agent's or a model's icon. */
  readonly of?: string | undefined;
  /** Milliseconds from the start of the run. */
  readonly start: number;
  /** Without one it is still going. */
  readonly end?: number | undefined;
  readonly cost?: number | undefined;
  readonly tokens?: number | undefined;
  readonly failed?: boolean | undefined;
}

const KINDS: Readonly<Record<SpanKind, { readonly label: string; readonly color: string }>> = {
  agent: { label: "Agent", color: "var(--muted-foreground)" },
  model: { label: "Model", color: seriesColor(0) },
  tool: { label: "Tool", color: seriesColor(1) },
  retrieval: { label: "Retrieval", color: seriesColor(2) },
  other: { label: "Other", color: seriesColor(3) },
};

interface Row {
  readonly span: WaterfallSpan;
  readonly depth: number;
  /** Everything inside it, however deep. */
  readonly inside: ReadonlyArray<WaterfallSpan>;
}

/** The spans with each under its parent, siblings by when they began. */
const arrange = (spans: ReadonlyArray<WaterfallSpan>): ReadonlyArray<Row> => {
  const known = new Set(spans.map(({ id }) => id));
  const under = new Map<string | undefined, Array<WaterfallSpan>>();
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    // One whose parent is not here stands at the top.
    const parent = span.parent !== undefined && known.has(span.parent) ? span.parent : undefined;
    under.set(parent, [...(under.get(parent) ?? []), span]);
  }
  const visit = (parent: string | undefined, depth: number): ReadonlyArray<Row> =>
    (under.get(parent) ?? []).flatMap((span) => {
      const rows = visit(span.id, depth + 1);
      return [{ span, depth, inside: rows.map((row) => row.span) }, ...rows];
    });
  return visit(undefined, 0);
};

const Stat = ({
  label,
  tone,
  children,
}: {
  readonly label: string;
  readonly tone?: string | undefined;
  readonly children: ReactNode;
}) => (
  <div className="flex flex-col gap-0.5">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className={cn("text-sm font-medium tabular-nums", tone)}>{children}</dd>
  </div>
);

export function TraceWaterfall({
  spans,
  now,
  title,
  defaultClosed = [],
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title" | "onSelect"> & {
  spans: ReadonlyArray<WaterfallSpan>;
  /** Milliseconds from the start of the run, where a span still going ends for now. */
  now?: number | undefined;
  title?: ReactNode;
  /** The ids of the spans that start out folded. */
  defaultClosed?: ReadonlyArray<string> | undefined;
  onSelect?: ((span: WaterfallSpan) => void) | undefined;
}) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set(defaultClosed));
  const rows = useMemo(() => arrange(spans), [spans]);
  const total = Math.max(1, now ?? 0, ...spans.map(({ start, end }) => end ?? start));
  const hidden = new Set(
    rows.flatMap(({ span, inside }) => (closed.has(span.id) ? inside.map(({ id }) => id) : [])),
  );
  const count = (kind: SpanKind) => spans.filter((span) => span.kind === kind).length;
  const add = (of: "cost" | "tokens") => spans.reduce((sum, span) => sum + (span[of] ?? 0), 0);
  const errors = spans.filter(({ failed }) => failed === true).length;
  const live = spans.some(({ end }) => end === undefined);
  const present = Object.entries(KINDS).filter(([kind]) =>
    spans.some((span) => span.kind === kind),
  );
  const at = (ms: number) => `${(ms / total) * 100}%`;
  const toggle = (id: string) =>
    setClosed((was) => {
      const next = new Set(was);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  return (
    <div
      data-slot="trace-waterfall"
      className={cn("@container min-w-0 text-xs", className)}
      {...props}
    >
      <div className="mb-3 flex items-center gap-2 text-[13px]">
        <span className="truncate font-medium">{title ?? "Trace"}</span>
        {live ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-live-foreground">
            <span className="size-1.5 animate-[agent-pulse_1.6s_ease-in-out_infinite] rounded-full bg-live motion-reduce:animate-none" />
            Live
          </span>
        ) : null}
      </div>
      <dl className="mb-4 flex flex-wrap gap-x-6 gap-y-2 border-y py-3">
        <Stat label="Duration">{formatDuration(total)}</Stat>
        {add("cost") === 0 ? null : <Stat label="Cost">{formatCost(add("cost"))}</Stat>}
        {add("tokens") === 0 ? null : <Stat label="Tokens">{formatTokens(add("tokens"))}</Stat>}
        <Stat label="Model calls">{count("model")}</Stat>
        <Stat label="Tool calls">{count("tool")}</Stat>
        <Stat label="Errors" tone={errors === 0 ? undefined : "text-destructive"}>
          {errors}
        </Stat>
      </dl>
      <ul className="relative">
        {rows
          .filter(({ span }) => !hidden.has(span.id))
          .map(({ span, depth, inside }) => {
            const parent = inside.length > 0;
            const open = !closed.has(span.id);
            const running = span.end === undefined;
            const end = span.end ?? total;
            const length = formatDuration(end - span.start);
            // The figures go where there is room: after the bar, before it, or else on it.
            const place =
              end / total < 0.72 ? "after" : span.start / total > 0.28 ? "before" : "on";
            const color = span.failed === true ? "var(--destructive)" : KINDS[span.kind].color;
            const name = (
              <>
                {span.of === undefined ? (
                  <span
                    aria-hidden
                    className="mx-1 size-2 shrink-0 rounded-[2px]"
                    style={{ background: KINDS[span.kind].color }}
                  />
                ) : (
                  <ProviderIcon of={span.of} className="size-3.5" />
                )}
                <span className={cn("truncate", span.failed === true && "text-destructive")}>
                  {span.label}
                </span>
                {parent && !open ? (
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    +{inside.length}
                  </span>
                ) : null}
                {span.detail === undefined ? null : (
                  <span className="hidden min-w-0 truncate text-muted-foreground @xl:inline">
                    {span.detail}
                  </span>
                )}
              </>
            );
            return (
              <li
                key={span.id}
                className="grid h-7 grid-cols-[minmax(8rem,2fr)_minmax(0,3fr)] items-center gap-3 rounded-md hover:bg-accent/60"
              >
                <span
                  className="flex min-w-0 items-center"
                  style={{ paddingLeft: `${Math.min(depth, 6) * 0.75}rem` }}
                >
                  {parent ? (
                    <button
                      type="button"
                      aria-expanded={open}
                      aria-label={`What ${span.label} did`}
                      onClick={() => toggle(span.id)}
                      className="mr-0.5 grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
                    >
                      <ChevronRightIcon
                        aria-hidden
                        className={cn(
                          "size-3 transition-transform motion-reduce:transition-none",
                          open && "rotate-90",
                        )}
                      />
                    </button>
                  ) : (
                    <span className="mr-0.5 w-5 shrink-0" />
                  )}
                  {onSelect === undefined ? (
                    <span className="flex min-w-0 items-center gap-1.5">{name}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelect(span)}
                      className="flex h-6 min-w-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                    >
                      {name}
                    </button>
                  )}
                </span>
                <span className="relative h-full">
                  <span
                    className={cn(
                      "absolute inset-y-2 min-w-[3px] overflow-hidden rounded-[3px]",
                      running &&
                        "animate-[agent-pulse_1.6s_ease-in-out_infinite] motion-reduce:animate-none",
                    )}
                    style={{
                      left: at(span.start),
                      width: at(end - span.start),
                      background: parent ? `color-mix(in oklab, ${color} 30%, transparent)` : color,
                    }}
                  >
                    {parent && !open
                      ? inside.map((child) => (
                          <span
                            key={child.id}
                            className="absolute inset-y-0 min-w-px opacity-70"
                            style={{
                              left: `${((child.start - span.start) / (end - span.start)) * 100}%`,
                              width: `${(((child.end ?? total) - child.start) / (end - span.start)) * 100}%`,
                              background:
                                child.kind === "agent"
                                  ? undefined
                                  : child.failed === true
                                    ? "var(--destructive)"
                                    : KINDS[child.kind].color,
                            }}
                          />
                        ))
                      : null}
                  </span>
                  <span
                    className={cn(
                      "absolute top-1/2 flex -translate-y-1/2 gap-2 whitespace-nowrap tabular-nums",
                      place === "before" && "-translate-x-full -ml-1.5",
                      place === "after" && "ml-1.5",
                      place === "on" && "left-1.5 rounded bg-background/85 px-1",
                    )}
                    style={
                      place === "on"
                        ? undefined
                        : { left: at(place === "after" ? end : span.start) }
                    }
                  >
                    {length}
                    {span.cost === undefined ? null : (
                      <span className="hidden text-muted-foreground @lg:inline">
                        {formatCost(span.cost)}
                      </span>
                    )}
                  </span>
                </span>
              </li>
            );
          })}
      </ul>
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        {present.map(([kind, { label, color }]) => (
          <li key={kind} className="flex items-center gap-1.5">
            <span aria-hidden className="size-2 rounded-[2px]" style={{ background: color }} />
            {label}
          </li>
        ))}
      </ul>
    </div>
  );
}
