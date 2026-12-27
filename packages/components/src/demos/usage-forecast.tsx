import { UsageForecast } from "@/components/nestcn/usage-forecast";
import { seriesColor } from "@/lib/series";

const HOUR = 3_600_000;
const now = Date.now();
const week = { id: "7d", label: "Weekly", lengthMs: 168 * HOUR };

const Enough = () => (
  <UsageForecast
    color={seriesColor(1)}
    window={{ ...week, usedPercent: 38, resetsAt: now + 80 * HOUR }}
  />
);
const Short = () => (
  <UsageForecast
    color={seriesColor(2)}
    window={{ ...week, usedPercent: 74, resetsAt: now + 85 * HOUR }}
  />
);
const Early = () => (
  <UsageForecast window={{ ...week, usedPercent: 1, resetsAt: now + 167 * HOUR }} />
);

export default { "Lasts until it resets": Enough, "Runs out first": Short, "Just reset": Early };
