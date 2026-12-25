// What was logged, narrowed by its words and how bad it is.
import { LogExplorer } from "@/components/nestcn/log-explorer";
import type { Filter } from "@nest/observability/Schemas";

import { filterOf, viewOf, writePlace } from "../place.ts";
import { useBeats, useNarrow, usePages, useSession } from "../session.tsx";
import { Problem } from "../ui.tsx";
import { useQuery } from "../use-query.ts";

export const Logs = () => {
  const { place, go, reload } = useSession();
  const narrow = useNarrow();
  const [query, setQuery] = useQuery();
  const filter: Filter = {
    ...filterOf(place),
    ...(place.severity === undefined ? {} : { severity: place.severity }),
  };
  const { from: _from, to: _to, ...live } = filter;
  const beats = useBeats(live, ["log"]);
  const logs = usePages(
    JSON.stringify(filter),
    (client, page, signal) => client.logs({ ...filter, ...page }, { signal }),
    beats.soon,
  );
  const traceOf = (log: { readonly traceId?: string; readonly spanId?: string }) =>
    viewOf(place, "trace", {
      id: log.traceId ?? "",
      ...(log.spanId === undefined ? {} : { span: log.spanId }),
    });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Problem error={logs.outdated} onRetry={reload} />
      <LogExplorer
        logs={logs.items}
        query={query}
        onQueryChange={setQuery}
        severity={place.severity}
        onSeverityChange={(severity) => narrow({ severity })}
        hrefOfTrace={(log) => writePlace(traceOf(log))}
        onOpenTrace={(log) => go(traceOf(log))}
        empty={
          place.q === undefined && place.severity === undefined
            ? "No logs in this time."
            : "No logs match in this time."
        }
        loading={logs.loading}
        error={logs.error?.message}
        onRetry={logs.failedMore ? logs.more : reload}
        onMore={logs.more}
        className={logs.stale ? "opacity-50" : ""}
      />
    </div>
  );
};
