import { useState } from "react";

import { ProviderRow } from "@/components/nestcn/provider-row";

const all = [
  ["claude", "Claude Code", "2.1.358", "ready"],
  ["codex", "Codex", "0.179.0", "checking"],
  ["antigravity", "Antigravity", "1.6.4", "signed_out"],
  ["opencode", "OpenCode", undefined, "not_installed"],
] as const;

function Rows() {
  const [open, setOpen] = useState<string>("claude");
  const [off, setOff] = useState<ReadonlyArray<string>>([]);
  return (
    <div className="flex max-w-64 flex-col gap-0.5 rounded-2xl bg-card p-1.5">
      {all.map(([provider, name, version, status]) => (
        <ProviderRow.Root
          key={provider}
          provider={provider}
          status={off.includes(provider) ? "off" : status}
          active={open === provider}
        >
          <ProviderRow.Trigger onClick={() => setOpen(provider)}>
            <ProviderRow.Icon />
            <ProviderRow.Body>
              <ProviderRow.Title>{name}</ProviderRow.Title>
              <ProviderRow.Version>{version}</ProviderRow.Version>
              <ProviderRow.Status />
            </ProviderRow.Body>
          </ProviderRow.Trigger>
          <ProviderRow.Toggle
            aria-label={`Use ${name}`}
            onCheckedChange={(on) =>
              setOff((was) => (on ? was.filter((id) => id !== provider) : [...was, provider]))
            }
          />
        </ProviderRow.Root>
      ))}
    </div>
  );
}

export default { "Press one to open it": Rows };
