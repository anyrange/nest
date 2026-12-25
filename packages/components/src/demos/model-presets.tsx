import { useState } from "react";

import { ModelPresets } from "@/components/nestcn/model-presets";
import type { ModelPreset } from "@/components/nestcn/model-presets";

const presets: ReadonlyArray<ModelPreset> = [
  {
    id: "instant",
    name: "Instant",
    note: "Answers right away",
    model: "claude/claude-haiku-5-5",
    runs: "Haiku 5.5",
  },
  {
    id: "medium",
    name: "Medium",
    note: "Everyday changes",
    model: "claude/claude-sonnet-5-6",
    runs: "Sonnet 5.6, medium",
  },
  {
    id: "high",
    name: "High",
    note: "Hard bugs and refactors",
    model: "claude/claude-opus-5-6",
    runs: "Opus 5.6, high",
  },
  {
    id: "pro",
    name: "Pro",
    model: "claude/claude-fable-5-2",
    runs: "Fable 5.2, max",
    locked: "On the Max plan",
  },
];

function Presets() {
  const [value, setValue] = useState("high");
  return <ModelPresets presets={presets} value={value} onValueChange={setValue} />;
}

export default { "Four presets": Presets };
