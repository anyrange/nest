import { AgentIcon, statusLabel } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";

const statuses: ReadonlyArray<AgentStatus> = [
  "running",
  "waiting",
  "queued",
  "done",
  "failed",
  "stopped",
];

const Statuses = () => (
  <ul className="flex flex-wrap gap-x-6 gap-y-3">
    {statuses.map((status, index) => (
      <li key={status} className="flex items-center gap-2.5 text-[13px]">
        <AgentIcon
          of={["claude", "codex", "antigravity", "opencode", "grok", "pi"][index]}
          status={status}
        />
        {statusLabel(status)}
      </li>
    ))}
  </ul>
);

const providers = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["gemini", "Gemini"],
  ["opencode", "OpenCode"],
  ["grok", "Grok"],
  ["cursor", "Cursor"],
  ["muse", "Muse"],
  ["kiro", "Kiro"],
  ["pi", "Pi"],
  ["some-acp-agent", "Any other"],
] as const;

const Providers = () => (
  <ul className="grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-4">
    {providers.map(([of, name]) => (
      <li key={of} className="flex items-center gap-2.5">
        <AgentIcon of={of} className="size-5" />
        {name}
      </li>
    ))}
  </ul>
);

export default { "Every status": Statuses, Providers };
