// A workflow an agent launched: its phases, with a line for each of their agents that opens on
// what it was asked and what it answered. One of hundreds of agents stays short: a phase that is
// over folds away.
import type { TimelineWorkflow } from "nest/schemas";
import { WorkflowIcon } from "lucide-react";
import { memo } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { Markdown } from "@/components/nestcn/markdown";
import { AgentIcon, statusLabel } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { Elapsed, Shimmer } from "@/components/nestcn/working";
import { formatDuration, formatTokens, plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

type WorkflowAgent = TimelineWorkflow["agents"][number];

const STATUS: Readonly<Record<WorkflowAgent["state"], AgentStatus>> = {
  queued: "queued",
  running: "running",
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
};

/** An event has only the agents it changed: the others are the same objects as before. */
const AgentLine = memo(function AgentLine({ agent }: { readonly agent: WorkflowAgent }) {
  const { state, prompt, result, error } = agent;
  const said = error ?? (state === "running" ? agent.latest : (result ?? agent.latest));
  return (
    <Fold data-slot="workflow-agent">
      <FoldTrigger
        disabled={prompt === undefined && result === undefined && error === undefined}
        className="w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] leading-5 not-disabled:hover:bg-accent"
      >
        <AgentIcon of={agent.model ?? "claude"} status={STATUS[state]} />
        <span className="max-w-3/5 shrink-0 truncate">{agent.label}</span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-muted-foreground",
            state === "failed" && "text-destructive",
          )}
        >
          {state === "running" && said !== undefined ? <Shimmer>{said}</Shimmer> : said}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {agent.cached === true ? (
            "Cached"
          ) : agent.durationMs !== undefined ? (
            formatDuration(agent.durationMs)
          ) : state === "running" && agent.startedAt !== undefined ? (
            <Elapsed since={agent.startedAt} />
          ) : (
            statusLabel(STATUS[state])
          )}
        </span>
      </FoldTrigger>
      <FoldContent className="space-y-2 px-2 pt-1 pb-2.5 pl-8.5 text-[13px]">
        {prompt === undefined ? null : (
          <p className="whitespace-pre-wrap text-muted-foreground">{prompt}</p>
        )}
        {error === undefined ? null : <p className="text-destructive">{error}</p>}
        {result === undefined ? null : <Markdown>{result}</Markdown>}
      </FoldContent>
    </Fold>
  );
});

const isOver = ({ state }: WorkflowAgent) => state !== "running" && state !== "queued";

function Phase({
  title,
  agents,
}: {
  readonly title: string | undefined;
  readonly agents: ReadonlyArray<WorkflowAgent>;
}) {
  const over = agents.filter(isOver).length;
  const failed = agents.filter(({ state }) => state === "failed").length;
  // A phase of many that is over is a line, unless it is opened; its key changes as it ends.
  const folds = over === agents.length && agents.length > 8;
  return (
    <Fold key={String(folds)} defaultOpen={!folds} data-slot="workflow-phase">
      <FoldTrigger className="w-full items-baseline gap-2 px-2 py-1 text-xs text-muted-foreground">
        <span className="font-medium">{title ?? "Agents"}</span>
        <span className="tabular-nums">
          {agents.length === 0 ? "Not started" : `${over}/${agents.length}`}
        </span>
        {failed === 0 ? null : (
          <span className="text-destructive tabular-nums">{failed} failed</span>
        )}
        {agents.length === 0 ? null : <FoldChevron />}
      </FoldTrigger>
      <FoldContent>
        {agents.map((agent) => (
          <AgentLine key={agent.index} agent={agent} />
        ))}
      </FoldContent>
    </Fold>
  );
}

export function WorkflowView({ workflow }: { readonly workflow: TimelineWorkflow }) {
  const { phases, agents, state, error } = workflow;
  const known = new Set(phases.map(({ index }) => index));
  const loose = agents.filter(({ phase }) => phase === undefined || !known.has(phase));
  const working = agents.filter((agent) => agent.state === "running").length;
  const failed = agents.filter((agent) => agent.state === "failed").length;
  const summary = [
    plural(agents.length, "agent"),
    ...(working === 0 ? [] : [`${working} working`]),
    `${agents.filter((agent) => agent.state === "completed").length} done`,
    ...(failed === 0 ? [] : [`${failed} failed`]),
    ...(workflow.tokens === undefined ? [] : [`${formatTokens(workflow.tokens)} tokens`]),
    ...(state === "failed" || state === "cancelled"
      ? [statusLabel(state === "failed" ? "failed" : "stopped")]
      : []),
  ].join(" · ");
  return (
    <Fold
      data-slot="workflow"
      defaultOpen
      className="min-w-0 rounded-xl bg-card [--icon-ground:var(--card)]"
    >
      <FoldTrigger className="w-full items-baseline gap-2.5 rounded-xl px-3.5 py-2.5 text-[13px] leading-5">
        <WorkflowIcon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span className="min-w-0 truncate font-medium">{workflow.title ?? "Workflow"}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {summary}
        </span>
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="space-y-1.5 px-1.5 pb-1.5">
        {workflow.description === undefined ? null : (
          <p className="px-2 text-[13px] text-muted-foreground">{workflow.description}</p>
        )}
        {error === undefined ? null : <p className="px-2 text-[13px] text-destructive">{error}</p>}
        {loose.length === 0 ? null : <Phase title={undefined} agents={loose} />}
        {phases.map(({ index, title }) => (
          <Phase key={index} title={title} agents={agents.filter(({ phase }) => phase === index)} />
        ))}
      </FoldContent>
    </Fold>
  );
}
