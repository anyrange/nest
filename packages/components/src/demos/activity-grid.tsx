import { ActivityGrid } from "@/components/nestcn/activity-grid";

const DAY = 86_400_000;
const today = Math.floor(Date.now() / DAY) * DAY;

const days = Array.from({ length: 26 * 7 }, (_, index) => {
  const at = today - (26 * 7 - 1 - index) * DAY;
  const weekend = [0, 6].includes(new Date(at).getUTCDay());
  const wave = Math.sin(index / 13) + Math.sin(index * 2.3) + Math.sin(index * 5.1) * 0.8;
  return {
    date: new Date(at).toISOString().slice(0, 10),
    count: Math.max(0, Math.round((wave + 1.2) * (weekend ? 2 : 7))),
  };
});

const Runs = () => <ActivityGrid days={days} />;

export default { "Half a year of runs": Runs };
