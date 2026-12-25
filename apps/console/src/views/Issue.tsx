// One issue: what it is, how often it was seen, where it was thrown, and the last traces it was in.
import { BellOffIcon, CheckIcon, UndoIcon } from "lucide-react";
import { useRef } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { Trend } from "@/components/nestcn/issues-list";
import { LogExplorer } from "@/components/nestcn/log-explorer";
import { Notice } from "@/components/nestcn/notice";
import { RowLink } from "@/components/nestcn/row-link";
import { ScrollBox } from "@/components/nestcn/scroll-box";
import { SpanExplorer } from "@/components/nestcn/span-explorer";
import { Button } from "@/components/ui/button";
import { useNow } from "@/hooks/use-now";
import { formatAgo } from "@/lib/agent-format";
import { formatClock, formatDay, toEpochMs } from "@/lib/telemetry";
import type { IssueDetail, IssueStatus } from "@nest/observability/Schemas";

import { adviceOf, useIssueActions } from "../issues.ts";
import { viewOf, writePlace } from "../place.ts";
import { useAsk, useBeats, useLink, useSession } from "../session.tsx";
import { linkStyle, Problem, Section, Waiting } from "../ui.tsx";

const STATUS: {
  readonly [Status in IssueStatus]: { readonly label: string; readonly tone: string };
} = {
  open: { label: "Open", tone: "text-destructive" },
  regressed: {
    label: "Regressed: it was resolved, and came back",
    tone: "text-warning-foreground",
  },
  resolved: { label: "Resolved", tone: "text-success-foreground" },
  ignored: { label: "Ignored", tone: "text-muted-foreground" },
};

const LOGS = 20;

const Seen = ({ label, at }: { readonly label: string; readonly at: string }) => {
  const now = useNow(true, 30_000);
  const day = formatDay(at, now);
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <time
          dateTime={new Date(toEpochMs(at)).toISOString()}
          title={`${day === undefined ? "" : `${day} `}${formatClock(at)}`}
        >
          {formatAgo(toEpochMs(at), now)}
        </time>
      </dd>
    </div>
  );
};

const Found = ({ issue }: { readonly issue: IssueDetail }) => {
  const { place, go } = useSession();
  const link = useLink();
  const now = useNow(true, 60_000);
  const { busyId, error, onResolve, onReopen, onIgnore } = useIssueActions();
  const logs = useAsk(issue.id, (client, signal) =>
    client.logs({ issue: issue.id, limit: LOGS }, { signal }),
  );
  const { label, tone } = STATUS[issue.status];
  const settled = issue.status === "resolved" || issue.status === "ignored";
  const busy = busyId !== undefined;
  const first = issue.trend[0];
  const heading = useRef<HTMLHeadingElement>(null);
  /** The button pressed goes with the status it changes: the keyboard goes on from the heading. */
  const pressing = (act: typeof onResolve) => () => {
    heading.current?.focus();
    act(issue);
  };
  return (
    <div className="flex min-w-0 flex-col gap-9">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex min-w-0 flex-wrap items-start gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-80">
            <p role="status" className={`text-[13px] ${tone}`}>
              {label}
            </p>
            <h2
              ref={heading}
              tabIndex={-1}
              className="mt-1 text-base leading-6 font-medium wrap-anywhere outline-none"
            >
              {issue.type}
            </h2>
            <p className="mt-0.5 leading-6 wrap-anywhere">{issue.message}</p>
            <p className="mt-1 text-[13px] wrap-anywhere text-muted-foreground">
              {issue.service}
              {issue.culprit === undefined ? null : `, ${issue.culprit}`}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            {settled ? (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={pressing(onReopen)}
                className="pointer-coarse:h-11"
              >
                <UndoIcon aria-hidden />
                Reopen
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={pressing(onResolve)}
                  className="pointer-coarse:h-11"
                >
                  <CheckIcon aria-hidden />
                  Resolve
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={pressing(onIgnore)}
                  className="pointer-coarse:h-11"
                >
                  <BellOffIcon aria-hidden />
                  Ignore
                </Button>
              </>
            )}
          </div>
        </div>
        {error === undefined ? null : (
          <Problem error={error}>
            {adviceOf(error) === undefined ? null : ` ${adviceOf(error)}`}
          </Problem>
        )}
        <dl className="flex min-w-0 flex-wrap items-end gap-x-8 gap-y-4 [&_dd]:mt-0.5 [&_dd]:text-base [&_dd]:font-medium [&_dd]:tabular-nums [&_dt]:text-xs [&_dt]:text-muted-foreground">
          <div>
            <dt>Events</dt>
            <dd>{issue.count.toLocaleString()}</dd>
          </div>
          {/* Most of what an agent does is for nobody by name. */}
          {issue.users === 0 ? null : (
            <div>
              <dt>Users</dt>
              <dd>{issue.users.toLocaleString()}</dd>
            </div>
          )}
          <div>
            <dt>Runs</dt>
            <dd>{issue.runs.toLocaleString()}</dd>
          </div>
          <Seen label="Last seen" at={issue.lastSeenNs} />
          <Seen label="First seen" at={issue.firstSeenNs} />
          {first === undefined ? null : (
            <div className="min-w-0">
              <dt>
                Since {formatDay(first.startNs, now) ?? formatClock(first.startNs).slice(0, 5)}
              </dt>
              <dd>
                <Trend points={issue.trend} className="h-7 w-48" />
              </dd>
            </div>
          )}
        </dl>
      </div>

      {issue.stack === undefined ? null : (
        <Section title="Stack" actions={<CopyButton text={issue.stack} label="Copy stack" />}>
          <ScrollBox className="max-h-96 rounded-lg bg-muted px-3.5 py-3">
            <pre className="font-mono text-xs leading-5">{issue.stack}</pre>
          </ScrollBox>
        </Section>
      )}

      {issue.samples.length === 0 ? null : (
        <Section
          title="Last seen in"
          actions={
            <RowLink {...link(viewOf(place, "traces", { issue: issue.id }))} className={linkStyle}>
              All its spans
            </RowLink>
          }
        >
          <SpanExplorer
            spans={issue.samples}
            hrefOf={(span) =>
              writePlace(viewOf(place, "trace", { id: span.traceId, span: span.spanId }))
            }
            onSelect={(span) => go(viewOf(place, "trace", { id: span.traceId, span: span.spanId }))}
          />
        </Section>
      )}
      {logs.data === undefined || logs.data.items.length === 0 ? null : (
        <Section title="Its last logs">
          <LogExplorer
            logs={logs.data.items}
            hrefOfTrace={(log) => writePlace(viewOf(place, "trace", { id: log.traceId ?? "" }))}
            onOpenTrace={(log) => go(viewOf(place, "trace", { id: log.traceId ?? "" }))}
          />
        </Section>
      )}
      <Problem error={logs.error} />
    </div>
  );
};

export const IssuePage = () => {
  const { place, reload } = useSession();
  const id = place.id ?? "";
  const beats = useBeats({ issue: id }, ["issue"], { enabled: true });
  const issue = useAsk(
    id,
    async (client, signal) => ({
      issue: await client.issue(id, { signal }),
    }),
    beats.soon,
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Problem error={issue.error} onRetry={reload} />
      {issue.data === undefined ? (
        issue.error === undefined ? (
          <Waiting className="h-80" />
        ) : null
      ) : issue.data.issue === undefined ? (
        <Notice title="There is no such issue">It may have been too old to keep.</Notice>
      ) : (
        <Found issue={issue.data.issue} />
      )}
    </div>
  );
};
