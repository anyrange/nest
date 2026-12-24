import { ProviderRow } from "@/components/nestcn/provider-row";
import { useState } from "react";

function Rows() {
  const [on, setOn] = useState(true);
  return (
    <div className="flex flex-col gap-1.5">
      <ProviderRow.Root provider="claude" status={on ? "ready" : "off"}>
        <ProviderRow.Header className="pl-3">
          <ProviderRow.Trigger>
            <ProviderRow.Icon />
            <ProviderRow.Title>Claude Code</ProviderRow.Title>
            <ProviderRow.Detail>ada@example.com</ProviderRow.Detail>
            <ProviderRow.Status>62% left</ProviderRow.Status>
          </ProviderRow.Trigger>
          <ProviderRow.Toggle aria-label="Use Claude Code" onCheckedChange={setOn} />
        </ProviderRow.Header>
        <ProviderRow.Content>What there is to set of it.</ProviderRow.Content>
      </ProviderRow.Root>
    </div>
  );
}

const Statuses = () => (
  <div className="flex flex-col gap-1">
    {(
      [
        ["codex", "Codex", "signed_out"],
        ["gemini", "Gemini", "failed"],
        ["opencode", "OpenCode", "not_installed"],
        ["pi", "Pi", "off"],
      ] as const
    ).map(([provider, name, status]) => (
      <ProviderRow.Root key={provider} provider={provider} status={status} density="compact">
        <ProviderRow.Header>
          <ProviderRow.Icon />
          <ProviderRow.Title>{name}</ProviderRow.Title>
          <ProviderRow.Status />
        </ProviderRow.Header>
      </ProviderRow.Root>
    ))}
  </div>
);

export default { "Opens to its settings": Rows, "Compact, and how each stands": Statuses };
