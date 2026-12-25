// What models and tools did and cost, what is wrong, and how long the calls of models took.
import { Notice } from "@/components/nestcn/notice";
import { IssuesList } from "@/components/nestcn/issues-list";
import { LatencyHeatmap } from "@/components/nestcn/latency-heatmap";
import { RowLink } from "@/components/nestcn/row-link";
import { formatCost, formatTokens, plural } from "@/lib/agent-format";
import { compareNs } from "@/lib/telemetry";
import type { AiView, Filter, TelemetryStatus } from "@nest/observability/Schemas";

import { filterOf, viewOf, writePlace } from "../place.ts";
import { useAsk, useBeats, useLink, useSession } from "../session.tsx";
import { linkStyle, Nothing, Problems, Section, Totals, Waiting } from "../ui.tsx";
import type { TotalRow } from "../ui.tsx";

type Models = AiView["models"];

const sumOf = (models: Models) => ({
  calls: models.reduce((sum, each) => sum + each.calls, 0),
  errors: models.reduce((sum, each) => sum + each.errors, 0),
  input: models.reduce((sum, each) => sum + each.inputTokens, 0),
  output: models.reduce((sum, each) => sum + each.outputTokens, 0),
  cost: models.reduce((sum, each) => sum + each.cost, 0),
});

/** The projects whose calls are added up: each is a question of its own. */
const PROJECTS = 6;
const TOOLS = 8;
const ISSUES = 5;

const Figure = ({
  label,
  value,
  note,
}: {
  readonly label: string;
  readonly value: string;
  readonly note?: string | undefined;
}) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="mt-0.5 text-2xl font-medium tracking-tight tabular-nums">{value}</dd>
    {note === undefined ? null : (
      <dd className="mt-0.5 truncate text-xs text-muted-foreground">{note}</dd>
    )}
  </div>
);

