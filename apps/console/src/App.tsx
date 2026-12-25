// The page: who may read it, what there is to read, and the views with what they share, which is
// a time, a service and a project.
import {
  ActivityIcon,
  ChartLineIcon,
  CircleAlertIcon,
  LayoutDashboardIcon,
  ListTreeIcon,
  LogOutIcon,
  NetworkIcon,
  RotateCwIcon,
  ScrollTextIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import { RowLink } from "@/components/nestcn/row-link";
import { cn } from "@/lib/utils";
import type { TelemetryStatus } from "@nest/observability/Schemas";

import { connectTelemetry } from "@nest/observability/connect";
import type { NestError } from "@nest/core/plain";
import { readPlace, viewOf, writePlace } from "./place.ts";
import type { Place, View } from "./place.ts";
import { RangePicker } from "./RangePicker.tsx";
import { SessionProvider, useAsk, useBeats, useLink, useNarrow, useSession } from "./session.tsx";
import type { Session } from "./session.tsx";
import { SignIn } from "./SignIn.tsx";
import { Choice, Problem } from "./ui.tsx";
import { IssuePage } from "./views/Issue.tsx";
import { Issues } from "./views/Issues.tsx";
import { Live } from "./views/Live.tsx";
import { Logs } from "./views/Logs.tsx";
import { MapView } from "./views/Map.tsx";
import { Metrics } from "./views/Metrics.tsx";
import { Overview } from "./views/Overview.tsx";
import { TracePage } from "./views/Trace.tsx";
import { Traces } from "./views/Traces.tsx";

const NAV: ReadonlyArray<{
  readonly view: View;
  readonly label: string;
  readonly Icon: LucideIcon;
}> = [
  { view: "overview", label: "Overview", Icon: LayoutDashboardIcon },
  { view: "traces", label: "Traces", Icon: ListTreeIcon },
  { view: "issues", label: "Issues", Icon: CircleAlertIcon },
  { view: "logs", label: "Logs", Icon: ScrollTextIcon },
  { view: "metrics", label: "Metrics", Icon: ChartLineIcon },
  { view: "live", label: "Live", Icon: ActivityIcon },
  { view: "map", label: "Map", Icon: NetworkIcon },
];

/** The view a page is reached from. */
const homeOf = (view: View): View =>
  view === "trace" ? "traces" : view === "issue" ? "issues" : view;

const titleOf = ({ view }: Place) =>
  view === "trace"
    ? "Trace"
    : view === "issue"
      ? "Issue"
      : (NAV.find((each) => each.view === view)?.label ?? "Nest");

const Nav = ({
  status,
  onForget,
}: {
  readonly status: TelemetryStatus;
  /** Lets go of the token. There may be none. */
  readonly onForget: (() => void) | undefined;
}) => {
  const { place } = useSession();
  const link = useLink();
  const current = homeOf(place.view);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // In a row, the last ones are off the screen of a phone.
    const row = list.current;
    const active = row?.querySelector<HTMLElement>("[aria-current]") ?? null;
    if (row !== null && active !== null) {
      row.scrollLeft = active.offsetLeft - (row.clientWidth - active.offsetWidth) / 2;
    }
  }, [current]);
  return (
    <nav
      aria-label="Views"
      className="flex min-w-0 flex-col border-b border-border lg:sticky lg:top-0 lg:h-dvh lg:border-r lg:border-b-0 lg:px-2.5 lg:py-4"
    >
      <span className="flex items-center px-4 pt-3 font-medium lg:px-2 lg:pt-0 lg:pb-3">
        Nest
        {onForget === undefined ? null : (
          <button
            type="button"
            aria-label="Sign out"
            title="Forgets the token in this tab"
            onClick={onForget}
            className="-my-1 ml-auto flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:size-10"
          >
            <LogOutIcon aria-hidden className="size-3.5" />
          </button>
        )}
      </span>
      <ul
        ref={list}
        className="relative flex min-w-0 gap-0.5 overflow-x-auto px-2.5 py-2 [scrollbar-width:none] lg:flex-col lg:overflow-visible lg:p-0"
      >
        {NAV.map(({ view, label, Icon }) => (
          <li key={view} className="shrink-0">
            <RowLink
              {...link(viewOf(place, view))}
              aria-current={view === current ? "page" : undefined}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2 text-[13px] text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:h-10",
                view === current && "bg-accent text-foreground hover:bg-accent",
              )}
            >
              <Icon aria-hidden className="size-3.5 shrink-0" />
              {label}
            </RowLink>
          </li>
        ))}
      </ul>
      <p className="mt-auto hidden px-2 text-xs text-muted-foreground lg:block">
        Kept for {Number(status.retentionDays.toFixed(1))}{" "}
        {status.retentionDays === 1 ? "day" : "days"}
      </p>
    </nav>
  );
};

