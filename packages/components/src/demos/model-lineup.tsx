import { useState } from "react";

import { ModelLineup } from "@/components/nestcn/model-lineup";
import type { LineupModel } from "@/components/nestcn/model-lineup";

function Order() {
  const [models, setModels] = useState<ReadonlyArray<LineupModel>>([
    {
      id: "claude/claude-opus-5-5",
      name: "Opus 5.5",
      effort: "High",
      unavailable: "Limit until 18:40",
    },
    { id: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", effort: "Medium" },
    { id: "claude/claude-sonnet-5-5", name: "Sonnet 5.5", effort: "Medium" },
  ]);
  return (
    <ModelLineup
      models={models}
      onModelsChange={setModels}
      onRemove={({ id }) => setModels((was) => was.filter((model) => model.id !== id))}
    />
  );
}

export default { "Drag, or use the arrow keys": Order };
