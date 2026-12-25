"use client";

// A trace as a tree of spans beside one clock. Only the rows in view are drawn, so a trace of
// thousands opens at once, and a stretch in which nothing ran is cut short and marked, so an
// approval that took three hours does not leave a pixel to everything else.
import {
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  UnlinkIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentProps, CSSProperties, KeyboardEvent, ReactNode } from "react";

import {
  SpanIcon,
  spanKindColor,
  spanKindFill,
  spanKindLabel,
} from "@/components/nestcn/span-icon";
import { useSize } from "@/hooks/use-size";
import { useVisibleRows } from "@/hooks/use-visible-rows";
import { formatCost, formatTokens, plural } from "@/lib/agent-format";
import { formatNs, spanKind, spanLabel } from "@/lib/telemetry";
import type { Span, SpanKind } from "@/lib/telemetry";
import { axisOf, findBreaks, layoutTrace, totalOf } from "@/lib/trace-layout";
import type { Axis, PlacedSpan } from "@/lib/trace-layout";
import { cn } from "@/lib/utils";

const KINDS = ["run", "model", "tool", "step", "wait", "other"] as const;

const NONE: ReadonlyArray<string> = [];

/** The name and the clock. The rows and what is behind them are laid out alike. */
const COLUMNS =
  "grid grid-cols-[minmax(8.5rem,2fr)_minmax(0,3fr)] gap-x-3 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]";

/** The clock's own row, which stays at the top. */
const HEAD = 28;

const COARSE = "(pointer: coarse)";
const watchPointer = (changed: () => void) => {
  const query = matchMedia(COARSE);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
};
/** A row is higher under a finger. Every one is as high as every other. */
const useRowHeight = () =>
  useSyncExternalStore(
    watchPointer,
    () => (matchMedia(COARSE).matches ? 40 : 28),
    () => 28,
  );

const depthStyle = (depth: number): CSSProperties & { readonly "--depth": number } => ({
  "--depth": depth,
});

const percent = (part: number) => `${part * 100}%`;

const lengthOf = (from: number, to: number) => formatNs((to - from) * 1e6);

const failed = ({ span }: PlacedSpan) => span.status === "error";

const colorOf = ({ status }: Span, kind: SpanKind) =>
  status === "error" ? "var(--destructive)" : spanKindColor(kind);

/** How many marks a folded bar has for what is inside it. */
const SLOTS = 80;

interface Mark {
  readonly from: number;
  readonly to: number;
  readonly color: string;
}

/** What is inside a folded span, as bands of its bar: an error over a tool, a tool over a model. */
const marksOf = (rows: ReadonlyArray<PlacedSpan>, axis: Axis): ReadonlyArray<Mark> => {
  const [first] = rows;
  const left = first === undefined ? 0 : axis.at(first.start);
  const width = first === undefined ? 0 : axis.at(first.end) - left;
  if (width <= 0) {
    return [];
  }
  const slots = new Map<number, { readonly rank: number; readonly color: string }>();
  for (const { span, inside, start, end } of rows.slice(1)) {
    const kind = spanKind(span);
    if (inside > 0 || kind === "wait") {
      continue;
    }
    const rank = span.status === "error" ? 3 : kind === "tool" ? 2 : 1;
    const from = Math.max(0, Math.floor(((axis.at(start) - left) / width) * SLOTS));
    const to = Math.min(SLOTS - 1, Math.floor(((axis.at(end) - left) / width) * SLOTS));
    for (let slot = from; slot <= to; slot++) {
      if (rank > (slots.get(slot)?.rank ?? 0)) {
        slots.set(slot, { rank, color: colorOf(span, kind) });
      }
    }
  }
  const marks: Array<Mark> = [];
  for (const [slot, { color }] of [...slots].toSorted(([one], [other]) => one - other)) {
    const last = marks.at(-1);
    if (last?.to === slot && last.color === color) {
      marks[marks.length - 1] = { ...last, to: slot + 1 };
    } else {
      marks.push({ from: slot, to: slot + 1, color });
    }
  }
  return marks;
};

