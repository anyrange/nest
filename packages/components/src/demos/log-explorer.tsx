import { useState } from "react";

import { LogExplorer } from "@/components/nestcn/log-explorer";
import { atLeast } from "@/lib/telemetry";
import type { Severity } from "@/lib/telemetry";

import { logs } from "./telemetry.ts";

function Logs() {
  const [query, setQuery] = useState("");
  const [severity, setSeverity] = useState<Severity>();
  const [size, setSize] = useState(8);
  const matching = logs.filter(
    (log) =>
      log.body.toLowerCase().includes(query.toLowerCase()) &&
      (severity === undefined || atLeast(log.severity, severity)),
  );
  return (
    <LogExplorer
      logs={matching.slice(0, size)}
      query={query}
      onQueryChange={setQuery}
      severity={severity}
      onSeverityChange={setSeverity}
      hrefOfTrace={({ traceId }) => `#trace/${traceId ?? ""}`}
      onMore={size < matching.length ? () => setSize(size + 8) : undefined}
    />
  );
}

const Loading = () => <LogExplorer logs={[]} loading />;
const Failed = () => <LogExplorer logs={[]} error="The server answered 503." onRetry={() => {}} />;

export default { "With search and severity": Logs, Loading, "They could not be read": Failed };
