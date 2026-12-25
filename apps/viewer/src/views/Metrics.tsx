// The metrics that were sent, and one of them over time.
import { SearchIcon } from "lucide-react";

import { RowLink } from "@/components/nestcn/row-link";
import { useNow } from "@/hooks/use-now";
import { plural } from "@/lib/agent-format";
import { formatClock, formatDay } from "@/lib/telemetry";
import { cn } from "@/lib/utils";
import type { Filter, MetricSeries } from "@nest/observability/Schemas";

import { DRAWN, formatValue, MetricChart, nameOf, namesOf, valueOf } from "../MetricChart.tsx";
import { changed } from "../place.ts";
import { boundsOf } from "../range.ts";
import { useAsk, useBeats, useLink, useSession } from "../session.tsx";
import { Nothing, Problems, Section, Waiting } from "../ui.tsx";
import { useQuery } from "../use-query.ts";

/** The most series there are asked for at once: what the API gives. */
const MOST = 500;

/** What is drawn of each kind: whether a sum starts over at each point is not told. */
const KINDS: { readonly [Kind in MetricSeries["kind"]]: string } = {
  gauge: "Value",
  sum: "Sum, as it was sent",
  histogram: "Average",
};

const lastOf = (series: MetricSeries) => {
  const point = series.points.at(-1);
  return point === undefined ? undefined : valueOf(point);
};

export const Metrics = () => {
  const { place, go } = useSession();
  const link = useLink();
  const now = useNow(true, 60_000);
  const [query, setQuery] = useQuery();
  const { from, to } = place.range;
  const filter: Filter = {
    from,
    ...(to === undefined ? {} : { to }),
    ...(place.service === undefined ? {} : { service: place.service }),
    limit: MOST,
  };
  const searched: Filter = { ...filter, ...(place.q === undefined ? {} : { q: place.q }) };
  // The stream tells nothing of metrics: what a run writes beside them says when to look.
  const beats = useBeats({}, ["span", "log"]);
  const all = useAsk(
    JSON.stringify(searched),
    (client, signal) => client.metrics(searched, { signal }),
    beats.later,
  );
  const names = [...Map.groupBy(all.data?.items ?? [], ({ name }) => name)].toSorted(
    ([left], [right]) => left.localeCompare(right),
  );
  const chosen = place.metric ?? names[0]?.[0];
  const one = useAsk(
    chosen === undefined ? undefined : JSON.stringify([filter, chosen]),
    async (client, signal) => {
      const { items } = await client.metrics({ ...filter, name: chosen ?? "" }, { signal });
      return {
        ...boundsOf(place.range, Date.now()),
        name: chosen,
        // The same color for the same series, whatever its value comes to.
        series: items
          .filter(({ points }) => points.length > 0)
          .toSorted((left, right) => nameOf(left).localeCompare(nameOf(right))),
      };
    },
    beats.later,
  );
  const [first] = one.data?.series ?? [];
  const called = namesOf(one.data?.series ?? []);

  if (all.data !== undefined && names.length === 0 && place.q === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <Problems errors={[all.error]} />
        <Nothing>No metrics in this time.</Nothing>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Problems errors={[all.error, one.error]} />
      {/* The list where there is no room for one beside the chart. */}
      <select
        aria-label="Metric"
        value={chosen ?? ""}
        onChange={(event) => go(changed(place, { metric: event.target.value }))}
        className="h-8 w-full min-w-0 truncate rounded-lg border-r-8 border-transparent bg-muted pl-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/70 xl:hidden pointer-coarse:h-10 pointer-coarse:text-base"
      >
        {[...new Set([...(chosen === undefined ? [] : [chosen]), ...names.map(([name]) => name)])]
          .toSorted((left, right) => left.localeCompare(right))
          .map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
      </select>
      <div className="flex min-w-0 flex-col gap-x-8 gap-y-7 xl:flex-row-reverse">
        {chosen === undefined ? null : (
          <Section
            title={chosen}
            note={first === undefined ? undefined : KINDS[first.kind]}
            stale={one.loading && one.data !== undefined}
            className="flex-1"
          >
            {one.data === undefined ? (
              <Waiting className="h-64" />
            ) : first === undefined ? (
              <Nothing>Nothing of it in this time.</Nothing>
            ) : (
              <>
                <MetricChart
                  series={one.data.series}
                  unit={first.unit}
                  start={one.data.start}
                  end={one.data.end}
                />
                {one.data.series.length <= DRAWN ? null : (
                  <p className="py-1 text-xs text-muted-foreground">
                    The first {DRAWN} of {one.data.series.length} are drawn. All are below.
                  </p>
                )}
                <table className="mt-3 w-full table-fixed border-collapse border-t border-border text-[13px]">
                  <thead className="text-xs text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="py-1.5 pl-1.5 text-left font-normal">Series</th>
                      <th className="w-24 py-1.5 pl-3 text-right font-normal">Last</th>
                      <th className="w-24 py-1.5 pl-3 text-right font-normal">At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {one.data.series.map((series, index) => {
                      const point = series.points.at(-1);
                      const value = lastOf(series);
                      return (
                        <tr
                          key={`${series.kind} ${series.unit ?? ""} ${nameOf(series)}`}
                          className="border-b border-border/60 align-baseline"
                        >
                          <th
                            scope="row"
                            className="py-2 pl-1.5 text-left font-normal wrap-anywhere"
                          >
                            {called[index]}
                          </th>
                          <td className="py-2 pl-3 text-right tabular-nums">
                            {value === undefined ? null : formatValue(value, series.unit)}
                          </td>
                          <td className="py-2 pl-3 text-right text-xs text-muted-foreground tabular-nums">
                            {point === undefined
                              ? null
                              : (formatDay(point.timeNs, now) ??
                                formatClock(point.timeNs).slice(0, 8))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}
          </Section>
        )}
        <div className="hidden min-w-0 xl:block xl:w-72 xl:shrink-0">
          <label className="mb-2 flex h-8 items-center gap-2 rounded-lg bg-muted px-2.5 text-[13px] text-muted-foreground focus-within:ring-2 focus-within:ring-ring/70 pointer-coarse:h-10">
            <SearchIcon aria-hidden className="size-3.5 shrink-0" />
            <input
              type="search"
              aria-label="Search metrics"
              placeholder="Search metrics"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
            />
          </label>
          {all.data === undefined ? (
            <Waiting className="h-64" />
          ) : names.length === 0 ? (
            <Nothing>No metric has this in its name.</Nothing>
          ) : (
            <ul aria-label="Metrics" className="text-[13px]">
              {names.map(([name, series]) => {
                const [only] = series;
                const value = only === undefined ? undefined : lastOf(only);
                return (
                  <li key={name}>
                    <RowLink
                      {...link(changed(place, { metric: name }))}
                      aria-current={name === chosen ? "true" : undefined}
                      title={name}
                      className={cn(
                        "flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2 outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:min-h-10",
                        name === chosen && "bg-accent hover:bg-accent",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {series.length > 1
                          ? plural(series.length, "series", "series")
                          : value === undefined
                            ? null
                            : formatValue(value, only?.unit)}
                      </span>
                    </RowLink>
                  </li>
                );
              })}
            </ul>
          )}
          {all.data?.next === undefined ? null : (
            <p className="py-2 text-xs text-muted-foreground">
              There are more than {MOST} series. Search for the others.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
