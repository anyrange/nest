import { useState } from "react";

import { ServiceMap } from "@/components/nestcn/service-map";

import { edges, nodes } from "./telemetry.ts";

function Map() {
  const [selected, setSelected] = useState<string>();
  return (
    <ServiceMap
      nodes={nodes}
      edges={edges}
      selectedId={selected}
      onSelect={({ id }) => setSelected(id === selected ? undefined : id)}
    />
  );
}

const Empty = () => <ServiceMap nodes={[]} edges={[]} />;

export default { "Services, models and tools": Map, "No calls": Empty };
