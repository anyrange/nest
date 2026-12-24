import { AgentTimeline } from "@/components/nestcn/agent-timeline";
import type { TimelineLane } from "@/components/nestcn/agent-timeline";

const lanes: ReadonlyArray<TimelineLane> = [
  {
    id: "lead",
    name: "Lead",
    of: "claude",
    segments: [
      { kind: "thinking", start: 0, end: 2600 },
      { kind: "tool", label: "Read the issue", start: 2600, end: 3400 },
      { kind: "thinking", start: 3400, end: 5000 },
      { kind: "waiting", label: "Waiting for 3 agents", start: 5000, end: 19_400 },
      { kind: "thinking", start: 19_400, end: 21_500 },
      { kind: "tool", label: "Open a pull request", start: 21_500, end: 24_600 },
    ],
  },
  {
    id: "fix",
    name: "Fix",
    of: "codex",
    parent: "lead",
    segments: [
      { kind: "thinking", start: 4200, end: 6400 },
      { kind: "tool", label: "Edit Runs.ts", start: 6400, end: 9800 },
      { kind: "failed", label: "pnpm typecheck", start: 9800, end: 11_600 },
      { kind: "thinking", start: 11_600, end: 13_000 },
      { kind: "tool", label: "Edit Runs.ts", start: 13_000, end: 17_200 },
    ],
  },
  {
    id: "tests",
    name: "Tests",
    of: "antigravity",
    parent: "lead",
    segments: [
      { kind: "thinking", start: 4900, end: 7600 },
      { kind: "tool", label: "Write resume.test.ts", start: 7600, end: 12_400 },
      { kind: "waiting", label: "Waiting for the fix", start: 12_400, end: 17_200 },
      { kind: "tool", label: "pnpm test core", start: 17_200, end: 19_400 },
    ],
  },
  {
    id: "docs",
    name: "Docs",
    of: "pi",
    parent: "fix",
    segments: [
      { kind: "thinking", start: 10_200, end: 11_700 },
      { kind: "tool", label: "Edit resuming.md", start: 11_700, end: 15_900 },
    ],
  },
];

const Timeline = () => <AgentTimeline title="Fix the resume bug" lanes={lanes} />;

export default { "Four agents on one task": Timeline };
