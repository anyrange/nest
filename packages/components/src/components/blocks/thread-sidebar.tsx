"use client";

// Every thread at the side of an app: those that need someone as cards, the rest by project.
import { CheckIcon, FolderIcon, GitBranchIcon, SearchIcon, SquarePenIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { EnvironmentIcon } from "@/components/nestcn/environment-icon";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { PullRequestLine, PullRequestStackChip } from "@/components/nestcn/pull-request-stack";
import type { StackedPullRequest } from "@/components/nestcn/pull-request-stack";
import { ThreadCard } from "@/components/nestcn/thread-card";
import { ThreadAction, ThreadLine, ThreadProject } from "@/components/nestcn/thread-list";
import type { Thread } from "@/components/nestcn/thread-list";
import { ThreadDetails, ThreadFact, ThreadPreview } from "@/components/nestcn/thread-preview";
import { cn } from "@/lib/utils";

export interface SidebarThread extends Thread {
  readonly project: string;
  readonly environment: string;
  readonly branch: string;
  readonly model: string;
  readonly pulls?: ReadonlyArray<StackedPullRequest> | undefined;
}

const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

const sample = (): ReadonlyArray<SidebarThread> => [
  {
    id: "coupon",
    title: "Fix the coupon total",
    project: "storefront",
    environment: "studio",
    branch: "fix/coupon-total",
    agent: "claude",
    model: "Opus 5.5",
    status: "waiting",
    activity: "Wants to run the tests",
    updatedAt: minutesAgo(2),
    pulls: [
      { number: 214, title: "fix(checkout): take a coupon off once", state: "open" },
      { number: 215, title: "test(checkout): expired coupons", state: "open", failing: true },
    ],
  },
  {
    id: "search",
    title: "Speed up product search",
    project: "storefront",
    environment: "build-box",
    branch: "perf/search-index",
    agent: "codex",
    model: "GPT-6.3 Astra",
    status: "running",
    updatedAt: minutesAgo(1),
  },
  {
    id: "images",
    title: "Resize images on upload",
    project: "storefront",
    environment: "studio",
    branch: "feat/resize",
    agent: "antigravity",
    model: "Gemini 4 Carbon",
    status: "done",
    unread: true,
    updatedAt: minutesAgo(34),
    pulls: [{ number: 209, title: "feat(media): resize on upload", state: "merged" }],
  },
  {
    id: "limits",
    title: "Rate limits per key",
    project: "api",
    environment: "build-box",
    branch: "feat/rate-limits",
    agent: "claude",
    model: "Opus 5.5",
    status: "failed",
    updatedAt: minutesAgo(190),
  },
  {
    id: "docs",
    title: "Document the webhooks",
    project: "api",
    environment: "studio",
    branch: "docs/webhooks",
    agent: "pi",
    model: "Pi",
    status: "done",
    updatedAt: minutesAgo(1600),
  },
];

const Details = ({ thread }: { readonly thread: SidebarThread }) => (
  <ThreadDetails
    title={thread.title}
    footer={thread.pulls?.map((pull) => (
      <PullRequestLine key={pull.number} pull={pull} className="-mx-1.5" />
    ))}
  >
    <ThreadFact icon={<FolderIcon />}>{thread.project}</ThreadFact>
    <ThreadFact icon={<EnvironmentIcon />}>{thread.environment}</ThreadFact>
    <ThreadFact icon={<GitBranchIcon />}>{thread.branch}</ThreadFact>
    <ThreadFact icon={<ProviderIcon of={thread.agent} />}>{thread.model}</ThreadFact>
  </ThreadDetails>
);

export function ThreadSidebar({
  activeId,
  onSelect,
  className,
  ...props
}: Omit<ComponentProps<"nav">, "children" | "onSelect"> & {
  activeId?: string | undefined;
  onSelect?: ((thread: SidebarThread) => void) | undefined;
}) {
  const [threads, setThreads] = useState(sample);
  const [query, setQuery] = useState("");
  const shown = threads.filter(({ title }) => title.toLowerCase().includes(query.toLowerCase()));
  const waiting = shown.filter(({ status }) => status === "waiting");
  const projects = [...new Set(shown.map(({ project }) => project))];
  const settle = (thread: SidebarThread) => (
    <ThreadAction
      icon={<CheckIcon />}
      label="Settle"
      onClick={() => setThreads((was) => was.filter(({ id }) => id !== thread.id))}
    />
  );
  return (
    <nav
      aria-label="Threads"
      data-slot="thread-sidebar"
      className={cn("flex h-full min-h-0 min-w-0 flex-col bg-background", className)}
      {...props}
    >
      <div className="flex h-11 shrink-0 items-center gap-1 px-3">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-[13px] text-muted-foreground">
          <SearchIcon aria-hidden className="size-3.5 shrink-0" />
          <input
            type="search"
            aria-label="Find a thread"
            placeholder="Find a thread"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
          />
        </label>
        <ThreadAction icon={<SquarePenIcon />} label="New thread" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-1.5 pb-3">
        {waiting.map((thread) => (
          <ThreadCard
            key={thread.id}
            thread={{
              ...thread,
              meta:
                thread.pulls === undefined ? undefined : (
                  <PullRequestStackChip pulls={thread.pulls} />
                ),
            }}
            project={thread.project}
            icon={<FolderIcon className="size-3.5" />}
            environment={{ name: thread.environment }}
            active={thread.id === activeId}
            actions={settle(thread)}
            onSelect={() => onSelect?.(thread)}
          />
        ))}
        {projects.map((project) => {
          const own = shown.filter(
            (thread) => thread.project === project && thread.status !== "waiting",
          );
          return own.length === 0 ? null : (
            <ThreadProject
              key={project}
              name={project}
              icon={<FolderIcon className="size-3.5 text-muted-foreground" />}
              count={own.length}
            >
              {own.map((thread) => (
                <ThreadPreview key={thread.id} details={<Details thread={thread} />}>
                  <ThreadLine
                    thread={thread}
                    active={thread.id === activeId}
                    actions={settle(thread)}
                    onSelect={() => onSelect?.(thread)}
                  />
                </ThreadPreview>
              ))}
            </ThreadProject>
          );
        })}
        {shown.length === 0 ? (
          <p className="px-2.5 py-2 text-[13px] text-muted-foreground">No threads.</p>
        ) : null}
      </div>
    </nav>
  );
}
