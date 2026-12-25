"use client";

// Who calls whom: services, the models and the tools they use, in columns from the first caller
// on. A line is as thick as it is busy. Everything is placed by arithmetic on one size of node.
import { ServerIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { ComponentProps } from "react";

import { SpanIcon } from "@/components/nestcn/span-icon";
import { formatTokens } from "@/lib/agent-format";
import { formatNs } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

export interface ServiceNode {
  readonly id: string;
  readonly kind: "service" | "model" | "tool";
  readonly label: string;
  readonly calls: number;
  readonly errors: number;
  /** Nanoseconds. */
  readonly p95: number;
}

export interface ServiceEdge {
  /** The ids of nodes. */
  readonly from: string;
  readonly to: string;
  readonly calls: number;
  readonly errors: number;
  readonly p95: number;
}

const NODE = { width: 188, height: 52, column: 252 };
/** The room between two in a column, and what a line that only passes through takes. */
const GAP = 12;
const LANE = 14;
const PAD = 16;

interface Place {
  readonly x: number;
  readonly y: number;
  readonly column: number;
}

interface Slot {
  readonly id: string;
  readonly height: number;
}

const heightOf = (column: ReadonlyArray<Slot>) =>
  column.reduce((sum, { height }) => sum + height + GAP, -GAP);

const laneOf = ({ from, to }: ServiceEdge, column: number) => `${from}\n${to}\n${column}`;

/** How far each is from a first caller, by the longest way. A circle is gone round once. */
const columnsOf = (nodes: ReadonlyArray<ServiceNode>, calls: ReadonlyArray<ServiceEdge>) => {
  const columns = new Map<string, number>();
  const visit = (id: string, column: number, path: ReadonlySet<string>) => {
    if (path.has(id) || (columns.get(id) ?? -1) >= column) {
      return;
    }
    columns.set(id, column);
    const next = new Set([...path, id]);
    for (const edge of calls) {
      if (edge.from === id) {
        visit(edge.to, column + 1, next);
      }
    }
  };
  const called = new Set(calls.map(({ to }) => to));
  const first = nodes.filter(({ id }) => !called.has(id));
  // Those that only call each other have no first one: any will do.
  for (const { id } of [...first, ...nodes]) {
    if (!columns.has(id)) {
      visit(id, 0, new Set());
    }
  }
  return columns;
};

/**
 * Each node a column after the last of those that call it, and in it beside them. A line that
 * passes a column on its way has a place there too, so that it runs between nodes and not under.
 */
const place = (nodes: ReadonlyArray<ServiceNode>, edges: ReadonlyArray<ServiceEdge>) => {
  const known = new Set(nodes.map(({ id }) => id));
  const calls = edges.filter(({ from, to }) => from !== to && known.has(from) && known.has(to));
  const columns = columnsOf(nodes, calls);
  const columnOf = (id: string) => columns.get(id) ?? 0;
  const last = Math.max(0, ...columns.values());
  const places = new Map<string, Place>();
  /** What stands before a slot, in the column to its left or further. */
  const before = new Map<string, ReadonlyArray<string>>();
  const slots = Array.from({ length: last + 1 }, (_, column) => [
    ...nodes
      .filter(({ id }) => columnOf(id) === column)
      .toSorted((left, right) => left.kind.localeCompare(right.kind) || right.calls - left.calls)
      .map(({ id }): Slot => ({ id, height: NODE.height })),
    ...calls.flatMap((edge): ReadonlyArray<Slot> =>
      columnOf(edge.from) < column && column < columnOf(edge.to)
        ? [{ id: laneOf(edge, column), height: LANE }]
        : [],
    ),
  ]);
  for (const edge of calls) {
    const [from, to] = [columnOf(edge.from), columnOf(edge.to)];
    for (let column = from + 1; column <= to; column++) {
      const id = column === to ? edge.to : laneOf(edge, column);
      const prior = column === from + 1 ? edge.from : laneOf(edge, column - 1);
      before.set(id, [...(before.get(id) ?? []), prior]);
    }
  }
  const height = Math.max(NODE.height, ...slots.map(heightOf));
  for (const [column, inside] of slots.entries()) {
    const middle = ({ id }: Slot) => {
      const ys = (before.get(id) ?? []).map((prior) => places.get(prior)?.y ?? 0);
      return ys.length === 0 ? 0 : ys.reduce((sum, y) => sum + y, 0) / ys.length;
    };
    let top = PAD + (height - heightOf(inside)) / 2;
    for (const slot of inside.toSorted((left, right) => middle(left) - middle(right))) {
      places.set(slot.id, {
        column,
        x: PAD + column * NODE.column,
        y: top + slot.height / 2,
      });
      top += slot.height + GAP;
    }
  }
  return {
    places,
    calls,
    width: PAD * 2 + last * NODE.column + NODE.width,
    height: PAD * 2 + height,
  };
};

const pathOf = (edge: ServiceEdge, places: ReadonlyMap<string, Place>) => {
  const from = places.get(edge.from);
  const to = places.get(edge.to);
  if (from === undefined || to === undefined) {
    return "";
  }
  if (to.column <= from.column) {
    // Back to one before it: out of the side it is called from and into the one it calls from.
    const [sx, tx] = [from.x, to.x + NODE.width];
    if (to.column < from.column) {
      const half = (sx - tx) / 2;
      return `M${sx} ${from.y}C${sx - half} ${from.y} ${tx + half} ${to.y} ${tx} ${to.y}`;
    }
    // Beside each other: round the right of both.
    const out = tx + NODE.column - NODE.width;
    return `M${tx} ${from.y}C${out} ${from.y} ${out} ${to.y} ${tx} ${to.y}`;
  }
  const bend = (NODE.column - NODE.width) / 2;
  let y = from.y;
  let path = `M${from.x + NODE.width} ${y}`;
  for (let column = from.column + 1; column <= to.column; column++) {
    const next = column === to.column ? to : places.get(laneOf(edge, column));
    if (next !== undefined) {
      const x = next.x;
      path += `C${x - bend} ${y} ${x - bend} ${next.y} ${x} ${next.y}`;
      // Past the nodes of a column it only crosses.
      path += column === to.column ? "" : `H${x + NODE.width}`;
      y = next.y;
    }
  }
  return path;
};

const failing = ({ calls, errors }: { readonly calls: number; readonly errors: number }) =>
  calls > 0 && errors / calls >= 0.01;

const share = ({ calls, errors }: { readonly calls: number; readonly errors: number }) => {
  const percent = calls === 0 ? 0 : (errors / calls) * 100;
  return `${percent < 10 ? Number(percent.toFixed(1)) : Math.round(percent)}%`;
};

export function ServiceMap({
  nodes,
  edges,
  selectedId,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  nodes: ReadonlyArray<ServiceNode>;
  edges: ReadonlyArray<ServiceEdge>;
  selectedId?: string | undefined;
  onSelect?: ((node: ServiceNode) => void) | undefined;
}) {
  const [hovered, setHovered] = useState<string>();
  const map = useMemo(() => place(nodes, edges), [nodes, edges]);
  const most = Math.max(1, ...map.calls.map(({ calls }) => calls));
  // What is pointed at, or chosen, and what it calls or is called by. The rest steps back.
  const focus = hovered ?? selectedId;
  const lit = new Set(
    focus === undefined
      ? []
      : [
          focus,
          ...map.calls.flatMap(({ from, to }) =>
            from === focus || to === focus ? [from, to] : [],
          ),
        ],
  );
  if (nodes.length === 0) {
    return (
      <div
        data-slot="service-map"
        className={cn("py-6 text-center text-[13px] text-muted-foreground", className)}
        {...props}
      >
        No calls in this time.
      </div>
    );
  }
  return (
    <div
      data-slot="service-map"
      className={cn("min-w-0 overflow-auto rounded-xl border border-border", className)}
      {...props}
    >
      <div className="relative mx-auto" style={{ width: map.width, height: map.height }}>
        <svg
          aria-hidden
          fill="none"
          width={map.width}
          height={map.height}
          className="absolute inset-0"
        >
          {map.calls.map((edge) => {
            const own = edge.from === focus || edge.to === focus;
            return (
              <path
                key={`${edge.from}:${edge.to}`}
                d={pathOf(edge, map.places)}
                stroke="currentColor"
                strokeWidth={1 + 5 * Math.sqrt(edge.calls / most)}
                className={cn(
                  "transition-opacity motion-reduce:transition-none",
                  failing(edge) ? "text-destructive/60" : "text-foreground/25",
                  focus !== undefined && !own && "opacity-30",
                )}
              />
            );
          })}
        </svg>
        {nodes.map((node) => {
          const at = map.places.get(node.id);
          return at === undefined ? null : (
            <button
              key={node.id}
              type="button"
              aria-pressed={node.id === selectedId}
              onClick={() => onSelect?.(node)}
              onPointerEnter={() => setHovered(node.id)}
              onPointerLeave={() => setHovered(undefined)}
              onFocus={() => setHovered(node.id)}
              onBlur={() => setHovered(undefined)}
              className={cn(
                "absolute flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 text-left text-[13px] text-card-foreground transition-opacity outline-none focus-visible:ring-2 focus-visible:ring-ring/70 motion-reduce:transition-none",
                node.id === selectedId && "border-ring",
                focus !== undefined && !lit.has(node.id) && "opacity-35",
              )}
              style={{
                left: at.x,
                top: at.y - NODE.height / 2,
                width: NODE.width,
                height: NODE.height,
              }}
            >
              {node.kind === "service" ? (
                <ServerIcon
                  role="img"
                  aria-label="Service"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              ) : (
                <SpanIcon kind={node.kind} />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium" title={node.label}>
                  {node.label}
                </span>
                <span className="flex gap-2 truncate text-xs text-muted-foreground tabular-nums">
                  <span>{node.calls === 1 ? "1 call" : `${formatTokens(node.calls)} calls`}</span>
                  {failing(node) ? (
                    <span className="text-destructive">{share(node)} failed</span>
                  ) : (
                    <span>p95 {formatNs(node.p95)}</span>
                  )}
                </span>
              </span>
            </button>
          );
        })}
        {map.calls.map((edge) => {
          const from = map.places.get(edge.from);
          const to = map.places.get(edge.to);
          const own = edge.from === focus || edge.to === focus;
          return !own ||
            from === undefined ||
            to === undefined ||
            to.column <= from.column ? null : (
            // Beside the end that is not the one pointed at, where the lines are apart.
            <span
              key={`${edge.from}:${edge.to}`}
              className={cn(
                "pointer-events-none absolute z-10 -translate-y-1/2 rounded bg-popover px-1 py-0.5 text-xs whitespace-nowrap text-popover-foreground tabular-nums shadow-sm ring-1 ring-foreground/10",
                edge.from === focus ? "-translate-x-full" : "",
              )}
              style={
                edge.from === focus
                  ? { left: to.x - 6, top: to.y }
                  : { left: from.x + NODE.width + 6, top: from.y }
              }
            >
              {formatTokens(edge.calls)}
            </span>
          );
        })}
      </div>
    </div>
  );
}
