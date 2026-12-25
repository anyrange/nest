import { useState } from "react";

import { ProviderModels } from "@/components/nestcn/provider-models";
import { samplePage } from "@/demos/providers";
import type { ProviderModel } from "@/lib/providers-page";

const more: ReadonlyArray<ProviderModel> = [
  "Atlas",
  "Birch",
  "Cedar",
  "Delta",
  "Ember",
  "Flint",
].map((name, index) => ({
  id: name.toLowerCase(),
  name: `${name} ${index + 1}`,
  contextWindow: 128_000,
  hidden: index > 2,
}));

function Models() {
  const [models, setModels] = useState([...(samplePage.providers[0]?.models ?? []), ...more]);
  const [favorites, setFavorites] = useState(samplePage.favorites.map(({ model }) => model));
  return (
    <ProviderModels
      models={models}
      favorites={favorites}
      onShownChange={(changed, shown) =>
        setModels((was) =>
          was.map((model) => (changed.includes(model) ? { ...model, hidden: !shown } : model)),
        )
      }
      onFavoriteChange={({ id }, favorite) =>
        setFavorites((was) => (favorite ? [...was, id] : was.filter((each) => each !== id)))
      }
      onAdd={(id) => setModels((was) => [...was, { id, name: id, custom: true }])}
      onMove={({ id }, by) =>
        setModels((was) => {
          const next = [...was];
          const from = next.findIndex((model) => model.id === id);
          next.splice(from + by, 0, ...next.splice(from, 1));
          return next;
        })
      }
      onRemove={({ id }) => setModels((was) => was.filter((model) => model.id !== id))}
    />
  );
}

export default { "Shown, starred and added": Models };
