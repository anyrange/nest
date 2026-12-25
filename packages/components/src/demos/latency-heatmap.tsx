import { useState } from "react";

import { LatencyHeatmap } from "@/components/nestcn/latency-heatmap";
import type { LatencySelection } from "@/components/nestcn/latency-heatmap";
import { Outliers } from "@/components/nestcn/outliers";

import { latency, outliers } from "./telemetry.ts";

const start = latency.buckets[38]?.startNs;
const slow: LatencySelection | undefined =
  start === undefined
    ? undefined
    : {
        from: new Date(Number(BigInt(start) / 1_000_000n)).toISOString(),
        to: new Date(Number(BigInt(start) / 1_000_000n) + 36 * 60_000).toISOString(),
        minMs: 15_000,
        maxMs: 160_000,
      };

/** An area of it, and what sets the spans in it apart. */
function Calls() {
  const [selection, setSelection] = useState(slow);
  return (
    <div className="flex flex-col gap-6">
      <LatencyHeatmap latency={latency} unit="call" selection={selection} onSelect={setSelection} />
      <Outliers
        factors={selection === undefined ? [] : outliers}
        selected={selection === undefined ? 0 : 184}
        baseline={3900}
        most={4}
        onFilter={() => {}}
      />
    </div>
  );
}

const Plain = () => <LatencyHeatmap latency={latency} defaultLines={false} height={140} />;

const Empty = () => <LatencyHeatmap latency={{ ...latency, buckets: [] }} />;

export default { "With an area selected": Calls, "Without percentiles": Plain, "No spans": Empty };
