import { ContextBreakdown, ContextMeter, ContextRing } from "@/components/nestcn/context-meter";
import { Button } from "@/components/ui/button";

const parts = [
  { name: "Files it read", tokens: 71_400 },
  { name: "Messages", tokens: 32_800 },
  { name: "Tool output", tokens: 18_100 },
  { name: "Tools", tokens: 11_900 },
  { name: "Instructions", tokens: 6200 },
];
const compact = (
  <Button size="sm" variant="outline" className="self-start">
    Compact now
  </Button>
);

const Breakdown = () => (
  <ContextBreakdown used={140_400} limit={200_000} parts={parts} className="max-w-sm">
    {compact}
  </ContextBreakdown>
);

const Meter = () => (
  <div className="flex flex-wrap items-center gap-6">
    <ContextMeter used={140_400} limit={200_000} parts={parts}>
      {compact}
    </ContextMeter>
    {[0.1, 0.45, 0.84, 0.97].map((value) => (
      <span key={value} className="flex items-center gap-2 text-[13px] tabular-nums">
        <ContextRing value={value} />
        {Math.round(value * 100)}%
      </span>
    ))}
  </div>
);

export default { "What fills it": Breakdown, "As a ring that opens": Meter };
