"use client";

// The environments an app can work in, the routes it reaches each by, and what they are linked to.
// Everything is placed by arithmetic on fixed sizes, so nothing is measured but the room there is.
import { LinkIcon, MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { EnvironmentIcon } from "@/components/nestcn/environment-icon";
import type { EnvironmentKind } from "@/components/nestcn/environment-icon";
import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export type RouteState = "in-use" | "standby" | "connecting" | "offline";

export type EnvironmentState = "connected" | "connecting" | "offline" | "failed";

export interface EnvironmentRoute {
  /** "LAN", "Tailscale", "Public". */
  readonly name: string;
  readonly state: RouteState;
}

export interface EnvironmentLink {
  /** The id of another environment, or of one in `linked`. */
  readonly to: string;
  /** What its agents may do there: "Full access". */
  readonly access?: string | undefined;
  /** It does not answer. */
  readonly offline?: boolean | undefined;
}

export interface Environment {
  readonly id: string;
  readonly name: string;
  readonly kind?: EnvironmentKind | undefined;
  readonly state: EnvironmentState;
  /** Said under its name, in place of its state. */
  readonly detail?: string | undefined;
  readonly routes?: ReadonlyArray<EnvironmentRoute> | undefined;
  readonly links?: ReadonlyArray<EnvironmentLink> | undefined;
}

/** An environment reached through another, not by the app itself. */
export interface LinkedEnvironment {
  readonly id: string;
  readonly name: string;
  readonly kind?: EnvironmentKind | undefined;
  readonly detail?: string | undefined;
  readonly offline?: boolean | undefined;
}

const STATE: Readonly<Record<EnvironmentState, { readonly label: string; readonly dot: string }>> =
  {
    connected: { label: "Connected", dot: "bg-success" },
    connecting: { label: "Connecting", dot: "bg-warning" },
    offline: { label: "Offline", dot: "bg-muted-foreground" },
    failed: { label: "Could not connect", dot: "bg-destructive" },
  };

const ROUTE: Readonly<
  Record<
    RouteState,
    {
      readonly label: string;
      readonly line: string;
      readonly width: number;
      readonly dash?: string;
      readonly pill: string;
    }
  >
> = {
  "in-use": {
    label: "In use",
    line: "text-success",
    width: 1.75,
    pill: "border-success/70 text-foreground",
  },
  standby: {
    label: "Standby",
    line: "text-muted-foreground/60",
    width: 1,
    pill: "border-border",
  },
  connecting: {
    label: "Connecting",
    line: "text-warning",
    width: 1,
    dash: "1 4",
    pill: "border-warning/60",
  },
  offline: {
    label: "Offline",
    line: "text-muted-foreground/60",
    width: 1,
    dash: "4 4",
    pill: "border-dashed border-border",
  },
};

const PAD = 28;
const HEAD = 36;
const APP = { x: PAD, width: 144, height: 46 };
const PILL = { x: PAD + 218, width: 92, height: 20, step: 26 };
const HOST = { x: PAD + 334, width: 172, height: 58, gap: 28 };
const FAR = { x: PAD + 604, width: 190, height: 48, step: 60 };

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const bend = (x2 - x1) / 2;
  return `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
};

/** `count` lines around `middle`, `step` apart. */
const spread = (middle: number, index: number, count: number, step: number) =>
  middle + (index - (count - 1) / 2) * step;

const place = (
  environments: ReadonlyArray<Environment>,
  linked: ReadonlyArray<LinkedEnvironment>,
) => {
  const hosts = new Map<string, number>();
  // There is room for one row under the titles, and the app stands beside it, with none there too.
  const first = PAD + HEAD + HOST.height / 2;
  let top = PAD + HEAD;
  for (const { id, routes = [], links = [] } of environments) {
    const far = links.filter(({ to }) => linked.some((other) => other.id === to)).length;
    const height = Math.max(HOST.height, routes.length * PILL.step, far * FAR.step);
    hosts.set(id, top + height / 2);
    top += height + HOST.gap;
  }
  // A linked one stands beside what links to it, as far down as the one above lets it.
  const far = new Map<string, number>();
  const wanted = linked
    .map((target) => {
      const from = environments.flatMap(({ id, links = [] }) => {
        const near = links.filter(({ to }) => linked.some((other) => other.id === to));
        const index = near.findIndex(({ to }) => to === target.id);
        return index === -1 ? [] : [spread(hosts.get(id) ?? 0, index, near.length, FAR.step)];
      });
      const middle =
        from.length === 0 ? Infinity : from.reduce((sum, y) => sum + y, 0) / from.length;
      return { id: target.id, middle };
    })
    .toSorted((left, right) => (left.middle === right.middle ? 0 : left.middle - right.middle));
  let next = PAD + HEAD + FAR.height / 2;
  for (const { id, middle } of wanted) {
    const y = Math.max(next, Number.isFinite(middle) ? middle : next);
    far.set(id, y);
    next = y + FAR.step;
  }
  const bottom = Math.max(
    first + HOST.height / 2,
    top - HOST.gap,
    next - FAR.step + FAR.height / 2,
  );
  const middles = [...hosts.values()];
  return {
    hosts,
    far,
    app: ((middles[0] ?? first) + (middles.at(-1) ?? first)) / 2,
    width: (linked.length === 0 ? HOST.x + HOST.width : FAR.x + FAR.width) + PAD,
    height: bottom + PAD,
  };
};

const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-ring/70";
const node =
  "absolute flex items-center gap-3 border bg-card text-left text-[13px] text-card-foreground transition-opacity motion-reduce:transition-none";

const Name = ({ name, detail }: { readonly name: string; readonly detail: ReactNode }) => (
  <span className="flex min-w-0 flex-1 flex-col">
    <span className="truncate font-medium">{name}</span>
    <span className="truncate text-xs text-muted-foreground">{detail}</span>
  </span>
);

/** The map. It fits the room it has, down to a size that can be read, and then scrolls. */
export function EnvironmentMap({
  app = { name: "This browser", kind: "browser" },
  environments,
  linked = [],
  selectedId,
  onSelect,
  onLink,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  /** What the map is seen from. */
  app?: { readonly name: string; readonly kind?: EnvironmentKind | undefined } | undefined;
  environments: ReadonlyArray<Environment>;
  /** Those the environments are linked to, which the app does not reach itself. */
  linked?: ReadonlyArray<LinkedEnvironment> | undefined;
  selectedId?: string | undefined;
  /** An environment, or a linked one, was chosen. */
  onSelect?: ((id: string) => void) | undefined;
  /** Adds a handle to each environment, to link it to another. */
  onLink?: ((environment: Environment) => void) | undefined;
}) {
  const [hovered, setHovered] = useState<string>();
  const [zoom, setZoom] = useState<number>();
  const [room, setRoom] = useState<number>();
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = viewport.current;
    if (element === null) {
      return undefined;
    }
    const observer = new ResizeObserver(() => setRoom(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const map = place(environments, linked);
  const fit = room === undefined ? 1 : Math.min(1, Math.max(0.7, room / map.width));
  const scale = zoom ?? fit;
  const step = (by: number) => setZoom(Math.min(1.6, Math.max(0.5, scale + by)));

  // What is pointed at, or chosen, and what it is linked to. The rest steps back.
  const focus = hovered ?? selectedId;
  const lit = new Set(focus === undefined ? [] : [focus]);
  for (const { id, links = [] } of environments) {
    for (const { to } of links) {
      if (id === focus || to === focus) {
        lit.add(id).add(to);
      }
    }
  }
  const dim = (...ids: ReadonlyArray<string>) =>
    focus !== undefined && !ids.every((id) => lit.has(id)) && "opacity-35";
  const point = (id: string) => ({
    onPointerEnter: () => setHovered(id),
    onPointerLeave: () => setHovered(undefined),
    onFocus: () => setHovered(id),
    onBlur: () => setHovered(undefined),
  });

  const states = (["in-use", "standby", "connecting", "offline"] as const).filter((state) =>
    environments.some(({ routes = [] }) => routes.some((route) => route.state === state)),
  );
  const hasLinks = environments.some(({ links = [] }) => links.length > 0);

  return (
    <div
      data-slot="environment-map"
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-xl border border-border",
        className,
      )}
      {...props}
    >
      <div
        ref={viewport}
        className="min-h-0 min-w-0 flex-1 overflow-auto bg-[radial-gradient(var(--border)_1px,transparent_1px)] bg-size-[22px_22px]"
      >
        <div
          className="relative mx-auto"
          style={{ width: map.width * scale, height: map.height * scale }}
        >
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{ width: map.width, height: map.height, transform: `scale(${scale})` }}
          >
            {[
              { x: APP.x, title: "This app" },
              { x: HOST.x, title: "Environments" },
              ...(linked.length === 0 ? [] : [{ x: FAR.x, title: "Linked environments" }]),
            ].map(({ x, title }) => (
              <span
                key={title}
                className="absolute text-xs text-muted-foreground"
                style={{ left: x, top: PAD - 8 }}
              >
                {title}
              </span>
            ))}

            <svg
              aria-hidden
              fill="none"
              width={map.width}
              height={map.height}
              className="absolute inset-0"
            >
              {environments.map(({ id, routes = [], state }) => {
                const y = map.hosts.get(id) ?? 0;
                const start = APP.x + APP.width;
                // Without a route it is still reached somehow: one line, as it stands.
                if (routes.length === 0) {
                  const style =
                    ROUTE[
                      state === "connected"
                        ? "in-use"
                        : state === "connecting"
                          ? "connecting"
                          : "offline"
                    ];
                  return (
                    <path
                      key={id}
                      d={curve(start, map.app, HOST.x, y)}
                      stroke="currentColor"
                      strokeWidth={style.width}
                      strokeDasharray={style.dash}
                      className={cn("transition-opacity", style.line, dim(id))}
                    />
                  );
                }
                return routes.map((route, index) => {
                  const style = ROUTE[route.state];
                  const middle = spread(y, index, routes.length, PILL.step);
                  return (
                    <path
                      key={`${id}:${route.name}`}
                      d={
                        curve(start, map.app, PILL.x, middle) +
                        curve(PILL.x + PILL.width, middle, HOST.x, y)
                      }
                      stroke="currentColor"
                      strokeWidth={style.width}
                      strokeDasharray={style.dash}
                      className={cn("transition-opacity", style.line, dim(id))}
                    />
                  );
                });
              })}
              {environments.flatMap(({ id, links = [] }) =>
                links.map((link) => {
                  const from = map.hosts.get(id) ?? 0;
                  const start = HOST.x + HOST.width;
                  const far = map.far.get(link.to);
                  const near = map.hosts.get(link.to);
                  const to = far ?? near;
                  if (to === undefined) {
                    return null;
                  }
                  // Another environment is in the same column: the line goes out and comes back.
                  const [end, turn] = far === undefined ? [start, -1] : [FAR.x, 1];
                  const d =
                    far === undefined
                      ? `M${start} ${from + 10}C${start + 64} ${from + 10} ${start + 64} ${to - 10} ${end + 8} ${to - 10}`
                      : curve(start, from, end - 8, to);
                  const y = far === undefined ? to - 10 : to;
                  return (
                    <g
                      key={`${id}:${link.to}`}
                      className={cn("text-foreground/60 transition-opacity", dim(id, link.to))}
                    >
                      <path
                        d={d}
                        stroke="currentColor"
                        strokeWidth={2.5}
                        strokeDasharray={link.offline === true ? "6 4" : undefined}
                      />
                      <path
                        d={`M${end - turn * 9} ${y - 5}L${end} ${y}L${end - turn * 9} ${y + 5}Z`}
                        fill="currentColor"
                      />
                    </g>
                  );
                }),
              )}
            </svg>

            <div
              className={cn(node, "gap-2.5 rounded-full border-border px-4")}
              style={{
                left: APP.x,
                top: map.app - APP.height / 2,
                width: APP.width,
                height: APP.height,
              }}
            >
              <EnvironmentIcon kind={app.kind ?? "browser"} className="size-4 shrink-0" />
              <span className="truncate font-medium">{app.name}</span>
            </div>

            {environments.map((environment) => {
              const { id, name, kind, state, detail, routes = [], links = [] } = environment;
              const y = map.hosts.get(id) ?? 0;
              return (
                <div key={id} className="contents">
                  {routes.map((route, index) => (
                    <span
                      key={route.name}
                      title={`${route.name}: ${ROUTE[route.state].label.toLowerCase()}`}
                      className={cn(
                        "absolute truncate rounded-full border bg-background px-2 text-center text-xs leading-4.5 text-muted-foreground transition-opacity",
                        ROUTE[route.state].pill,
                        dim(id),
                      )}
                      style={{
                        left: PILL.x,
                        top: spread(y, index, routes.length, PILL.step) - PILL.height / 2,
                        width: PILL.width,
                        height: PILL.height,
                      }}
                    >
                      {route.name}
                    </span>
                  ))}
                  <button
                    type="button"
                    aria-pressed={id === selectedId}
                    onClick={() => onSelect?.(id)}
                    className={cn(
                      node,
                      "rounded-xl border-border px-4",
                      id === selectedId && "border-ring",
                      focusRing,
                      dim(id),
                    )}
                    style={{
                      left: HOST.x,
                      top: y - HOST.height / 2,
                      width: HOST.width,
                      height: HOST.height,
                    }}
                    {...point(id)}
                  >
                    <span className="relative shrink-0">
                      <EnvironmentIcon kind={kind} className="size-4 text-muted-foreground" />
                      <span
                        aria-hidden
                        className={cn(
                          "absolute -right-1.5 -bottom-1.5 size-2 rounded-full ring-2 ring-card",
                          STATE[state].dot,
                        )}
                      />
                    </span>
                    <Name
                      name={name}
                      detail={
                        detail ??
                        (state === "connected" && links.length > 0
                          ? `${plural(links.length, "link")} out`
                          : STATE[state].label)
                      }
                    />
                  </button>
                  {onLink === undefined || state !== "connected" ? null : (
                    <button
                      type="button"
                      aria-label={`Link ${name} to another environment`}
                      title="Link to another environment"
                      onClick={() => onLink(environment)}
                      className={cn(
                        "absolute grid size-5 place-items-center rounded-full border border-border bg-secondary text-secondary-foreground hover:brightness-110",
                        focusRing,
                        dim(id),
                      )}
                      style={{ left: HOST.x + HOST.width - 10, top: y - 10 }}
                      {...point(id)}
                    >
                      <PlusIcon aria-hidden className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}

            {linked.map(({ id, name, kind, detail, offline = false }) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === selectedId}
                onClick={() => onSelect?.(id)}
                className={cn(
                  node,
                  "rounded-xl border-border px-3.5",
                  offline && "border-dashed",
                  id === selectedId && "border-ring",
                  focusRing,
                  dim(id),
                )}
                style={{
                  left: FAR.x,
                  top: (map.far.get(id) ?? 0) - FAR.height / 2,
                  width: FAR.width,
                  height: FAR.height,
                }}
                {...point(id)}
              >
                <EnvironmentIcon kind={kind} className="size-4 shrink-0 text-muted-foreground" />
                <Name name={name} detail={detail ?? (offline ? "Not answering" : "Linked")} />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
        {states.map((state) => (
          <span key={state} className="flex items-center gap-1.5">
            <svg aria-hidden viewBox="0 0 18 4" className={cn("h-1 w-4.5", ROUTE[state].line)}>
              <path
                d="M0 2H18"
                stroke="currentColor"
                strokeWidth={ROUTE[state].width}
                strokeDasharray={ROUTE[state].dash}
              />
            </svg>
            {ROUTE[state].label}
          </span>
        ))}
        {hasLinks ? (
          <span className="flex items-center gap-1.5">
            <svg aria-hidden viewBox="0 0 18 8" className="h-2 w-4.5 text-foreground/60">
              <path d="M0 4H11" stroke="currentColor" strokeWidth="2.5" />
              <path d="M10 0L18 4L10 8Z" fill="currentColor" />
            </svg>
            Link
          </span>
        ) : null}
        <span className="ml-auto flex items-center">
          {[
            { label: "Zoom out", icon: MinusIcon, run: () => step(-0.15) },
            { label: "Zoom in", icon: PlusIcon, run: () => step(0.15) },
            { label: "Fit", icon: MaximizeIcon, run: () => setZoom(undefined) },
          ].map(({ label, icon: Icon, run }) => (
            <button
              key={label}
              type="button"
              aria-label={label}
              title={label}
              onClick={run}
              className={cn(
                "grid size-7 place-items-center rounded-md hover:bg-accent hover:text-foreground",
                focusRing,
              )}
            >
              <Icon aria-hidden className="size-3.5" />
            </button>
          ))}
        </span>
      </div>
    </div>
  );
}

/** The same environments as a list: each with the route it is reached by and what it links to. */
export function EnvironmentList({
  environments,
  linked = [],
  selectedId,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"ul">, "children" | "onSelect"> & {
  environments: ReadonlyArray<Environment>;
  linked?: ReadonlyArray<LinkedEnvironment> | undefined;
  selectedId?: string | undefined;
  onSelect?: ((id: string) => void) | undefined;
}) {
  const nameOf = (id: string) =>
    [...environments, ...linked].find((other) => other.id === id)?.name ?? id;
  return (
    <ul
      data-slot="environment-list"
      className={cn(
        "flex min-w-0 flex-col divide-y divide-border rounded-xl border border-border text-[13px]",
        className,
      )}
      {...props}
    >
      {environments.map(({ id, name, kind, state, detail, routes = [], links = [] }) => {
        const route = routes.find((each) => each.state === "in-use");
        return (
          <li key={id} className="min-w-0">
            <button
              type="button"
              aria-pressed={id === selectedId}
              onClick={() => onSelect?.(id)}
              className={cn(
                "flex w-full min-w-0 items-center gap-3 rounded-xl px-3.5 py-2.5 text-left hover:bg-accent/60",
                id === selectedId && "bg-accent",
                focusRing,
              )}
            >
              <EnvironmentIcon kind={kind} className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-medium">{name}</span>
                {links.length === 0 ? null : (
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <LinkIcon aria-label="Linked to" className="size-3 shrink-0" />
                    <span className="truncate">
                      {links
                        .map(({ to, access }) =>
                          access === undefined ? nameOf(to) : `${nameOf(to)} (${access})`,
                        )
                        .join(", ")}
                    </span>
                  </span>
                )}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{route?.name}</span>
              <span className="flex shrink-0 items-center gap-1.5 text-xs">
                <span aria-hidden className={cn("size-2 rounded-full", STATE[state].dot)} />
                {detail ?? STATE[state].label}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
