import { useState } from "react";

import { ModelPicker } from "@/components/nestcn/model-picker";
import type { ModelPick } from "@/components/nestcn/model-picker";

import { catalog } from "./catalog";

function Picker() {
  const [value, setValue] = useState<ModelPick>({
    model: "claude/claude-opus-5-5",
    effort: "high",
  });
  const [favorites, setFavorites] = useState<ReadonlyArray<string>>(["claude/claude-opus-5-5"]);
  return (
    <ModelPicker
      align="start"
      providers={catalog}
      value={value}
      onValueChange={setValue}
      favorites={favorites}
      onFavoriteChange={(model, on) =>
        setFavorites((was) => (on ? [...was, model] : was.filter((id) => id !== model)))
      }
    />
  );
}

export default { "A model and its reasoning": Picker };
