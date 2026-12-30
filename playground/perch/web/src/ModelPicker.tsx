// The model and its reasoning: nestcn's picker over Nest's catalog, with the models the person
// switched off left out, and their starred ones.
import { ModelPicker as Picker } from "@/components/nestcn/model-picker";
import type { ModelProvider } from "@/components/nestcn/model-picker";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { iconOf } from "@/lib/providers-page";

import type { ModelSelection } from "nest";

import { effortOf, keyOf, modelsOf, selectionOf } from "./lib/model.ts";
import { toggleFavorite, useStore } from "./lib/store.ts";

const NONE: ReadonlyArray<ModelSelection> = [];

/** A provider's icon: its own where it came from the registry, else the one of its kind. */
export const ProviderLogo = ({ id }: { readonly id: string }) => {
  const provider = useStore((state) => state.providers?.providers.find((each) => each.id === id));
  return <ProviderIcon {...iconOf(provider ?? { id })} style={{ width: 16, height: 16 }} />;
};

/** The composer's model button: the provider's icon, the model, its reasoning. */
export const ModelPicker = ({
  model,
  onPick,
}: {
  readonly model: ModelSelection | undefined;
  readonly onPick: (model: ModelSelection) => void;
}) => {
  const catalog = useStore((state) => state.catalog);
  const favorites = useStore((state) => state.providers?.favorites ?? NONE);
  const saved = useStore((state) => state.providers?.providers);
  const models = modelsOf(catalog);
  const chosen = model === undefined ? undefined : keyOf(model);
  const providers = (catalog ?? []).map((entry): ModelProvider => ({
    id: entry.name,
    name: entry.label,
    icon: <ProviderLogo id={entry.name} />,
    color: saved?.find(({ id }) => id === entry.name)?.color,
    unavailable: entry.available ? undefined : "Not available",
    models: models
      .filter((each) => each.provider === entry.name && (!each.hidden || keyOf(each) === chosen))
      .map((each) => ({
        id: keyOf(each),
        name: each.label,
        efforts: each.efforts,
        defaultEffort: each.defaultEffort,
      })),
  }));
  return (
    <Picker
      providers={providers}
      value={
        model === undefined || chosen === undefined
          ? undefined
          : { model: chosen, effort: effortOf(model) }
      }
      onValueChange={(pick) => onPick(selectionOf(pick.model, pick.effort, model))}
      favorites={favorites.map(keyOf)}
      onFavoriteChange={toggleFavorite}
      disabled={catalog === undefined}
      align="start"
      title="Model and reasoning"
      className="text-muted-foreground hover:text-foreground"
    />
  );
};
