import { useState } from "react";

import { SpanDetails } from "@/components/nestcn/span-details";
import { TraceWaterfall } from "@/components/nestcn/trace-waterfall";

import { large, nanos, now, trace, workflow } from "./telemetry.ts";

/** A failover, a child run and an approval that took three hours, with the selected span beside it. */
function Run() {
  const [selected, setSelected] = useState(trace[7]?.spanId);
  const span = trace.find(({ spanId }) => spanId === selected);
  return (
    <div className="@container">
      <div className="grid items-start gap-6 @4xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <TraceWaterfall
          title="Fix the coupon total"
          spans={trace}
          selectedId={selected}
          onSelect={({ spanId }) => setSelected(spanId)}
          className="max-h-none"
        />
        {span === undefined ? null : (
          <SpanDetails
            span={span}
            traceStartNs={trace[0]?.startNs}
            className="max-h-[56rem] overflow-y-auto"
          />
        )}
      </div>
    </div>
  );
}

const Workflow = () => (
  <TraceWaterfall
    title="Review pull request 214"
    spans={workflow}
    nowNs={nanos(now)}
    defaultClosed={workflow.flatMap(({ name, spanId }) =>
      name.startsWith("review ") ? [spanId] : [],
    )}
  />
);

const Large = () => <TraceWaterfall title="Backfill summaries" spans={large} truncated />;

const Empty = () => <TraceWaterfall spans={[]} />;

export default {
  "A run with a failover and an approval": Run,
  "A workflow in progress": Workflow,
  "Thousands of spans": Large,
  "No spans": Empty,
};