function Bar({
  row: { span, start, end, inside },
  folded,
  axis,
  room,
}: {
  readonly row: PlacedSpan;
  /** Of a folded one, itself and what is inside it. */
  readonly folded: ReadonlyArray<PlacedSpan>;
  readonly axis: Axis;
  /** The width of the clock, for where the figure goes. */
  readonly room: number;
}) {
  const kind = spanKind(span);
  const running = span.durationNs === undefined;
  const [left, right] = [axis.at(start), axis.at(end)];
  // The figure goes where there is room: after the bar, before it, or else on it.
  const place = (1 - right) * room > 64 ? "after" : left * room > 64 ? "before" : "on";
  const color = colorOf(span, kind);
  return (
    <>
      <span
        className={cn(
          "absolute inset-y-[30%] min-w-[3px] overflow-hidden rounded-[3px]",
          running && "animate-[agent-pulse_1.6s_ease-in-out_infinite] motion-reduce:animate-none",
        )}
        style={{
          left: percent(left),
          width: percent(right - left),
          background:
            inside > 0 && kind !== "wait"
              ? `color-mix(in oklab, ${color} 32%, transparent)`
              : span.status === "error"
                ? color
                : spanKindFill(kind),
        }}
      >
        {marksOf(folded, axis).map((mark) => (
          <span
            key={mark.from}
            className="absolute inset-y-0 opacity-80"
            style={{
              left: percent(mark.from / SLOTS),
              width: percent((mark.to - mark.from) / SLOTS),
              background: mark.color,
            }}
          />
        ))}
      </span>
      <span
        className={cn(
          "absolute top-1/2 -translate-y-1/2 whitespace-nowrap tabular-nums",
          place === "before" && "-ml-1.5 -translate-x-full",
          place === "after" && "ml-1.5",
          place === "on" && "right-1 rounded bg-background/85 px-1",
        )}
        style={place === "on" ? undefined : { left: percent(place === "after" ? right : left) }}
      >
        {lengthOf(start, end)}
        {running ? <span className="sr-only"> so far, running</span> : null}
      </span>
    </>
  );
}

const Stat = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div className="flex items-baseline gap-1.5">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="font-medium tabular-nums">{children}</dd>
  </div>
);

const headButton =
  "inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-9 [&_svg]:size-3.5";

