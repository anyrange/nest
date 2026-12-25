"use client";

// Agents working at once, a lane each on one clock: when each was thinking, calling a tool or
// waiting, and which one started it. It plays back.
import { PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { ComponentProps, CSSProperties, ReactNode } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/agent-format";
import { seriesColor } from "@/lib/series";
import { cn } from "@/lib/utils";

export type SegmentKind = "thinking" | "tool" | "waiting" | "failed";

export interface TimelineSegment {
  readonly kind: SegmentKind;
  readonly label?: string | undefined;
  /** Milliseconds from the start of the run. */
  readonly start: number;
  /** Without one it is still going. */
  readonly end?: number | undefined;
}

export interface TimelineLane {
  readonly id: string;
  readonly name: string;
  /** Its harness or model: whose icon it gets. */
  readonly of?: string | undefined;
  /** The id of the lane that started it. */
  readonly parent?: string | undefined;
  readonly segments: ReadonlyArray<TimelineSegment>;
}

const KINDS: Readonly<Record<SegmentKind, { readonly label: string; readonly look: string }>> = {
  thinking: { label: "Thinking", look: "bg-(--lane)/35" },
  tool: { label: "Tool call", look: "bg-(--lane)" },
  waiting: {
    label: "Waiting",
    look: "bg-[repeating-linear-gradient(135deg,var(--lane)_0_1.5px,transparent_1.5px_5px)] opacity-60",
  },
  failed: { label: "Failed", look: "border border-destructive bg-destructive/15" },
};

const STEPS = [
  100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
  1_800_000, 3_600_000,
];

const LANE = 36;

const laneColor = (index: number): CSSProperties & { readonly "--lane": string } => ({
  "--lane": seriesColor(index),
});

export function AgentTimeline({
  lanes,
  title,
  now,
  replayMs = 12_000,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title"> & {
  lanes: ReadonlyArray<TimelineLane>;
  title?: ReactNode;
  /** Milliseconds from the start of the run, where a segment still going ends for now. */
  now?: number | undefined;
  /** How long the whole run takes to play back. */
  replayMs?: number | undefined;
}) {
  // Where the playhead stands. Without one it is at the end, and stays there as the run goes on.
  const [head, setHead] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [fast, setFast] = useState(false);
  const [active, setActive] = useState<string>();
  const total = Math.max(
    1,
    now ?? 0,
    ...lanes.flatMap(({ segments }) => segments.map(({ start, end }) => end ?? start)),
  );
  const at = Math.min(head ?? total, total);
  const speed = (total / replayMs) * (fast ? 2 : 1);

  useEffect(() => {
    if (!playing) {
      return;
    }
    let last = performance.now();
    let frame = requestAnimationFrame(function step(time) {
      const passed = (time - last) * speed;
      last = time;
      setHead((was) => Math.min(total, (was ?? 0) + passed));
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, total]);

  const ended = at >= total;
  if (playing && ended) {
    setPlaying(false);
    setHead(undefined);
  }
  const toggle = () => {
    if (ended) {
      setHead(0);
    }
    setPlaying(!playing);
  };

  const percent = (ms: number) => `${(ms / total) * 100}%`;
  const step = STEPS.find((each) => total / each <= 6) ?? total / 4;
  const ticks = Array.from({ length: Math.floor(total / step) + 1 }, (_, index) => index * step);
  const starts = lanes.map(({ segments }) => Math.min(...segments.map(({ start }) => start)));

  return (
    <div data-slot="agent-timeline" className={cn("min-w-0 text-xs", className)} {...props}>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-medium">{title ?? "Agents"}</span>
        <span className="text-muted-foreground tabular-nums">
          {formatDuration(at)} of {formatDuration(total)}
        </span>
        <span className="ml-auto flex items-center gap-0.5">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={playing ? "Pause" : "Play"}
            onClick={toggle}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Restart"
            onClick={() => {
              setHead(0);
              setPlaying(true);
            }}
          >
            <RotateCcwIcon />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={fast}
            aria-label="Double speed"
            className="w-9 text-xs tabular-nums"
            onClick={() => setFast(!fast)}
          >
            {fast ? "2x" : "1x"}
          </Button>
        </span>
      </div>

      <div className="grid grid-cols-[minmax(6.5rem,1fr)_minmax(0,4fr)] gap-x-3">
        <ul>
          {lanes.map((lane, index) => (
            <li
              key={lane.id}
              className={cn(
                "flex min-w-0 items-center gap-2 transition-opacity",
                (starts[index] ?? 0) > at && "opacity-40",
              )}
              style={{ height: LANE }}
            >
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ background: seriesColor(index) }}
              />
              <span className="truncate">{lane.name}</span>
              {lane.of === undefined ? null : <ProviderIcon of={lane.of} className="size-3.5" />}
            </li>
          ))}
        </ul>

        <div className="relative">
          {ticks.map((tick) => (
            <span
              key={tick}
              aria-hidden
              className="absolute inset-y-0 w-px bg-border/60"
              style={{ left: percent(tick) }}
            />
          ))}
          {lanes.map((lane, index) => {
            const from = lanes.findIndex(({ id }) => id === lane.parent);
            const start = starts[index] ?? 0;
            return from < 0 || start > at ? null : (
              // From the parent's lane to where the child begins.
              <span
                key={lane.id}
                aria-hidden
                className={cn(
                  "pointer-events-none absolute z-10 -ml-1.5 w-1.5 border-l-[1.5px] border-(--lane)",
                  from < index
                    ? "rounded-bl-md border-b-[1.5px]"
                    : "rounded-tl-md border-t-[1.5px]",
                )}
                style={{
                  ...laneColor(index),
                  left: percent(start),
                  top: (Math.min(from, index) + 0.5) * LANE,
                  height: Math.abs(index - from) * LANE,
                }}
              >
                <span
                  className={cn(
                    "absolute -left-[4px] size-[7px] rounded-full bg-(--lane) ring-2 ring-background",
                    from < index ? "-top-[3px]" : "-bottom-[3px]",
                  )}
                />
              </span>
            );
          })}
          <ul>
            {lanes.map((lane, index) => (
              <li
                key={lane.id}
                aria-label={lane.name}
                className="relative"
                style={{ ...laneColor(index), height: LANE }}
              >
                {lane.segments.map((segment) => {
                  const end = Math.min(segment.end ?? total, at);
                  if (segment.start >= at) {
                    return null;
                  }
                  const key = `${lane.id}:${segment.start}`;
                  const right = segment.start / total > 0.6;
                  const length = formatDuration((segment.end ?? total) - segment.start);
                  const label = segment.label ?? KINDS[segment.kind].label;
                  return (
                    <span
                      key={key}
                      role="img"
                      tabIndex={0}
                      aria-label={`${label}, ${KINDS[segment.kind].label.toLowerCase()}, ${length}`}
                      onPointerEnter={() => setActive(key)}
                      onPointerLeave={() => setActive(undefined)}
                      onFocus={() => setActive(key)}
                      onBlur={() => setActive(undefined)}
                      className={cn(
                        "absolute inset-y-2.5 min-w-[3px] rounded-[3px] pr-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active === key && "z-20",
                      )}
                      style={{
                        left: percent(segment.start),
                        width: percent(end - segment.start),
                      }}
                    >
                      <span
                        className={cn("block h-full rounded-[3px]", KINDS[segment.kind].look)}
                      />
                      {active === key ? (
                        <span
                          className={cn(
                            "pointer-events-none absolute bottom-full mb-1.5 flex gap-2 rounded-md bg-popover px-1.5 py-0.5 whitespace-nowrap text-popover-foreground shadow-sm ring-1 ring-foreground/10",
                            right ? "right-0" : "left-0",
                          )}
                        >
                          {label}
                          <span className="text-muted-foreground tabular-nums">{length}</span>
                        </span>
                      ) : null}
                    </span>
                  );
                })}
              </li>
            ))}
          </ul>
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute top-0 -bottom-1 z-10 -ml-px w-px bg-foreground/70",
              ended && now === undefined && "opacity-0",
            )}
            style={{ left: percent(at) }}
          />
        </div>

        <span />
        <div className="relative h-6 text-muted-foreground tabular-nums has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/70">
          {ticks.map((tick, index) => (
            <span
              key={tick}
              aria-hidden
              className={cn(
                "absolute top-1.5",
                index > 0 && (tick / total > 0.95 ? "-translate-x-full" : "-translate-x-1/2"),
              )}
              style={{ left: percent(tick) }}
            >
              {tick === 0 ? "0" : formatDuration(tick).replace(".0", "")}
            </span>
          ))}
          {/* The axis is the scrubber: drag it, or use the arrow keys. */}
          <input
            type="range"
            aria-label="Playhead"
            aria-valuetext={formatDuration(at)}
            min={0}
            max={total}
            step={total / 200}
            value={at}
            onChange={(event) => {
              setPlaying(false);
              const next = Number(event.target.value);
              setHead(next >= total ? undefined : next);
            }}
            className="absolute inset-0 m-0 size-full cursor-ew-resize touch-none opacity-0"
          />
        </div>
      </div>

      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        {Object.entries(KINDS).map(([kind, { label, look }]) => (
          <li key={kind} className="flex items-center gap-1.5 [--lane:var(--muted-foreground)]">
            <span aria-hidden className={cn("h-2.5 w-4 rounded-[3px]", look)} />
            {label}
          </li>
        ))}
      </ul>
    </div>
  );
}
