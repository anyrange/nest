// One trace: its spans over time, the one that is selected, and its logs.
import { useState } from "react";

import { LogExplorer } from "@/components/nestcn/log-explorer";
import { Notice } from "@/components/nestcn/notice";
import { RowLink } from "@/components/nestcn/row-link";
import { SpanDetails } from "@/components/nestcn/span-details";
import { TraceWaterfall } from "@/components/nestcn/trace-waterfall";
import { useNow } from "@/hooks/use-now";
import { formatClock, formatDay, spanLabel, toEpochMs } from "@/lib/telemetry";
import type { SpanDetail, TelemetryStatus, Trace } from "@nest/observability/Schemas";

import { viewOf, writePlace } from "../place.ts";
import { useAsk, useBeats, useLink, useNarrow, useSession } from "../session.tsx";
import { linkStyle, Problem, Section, Waiting } from "../ui.tsx";

/** After this long with nothing new a trace is taken for ended: a span is told of once it ends. */
const SETTLED = 60 * 60_000;
/** With something this new it is said to be going on. */
const GOING = 2 * 60_000;

/** The innermost of the first that failed, which says why the rest did; or the first span. */
const firstOf = ({ spans }: Trace): SpanDetail | undefined => {
  const failed = spans.filter(({ status }) => status === "error");
  const around = new Set(failed.map(({ parentSpanId }) => parentSpanId));
  return failed.find(({ spanId }) => !around.has(spanId)) ?? spans[0];
};

const Found = ({ trace, going }: { readonly trace: Trace; readonly going: boolean }) => {
  const { place, go } = useSession();
  const narrow = useNarrow();
  const link = useLink();
  const now = useNow(true, 60_000);
  const span = trace.spans.find(({ spanId }) => spanId === place.span) ?? firstOf(trace);
  const root = trace.spans.find(({ parentSpanId }) => parentSpanId === undefined) ?? trace.spans[0];
  const day = formatDay(trace.startNs, now);
  // Of the whole trace, as far as its spans agree.
  const said = (key: "run" | "thread" | "project") =>
    trace.spans.find((each) => each[key] !== undefined)?.[key];
  const [run, thread, project] = [said("run"), said("thread"), said("project")];
  return (
    <div className="flex min-w-0 flex-col gap-9">
      <dl className="-mt-3 flex min-w-0 flex-wrap gap-x-5 gap-y-1 text-[13px] [&_dt]:inline [&_dt]:text-muted-foreground [&>div]:min-w-0 [&>div]:truncate">
        {going ? (
          <div role="status" className="flex items-center gap-1.5 text-live-foreground">
            <span
              aria-hidden
              className="size-1.5 animate-[agent-pulse_1.6s_ease-in-out_infinite] rounded-full bg-live motion-reduce:animate-none"
            />
            Live
          </div>
        ) : null}
        <div>
          <dt>Began</dt>{" "}
          <dd className="inline tabular-nums">
            {day === undefined ? "" : `${day} `}
            {formatClock(trace.startNs).slice(0, 8)}
          </dd>
        </div>
        {project === undefined ? null : (
          <div>
            <dt>Project</dt> <dd className="inline">{project}</dd>
          </div>
        )}
        <div>
          <dt>{trace.services.length === 1 ? "Service" : "Services"}</dt>{" "}
          <dd className="inline">{trace.services.join(", ")}</dd>
        </div>
        {run === undefined ? null : (
          <div>
            <dt>Run</dt>{" "}
            <dd className="inline">
              <RowLink {...link(viewOf(place, "traces", { run }))} className={linkStyle}>
                {run}
              </RowLink>
            </dd>
          </div>
        )}
        {thread === undefined ? null : (
          <div>
            <dt>Thread</dt>{" "}
            <dd className="inline">
              <RowLink {...link(viewOf(place, "traces", { thread }))} className={linkStyle}>
                {thread}
              </RowLink>
            </dd>
          </div>
        )}
      </dl>
      <div className="grid min-w-0 items-start gap-x-8 gap-y-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <TraceWaterfall
          title={root === undefined ? undefined : spanLabel(root)}
          spans={trace.spans}
          selectedId={span?.spanId}
          onSelect={({ spanId }) => narrow({ span: spanId }, { replace: true })}
          truncated={trace.truncated}
          className="max-h-[60dvh] xl:max-h-[calc(100dvh-9rem)]"
        />
        {span === undefined ? null : (
          <SpanDetails
            key={span.spanId}
            span={span}
            traceStartNs={trace.startNs}
            hrefOfLink={({ traceId, spanId }) =>
              writePlace(viewOf(place, "trace", { id: traceId, span: spanId }))
            }
            onOpenLink={({ traceId, spanId }) =>
              go(viewOf(place, "trace", { id: traceId, span: spanId }))
            }
            actions={
              span.issue === undefined ? undefined : (
                <RowLink
                  {...link(viewOf(place, "issue", { id: span.issue }))}
                  className={`${linkStyle} shrink-0`}
                >
                  Its issue
                </RowLink>
              )
            }
            className="xl:max-h-[calc(100dvh-9rem)] xl:overflow-y-auto"
          />
        )}
      </div>
      <Section
        title="Logs"
        note={trace.logs.length === 0 ? undefined : trace.logs.length.toLocaleString()}
      >
        <LogExplorer
          // The newest first, as a list of logs is everywhere.
          logs={trace.logs.toReversed()}
          empty="No logs in this trace."
        />
      </Section>
    </div>
  );
};

export const TracePage = ({ status }: { readonly status: TelemetryStatus }) => {
  const { place, reload } = useSession();
  const id = place.id ?? "";
  const [settled, setSettled] = useState(false);
  const beats = useBeats({ traceId: id }, ["span", "log"], { soonest: 1500, enabled: !settled });
  const found = useAsk(
    id,
    async (client, signal) => {
      const trace = await client.trace(id, { signal });
      const quiet =
        trace === undefined
          ? 0
          : Date.now() - toEpochMs(trace.startNs) - Math.round(trace.durationNs / 1e6);
      setSettled(quiet > SETTLED);
      return { trace, quiet };
    },
    beats.soon,
  );
  const { trace, quiet = 0 } = found.data ?? {};
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Problem error={found.error} onRetry={reload} />
      {found.data === undefined ? (
        found.error === undefined ? (
          <Waiting className="h-96" />
        ) : null
      ) : trace === undefined ? (
        <Notice title="There is no such trace">
          It may not be written yet: a span is told of once it ends, and then it shows here. Or it
          is older than the {status.retentionDays} days that are kept.
        </Notice>
      ) : (
        <Found trace={trace} going={beats.connection === "open" && quiet < GOING} />
      )}
    </div>
  );
};