export function TraceWaterfall<S extends Span>({
  spans,
  nowNs,
  title,
  selectedId,
  onSelect,
  defaultClosed = NONE,
  truncated = false,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title" | "onSelect"> & {
  spans: ReadonlyArray<S>;
  /** Where a span still going ends for now. Without it, where the last one that ended does. */
  nowNs?: string | undefined;
  title?: ReactNode;
  /** The `spanId` of the one selected. Without it the waterfall keeps its own. */
  selectedId?: string | undefined;
  /** It was pressed, or moved to with the arrow keys. */
  onSelect?: ((span: S) => void) | undefined;
  /** The ids of the spans that start out folded. */
  defaultClosed?: ReadonlyArray<string> | undefined;
  /** The trace has more spans than were given. */
  truncated?: boolean | undefined;
}) {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLDivElement>(null);
  const { width: room } = useSize(clock);
  const height = useRowHeight();
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set(defaultClosed));
  const [own, setOwn] = useState<string>();
  const [exact, setExact] = useState(false);
  const selected = selectedId ?? own;

  const layout = useMemo(() => layoutTrace(spans, nowNs), [spans, nowNs]);
  const { rows, total } = layout;
  const breaks = useMemo(() => findBreaks(layout), [layout]);
  const axis = useMemo(
    () => axisOf(total, exact ? [] : breaks, Math.floor((room === 0 ? 480 : room) / 64)),
    [total, exact, breaks, room],
  );
  /** The rows not inside a folded one, as where each is among them all. */
  const shown = useMemo(() => {
    const indexes: Array<number> = [];
    for (let index = 0; index < rows.length; index++) {
      indexes.push(index);
      const row = rows[index];
      if (row !== undefined && closed.has(row.span.spanId)) {
        index += row.inside;
      }
    }
    return indexes;
  }, [rows, closed]);
  const { from, to } = useVisibleRows(scroller, shown.length, height);
  const facts = useMemo(() => {
    const kinds = new Set(rows.map(({ span }) => spanKind(span)));
    return {
      errors: rows.filter(({ span }) => span.status === "error").length,
      cost: totalOf(rows, (span) => span.cost),
      tokens: totalOf(rows, ({ inputTokens = 0, outputTokens = 0 }) => inputTokens + outputTokens),
      parents: rows.flatMap(({ span, inside }) => (inside > 0 ? [span.spanId] : [])),
      kinds: KINDS.filter((kind) => kinds.has(kind)),
      live: rows.some(({ span }) => span.durationNs === undefined),
    };
  }, [rows]);
  const allClosed = facts.parents.length > 0 && facts.parents.every((each) => closed.has(each));

  /** Where the selected one is among the rows shown, or -1. */
  const active =
    selected === undefined ? -1 : shown.findIndex((index) => rows[index]?.span.spanId === selected);
  // It is brought into view, whoever selected it.
  useEffect(() => {
    const element = scroller.current;
    if (element === null || active < 0) {
      return;
    }
    const top = active * height;
    const bottom = top + height + HEAD;
    if (top < element.scrollTop) {
      element.scrollTop = top;
    } else if (bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom - element.clientHeight;
    }
  }, [active, height]);

  const select = (row: PlacedSpan<S> | undefined) => {
    if (row !== undefined) {
      setOwn(row.span.spanId);
      onSelect?.(row.span);
    }
  };
  const fold = (spanId: string, shut: boolean) =>
    setClosed((was) =>
      shut ? new Set([...was, spanId]) : new Set([...was].filter((each) => each !== spanId)),
    );
  const nextError = () => {
    const current = rows.findIndex(({ span }) => span.spanId === selected);
    const after = rows.findIndex((row, index) => index > current && failed(row));
    const index = after === -1 ? rows.findIndex(failed) : after;
    // Whatever it is folded away in is opened.
    const around = new Set(
      rows
        .slice(0, index)
        .flatMap(({ span, inside }, above) => (above + inside >= index ? [span.spanId] : [])),
    );
    setClosed((was) => new Set([...was].filter((each) => !around.has(each))));
    select(rows[index]);
  };

  // Where two of the clock's figures would lie on each other the first is said, and of a shortened
  // wait and a tick the wait.
  const wide = room === 0 ? 480 : room;
  const middleOf = (gap: { readonly from: number; readonly to: number }) =>
    (axis.at(gap.from) + axis.at(gap.to)) / 2;
  const waits: Array<(typeof axis.breaks)[number]> = [];
  for (const gap of axis.breaks) {
    const before = waits.at(-1);
    if (before === undefined || (middleOf(gap) - middleOf(before)) * wide >= 52) {
      waits.push(gap);
    }
  }
  const ticks = axis.ticks.filter(
    ({ ms, since }) =>
      !waits.some((gap) => Math.abs(axis.at(ms) - middleOf(gap)) * wide < (since === 0 ? 32 : 46)),
  );

  const rowAt = (place: number) => rows[shown[place] ?? -1];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const row = rowAt(active);
    const parent = row !== undefined && row.inside > 0;
    const open = row !== undefined && !closed.has(row.span.spanId);
    const last = shown.length - 1;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 0) / height) - 2);
    const go = (place: number) => select(rowAt(Math.min(last, Math.max(0, place))));
    const keys: { readonly [key: string]: (() => void) | undefined } = {
      ArrowDown: () => go(active + 1),
      ArrowUp: () => go(active < 0 ? last : active - 1),
      PageDown: () => go(active + page),
      PageUp: () => go(active - page),
      Home: () => go(0),
      End: () => go(last),
      ArrowRight: () => {
        if (parent) {
          if (open) {
            go(active + 1);
          } else {
            fold(row.span.spanId, false);
          }
        }
      },
      ArrowLeft: () => {
        if (parent && open) {
          fold(row.span.spanId, true);
        } else if (row !== undefined) {
          // To the nearest row above that this one is inside.
          go(
            shown.findLastIndex(
              (index, place) => place < active && (rows[index]?.depth ?? 0) < row.depth,
            ),
          );
        }
      },
    };
    const act = keys[event.key];
    if (act !== undefined) {
      event.preventDefault();
      act();
    }
  };

  const drawn = Array.from({ length: to - from }, (_, offset) => from + offset);
  if (active >= 0 && !drawn.includes(active)) {
    // It stays in the page when it is scrolled past, as the focus is on it.
    drawn.push(active);
  }

  return (
    <div
      data-slot="trace-waterfall"
      className={cn("@container flex max-h-[32rem] min-w-0 flex-col text-xs", className)}
      {...props}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-2">
        <span className="flex min-w-0 items-center gap-2 text-[13px]">
          <span className="truncate font-medium">{title ?? "Trace"}</span>
          {facts.live ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-live-foreground">
              <span className="size-1.5 animate-[agent-pulse_1.6s_ease-in-out_infinite] rounded-full bg-live motion-reduce:animate-none" />
              Running
            </span>
          ) : null}
        </span>
        <dl className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <Stat label="Duration">{lengthOf(0, total)}</Stat>
          {facts.cost === 0 ? null : <Stat label="Cost">{formatCost(facts.cost)}</Stat>}
          {facts.tokens === 0 ? null : <Stat label="Tokens">{formatTokens(facts.tokens)}</Stat>}
        </dl>
        <span className="-mx-1.5 flex items-center gap-0.5 @2xl:ml-auto">
          {facts.errors === 0 ? null : (
            <button
              type="button"
              title="Go to the next error"
              onClick={nextError}
              className={cn(headButton, "text-destructive hover:text-destructive")}
            >
              <CircleAlertIcon aria-hidden />
              {plural(facts.errors, "error")}
            </button>
          )}
          {breaks.length === 0 ? null : (
            <button
              type="button"
              aria-pressed={!exact}
              title="Cuts short the stretches in which nothing ran"
              onClick={() => setExact(!exact)}
              className={cn(headButton, !exact && "bg-accent text-foreground")}
            >
              Shorten waits
            </button>
          )}
          {facts.parents.length === 0 ? null : (
            <button
              type="button"
              aria-label={allClosed ? "Expand all" : "Collapse all"}
              title={allClosed ? "Expand all" : "Collapse all"}
              onClick={() => setClosed(new Set(allClosed ? [] : facts.parents))}
              className={headButton}
            >
              {allClosed ? <ChevronsUpDownIcon aria-hidden /> : <ChevronsDownUpIcon aria-hidden />}
            </button>
          )}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="border-t border-border py-6 text-center text-[13px] text-muted-foreground">
          No spans in this trace.
        </p>
      ) : (
        <div
          ref={scroller}
          role="treegrid"
          tabIndex={0}
          aria-label="Spans"
          aria-rowcount={shown.length}
          aria-colcount={2}
          aria-activedescendant={active < 0 ? undefined : `${id}-${active}`}
          onKeyDown={onKeyDown}
          className="min-h-0 flex-1 overflow-y-auto border-t border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
        >
          <div
            aria-hidden
            className={cn(COLUMNS, "sticky top-0 z-20 bg-background text-muted-foreground")}
            style={{ height: HEAD }}
          >
            <span className="self-center truncate pl-1.5">{plural(rows.length, "span")}</span>
            <div ref={clock} className="relative mr-1.5 tabular-nums">
              {ticks.map(({ ms, since, resumed }) => (
                <span
                  key={ms}
                  className={cn(
                    "absolute top-1.5 whitespace-nowrap",
                    since > 0 && "-translate-x-1/2",
                  )}
                  style={{ left: percent(axis.at(ms)) }}
                >
                  {since === 0 ? "0" : `${resumed ? "+" : ""}${formatNs(since * 1e6)}`}
                </span>
              ))}
              {waits.map((gap) => (
                <span
                  key={gap.from}
                  className="absolute top-1 -translate-x-1/2 rounded bg-[color-mix(in_oklab,var(--foreground)_8%,var(--background))] px-1 py-0.5 whitespace-nowrap text-foreground"
                  style={{ left: percent(middleOf(gap)) }}
                >
                  {lengthOf(gap.from, gap.to)}
                </span>
              ))}
            </div>
          </div>
          <div className="relative" style={{ height: shown.length * height }}>
            <div aria-hidden className={cn(COLUMNS, "absolute inset-0")}>
              <span />
              <div className="relative mr-1.5">
                {axis.ticks.map(({ ms }) => (
                  <span
                    key={ms}
                    className="absolute inset-y-0 w-px bg-border/60"
                    style={{ left: percent(axis.at(ms)) }}
                  />
                ))}
                {axis.breaks.map((gap) => (
                  <span
                    key={gap.from}
                    className="absolute inset-y-0 bg-foreground/6"
                    style={{
                      left: percent(axis.at(gap.from)),
                      width: percent(axis.at(gap.to) - axis.at(gap.from)),
                    }}
                  />
                ))}
              </div>
            </div>
            {drawn.map((place) => {
              const index = shown[place] ?? -1;
              const row = rows[index];
              if (row === undefined) {
                return null;
              }
              const { span, depth, inside, orphan } = row;
              const open = !closed.has(span.spanId);
              const kind = spanKind(span);
              const label = spanLabel(span);
              return (
                <div
                  key={span.spanId}
                  id={`${id}-${place}`}
                  role="row"
                  tabIndex={-1}
                  aria-rowindex={place + 1}
                  aria-level={depth + 1}
                  aria-expanded={inside > 0 ? open : undefined}
                  aria-selected={place === active}
                  // The grid keeps the focus, and with it the keys.
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => {
                    scroller.current?.focus({ preventScroll: true });
                    select(row);
                  }}
                  className={cn(
                    COLUMNS,
                    "absolute inset-x-0 cursor-default rounded-md hover:bg-foreground/4 aria-selected:bg-foreground/8",
                  )}
                  style={{ top: place * height, height }}
                >
                  <span
                    role="gridcell"
                    className="flex min-w-0 items-center pl-[calc(min(var(--depth),6)*0.5rem)] @lg:pl-[calc(min(var(--depth),16)*0.75rem)]"
                    style={depthStyle(depth)}
                  >
                    {inside > 0 ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={open ? "Collapse" : "Expand"}
                        onClick={(event) => {
                          event.stopPropagation();
                          fold(span.spanId, open);
                        }}
                        className="mr-0.5 grid h-full w-5 shrink-0 place-items-center text-muted-foreground hover:text-foreground"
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
                    <SpanIcon kind={kind} className="mr-1.5" />
                    <span
                      title={label}
                      className={cn("truncate", span.status === "error" && "text-destructive")}
                    >
                      {label}
                    </span>
                    {span.status === "error" ? (
                      <CircleAlertIcon
                        role="img"
                        aria-label="Error"
                        className="ml-1 size-3 shrink-0 text-destructive"
                      />
                    ) : null}
                    {orphan ? (
                      <span
                        title="Its parent is not in this trace"
                        className="ml-1 shrink-0 text-muted-foreground"
                      >
                        <UnlinkIcon aria-hidden className="size-3" />
                        <span className="sr-only">Its parent is not in this trace</span>
                      </span>
                    ) : null}
                    {inside > 0 && !open ? (
                      <span className="ml-1.5 shrink-0 text-muted-foreground tabular-nums">
                        +{inside}
                      </span>
                    ) : null}
                    {kind === "run" && span.model !== undefined ? (
                      <span className="ml-1.5 hidden min-w-0 truncate text-muted-foreground @xl:inline">
                        {span.model}
                      </span>
                    ) : null}
                  </span>
                  <span role="gridcell" className="relative mr-1.5">
                    <Bar
                      row={row}
                      folded={open ? [] : rows.slice(index, index + inside + 1)}
                      axis={axis}
                      room={room}
                    />
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {truncated ? (
        <p className="border-t border-border py-2 text-muted-foreground">
          The trace is longer. Only its first {plural(rows.length, "span")} are here.
        </p>
      ) : null}
      {facts.kinds.length < 2 ? null : (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border pt-2 text-muted-foreground">
          {facts.kinds.map((kind) => (
            <li key={kind} className="flex items-center gap-1.5">
              <SpanIcon kind={kind} aria-hidden />
              {spanKindLabel(kind)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
