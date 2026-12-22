import { useEffect, useState } from "react";

import { Trace } from "@/components/nestcn/trace";
import type { TraceSpan } from "@/components/nestcn/trace";

const spans: ReadonlyArray<TraceSpan> = [
  { id: "1", label: "Thinking", kind: "model", start: 0, end: 4200 },
  { id: "2", label: "Read Workspace.ts", kind: "read", start: 4200, end: 4260 },
  { id: "3", label: "Read Git.ts", kind: "read", start: 4210, end: 4290 },
  { id: "4", label: "Search refs/heads", kind: "search", start: 4215, end: 4900 },
  { id: "5", label: "Thinking", kind: "model", start: 4900, end: 9100 },
  { id: "6", label: "Edit Workspace.ts", kind: "edit", start: 9100, end: 9180 },
  { id: "7", label: "pnpm typecheck", kind: "execute", start: 9200, end: 17_400, failed: true },
  { id: "8", label: "Thinking", kind: "model", start: 17_400, end: 19_800 },
  { id: "9", label: "Edit Git.ts", kind: "edit", start: 19_800, end: 19_870 },
  { id: "10", label: "pnpm test core", kind: "execute", start: 19_900, end: 41_200 },
];

const Done = () => <Trace spans={spans} onSelect={() => {}} />;

function Live() {
  const [now, setNow] = useState(21_000);
  useEffect(() => {
    const timer = setInterval(() => setNow((was) => (was > 40_000 ? 20_500 : was + 100)), 100);
    return () => clearInterval(timer);
  }, []);
  return (
    <Trace
      now={now}
      spans={spans.map((span) => (span.id === "10" ? { ...span, end: undefined } : span))}
    />
  );
}

export default { "A finished run": Done, "One that goes on": Live };
