import { useState } from "react";

import { ModelLineup } from "@/components/nestcn/model-lineup";
import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick } from "@/components/nestcn/model-picker";
import { catalog } from "@/demos/catalog";

function Order() {
  const [picks, setPicks] = useState<Readonly<Record<string, ModelPick>>>({
    claude: { model: "claude/claude-opus-5-5", effort: "high" },
    codex: { model: "codex/gpt-6.3-astra", effort: "medium" },
    antigravity: { model: "antigravity/gemini-4-carbon", effort: "medium" },
  });
  const [order, setOrder] = useState<ReadonlyArray<string>>(["claude", "codex", "antigravity"]);
  return (
    <ModelLineup
      className="max-w-md"
      models={order.map((id) => ({
        id,
        name: catalog.find((provider) => provider.id === id)?.name ?? id,
        model: (
          <ModelPicker
            providers={catalog.filter((provider) => provider.id === id)}
            value={picks[id]}
            onValueChange={(pick) => setPicks((was) => ({ ...was, [id]: pick }))}
            showIcon={false}
          />
        ),
      }))}
      onModelsChange={(models) => setOrder(models.map(({ id }) => id))}
    />
  );
}

export default { "Drag, or use the arrow keys": Order };
