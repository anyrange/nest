import { useState } from "react";

import { EnvironmentList, EnvironmentMap } from "@/components/nestcn/environment-map";
import type { Environment, LinkedMachine } from "@/components/nestcn/environment-map";

const environments: ReadonlyArray<Environment> = [
  {
    id: "cloud",
    name: "cloud-runner",
    kind: "cloud",
    state: "connecting",
    detail: "Reconnecting",
    routes: [{ name: "Public", state: "offline" }],
  },
  {
    id: "studio",
    name: "studio",
    kind: "laptop",
    state: "connected",
    routes: [
      { name: "LAN", state: "standby" },
      { name: "Tailscale", state: "in-use" },
    ],
    links: [
      { to: "mini", access: "Full access" },
      { to: "old", access: "Read only", offline: true },
    ],
  },
  {
    id: "build",
    name: "build-box",
    kind: "server",
    state: "connected",
    routes: [{ name: "SSH", state: "in-use" }],
    links: [{ to: "mini", access: "Full access" }],
  },
];

const machines: ReadonlyArray<LinkedMachine> = [
  { id: "mini", name: "mac-mini", kind: "desktop", detail: "Full access" },
  { id: "old", name: "old-laptop", kind: "laptop", offline: true },
];

function Map() {
  const [selected, setSelected] = useState<string>();
  return (
    <EnvironmentMap
      environments={environments}
      machines={machines}
      selectedId={selected}
      onSelect={(id) => setSelected(id === selected ? undefined : id)}
      onLink={() => {}}
    />
  );
}

const List = () => <EnvironmentList environments={environments} machines={machines} />;

export default { "A map": Map, "The same as a list": List };
