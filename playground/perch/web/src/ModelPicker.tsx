// The model and its reasoning: nestcn's picker over Nest's catalog, with the models the person
// switched off left out, and their starred ones.
import { ModelPicker as Picker } from "@/components/nestcn/model-picker";
import type { ModelProvider } from "@/components/nestcn/model-picker";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { iconOf } from "@/lib/providers-page";
import type { ProviderInfo } from "@/lib/providers-page";

import { modelsOf } from "./lib/model.ts";
import { toggleFavorite, useStore } from "./lib/store.ts";

const NONE: ReadonlyArray<string> = [];

/** A harness's icon: its own where it came from the registry, else the one of its kind. */
export const HarnessIcon = ({
  harness,
  size = 15,
}: {
  readonly harness: string;
  readonly size?: number;
}) => {
  const provider = useStore((state) => state.providers?.providers.find(({ id }) => id === harness));
  return (
    <ProviderIcon {...iconOf(provider ?? { id: harness })} style={{ width: size, height: size }} />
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
  const favorites = useStore((state) => state.providers?.favorites ?? NONE);
  const saved: ReadonlyArray<ProviderInfo> | undefined = useStore(
    (state) => state.providers?.providers,
  );
  const models = modelsOf(catalog);
  const providers = (catalog ?? []).map((entry): ModelProvider => {
    return {
      id: entry.name,
      name: entry.label,
      icon: <HarnessIcon harness={entry.name} size={16} />,
      color: saved?.find(({ id }) => id === entry.name)?.color,
      unavailable: entry.available ? undefined : "Not available",
      models: models
        .filter((each) => each.harness === entry.name && (!each.hidden || each.id === model))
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
