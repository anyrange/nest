import { useMemo, useState } from "react";

import { UsagePage } from "@/components/blocks/usage-page";
import { plans, providers, usedIn } from "@/demos/usage";

function Page() {
  const [days, setDays] = useState(30);
  const used = useMemo(() => usedIn(days), [days]);
  return <UsagePage providers={providers} used={used} plans={plans} days={days} onDays={setDays} />;
}

const NOTHING = { days: usedIn(30).days, rows: [] };
const Empty = () => (
  <UsagePage providers={providers} used={NOTHING} plans={[]} days={30} onDays={() => {}} />
);

export default { "The whole page": Page, "Nothing used yet": Empty };
