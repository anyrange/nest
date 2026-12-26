import { useState } from "react";

import { SubagentGroup, SubagentOutcome, SubagentTree } from "@/components/nestcn/subagent";
import type { Subagent } from "@/components/nestcn/subagent";

function Running() {
  const [start] = useState(() => Date.now());
  const agents: ReadonlyArray<Subagent> = [
    {
      id: "a",
      title: "Read the worktree code",
      model: "claude",
      status: "running",
      latest: "Reading Workspace.ts",
      startedAt: start - 38_000,
      children: [
        {
          id: "a1",
          title: "Find every caller",
          model: "antigravity",
          status: "done",
          latest: "7 callers, all in core",
          durationMs: 12_400,
        },
      ],
    },
    {
      id: "b",
      title: "Check Windows paths",
      model: "codex",
      status: "waiting",
      latest: "Wants to run pwsh",
    },
    {
      id: "c",
      title: "Reproduce on git 2.30",
      model: "pi",
      status: "failed",
      latest: "Docker is not running",
      durationMs: 2100,
    },
  ];
  return <SubagentGroup agents={agents} onSelect={() => {}} />;
}

const done: ReadonlyArray<Subagent> = [
  {
    id: "a",
    title: "Review the diff",
    model: "claude",
    status: "done",
    latest: "Nothing blocks it. One name could be clearer.",
    durationMs: 64_000,
  },
  {
    id: "b",
    title: "Second opinion",
    model: "codex",
    status: "done",
    latest: "Agrees, and asks for a test of the tag alone",
    durationMs: 91_000,
  },
  {
    id: "c",
    title: "A third",
    model: "antigravity",
    status: "done",
    latest: "Found the same name, and a comment that is out of date",
    durationMs: 77_000,
  },
];

const Rows = () => <SubagentTree agents={done} onSelect={() => {}} />;

const Ended = () => (
  <div className="flex flex-col">
    <SubagentOutcome
      agent={{
        id: "a",
        title: "Homepage flow and typography",
        model: "antigravity",
        status: "done",
        latest: "The role line reads like the reference now",
      }}
      endedAt="2026-12-13T02:04:00"
      onSelect={() => {}}
    >
      The role line reads like the reference now, and no sentence starts with “I work on”.
    </SubagentOutcome>
    <SubagentOutcome
      agent={{
        id: "b",
        title: "Check it on a phone",
        model: "codex",
        status: "failed",
        latest: "No simulator is running",
      }}
      endedAt="2026-12-13T02:06:00"
      onSelect={() => {}}
    />
  </div>
);

export default { "While they work": Running, "Without a card": Rows, "When one ends": Ended };
