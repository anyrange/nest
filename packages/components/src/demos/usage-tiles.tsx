import { UsageTiles } from "@/components/nestcn/usage-tiles";

const hour = 3_600_000;
const now = Date.now();

const Panel = () => (
  <div className="max-w-72 divide-y divide-border border-y">
    <UsageTiles
      provider="claude"
      name="Claude"
      defaultOpen
      windows={[
        {
          id: "5h",
          label: "Session",
          usedPercent: 17,
          resetsAt: now + 0.5 * hour,
          lengthMs: 5 * hour,
        },
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 3,
          resetsAt: now + 24 * hour,
          lengthMs: 168 * hour,
        },
        {
          id: "fable",
          label: "Fable",
          usedPercent: 0,
          resetsAt: now + 24 * hour,
          lengthMs: 168 * hour,
        },
      ]}
    />
    <UsageTiles
      provider="codex"
      name="Codex"
      windows={[
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 71,
          resetsAt: now + 78 * hour,
          lengthMs: 168 * hour,
        },
      ]}
    />
    <UsageTiles
      provider="antigravity"
      name="Antigravity"
      windows={[
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 26,
          resetsAt: now + 110 * hour,
          lengthMs: 168 * hour,
        },
      ]}
    />
  </div>
);

export default { "Three plans": Panel };
