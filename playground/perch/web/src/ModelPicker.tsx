// The model and its reasoning: nestcn's picker over Nest's catalog, with the models the person
// hid left out, their starred ones, and the icon of an agent added from the ACP registry.
import { ModelPicker as Picker } from "@/components/nestcn/model-picker";
import type { ModelProvider } from "@/components/nestcn/model-picker";
import { ProviderIcon } from "@/components/nestcn/provider-icon";

import { MaskIcon } from "./AddAgent.tsx";
import { modelsOf } from "./lib/model.ts";
import { toggleFavorite, useStore } from "./lib/store.ts";

/** A harness's icon: an added agent's own, else its provider's. */
export const HarnessIcon = ({
  harness,
  size = 15,
}: {
  readonly harness: string;
  readonly size?: number;
}) => {
  const icon = useStore((state) => state.agents.find((agent) => agent.id === harness)?.icon);
  return icon === undefined ? (
    <ProviderIcon of={harness} style={{ width: size, height: size }} />
  ) : (
    <MaskIcon url={icon} size={size} />
  );
};

/** The composer's model button: the harness's icon, the model, its reasoning. */
export const ModelPicker = ({
  model,
  effort,
  onPick,
}: {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly onPick: (model: string, effort: string | undefined) => void;
}) => {
  const catalog = useStore((state) => state.catalog);
  const hidden = useStore((state) => state.hiddenModels);
  const favorites = useStore((state) => state.favoriteModels);
  const agents = useStore((state) => state.agents);
  const models = modelsOf(catalog);
  const providers = (catalog ?? []).map((entry): ModelProvider => {
    const icon = agents.find((agent) => agent.id === entry.name)?.icon;
    return {
      id: entry.name,
      name: entry.label,
      icon: icon === undefined ? undefined : <MaskIcon url={icon} size={16} />,
      unavailable: entry.available ? undefined : "Not available",
      models: models
        .filter(
          (each) =>
            each.harness === entry.name && (hidden[each.id] === undefined || each.id === model),
        )
        .map((each) => ({
          id: each.id,
          name: each.label,
          efforts: each.efforts,
          defaultEffort: each.defaultEffort,
        })),
    };
  });
  return (
    <Picker
      providers={providers}
      value={model === undefined ? undefined : { model, effort }}
      onValueChange={(pick) => onPick(pick.model, pick.effort)}
      favorites={favorites}
      onFavoriteChange={toggleFavorite}
      disabled={catalog === undefined}
      title="Model and reasoning"
      className="text-muted-foreground hover:text-foreground"
    />
  );
};
