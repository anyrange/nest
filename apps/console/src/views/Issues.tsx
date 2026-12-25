// The errors there were, put together by what they are of.
import { SearchIcon } from "lucide-react";

import { IssuesList } from "@/components/nestcn/issues-list";
import { RowLink } from "@/components/nestcn/row-link";
import { cn } from "@/lib/utils";
import type { IssueFilter } from "@nest/observability/Schemas";

import { adviceOf, useIssueActions } from "../issues.ts";
import { changed, viewOf, writePlace } from "../place.ts";
import { useBeats, useLink, usePages, useSession } from "../session.tsx";
import { Problem } from "../ui.tsx";
import { useQuery } from "../use-query.ts";

const STATES = [
  [undefined, "All"],
  ["open", "Open"],
  ["regressed", "Regressed"],
  ["resolved", "Resolved"],
  ["ignored", "Ignored"],
] as const;

export const Issues = () => {
  const { place, go, reload } = useSession();
  const link = useLink();
  const [query, setQuery] = useQuery();
  const { from, to } = place.range;
  const narrowed: IssueFilter = {
    ...(place.service === undefined ? {} : { service: place.service }),
    ...(place.q === undefined ? {} : { q: place.q }),
  };
  const filter: IssueFilter = {
    ...narrowed,
    from,
    ...(to === undefined ? {} : { to }),
    ...(place.state === undefined ? {} : { state: place.state }),
  };
  const beats = useBeats(narrowed, ["issue"]);
  const issues = usePages(
    JSON.stringify(filter),
    (client, page, signal) => client.issues({ ...filter, ...page }, { signal }),
    beats.soon,
  );
  const { busyId, error, ...actions } = useIssueActions();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">
        <label className="flex h-8 min-w-48 flex-1 items-center gap-2 rounded-lg bg-muted px-2.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/70 pointer-coarse:h-10">
          <SearchIcon aria-hidden className="size-3.5 shrink-0" />
          <input
            type="search"
            aria-label="Search issues"
            placeholder="Search issues"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
          />
        </label>
        <nav aria-label="Status" className="min-w-0 overflow-x-auto [scrollbar-width:none]">
          <ul className="flex gap-0.5">
            {STATES.map(([state, label]) => (
              <li key={label} className="shrink-0">
                <RowLink
                  {...link(changed(place, { state }))}
                  aria-current={place.state === state ? "true" : undefined}
                  className={cn(
                    "flex h-8 items-center rounded-lg px-2.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:h-10",
                    place.state === state && "bg-accent text-foreground",
                  )}
                >
                  {label}
                </RowLink>
              </li>
            ))}
          </ul>
        </nav>
      </div>
      {place.project === undefined ? null : (
        <p className="text-[13px] text-muted-foreground">
          These are the issues of every project: Nest cannot narrow them to one.
        </p>
      )}
      <Problem error={issues.outdated} onRetry={reload} />
      {error === undefined ? null : (
        <Problem error={error}>
          {adviceOf(error) === undefined ? null : ` ${adviceOf(error)}`}
        </Problem>
      )}
      <IssuesList
        issues={issues.items}
        hrefOf={(issue) => writePlace(viewOf(place, "issue", { id: issue.id }))}
        onSelect={(issue) => go(viewOf(place, "issue", { id: issue.id }))}
        busyId={busyId}
        {...actions}
        empty={
          place.state === undefined && place.q === undefined
            ? "No issues in this time."
            : "No issues match in this time."
        }
        loading={issues.loading}
        error={issues.error?.message}
        onRetry={issues.failedMore ? issues.more : reload}
        onMore={issues.more}
        className={cn("border-t border-border", issues.stale && "opacity-50")}
      />
    </div>
  );
};
