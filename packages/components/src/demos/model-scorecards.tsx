import { useState } from "react";

import { ModelScorecards } from "@/components/nestcn/model-scorecards";
import type { ScoredModel } from "@/components/nestcn/model-scorecards";

// Made up for the example.
const models: ReadonlyArray<ScoredModel> = [
  {
    id: "claude/claude-fable-5-2",
    name: "Fable 5.2",
    summary: "Long tasks across a whole repository.",
    scores: { Intelligence: 5, Speed: 2, Cost: 5 },
    context: 1_000_000,
  },
  {
    id: "claude/claude-opus-5-5",
    name: "Opus 5.5",
    summary: "Hard bugs, refactors and reviews.",
    scores: { Intelligence: 5, Speed: 3, Cost: 4 },
    context: 1_000_000,
  },
  {
    id: "claude/claude-haiku-5-5",
    name: "Haiku 5.5",
    summary: "Searches, small edits and summaries.",
    scores: { Intelligence: 3, Speed: 5, Cost: 1 },
    context: 200_000,
  },
  {
    id: "codex/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    summary: "Well-specified changes with tests to run.",
    scores: { Intelligence: 4, Speed: 3, Cost: 3 },
    context: 400_000,
  },
  {
    id: "antigravity/gemini-4-carbon",
    name: "Gemini 4 Carbon",
    summary: "Large codebases read in one go.",
    scores: { Intelligence: 4, Speed: 4, Cost: 3 },
    context: 1_000_000,
  },
];

function Scorecards() {
  const [value, setValue] = useState("claude/claude-opus-5-5");
  return <ModelScorecards models={models} value={value} onValueChange={setValue} />;
}

export default { "Models with scores": Scorecards };
