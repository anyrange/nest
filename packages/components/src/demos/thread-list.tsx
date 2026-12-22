import { useState } from "react";

import { DiffStat } from "@/components/nest/diff";
import { ThreadGroup } from "@/components/nest/thread-list";
import type { Thread } from "@/components/nest/thread-list";

const ago = (minutes: number) => Date.now() - minutes * 60_000;

const now: ReadonlyArray<Thread> = [
  {
    id: "1",
    title: "Fix worktree branch names",
    agent: "claude",
    status: "running",
    activity: "Running the workspace tests",
    updatedAt: ago(0),
  },
  {
    id: "2",
    title: "Release 0.11",
    agent: "codex",
    status: "waiting",
    activity: "Wants to push a tag",
    updatedAt: ago(6),
  },
  {
    id: "3",
    title: "Speed up the timeline query",
    agent: "claude",
    status: "done",
    unread: true,
    updatedAt: ago(18),
    meta: <DiffStat additions={64} deletions={112} />,
  },
];

const earlier: ReadonlyArray<Thread> = [
  {
    id: "4",
    title: "Compare ACP adapters",
    agent: "pi",
    status: "done",
    updatedAt: ago(320),
    pinned: true,
  },
  {
    id: "5",
    title: "Move CI to the new runner",
    agent: "codex",
    status: "failed",
    updatedAt: ago(1500),
  },
  {
    id: "6",
    title: "Where are attachments kept?",
    agent: "claude",
    status: "done",
    updatedAt: ago(4300),
  },
];

function Sidebar() {
  const [active, setActive] = useState("1");
  const select = (thread: Thread) => setActive(thread.id);
  return (
    <div className="flex max-w-80 flex-col gap-3">
      <ThreadGroup title="Now" threads={now} activeId={active} onSelect={select} />
      <ThreadGroup title="Earlier" threads={earlier} activeId={active} onSelect={select} />
    </div>
  );
}

export default { "A sidebar": Sidebar };
