import { AgentGrid } from "@/components/nestcn/agent-grid";
import type { GridAgent } from "@/components/nestcn/agent-grid";

import { useStep } from "./use-step";

const script = [
  "rg 'refs/heads' packages",
  "Read Workspace.ts",
  "Read Worktree.ts",
  "Edited Workspace.ts",
  "vp test workspace",
  "41 passed",
];

const start = Date.now();

function Fleet() {
  const step = useStep(script.length, 1400);
  const agents: ReadonlyArray<GridAgent> = [
    {
      id: "1",
      title: "Fix the ref",
      agent: "claude",
      status: "running",
      log: script.slice(0, step + 1),
      startedAt: start - 74_000,
      tokens: 48_200 + step * 900,
    },
    {
      id: "2",
      title: "Read the callers",
      agent: "codex",
      status: "running",
      log: ["Read Nest.ts", "Read Commands.ts", "rg 'worktree(' src"].slice(0, (step % 3) + 1),
      startedAt: start - 31_000,
      tokens: 12_900,
    },
    {
      id: "3",
      title: "Write the changeset",
      agent: "antigravity",
      status: "waiting",
      log: ["Which bump should it be?"],
      startedAt: start - 50_000,
    },
    {
      id: "4",
      title: "Try it on Windows",
      agent: "pi",
      status: "failed",
      log: ["ssh windows-runner", "Connection refused"],
      startedAt: start - 90_000,
      endedAt: start - 82_000,
    },
  ];
  return <AgentGrid agents={agents} />;
}

export default { "Four at once": Fleet };
