// Every span there is: how long they took over time, what sets an area of that apart, and the
// spans, narrowed by what they have.
import { LatencyHeatmap } from "@/components/nestcn/latency-heatmap";
import { Outliers } from "@/components/nestcn/outliers";
import { SpanExplorer } from "@/components/nestcn/span-explorer";
import type { SpanFilters } from "@/components/nestcn/span-explorer";
import type { Filter } from "@nest/observability/Schemas";

import { filterOf, viewOf, writePlace } from "../place.ts";
import type { Place } from "../place.ts";
import { useAsk, useBeats, useNarrow, usePages, useSession } from "../session.tsx";
import { Problem, Section, Waiting } from "../ui.tsx";
import { useQuery } from "../use-query.ts";

const FACETS = [
  ["operation", "Operation"],
  ["status", "Status"],
  ["model", "Model"],
  ["tool", "Tool"],
  ["service", "Service"],
  ["project", "Project"],
  ["name", "Name"],
] as const;
/** What a link may narrow to beside them. */
const OTHERS = ["provider", "run", "thread", "issue"] as const;
const COLUMNS = [...FACETS.map(([key]) => key), ...OTHERS];
type Column = (typeof COLUMNS)[number];
const isColumn = (key: string): key is Column => COLUMNS.some((column) => column === key);

const LABELS: { readonly [key: string]: string | undefined } = Object.fromEntries(FACETS);

/** The attributes that are columns too, by the names OpenTelemetry has for them. */
const ATTRIBUTES: { readonly [key: string]: Column | undefined } = {
  "gen_ai.operation.name": "operation",
  "gen_ai.request.model": "model",
  "gen_ai.tool.name": "tool",
  "gen_ai.provider.name": "provider",
  "gen_ai.conversation.id": "thread",
  "nest.project": "project",
  "nest.run.id": "run",
};

const cut = (pair: string) => {
  const at = pair.indexOf("=");
  return [pair.slice(0, at), pair.slice(at + 1)] as const;
};

const filtersOf = (place: Place): SpanFilters => ({
  ...Object.fromEntries(COLUMNS.map((key) => [key, place[key]])),
  ...Object.fromEntries(place.attr.map(cut)),
});

export const Traces = () => {
  const { place, go, reload } = useSession();
  const narrow = useNarrow();
  const [query, setQuery] = useQuery();
  const { area } = place;
  const filter = filterOf(place);
  const within: Filter = area === undefined ? filter : { ...filter, ...area };
  const { from: _from, to: _to, ...live } = filter;
  const beats = useBeats(live, ["span"]);

  const latency = useAsk(
    JSON.stringify(filter),
    (client, signal) => client.latency(filter, { signal }),
    beats.later,
  );
  const outliers = useAsk(
    area === undefined ? undefined : JSON.stringify(within),
    (client, signal) =>
      client.outliers(
        {
          ...within,
          baseFrom: place.range.from,
          baseTo: place.range.to ?? "now",
        },
        { signal },
      ),
  );
  const facets = useAsk(
    JSON.stringify(within),
    (client, signal) => client.facets(within, { keys: FACETS.map(([key]) => key), signal }),
    beats.later,
  );
  const spans = usePages(
    JSON.stringify(within),
    (client, page, signal) => client.spans({ ...within, ...page }, { signal }),
    beats.soon,
  );

  const setFilter = (key: string, value: string | undefined) => {
    if (key === "status") {
      narrow({
        status: value === "ok" || value === "error" || value === "unset" ? value : undefined,
      });
    } else if (isColumn(key)) {
      narrow({ [key]: value });
    } else {
      const others = place.attr.filter((pair) => cut(pair)[0] !== key);
      narrow({ attr: value === undefined ? others : [...others, `${key}=${value}`] });
    }
  };
  const chart = latency.error ?? facets.error ?? spans.outdated;
  const filters = filtersOf(place);
  const counted = (facets.data ?? []).flatMap(({ key, values }) =>
    values.length === 0 ? [] : [{ key, label: LABELS[key], values }],
  );

  return (
    <div className="flex min-w-0 flex-col gap-7">
      {/* What the list itself could not read it says where its rows would be. */}
      {chart === undefined || spans.error !== undefined ? null : (
        <Problem error={chart} onRetry={reload} />
      )}
      {latency.data === undefined ? (
        latency.error === undefined ? (
          <Waiting className="h-56" />
        ) : null
      ) : (
        <LatencyHeatmap
          latency={latency.data}
          selection={area}
          height={130}
          className={latency.loading ? "opacity-50" : ""}
          onSelect={(next) => {
            if (next === undefined) {
              narrow({ area: undefined });
            } else {
              const { maxMs, ...rest } = next;
              narrow({ area: { ...rest, ...(maxMs === undefined ? {} : { maxMs }) } });
            }
          }}
        />
      )}
      {area === undefined ? null : (
        <Section title="What sets the selection apart">
          {outliers.error === undefined ? (
            outliers.data === undefined ? (
              <Waiting className="h-40" />
            ) : (
              <Outliers
                {...outliers.data}
                loading={outliers.loading}
                most={6}
                onFilter={({ key, value }) => setFilter(ATTRIBUTES[key] ?? key, value)}
              />
            )
          ) : (
            <Problem error={outliers.error} onRetry={reload} />
          )}
        </Section>
      )}
      <SpanExplorer
        spans={spans.items}
        facets={[
          ...counted,
          // What is filtered by stays there, and keeps its name, where nothing matches it.
          ...Object.entries(filters).flatMap(([key, value]) =>
            value === undefined ||
            LABELS[key] === undefined ||
            counted.some((facet) => facet.key === key)
              ? []
              : [{ key, label: LABELS[key], values: [{ value, count: 0 }] }],
          ),
        ]}
        filters={filters}
        onFilter={setFilter}
        query={query}
        onQueryChange={setQuery}
        hrefOf={(span) =>
          writePlace(viewOf(place, "trace", { id: span.traceId, span: span.spanId }))
        }
        onSelect={(span) => go(viewOf(place, "trace", { id: span.traceId, span: span.spanId }))}
        empty="No spans match in this time."
        loading={spans.loading}
        error={spans.error?.message}
        onRetry={spans.failedMore ? spans.more : reload}
        onMore={spans.more}
        className={spans.stale ? "opacity-50" : ""}
      />
    </div>
  );
};
