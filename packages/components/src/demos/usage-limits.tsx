import { UsageLimits } from "@/components/nestcn/usage-limits";

const hour = 3_600_000;
const now = Date.now();

const Plans = () => (
  <div className="flex flex-col gap-8">
    <UsageLimits
      provider="claude"
      name="Claude Code"
      plan="Max"
      windows={[
        {
          id: "5h",
          label: "Session",
          usedPercent: 38,
          resetsAt: now + 2.2 * hour,
          lengthMs: 5 * hour,
        },
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 71,
          resetsAt: now + 78 * hour,
          lengthMs: 168 * hour,
        },
      ]}
    />
    <UsageLimits
      provider="codex"
      name="Codex"
      plan="Pro"
      windows={[
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 94,
          resetsAt: now + 9 * hour,
          lengthMs: 168 * hour,
        },
      ]}
    />
    <UsageLimits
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

export default { "Three plans": Plans };
