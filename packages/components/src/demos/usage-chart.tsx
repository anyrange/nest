import { UsageChart } from "@/components/nestcn/usage-chart";
import { providers, usedIn } from "@/demos/usage";
import { formatCost } from "@/lib/agent-format";
import { providerColors } from "@/lib/usage";

const { days, rows } = usedIn(30);
const colors = providerColors(providers.map(({ id }) => id));
const series = providers
  .slice(0, 3)
  .map(({ id, name }) => ({ id, name, color: colors.get(id) ?? "" }));
const periods = days.map((day) => ({
  day,
  values: Object.fromEntries(
    series.map(({ id }) => [
      id,
      rows.reduce(
        (sum, row) => (row.day === day && row.provider === id ? sum + (row.cost ?? 0) : sum),
        0,
      ),
    ]),
  ),
}));

const Amount = () => <UsageChart periods={periods} series={series} format={formatCost} />;
const Share = () => <UsageChart share periods={periods} series={series} format={formatCost} />;
const Picked = () => (
  <UsageChart focus="claude" periods={periods} series={series} format={formatCost} />
);

export default { "What each day cost": Amount, "Split of each day": Share, "One picked": Picked };
