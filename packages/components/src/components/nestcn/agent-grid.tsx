"use client";

// Several agents at once, each a small window on what it does: for the times one thread runs a
// dozen others.
import type { ComponentProps } from "react";

import { AgentIcon, statusLabel } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { Elapsed } from "@/components/nestcn/working";
import { formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface GridAgent {
  readonly id: string;
  readonly title: string;
  readonly agent?: string | undefined;
  readonly status: AgentStatus;
  /** The last things it did, oldest first. The window shows the end of them. */
  readonly log?: ReadonlyArray<string> | undefined;
  readonly startedAt?: string | number | Date | undefined;
  readonly endedAt?: string | number | Date | undefined;
  readonly tokens?: number | undefined;
}

export function AgentCard({
  agent,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children" | "onSelect"> & {
  agent: GridAgent;
  onSelect?: ((agent: GridAgent) => void) | undefined;
}) {
  const { title, status, log = [], startedAt, endedAt, tokens } = agent;
  const running = status === "running";
  return (
    <button
      type="button"
      data-slot="agent-card"
      onClick={() => onSelect?.(agent)}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3 text-left text-card-foreground outline-none [--icon-ground:var(--card)] hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      <span className="flex w-full min-w-0 items-center gap-2.5 text-[13px]">
        <AgentIcon of={agent.agent} status={status} />
        <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      </span>
      <span
        className={cn(
          "flex h-12 w-full min-w-0 flex-col justify-end overflow-hidden font-mono text-[11px] leading-4 text-muted-foreground",
          log.length > 3 && "[mask-image:linear-gradient(to_bottom,transparent,black_60%)]",
        )}
      >
        {log.slice(-4).map((line, index, shown) => (
          <span
            key={log.length - shown.length + index}
            className={cn(
              "block shrink-0 truncate",
              running && index === shown.length - 1 && "text-foreground",
            )}
          >
            {line}
          </span>
        ))}
      </span>
      <span className="flex w-full items-center gap-2 text-xs text-muted-foreground tabular-nums">
        <span
          className={cn(
            status === "failed" && "text-destructive",
            status === "waiting" && "text-warning-foreground",
          )}
        >
          {statusLabel(status)}
        </span>
        <span className="ml-auto">{tokens === undefined ? null : formatTokens(tokens)}</span>
        {startedAt === undefined || (!running && endedAt === undefined) ? null : (
          <Elapsed since={startedAt} until={endedAt} />
        )}
      </span>
    </button>
  );
}

export function AgentGrid({
  agents,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  agents: ReadonlyArray<GridAgent>;
  onSelect?: ((agent: GridAgent) => void) | undefined;
}) {
  return (
    <div
      data-slot="agent-grid"
      className={cn(
        "grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))] gap-2",
        className,
      )}
      {...props}
    >
      {agents.map((agent) => (
        <AgentCard key={agent.id} agent={agent} onSelect={onSelect} />
      ))}
    </div>
  );
}
