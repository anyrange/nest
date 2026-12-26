import { useState } from "react";

import { ProviderRow } from "@/components/nestcn/provider-row";

const all = [
  ["claude", "Claude Code", "2.1.358", "ready"],
  ["codex", "Codex", "0.179.0", "checking"],
  ["antigravity", "Antigravity", "1.6.4", "signed_out"],
  ["opencode", "OpenCode", undefined, "not_installed"],
] as const;

function Rows() {
  const [open, setOpen] = useState<string>();
  const [off, setOff] = useState<ReadonlyArray<string>>([]);
  return (
    <div className="flex max-w-lg flex-col divide-y divide-border overflow-hidden rounded-2xl bg-card">
      {all.map(([provider, name, version, status]) => (
        <div key={provider}>
          <ProviderRow.Root
            provider={provider}
            status={off.includes(provider) ? "off" : status}
            open={open === provider}
          >
            <ProviderRow.Trigger onClick={() => setOpen(open === provider ? undefined : provider)}>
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
            <ProviderRow.Chevron />
          </ProviderRow.Root>
          {open === provider ? (
            <p className="px-4 pb-4 text-[13px] text-muted-foreground">What there is to set.</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export default { "Press one to open it": Rows };
