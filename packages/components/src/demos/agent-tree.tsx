import { AgentTree } from "@/components/nestcn/agent-tree";
import type { AgentNode } from "@/components/nestcn/agent-tree";

const agent: AgentNode = {
  id: "lead",
  name: "Release lead",
  of: "claude",
  model: "Fable 5.2",
  status: "running",
  task: "Ship 2.4: fix the resume bug, cover it, and write the notes.",
  cost: 0.62,
  durationMs: 252_000,
  children: [
    {
      id: "fix",
      name: "Resume fix",
      of: "codex",
      model: "GPT-6.3 Astra",
      status: "running",
      task: "Start from a run's last saved offset and refuse one that moved on.",
      cost: 0.41,
      durationMs: 184_000,
      children: [
        {
          id: "repro",
          name: "Reproduce",
          of: "codex",
          model: "GPT-6.3 Astra",
          status: "done",
          task: "Two workers resume one run.",
          cost: 0.09,
          durationMs: 48_000,
        },
        {
          id: "types",
          name: "Typecheck",
          of: "claude",
          model: "Haiku 5.5",
          status: "running",
          cost: 0.02,
          durationMs: 12_000,
        },
      ],
    },
    {
      id: "tests",
      name: "Store tests",
      of: "antigravity",
      model: "Gemini 4 Carbon",
      status: "waiting",
      task: "Cover the memory and SQLite stores with one suite.",
      cost: 0.33,
      durationMs: 141_000,
    },
    {
      id: "notes",
      name: "Changelog",
      of: "pi",
      model: "Pi",
      status: "stopped",
      task: "Draft the notes from the merged pull requests.",
      cost: 0.04,
      durationMs: 31_000,
      children: [
        {
          id: "links",
          name: "Check links",
          of: "claude",
          model: "Haiku 5.5",
          status: "failed",
          cost: 0.01,
          durationMs: 9000,
        },
      ],
    },
  ],
};

const Tree = () => <AgentTree agent={agent} onSelect={() => {}} />;

export default { "Agents under one lead": Tree };
