"use client";

// Logs, spans and issues as they come in, the newest at the bottom. Scrolling up pauses it, so
// what is being read stays where it is; at the bottom again it goes on.
import { ArrowDownIcon, CircleAlertIcon, PauseIcon, PlayIcon, Trash2Icon } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import type { ComponentProps, ReactNode } from "react";

import { LogSeverity } from "@/components/nestcn/log-explorer";
import { RowLink } from "@/components/nestcn/row-link";
import { SpanIcon } from "@/components/nestcn/span-icon";
import { formatClock, formatNs, spanKind, spanLabel } from "@/lib/telemetry";
import type { Log, Span } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

export type TailEvent =
  | { readonly type: "log"; readonly log: Log }
  | { readonly type: "span"; readonly span: Span }
  | {
      readonly type: "issue";
      readonly issue: {
        readonly id: string;
        readonly type: string;
        readonly message: string;
        readonly service: string;
        readonly lastSeenNs: string;
      };
    };

const keyOf = (event: TailEvent) => {
  switch (event.type) {
    case "log":
      return `log:${event.log.id}`;
    case "span":
      return `span:${event.span.traceId}:${event.span.spanId}`;
    default:
      return `issue:${event.issue.id}:${event.issue.lastSeenNs}`;
  }
};

const lineOf = (event: TailEvent) => {
  switch (event.type) {
    case "log": {
      const { timeNs, severity, body, service } = event.log;
      const loud = severity === "error" || severity === "fatal";
      return {
        timeNs,
        service,
        text: body,
        mark: <LogSeverity severity={severity} />,
        tone: loud ? "text-destructive" : undefined,
        length: undefined,
      };
    }
    case "span": {
      const { span } = event;
      const label = spanLabel(span);
      const failed = span.status === "error";
      return {
        timeNs: span.startNs,
        service: span.service,
        text: [label === span.name ? undefined : span.name, label, failed && span.statusMessage]
          .filter((part) => typeof part === "string")
          .join(" "),
        mark: (
          <span className="inline-flex w-12 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <SpanIcon kind={spanKind(span)} aria-hidden className="size-3" />
            span
          </span>
        ),
        tone: failed ? "text-destructive" : undefined,
        length: span.durationNs,
      };
    }
    default: {
      const { type, message, service, lastSeenNs } = event.issue;
      return {
        timeNs: lastSeenNs,
        service,
        text: `${type}: ${message}`,
        mark: (
          <span className="inline-flex w-12 shrink-0 items-center gap-1.5 text-xs text-destructive">
            <CircleAlertIcon aria-hidden className="size-3" />
            issue
          </span>
        ),
        tone: "text-destructive",
        length: undefined,
      };
    }
  }
};

const Line = memo(function Line({
  event,
  href,
  onOpen,
}: {
  readonly event: TailEvent;
  readonly href: string | undefined;
  readonly onOpen: ((event: TailEvent) => void) | undefined;
}) {
  const { timeNs, service, text, mark, tone, length } = lineOf(event);
  const time = formatClock(timeNs);
  return (
    // One height for every line, so one that comes or goes moves nothing else.
    <li className="h-7 [contain-intrinsic-size:auto_1.75rem] [content-visibility:auto] pointer-coarse:h-10 pointer-coarse:[contain-intrinsic-size:auto_2.5rem]">
      <RowLink
        href={href}
        onPress={onOpen === undefined ? undefined : () => onOpen(event)}
        className="flex h-full w-full min-w-0 items-center gap-3 px-3 text-left outline-none enabled:hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset [a&]:hover:bg-foreground/5"
      >
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {time.slice(0, 8)}
          <span className="hidden @lg:inline">{time.slice(8)}</span>
        </span>
        {mark}
        <span className={cn("min-w-0 flex-1 truncate", tone)}>{text}</span>
        {length === undefined ? null : (
          <span className="shrink-0 text-xs tabular-nums">{formatNs(length)}</span>
        )}
        <span className="hidden w-28 shrink-0 truncate text-right text-xs text-muted-foreground @lg:inline">
          {service}
        </span>
      </RowLink>
    </li>
  );
});

