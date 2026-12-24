import { useState } from "react";

import { ModelOptions } from "@/components/nestcn/model-options";
import type {
  ConfigurableModel,
  ModelSetting,
  ModelSettings,
} from "@/components/nestcn/model-options";

const effort: ModelSetting = {
  kind: "choice",
  id: "effort",
  label: "Effort",
  choices: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
  ],
};
const context: ModelSetting = {
  kind: "choice",
  id: "context",
  label: "Context",
  choices: [
    { id: "200k", label: "200k" },
    { id: "1m", label: "1M" },
  ],
};
const fast: ModelSetting = {
  kind: "switch",
  id: "fast",
  label: "Fast",
  note: "Quicker output at a higher price",
};

const models: ReadonlyArray<ConfigurableModel> = [
  {
    id: "claude/claude-opus-5-5",
    name: "Opus 5.5",
    settings: [effort, context, fast],
  },
  { id: "claude/claude-sonnet-5-5", name: "Sonnet 5.5", settings: [effort, context] },
  { id: "claude/claude-haiku-5-5", name: "Haiku 5.5" },
  { id: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", settings: [effort, fast] },
  { id: "antigravity/gemini-4-carbon", name: "Gemini 4 Carbon", settings: [effort] },
];

function Options() {
  const [value, setValue] = useState("claude/claude-opus-5-5");
  const [auto, setAuto] = useState(false);
  const [settings, setSettings] = useState<Readonly<Record<string, ModelSettings>>>({
    "claude/claude-opus-5-5": { effort: "high", context: "1m" },
    "claude/claude-sonnet-5-5": { effort: "medium", context: "200k" },
    "codex/gpt-6.3-astra": { effort: "medium", fast: true },
    "antigravity/gemini-4-carbon": { effort: "medium" },
  });
  return (
    <ModelOptions
      models={models}
      value={value}
      onValueChange={setValue}
      settings={settings}
      onSettingsChange={(model, next) => setSettings((was) => ({ ...was, [model]: next }))}
      auto={auto}
      onAutoChange={setAuto}
    />
  );
}

export default { "Settings for each model": Options };
