import { UsageGauge } from "@/components/nestcn/usage-gauge";

const Plan = () => (
  <UsageGauge
    source="Your Plus plan"
    credits="0 credits"
    windows={[
      { id: "5h", label: "5-hour limit", usedPercent: 42 },
      { id: "7d", label: "Weekly limit", usedPercent: 84 },
    ]}
  >
    <a
      href="https://chatgpt.com/codex/settings/usage"
      className="block rounded-md px-2 py-1.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70"
    >
      Manage usage
    </a>
  </UsageGauge>
);

export default { "Two limits": Plan };