const SHARED = ["service", "project"] as const;

/** What the views are narrowed to together. */
const Shared = () => {
  const { place } = useSession();
  const narrow = useNarrow();
  const { from, to } = place.range;
  const range = to === undefined ? { from } : { from, to };
  const { data = [] } = useAsk(JSON.stringify(range), (client, signal) =>
    client.facets(range, { keys: SHARED, signal }),
  );
  const valuesOf = (key: string) =>
    data.find((facet) => facet.key === key)?.values.map(({ value }) => value) ?? [];
  return (
    <>
      {/* On a phone the menus have a line of their own, under the title and the time. */}
      <div className="flex min-w-0 gap-2 max-sm:order-last max-sm:basis-full">
        <Choice
          label="Service"
          all="All services"
          value={place.service}
          options={valuesOf("service")}
          onChange={(service) => narrow({ service })}
        />
        <Choice
          label="Project"
          all="All projects"
          value={place.project}
          options={valuesOf("project")}
          onChange={(project) => narrow({ project })}
        />
      </div>
      {/* What is written from now on is of no other time. */}
      {place.view === "live" ? null : (
        <RangePicker
          // Another time: what was selected of the chart is not in it.
          range={place.range}
          onChange={(next) => narrow({ range: next, area: undefined })}
        />
      )}
    </>
  );
};

const VIEW_OF: {
  readonly [Key in View]: (props: { readonly status: TelemetryStatus }) => ReactNode;
} = {
  overview: Overview,
  traces: Traces,
  trace: TracePage,
  issues: Issues,
  issue: IssuePage,
  logs: Logs,
  metrics: Metrics,
  live: Live,
  map: MapView,
};

const Shell = ({
  status,
  onForget,
}: {
  readonly status: TelemetryStatus;
  readonly onForget: (() => void) | undefined;
}) => {
  const { place, reload } = useSession();
  const heading = useRef<HTMLHeadingElement>(null);
  const page = `${place.view} ${place.id ?? ""}`;
  const seen = useRef(page);
  useEffect(() => {
    document.title = `${titleOf(place)} · Nest`;
  }, [place]);
  useEffect(() => {
    // What was pressed is gone with the view it was in: the keyboard goes on from the new one.
    if (seen.current !== page) {
      seen.current = page;
      heading.current?.focus({ preventScroll: true });
    }
  }, [page]);
  const ViewOf = VIEW_OF[place.view];
  const single = place.view === "trace" || place.view === "issue";
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[12rem_minmax(0,1fr)]">
      <a
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        className="sr-only z-50 rounded-lg bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2"
      >
        Skip to the view
      </a>
      <Nav status={status} onForget={onForget} />
      <main id="main" className="min-w-0 px-4 pt-4 pb-16 lg:px-8 lg:pt-5">
        <header className="flex min-w-0 flex-wrap items-center gap-2 pb-5">
          <h1 ref={heading} tabIndex={-1} className="mr-auto text-lg font-medium outline-none">
            {titleOf(place)}
          </h1>
          <div className="contents sm:flex sm:min-w-0 sm:flex-wrap sm:items-center sm:gap-2">
            {single ? null : <Shared />}
            <button
              type="button"
              aria-label="Reload"
              title="Reload"
              onClick={reload}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:size-10"
            >
              <RotateCwIcon aria-hidden className="size-3.5" />
            </button>
          </div>
        </header>
        <ViewOf key={page} status={status} />
      </main>
    </div>
  );
};

/** A page that says one thing, where there is nothing else to show. */
const Alone = ({ children }: { readonly children: ReactNode }) => (
  <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center gap-3 px-5 py-10">
    {children}
  </main>
);

const EVERYTHING = ["span", "log", "issue"] as const;

