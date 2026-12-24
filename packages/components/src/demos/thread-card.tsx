import { CheckIcon, ClockIcon } from "lucide-react";
import { useState } from "react";

import { PullRequestChip } from "@/components/nestcn/pull-request";
import { PullRequestStackChip } from "@/components/nestcn/pull-request-stack";
import { ThreadCard } from "@/components/nestcn/thread-card";
import type { ThreadEnvironment } from "@/components/nestcn/thread-card";
import { ThreadAction } from "@/components/nestcn/thread-list";
import type { Thread } from "@/components/nestcn/thread-list";

import { infra, nest, web } from "./projects.ts";
import { stack } from "./pull-request-stack.tsx";

const laptop: ThreadEnvironment = { name: "studio", kind: "laptop" };
const box: ThreadEnvironment = { name: "build-box", kind: "server" };
const ago = (minutes: number) => Date.now() - minutes * 60_000;

const cards: ReadonlyArray<{
  readonly project: string;
  readonly icon: typeof nest;
  readonly environment: ThreadEnvironment;
  readonly thread: Thread;
}> = [
  {
    project: "nest",
    icon: nest,
    environment: laptop,
    thread: {
      id: "1",
      title: "Page through runs by their cursor",
      agent: "claude",
      status: "running",
      activity: "Running the workspace tests",
      updatedAt: ago(1),
      meta: <PullRequestStackChip pulls={stack} />,
    },
  },
  {
    project: "website",
    icon: web,
    environment: laptop,
    thread: {
      id: "2",
      title: "Release 0.12",
      agent: "codex",
      status: "waiting",
      updatedAt: ago(6),
      meta: <PullRequestChip number={118} state="open" />,
    },
  },
  {
    project: "infra",
    icon: infra,
    environment: box,
    thread: {
      id: "3",
      title: "gRPC proxy",
      agent: "antigravity",
      status: "done",
      pinned: true,
      updatedAt: ago(51_840),
    },
  },
];

function Cards() {
  const [active, setActive] = useState("1");
  return (
    <div className="flex max-w-72 flex-col gap-1">
      {cards.map(({ thread, ...card }) => (
        <ThreadCard
          key={thread.id}
          {...card}
          thread={thread}
          active={thread.id === active}
          onSelect={({ id }) => setActive(id)}
          actions={
            <>
              <ThreadAction icon={<ClockIcon />} label="Snooze" />
              <ThreadAction icon={<CheckIcon />} label="Settle">
                Settle
              </ThreadAction>
            </>
          }
        />
      ))}
    </div>
  );
}

export default { "Point at one for its actions": Cards };
