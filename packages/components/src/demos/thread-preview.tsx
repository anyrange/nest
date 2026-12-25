import { GitBranchIcon } from "lucide-react";

import { EnvironmentIcon } from "@/components/nestcn/environment-icon";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { PullRequestLine } from "@/components/nestcn/pull-request-stack";
import { ThreadLine } from "@/components/nestcn/thread-list";
import { ThreadDetails, ThreadFact, ThreadPreview } from "@/components/nestcn/thread-preview";

import { nest } from "./projects.ts";
import { stack } from "./pull-request-stack.tsx";

const now = Date.now();

const Details = () => (
  <ThreadDetails
    title="Page through runs by their cursor"
    footer={stack.slice(1, 2).map((pull) => (
      <PullRequestLine key={pull.number} pull={pull} className="-mx-1.5" />
    ))}
  >
    <ThreadFact icon={nest}>nest</ThreadFact>
    <ThreadFact icon={<EnvironmentIcon kind="laptop" />}>studio</ThreadFact>
    <ThreadFact icon={<GitBranchIcon />}>feat/run-pages</ThreadFact>
    <ThreadFact icon={<ProviderIcon of="claude" />}>Opus 5.6</ThreadFact>
  </ThreadDetails>
);

const Card = () => (
  <div className="w-72 rounded-lg border border-border bg-popover p-3">
    <Details />
  </div>
);

const Hover = () => (
  <ThreadPreview details={<Details />} className="max-w-64">
    <ThreadLine
      thread={{
        id: "1",
        title: "Page through runs by their cursor",
        status: "running",
        updatedAt: now,
      }}
    />
  </ThreadPreview>
);

export default { "The card": Card, "Point at the thread": Hover };
