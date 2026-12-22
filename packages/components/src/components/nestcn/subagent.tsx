"use client";

// The agents an agent started: each on a line that says what it was for and where it got to.
import { GitForkIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon, StatusDot, statusLabel } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { Elapsed, Shimmer } from "@/components/nestcn/working";
import { formatDuration, plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface Subagent {
  readonly id: string;
  /** What it was asked to do, in a few words. */
  readonly title: string;
  /** Its harness or model: whose icon it gets. Without one, its status is all there is to show. */
  readonly model?: string | undefined;
  readonly status: AgentStatus;
  /** The last thing it did or said. */
  readonly latest?: string | undefined;
  readonly startedAt?: string | number | undefined;
  readonly durationMs?: number | undefined;
  /** The agents it started itself. */
  readonly children?: ReadonlyArray<Subagent> | undefined;
}

const Time = ({ agent }: { readonly agent: Subagent }) =>
  agent.durationMs !== undefined ? (
    formatDuration(agent.durationMs)
  ) : agent.status === "running" && agent.startedAt !== undefined ? (
    <Elapsed since={agent.startedAt} />
  ) : null;

export function SubagentRow({
  agent,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children" | "onSelect"> & {
  agent: Subagent;
  /** Opens it, such as in a panel beside the thread. */
  onSelect?: ((agent: Subagent) => void) | undefined;
}) {
  const failed = agent.status === "failed";
  const started = agent.children?.length ?? 0;
  return (
    <button
      type="button"
      data-slot="subagent-row"
      disabled={onSelect === undefined}
      onClick={() => onSelect?.(agent)}
      className={cn(
        "flex min-h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] outline-none transition-colors enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70",
        className,
      )}
      {...props}
    >
      {agent.model === undefined ? (
        <span className="grid size-4 shrink-0 place-items-center">
          <StatusDot status={agent.status} />
        </span>
      ) : (
        <AgentIcon of={agent.model} status={agent.status} />
      )}
      <span className="max-w-3/5 shrink-0 truncate">{agent.title}</span>
      {started === 0 ? null : (
        <span
          title={`Started ${plural(started, "agent")}`}
          className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums"
        >
          <GitForkIcon aria-hidden className="size-3" />
          {started}
        </span>
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-muted-foreground",
          failed && "text-destructive",
        )}
      >
        {agent.latest === undefined ? null : agent.status === "running" ? (
          <Shimmer>{agent.latest}</Shimmer>
        ) : (
          agent.latest
        )}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {agent.status === "waiting" ? (
          <span className="text-warning-foreground">{statusLabel(agent.status)}</span>
        ) : (
          <Time agent={agent} />
        )}
      </span>
    </button>
  );
}

/** Rows with the agents each one started under it. */
export function SubagentTree({
  agents,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"ul">, "children" | "onSelect"> & {
  agents: ReadonlyArray<Subagent>;
  onSelect?: ((agent: Subagent) => void) | undefined;
}) {
  return (
    <ul data-slot="subagent-tree" className={cn("flex min-w-0 flex-col", className)} {...props}>
      {agents.map((agent) => (
        <li key={agent.id} className="min-w-0">
          <SubagentRow agent={agent} onSelect={onSelect} />
          {agent.children === undefined || agent.children.length === 0 ? null : (
            <SubagentTree
              agents={agent.children}
              onSelect={onSelect}
              aria-label={`Started by ${agent.title}`}
              className="ml-4 border-l border-border pl-1.5"
            />
          )}
        </li>
      ))}
    </ul>
  );
}

const flatten = (agents: ReadonlyArray<Subagent>): ReadonlyArray<Subagent> =>
  agents.flatMap((agent) => [agent, ...flatten(agent.children ?? [])]);

/** The same tree in a card whose header counts them, so a finished one folds to a line. */
export function SubagentGroup({
  agents,
  onSelect,
  title,
  defaultOpen = true,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title" | "onSelect"> & {
  agents: ReadonlyArray<Subagent>;
  onSelect?: ((agent: Subagent) => void) | undefined;
  title?: ReactNode;
  defaultOpen?: boolean | undefined;
}) {
  const all = flatten(agents);
  const count = (...statuses: ReadonlyArray<AgentStatus>) =>
    all.filter((agent) => statuses.includes(agent.status)).length;
  const summary = [
    [count("running", "queued"), "running", "text-live-foreground"],
    [count("waiting"), "waiting for you", "text-warning-foreground"],
    [count("failed"), "failed", "text-destructive"],
  ] as const;
  return (
    <Fold
      data-slot="subagent-group"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 rounded-xl bg-card [--icon-ground:var(--card)]", className)}
      {...props}
    >
      <FoldTrigger className="h-10 w-full gap-2.5 rounded-xl px-3.5 text-[13px]">
        <span className="font-medium">{title ?? `Started ${plural(all.length, "agent")}`}</span>
        {summary.map(([number, word, tone]) =>
          number === 0 ? null : (
            <span key={word} className={cn("text-xs tabular-nums", tone)}>
              {number} {word}
            </span>
          ),
        )}
        <FoldChevron className="ml-auto" />
      </FoldTrigger>
      <FoldContent className="px-1.5 pb-1.5">
        <SubagentTree agents={agents} onSelect={onSelect} />
      </FoldContent>
    </Fold>
  );
}