/** A store nothing was written to yet: how something is, and a look each time something may be. */
const Unwritten = () => {
  const { reload } = useSession();
  const { soon } = useBeats({}, EVERYTHING, { soonest: 500 });
  useEffect(() => {
    if (soon > 0) {
      reload();
    }
  }, [soon, reload]);
  const code = "font-mono text-xs text-foreground";
  return (
    <Alone>
      <h1 className="text-lg font-medium">No telemetry yet</h1>
      <p className="leading-6 text-muted-foreground">
        Start a run on this Nest and its trace shows here. This page looks by itself.
      </p>
      <p className="leading-6 text-muted-foreground">
        Another program can send its own with any OpenTelemetry exporter, over HTTP, to{" "}
        <code className={cn(code, "wrap-anywhere")}>
          {new URL("../otlp", document.baseURI).href}
        </code>
        , with a token that may send and nothing else:{" "}
        <code className={code}>nest token add my-app --access ingest</code>
      </p>
    </Alone>
  );
};

const Gate = ({ onForget }: { readonly onForget: (() => void) | undefined }) => {
  const { reload } = useSession();
  const { data, error } = useAsk("status", (client, signal) => client.status({ signal }));
  if (data === undefined) {
    return error === undefined ? (
      <Alone>
        <p role="status" className="text-center text-muted-foreground">
          Loading
        </p>
      </Alone>
    ) : (
      <Alone>
        <Problem error={error} onRetry={reload} />
      </Alone>
    );
  }
  return data.spans + data.logs + data.metrics + data.issues === 0 ? (
    <Unwritten />
  ) : (
    <Shell status={data} onForget={onForget} />
  );
};

export const App = ({
  nest,
  initialToken,
  takeToken,
  keepToken,
}: {
  readonly nest: URL;
  readonly initialToken: string | undefined;
  /** The token the address was just given, if it was. */
  readonly takeToken: () => string | undefined;
  readonly keepToken: (token: string | undefined) => void;
}) => {
  const [token, setToken] = useState(initialToken);
  const [refusal, setRefusal] = useState<NestError>();
  const [place, setPlace] = useState(() => readPlace(window.location.search));
  const [reloads, setReloads] = useState(0);
  const connect = useCallback(
    (by?: typeof fetch) =>
      connectTelemetry({
        url: nest,
        ...(token === undefined ? {} : { token }),
        ...(by === undefined ? {} : { fetch: by }),
      }),
    [nest, token],
  );
  const client = useMemo(() => connect(), [connect]);

  /** With the sign-in form gone the views are new, and ask again with the same token too. */
  const enter = useCallback((next: string | undefined) => {
    setToken(next);
    setRefusal(undefined);
  }, []);

  useEffect(() => {
    const onMove = () => {
      // A link with a token opened in this tab only changes the fragment.
      const next = takeToken();
      if (next !== undefined) {
        enter(next);
      }
      setPlace(readPlace(window.location.search));
    };
    window.addEventListener("popstate", onMove);
    window.addEventListener("hashchange", onMove);
    return () => {
      window.removeEventListener("popstate", onMove);
      window.removeEventListener("hashchange", onMove);
    };
  }, [takeToken, enter]);

  const here = useRef(place);
  useEffect(() => {
    here.current = place;
  }, [place]);
  const go = useCallback<Session["go"]>((next, options) => {
    const address = writePlace(next);
    if (options?.replace === true) {
      window.history.replaceState(null, "", address);
    } else if (address !== window.location.search) {
      window.history.pushState(null, "", address);
    }
    if (here.current.view !== next.view || here.current.id !== next.id) {
      window.scrollTo(0, 0);
    }
    setPlace(next);
  }, []);
  const reload = useCallback(() => setReloads((was) => was + 1), []);
  const session = useMemo<Session>(
    () => ({ client, connect, place, go, reload, reloads, refused: setRefusal }),
    [client, connect, place, go, reload, reloads],
  );

  if (refusal !== undefined) {
    return (
      <SignIn
        error={refusal}
        tried={token !== undefined}
        onToken={(next) => {
          keepToken(next);
          enter(next);
        }}
      />
    );
  }
  return (
    <SessionProvider session={session}>
      <Gate
        onForget={
          token === undefined
            ? undefined
            : () => {
                keepToken(undefined);
                enter(undefined);
              }
        }
      />
    </SessionProvider>
  );
};
