import { useState } from "react";

import { ModelSlider } from "@/components/nestcn/model-slider";
import type { ModelStop } from "@/components/nestcn/model-slider";

const stops: ReadonlyArray<ModelStop> = [
  { id: "1", model: "claude/claude-haiku-5-5", name: "Haiku 5.5" },
  { id: "2", model: "claude/claude-sonnet-5-5", name: "Sonnet 5.5", effort: "Medium" },
  { id: "3", model: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", effort: "Medium" },
  { id: "4", model: "antigravity/gemini-4-carbon", name: "Gemini 4 Carbon", effort: "Medium" },
  { id: "5", model: "claude/claude-opus-5-5", name: "Opus 5.5", effort: "High" },
  { id: "6", model: "claude/claude-fable-5-2", name: "Fable 5.2", effort: "Max" },
];

function Slider() {
  const [value, setValue] = useState("5");
  return <ModelSlider stops={stops} value={value} onValueChange={setValue} className="max-w-80" />;
}

export default { "Six stops": Slider };
