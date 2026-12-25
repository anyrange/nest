import { useState } from "react";

import { SpanExplorer } from "@/components/nestcn/span-explorer";
import type { SpanFilters } from "@/components/nestcn/span-explorer";

import { facets, recent } from "./telemetry.ts";

function Spans() {
  const [filters, setFilters] = useState<SpanFilters>({ operation: "chat" });
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string>();
  const [size, setSize] = useState(12);
  const matching = recent.filter(
    (span) =>
      span.name.includes(query) &&
      (["service", "operation", "status", "model", "tool"] as const).every(
        (key) => filters[key] === undefined || span[key] === filters[key],
      ),
  );
  return (
    <SpanExplorer
      spans={matching.slice(0, size)}
      facets={facets}
      filters={filters}
      onFilter={(key, value) => setFilters({ ...filters, [key]: value })}
      query={query}
      onQueryChange={setQuery}
      selectedId={selected}
      onSelect={({ spanId }) => setSelected(spanId)}
      onMore={size < matching.length ? () => setSize(size + 12) : undefined}
    />
  );
}

const Loading = () => <SpanExplorer spans={[]} loading />;
const Empty = () => <SpanExplorer spans={[]} empty="No spans in the last hour." />;
const Failed = () => (
  <SpanExplorer spans={recent.slice(0, 3)} error="The server did not answer." onRetry={() => {}} />
);

export default {
  "With filters": Spans,
  Loading,
  "No spans": Empty,
  "The next page failed": Failed,
};
