"use client";

// Who started whom: the agent at the top, its children in columns, and theirs stacked under them.
// Where there is no room for columns the whole tree is one indented list.
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon, ModelName, StatusDot, statusLabel } from "@/components/nest/provider-icon";
import type { AgentStatus } from "@/components/nest/provider-icon";
import { formatCost, formatDuration, plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface AgentNode {
  readonly id: string;
  readonly name: string;
  /** Its harness or model as Nest writes it: whose icon it gets. */
  readonly of?: string | undefined;
  /** The model's name, as a person reads it. */
  readonly model?: string | undefined;
  readonly status: AgentStatus;
  /** What it was asked to do. */
  readonly task?: ReactNode;
  readonly cost?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly children?: ReadonlyArray<AgentNode> | undefined;
}

const flatten = (agent: AgentNode): ReadonlyArray<AgentNode> => [
  agent,
  ...(agent.children ?? []).flatMap(flatten),
];

interface Shared {
  readonly closed: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
  readonly onSelect: ((agent: AgentNode) => void) | undefined;
}

function Card({ agent, closed, toggle, onSelect }: Shared & { readonly agent: AgentNode }) {
  const children = agent.children?.length ?? 0;
  const open = !closed.has(agent.id);
  return (
    <div
      className={cn(
        "@container/card relative min-w-0 rounded-xl border bg-card p-3 text-left [--icon-ground:var(--card)]",
        onSelect !== undefined &&
          "transition-colors has-[[data-open]:hover]:border-foreground/25 has-[[data-open]:focus-visible]:ring-2 has-[[data-open]:focus-visible]:ring-ring/70",
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-[13px]">
        <AgentIcon of={agent.of} />
        {onSelect === undefined ? (
          <span className="truncate font-medium">{agent.name}</span>
        ) : (
          <button
            type="button"
            data-open=""
            onClick={() => onSelect(agent)}
            // The whole card is the target.
            className="truncate font-medium outline-none after:absolute after:inset-0 after:rounded-xl"
          >
            {agent.name}
          </button>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status={agent.status} className="size-1.5" />
          <span className="hidden @[14rem]/card:inline">{statusLabel(agent.status)}</span>
        </span>
      </div>
      {agent.task === undefined ? null : (
        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {agent.task}
        </p>
      )}
      <div className="mt-2 flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
        {agent.model === undefined ? null : (
          <span className="truncate">
            <ModelName>{agent.model}</ModelName>
          </span>
        )}
        {agent.durationMs === undefined ? null : (
          <span className="shrink-0">{formatDuration(agent.durationMs)}</span>
        )}
        {agent.cost === undefined ? null : (
          <span className="shrink-0">{formatCost(agent.cost)}</span>
        )}
        {children === 0 ? null : (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${plural(children, "agent")} started by ${agent.name}`}
            onClick={() => toggle(agent.id)}
            className="relative z-10 -my-0.5 -mr-1 ml-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            {children}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 transition-transform motion-reduce:transition-none",
                open || "-rotate-90",
              )}
            />
          </button>
        )}
      </div>
    </div>
  );
}

/** The line from the rail to one card of a stack. The last one ends the rail. */
const Elbow = ({ last, className }: { readonly last: boolean; readonly className?: string }) => (
  <span aria-hidden className={className}>
    <span className="absolute top-0 left-3 h-7 w-3 rounded-bl-lg border-b border-l border-foreground/20" />
    {last ? null : <span className="absolute top-0 bottom-0 left-3 w-px bg-foreground/20" />}
  </span>
);

function Stack({ agents, ...shared }: Shared & { readonly agents: ReadonlyArray<AgentNode> }) {
  return (
    <ul className="min-w-0">
      {agents.map((agent, index) => (
        <li key={agent.id} className="relative min-w-0 pt-2 pl-6">
          <Elbow last={index === agents.length - 1} />
          <Branch agent={agent} {...shared} />
        </li>
      ))}
    </ul>
  );
}

/** A card and what stands under it. */
function Branch({ agent, ...shared }: Shared & { readonly agent: AgentNode }) {
  return (
    <>
      <Card agent={agent} {...shared} />
      {agent.children === undefined || shared.closed.has(agent.id) ? null : (
        <Stack agents={agent.children} {...shared} />
      )}
    </>
  );
}

/** The line from the root to one column: a curve at either end, a branch between. */
const Fork = ({ index, count }: { readonly index: number; readonly count: number }) => {
  const first = index === 0;
  const last = index === count - 1;
  const line = "absolute border-foreground/20";
  return (
    <span aria-hidden className="absolute inset-x-0 top-0 hidden h-5 @xl:block">
      {count === 1 || !(first || last) ? (
        <span className={cn(line, "inset-y-0 left-1/2 border-l")} />
      ) : null}
      {count === 1 ? null : first ? (
        <span className={cn(line, "inset-y-0 right-0 left-1/2 rounded-tl-lg border-t border-l")} />
      ) : last ? (
        <span className={cn(line, "inset-y-0 right-1/2 left-0 rounded-tr-lg border-t border-r")} />
      ) : (
        <span className={cn(line, "inset-x-0 top-0 border-t")} />
      )}
    </span>
  );
};

export function AgentTree({
  agent: root,
  onSelect,
  defaultClosed = [],
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  /** The one that started the rest. */
  agent: AgentNode;
  /** Opens one, such as in a panel beside the tree. */
  onSelect?: ((agent: AgentNode) => void) | undefined;
  /** The ids of those whose children start out folded. */
  defaultClosed?: ReadonlyArray<string> | undefined;
}) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set(defaultClosed));
  const all = flatten(root);
  const running = all.filter(({ status }) => status === "running").length;
  const cost = all.reduce((total, agent) => total + (agent.cost ?? 0), 0);
  const children = closed.has(root.id) ? [] : (root.children ?? []);
  const shared: Shared = {
    closed,
    onSelect,
    toggle: (id) =>
      setClosed((was) => {
        const next = new Set(was);
        if (!next.delete(id)) {
          next.add(id);
        }
        return next;
      }),
  };
  return (
    <div data-slot="agent-tree" className={cn("@container min-w-0", className)} {...props}>
      <div className="mb-4 flex items-baseline gap-3 text-[13px] tabular-nums">
        <span className="font-medium">{plural(all.length, "agent")}</span>
        {running === 0 ? null : <span className="text-live-foreground">{running} running</span>}
        {cost === 0 ? null : (
          <span className="ml-auto text-muted-foreground">{formatCost(cost)}</span>
        )}
      </div>
      <div className="@xl:mx-auto @xl:max-w-72">
        <Card agent={root} {...shared} />
      </div>
      {children.length === 0 ? null : (
        <>
          <span
            aria-hidden
            className="relative mx-auto hidden h-5 w-px bg-foreground/20 before:absolute before:-top-1 before:-left-[3px] before:size-[7px] before:rounded-full before:bg-muted-foreground @xl:block"
          />
          <ul className="flex flex-col @xl:-mx-1.5 @xl:flex-row">
            {children.map((agent, index) => (
              <li key={agent.id} className="relative min-w-0 flex-1 pt-2 pl-6 @xl:px-1.5 @xl:pt-5">
                <Elbow last={index === children.length - 1} className="@xl:hidden" />
                <Fork index={index} count={children.length} />
                <Branch agent={agent} {...shared} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