const STREAM = {
  open: { label: "Live", dot: "bg-live animate-[agent-pulse_1.6s_ease-in-out_infinite]" },
  connecting: { label: "Connecting", dot: "bg-warning" },
  closed: { label: "Disconnected", dot: "bg-destructive" },
} as const;

const headButton =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10 [&_svg]:size-3.5";

export function LiveTail({
  events,
  following,
  onFollowingChange,
  waiting = 0,
  stream = "open",
  hrefOf,
  onOpen,
  onClear,
  empty = "Nothing yet. What comes in shows here.",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** Oldest first. `useTail` keeps them, no more than it is told to. */
  events: ReadonlyArray<TailEvent>;
  following: boolean;
  /** It was paused or resumed, by its button or by scrolling. */
  onFollowingChange: (following: boolean) => void;
  /** How many arrived since it was paused. */
  waiting?: number | undefined;
  /** How the connection they come over is. */
  stream?: keyof typeof STREAM | undefined;
  hrefOf?: ((event: TailEvent) => string | undefined) | undefined;
  onOpen?: ((event: TailEvent) => void) | undefined;
  onClear?: (() => void) | undefined;
  empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  /** Where it was last scrolled to: a scroll up from there is a person's. */
  const place = useRef(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (following && element !== null) {
      element.scrollTop = element.scrollHeight;
      place.current = element.scrollTop;
    }
  }, [events, following]);
  // One that is sent again, as a stream does after it reconnects, takes the place it had.
  const rows = useMemo(() => [...new Map(events.map((event) => [keyOf(event), event]))], [events]);
  const { label, dot } = STREAM[stream];
  const paused = !following;
  return (
    <div
      data-slot="live-tail"
      className={cn(
        "@container relative flex h-96 min-w-0 flex-col overflow-hidden rounded-xl bg-muted text-[13px]",
        className,
      )}
      {...props}
    >
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-3 pointer-coarse:h-12">
        <span role="status" className="flex min-w-0 flex-1 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full motion-reduce:animate-none",
              paused && stream === "open" ? "bg-muted-foreground/60" : dot,
            )}
          />
          <span className="truncate">{paused && stream === "open" ? "Paused" : label}</span>
        </span>
        {onClear === undefined ? null : (
          <button type="button" onClick={onClear} className={headButton}>
            <Trash2Icon aria-hidden />
            Clear
          </button>
        )}
        <button type="button" onClick={() => onFollowingChange(paused)} className={headButton}>
          {paused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
          {paused ? "Follow" : "Pause"}
        </button>
      </div>
      <div
        ref={scroller}
        role="region"
        aria-label="Live events"
        tabIndex={0}
        onScroll={({ currentTarget: element }) => {
          const up = element.scrollTop < place.current - 2;
          const end = element.scrollHeight - element.scrollTop - element.clientHeight < 4;
          place.current = element.scrollTop;
          if (following && up && !end) {
            onFollowingChange(false);
          } else if (paused && !up && end) {
            onFollowingChange(true);
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1 outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        {rows.length === 0 ? (
          <p className="py-10 text-center text-muted-foreground">{empty}</p>
        ) : (
          <ul>
            {rows.map(([key, event]) => (
              <Line key={key} event={event} href={hrefOf?.(event)} onOpen={onOpen} />
            ))}
          </ul>
        )}
      </div>
      {paused && waiting > 0 ? (
        <button
          type="button"
          onClick={() => onFollowingChange(true)}
          className="absolute bottom-3 left-1/2 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 text-xs font-medium whitespace-nowrap text-primary-foreground tabular-nums shadow-md outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10"
        >
          <ArrowDownIcon aria-hidden className="size-3.5" />
          {waiting.toLocaleString()} new
        </button>
      ) : null}
    </div>
  );
}
