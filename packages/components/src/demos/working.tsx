import { useState } from "react";

import { Working } from "@/components/nestcn/working";

function Running() {
  const [since] = useState(() => Date.now() - 72_000);
  return <Working since={since} detail="Esc to stop" />;
}

function Words() {
  const [since] = useState(() => Date.now() - 4000);
  return (
    <div className="flex flex-col gap-3">
      <Working since={since}>Running the tests</Working>
      <Working>Waiting for 2 threads</Working>
      <Working>Queued after the current turn</Working>
    </div>
  );
}

export default { "With a clock": Running, "In its own words": Words };
