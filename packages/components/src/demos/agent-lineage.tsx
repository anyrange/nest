import { useState } from "react";

import { AgentLineage } from "@/components/nest/agent-lineage";
import type { LineageAgent } from "@/components/nest/agent-lineage";

const now = Date.now();

const family: ReadonlyArray<LineageAgent> = [
  {
    id: "audit",
    title: "Audit the worktree code",
    of: "claude",
    status: "running",
    detail: "Verifying 3 findings",
    startedAt: now - 214_000,
    children: [
      {
        id: "read",
        title: "Read Workspace.ts",
        of: "claude",
        phase: "Find",
        status: "done",
        detail: "4 findings",
        durationMs: 62_000,
      },
      {
        id: "git",
        title: "Read Git.ts",
        of: "claude",
        phase: "Find",
        status: "failed",
        detail: "Hit the rate limit",
        durationMs: 18_000,
      },
      {
        id: "refs",
        title: "Check the ref lookup",
        of: "codex",
        phase: "Verify",
        status: "running",
        detail: "Running workspace.test.ts",
        startedAt: now - 71_000,
        children: [
          {
            id: "bisect",
            title: "Bisect the failure",
            of: "codex",
            status: "running",
            detail: "9260f60, 3 steps left",
            startedAt: now - 24_000,
          },
        ],
      },
      {
        id: "locks",
        title: "Check the lock file",
        of: "claude",
        phase: "Verify",
        status: "queued",
      },
    ],
  },
  {
    id: "notes",
    title: "Draft the changelog",
    of: "antigravity",
    status: "waiting",
    detail: "Wants to run git log",
  },
  {
    id: "docs",
    title: "Update the docs",
    of: "pi",
    status: "done",
    detail: "2 files changed",
    durationMs: 48_000,
    children: [
      { id: "links", title: "Check the links", of: "pi", status: "done", durationMs: 9000 },
    ],
  },
  {
    id: "bench",
    title: "Benchmark worktrees",
    of: "opencode",
    status: "failed",
    detail: "No space left on the disk",
    durationMs: 131_000,
  },
];

const stop = (agents: ReadonlyArray<LineageAgent>, id: string): ReadonlyArray<LineageAgent> =>
  agents.map((agent) => ({
    ...agent,
    ...(agent.id === id ? { status: "stopped" as const, detail: "Stopped by you" } : {}),
    children: agent.children === undefined ? undefined : stop(agent.children, id),
  }));

function Lineage() {
  const [agents, setAgents] = useState(family);
  return (
    <AgentLineage
      parents={[{ id: "release", title: "Ship 0.12", of: "claude" }]}
      title="Fix worktree refs"
      agents={agents}
      onOpen={() => {}}
      onStop={(id) => setAgents((was) => stop(was, id))}
      className="max-w-sm"
    />
  );
}

export default { "A thread and its agents": Lineage };
