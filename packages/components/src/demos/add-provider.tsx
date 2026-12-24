import { useState } from "react";

import { AddProvider } from "@/components/blocks/add-provider";
import { Button } from "@/components/ui/button";
import { browse, samplePage } from "@/demos/providers";

function Add() {
  const [added, setAdded] = useState<ReadonlyArray<string>>([]);
  return (
    <div className="flex items-center gap-3 text-[13px]">
      <AddProvider
        kinds={samplePage.kinds}
        taken={["claude", ...added]}
        used={["claude"]}
        takes={samplePage.takes}
        onAdd={({ id }) => setAdded((was) => [...was, id])}
        onBrowse={browse}
        onPick={({ id }) => setAdded((was) => [...was, id])}
      >
        <Button size="sm" variant="outline">
          Add provider
        </Button>
      </AddProvider>
      <span className="text-muted-foreground">{added.join(", ")}</span>
    </div>
  );
}

export default { "Provider, identity, config": Add };
