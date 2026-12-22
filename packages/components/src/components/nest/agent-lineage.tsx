"use client";

// Where a thread stands in its family: what started it, and the agents it started, however deep.
// Those at work come first. A finished one folds away, with a count of what failed.
import { ChevronRightIcon, CornerLeftUpIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon, statusLabel } from "@/components/nest/provider-icon";
import type { AgentStatus } from "@/components/nest/provider-icon";
import { Elapsed } from "@/components/nest/working";
import { formatDuration, plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface LineageAgent {
  readonly id: string;
  readonly title: string;
  /** Its harness or model: whose icon it gets. */
  readonly of?: string | undefined;
  readonly status: AgentStatus;
  /** What it does now, or what it came back with. */
  readonly detail?: string | undefined;
  readonly startedAt?: string | number | undefined;
  readonly durationMs?: number | undefined;
  /** The step of a workflow it is in. Siblings of one phase stand under its name. */
  readonly phase?: string | undefined;
  /** The agents it started itself. */
  readonly children?: ReadonlyArray<LineageAgent> | undefined;
}

export interface LineageParent {
  readonly id: string;
  readonly title: string;
  readonly of?: string | undefined;
}

const settled = (agent: LineageAgent) =>
  agent.status === "done" || agent.status === "failed" || agent.status === "stopped";

/** Whether it, or any agent under it, still has something to do. */
const active = (agent: LineageAgent): boolean =>
  !settled(agent) || (agent.children ?? []).some(active);

const everyone = (agents: ReadonlyArray<LineageAgent>): ReadonlyArray<LineageAgent> =>
  agents.flatMap((agent) => [agent, ...everyone(agent.children ?? [])]);

const failures = (agents: ReadonlyArray<LineageAgent>) =>
  everyone(agents).filter(({ status }) => status === "failed").length;

interface Shared {
  /** Which were opened or folded by hand. The rest follow whether they are at work. */
  readonly folds: ReadonlyMap<string, boolean>;
  readonly setFold: (id: string, open: boolean) => void;
  readonly onOpen: ((id: string) => void) | undefined;
  readonly onStop: ((id: string) => void) | undefined;
}

const focus = "outline-none focus-visible:ring-2 focus-visible:ring-ring/70";

const Chevron = ({ open }: { readonly open: boolean }) => (
  <ChevronRightIcon
    aria-hidden
    className={cn(
      "size-3 shrink-0 transition-transform motion-reduce:transition-none",
      open && "rotate-90",
    )}
  />
);

const Failed = ({ count }: { readonly count: number }) =>
  count === 0 ? null : <span className="shrink-0 text-destructive">{count} failed</span>;

function Row({ agent, folds, setFold, onOpen, onStop }: Shared & { readonly agent: LineageAgent }) {
  const children = agent.children ?? [];
  const open = folds.get(agent.id) ?? active(agent);
  const stoppable = onStop !== undefined && !settled(agent);
  return (
    <li className="min-w-0">
      <div className="group/row relative flex min-h-9 min-w-0 items-center rounded-lg hover:bg-accent/60">
        {children.length === 0 ? (
          <span className="w-6 shrink-0" />
        ) : (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${plural(children.length, "agent")} started by ${agent.title}`}
            onClick={() => setFold(agent.id, !open)}
            className={cn(
              "grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground",
              focus,
            )}
          >
            <Chevron open={open} />
          </button>
        )}
        <button
          type="button"
          disabled={onOpen === undefined}
          onClick={() => onOpen?.(agent.id)}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 self-stretch rounded-lg py-1 pr-2 pl-0.5 text-left",
            focus,
          )}
        >
          <AgentIcon of={agent.of} status={agent.status} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate">{agent.title}</span>
            {agent.detail === undefined ? null : (
              <span
                className={cn(
                  "truncate text-xs text-muted-foreground",
                  agent.status === "failed" && "text-destructive",
                )}
              >
                {agent.detail}
              </span>
            )}
          </span>
          {children.length === 0 || open ? null : (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              +{everyone(children).length}
            </span>
          )}
          <span
            className={cn(
              "shrink-0 text-xs text-muted-foreground tabular-nums",
              // Stop takes its place, where there is a pointer to show it.
              stoppable &&
                "group-hover/row:invisible group-has-[[data-stop]:focus-visible]/row:invisible",
            )}
          >
            {agent.status === "waiting" ? (
              <span className="text-warning-foreground">{statusLabel(agent.status)}</span>
            ) : agent.durationMs !== undefined ? (
              formatDuration(agent.durationMs)
            ) : agent.startedAt !== undefined && !settled(agent) ? (
              <Elapsed since={agent.startedAt} />
            ) : (
              statusLabel(agent.status)
            )}
          </span>
        </button>
        {stoppable ? (
          <button
            type="button"
            data-stop=""
            aria-label={`Stop ${agent.title}`}
            title="Stop"
            onClick={() => onStop(agent.id)}
            className={cn(
              "absolute right-1.5 grid size-6 place-items-center rounded-md bg-accent text-muted-foreground opacity-0 group-hover/row:opacity-100 hover:text-destructive focus-visible:opacity-100",
              focus,
            )}
          >
            <SquareIcon aria-hidden className="size-3 fill-current" />
          </button>
        ) : null}
      </div>
      {children.length === 0 || !open ? null : (
        <div className="ml-3 border-l border-border pl-1.5">
          <Agents
            agents={children}
            of={agent.id}
            folds={folds}
            setFold={setFold}
            onOpen={onOpen}
            onStop={onStop}
          />
        </div>
      )}
    </li>
  );
}

/** Agents of one parent: by phase where they have one, else in a row. */
function Agents({
  agents,
  of: parent,
  ...shared
}: Shared & { readonly agents: ReadonlyArray<LineageAgent>; readonly of: string }) {
  const phases = [...new Set(agents.flatMap(({ phase }) => (phase === undefined ? [] : [phase])))];
  const loose = agents.filter(({ phase }) => phase === undefined);
  return (
    <ul className="min-w-0">
      {phases.map((phase) => {
        const members = agents.filter((agent) => agent.phase === phase);
        const id = `${parent}/${phase}`;
        const open = shared.folds.get(id) ?? members.some(active);
        return (
          <li key={phase} className="min-w-0">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => shared.setFold(id, !open)}
              className={cn(
                "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground",
                focus,
              )}
            >
              <Chevron open={open} />
              <span className="truncate">{phase}</span>
              <span className="ml-auto" />
              <Failed count={failures(members)} />
              <span className="shrink-0 tabular-nums">
                {members.filter(settled).length} of {members.length}
              </span>
            </button>
            {open ? (
              <ul className="min-w-0">
                {members.map((agent) => (
                  <Row key={agent.id} agent={agent} {...shared} />
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
      {loose.map((agent) => (
        <Row key={agent.id} agent={agent} {...shared} />
      ))}
    </ul>
  );
}

export function AgentLineage({
  parents = [],
  title,
  agents,
  onOpen,
  onStop,
  className,
  ...props
}: Omit<ComponentProps<"nav">, "children" | "title"> & {
  /** What this thread was started from, the first of them first. */
  parents?: ReadonlyArray<LineageParent> | undefined;
  /** The thread itself. */
  title: ReactNode;
  agents: ReadonlyArray<LineageAgent>;
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((id: string) => void) | undefined;
}) {
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [finishedOpen, setFinishedOpen] = useState(false);
  const shared: Shared = {
    folds,
    setFold: (id, open) => setFolds((was) => new Map(was).set(id, open)),
    onOpen,
    onStop,
  };
  const working = agents.filter(active);
  const finished = agents.filter((agent) => !active(agent));
  return (
    <nav
      aria-label="Related agents"
      data-slot="agent-lineage"
      className={cn("min-w-0 text-[13px]", className)}
      {...props}
    >
      {parents.map((parent) => (
        <button
          key={parent.id}
          type="button"
          disabled={onOpen === undefined}
          onClick={() => onOpen?.(parent.id)}
          className={cn(
            "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-1.5 text-left text-muted-foreground enabled:hover:bg-accent/60 enabled:hover:text-foreground",
            focus,
          )}
        >
          <CornerLeftUpIcon aria-hidden className="size-3.5 shrink-0" />
          {parent.of === undefined ? null : <AgentIcon of={parent.of} />}
          <span className="truncate">{parent.title}</span>
        </button>
      ))}
      <div className="flex min-h-8 items-center gap-3 px-1.5">
        <span className="min-w-0 truncate font-medium">{title}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {plural(everyone(agents).length, "agent")}
        </span>
      </div>
      {working.length === 0 ? null : <Agents agents={working} of="" {...shared} />}
      {finished.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={finishedOpen}
            onClick={() => setFinishedOpen(!finishedOpen)}
            className={cn(
              "flex h-8 w-full items-center gap-1.5 rounded-lg px-1.5 text-xs text-muted-foreground hover:text-foreground",
              focus,
            )}
          >
            <Chevron open={finishedOpen} />
            Finished
            <span className="ml-auto" />
            <Failed count={failures(finished)} />
            <span className="tabular-nums">{finished.length}</span>
          </button>
          {finishedOpen ? <Agents agents={finished} of="finished" {...shared} /> : null}
        </>
      )}
    </nav>
  );
}