export const Overview = ({ status }: { readonly status: TelemetryStatus }) => {
  const { place, go } = useSession();
  const link = useLink();
  const filter = filterOf(place);
  const beats = useBeats(place.service === undefined ? {} : { service: place.service }, [
    "span",
    "issue",
  ]);
  const key = JSON.stringify(filter);

  const ai = useAsk(key, (client, signal) => client.ai(filter, { signal }), beats.later);
  const calls: Filter = { ...filter, operation: "chat" };
  const latency = useAsk(key, (client, signal) => client.latency(calls, { signal }), beats.later);
  const projects = useAsk(
    place.project === undefined ? key : undefined,
    async (client, signal) => {
      const [facet] = await client.facets(calls, { keys: ["project"], signal });
      const values = facet?.values ?? [];
      return {
        rows: await Promise.all(
          values.slice(0, PROJECTS).map(async ({ value }) => ({
            project: value,
            ...sumOf((await client.ai({ ...filter, project: value }, { signal })).models),
          })),
        ),
        more: Math.max(0, values.length - PROJECTS),
      };
    },
    beats.later,
  );
  // An issue is open or has come back, and one question is of one of them.
  const issues = useAsk(
    key,
    async (client, signal) => {
      const { from, to, service, project } = filter;
      const asked = {
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(service === undefined ? {} : { service }),
        ...(project === undefined ? {} : { project }),
        limit: ISSUES + 1,
      };
      const pages = await Promise.all(
        (["open", "regressed"] as const).map((state) =>
          client.issues({ ...asked, state }, { signal }),
        ),
      );
      const all = pages
        .flatMap(({ items }) => items)
        .toSorted((left, right) => compareNs(right.lastSeenNs, left.lastSeenNs));
      return { items: all.slice(0, ISSUES), more: all.length > ISSUES };
    },
    beats.soon,
  );

  const total = sumOf(ai.data?.models ?? []);
  const spansOf = (more: Parameters<typeof viewOf>[2]) => link(viewOf(place, "traces", more));
  const models = (ai.data?.models ?? [])
    .toSorted((left, right) => right.cost - left.cost || right.calls - left.calls)
    .map((row): TotalRow => ({
      id: `${row.provider}/${row.model}`,
      name: row.model,
      note: row.provider,
      calls: row.calls,
      errors: row.errors,
      p95: row.p95,
      tokens: row.inputTokens + row.outputTokens,
      cost: row.cost,
      ...spansOf({
        model: row.model,
        ...(row.provider === "" ? {} : { provider: row.provider }),
        operation: "chat",
      }),
    }));
  const tools = (ai.data?.tools ?? []).slice(0, TOOLS).map((row): TotalRow => ({
    id: row.tool,
    name: row.tool,
    calls: row.calls,
    errors: row.errors,
    p95: row.p95,
    ...spansOf({ tool: row.tool }),
  }));
  const moreTools = (ai.data?.tools.length ?? 0) - TOOLS;

  return (
    <div className="flex min-w-0 flex-col gap-9">
      <Problems errors={[ai.error, latency.error, projects.error, issues.error]} />
      {status.dropped === 0 ? null : (
        <Notice tone="warning" title={`${plural(status.dropped, "record")} not kept`}>
          More came at once than could be written, since this Nest started. What is shown may lack
          some of it.
        </Notice>
      )}

      {ai.data === undefined ? (
        ai.error === undefined ? (
          <Waiting className="h-16" />
        ) : null
      ) : (
        <dl
          aria-busy={ai.loading}
          className={`grid grid-cols-2 gap-x-6 gap-y-4 transition-opacity sm:grid-cols-4 ${ai.loading ? "opacity-50" : ""}`}
        >
          <Figure label="Cost" value={formatCost(total.cost)} />
          <Figure
            label="Tokens"
            value={formatTokens(total.input + total.output)}
            note={`${formatTokens(total.input)} in, ${formatTokens(total.output)} out`}
          />
          <Figure label="Model calls" value={total.calls.toLocaleString()} />
          <Figure
            label="Failed model calls"
            value={total.errors.toLocaleString()}
            note={
              total.calls === 0
                ? undefined
                : `${((total.errors / total.calls) * 100).toFixed(1)}% of them`
            }
          />
        </dl>
      )}

      <Section
        title="Open issues"
        stale={issues.loading && issues.data !== undefined}
        actions={
          <RowLink {...link(viewOf(place, "issues"))} className={linkStyle}>
            All issues
          </RowLink>
        }
      >
        <IssuesList
          issues={issues.data?.items ?? []}
          loading={issues.loading && issues.data === undefined}
          hrefOf={(issue) => writePlace(viewOf(place, "issue", { id: issue.id }))}
          onSelect={(issue) => go(viewOf(place, "issue", { id: issue.id }))}
          empty="No open issues in this time."
          className="border-t border-border"
        />
      </Section>

      <Section title="How long models took" stale={latency.loading && latency.data !== undefined}>
        {latency.data === undefined ? (
          latency.error === undefined ? (
            <Waiting className="h-64" />
          ) : null
        ) : (
          <LatencyHeatmap
            latency={latency.data}
            unit="call"
            height={160}
            empty="No calls of models in this time."
            // An area is looked into where the spans are.
            onSelect={(area) => {
              if (area !== undefined) {
                const { maxMs, ...rest } = area;
                go(
                  viewOf(place, "traces", {
                    operation: "chat",
                    area: { ...rest, ...(maxMs === undefined ? {} : { maxMs }) },
                  }),
                );
              }
            }}
          />
        )}
      </Section>

      <div className="grid min-w-0 gap-x-10 gap-y-9 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-9">
          <Section title="Models" stale={ai.loading && ai.data !== undefined}>
            {ai.data === undefined ? (
              <Waiting className="h-40" />
            ) : (
              <Totals heading="Model" rows={models} empty="No calls of models in this time." />
            )}
          </Section>
          {place.project === undefined ? (
            <Section title="Projects" stale={projects.loading && projects.data !== undefined}>
              {projects.data === undefined ? (
                <Waiting className="h-40" />
              ) : (
                <>
                  <Totals
                    heading="Project"
                    empty="No project called a model in this time."
                    rows={projects.data.rows.map(({ project, input, output, ...row }) => ({
                      ...row,
                      id: project,
                      name: project,
                      tokens: input + output,
                      ...link({ ...place, project }),
                    }))}
                  />
                  {projects.data.more === 0 ? null : (
                    <p className="py-2 text-xs text-muted-foreground">
                      The {PROJECTS} with the most calls. {plural(projects.data.more, "other")} in
                      the menu above.
                    </p>
                  )}
                </>
              )}
            </Section>
          ) : null}
        </div>
        <Section title="Tools" stale={ai.loading && ai.data !== undefined}>
          {ai.data === undefined ? (
            <Waiting className="h-40" />
          ) : (
            <>
              <Totals heading="Tool" rows={tools} empty="No tool was used in this time." />
              {moreTools <= 0 ? null : (
                <p className="py-2 text-xs text-muted-foreground">
                  The {TOOLS} used most, of {ai.data.tools.length}.
                </p>
              )}
            </>
          )}
        </Section>
      </div>
      {ai.data !== undefined && ai.data.models.length === 0 && ai.data.tools.length === 0 ? (
        <Nothing>Nothing ran in this time. Try a longer one.</Nothing>
      ) : null}
    </div>
  );
};
