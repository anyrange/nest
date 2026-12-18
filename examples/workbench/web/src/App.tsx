// The workbench's UI: the rail, the thread with its composer, and the inspector. State comes from
// the server's snapshot routes, then from Nest's event feed: each stored event extends the open
// thread's transcript, each live delta its text, and the rail is read again when a thread changes.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Settings } from "../../shared/api.ts";
import type {
  CatalogEntry,
  StateResponse,
  ThreadResponse,
  WorkspaceMode,
} from "../../shared/api.ts";
import { api, ApiError, follow } from "./api.ts";
import type { Feed } from "./api.ts";
import { Bench } from "./Bench.tsx";
import { Composer, defaultModel, harnessOf, holds } from "./Composer.tsx";
import { Inspector, useDiff } from "./Inspector.tsx";
import { Rail } from "./Rail.tsx";
import { hashOf, parseRoute } from "./route.ts";
import type { Route } from "./route.ts";
import { Transcript } from "./Transcript.tsx";
import { fold, inSnapshot, isActive, liveOf, withLive } from "./transcript.ts";
import type { LiveTexts } from "./transcript.ts";
import { Icon } from "./ui.tsx";

type Stored = ThreadResponse["events"][number];

interface View {
  readonly thread: string;
  readonly detail: ThreadResponse;
  readonly events: ReadonlyArray<Stored>;
  readonly live: LiveTexts;
  readonly max: number;
}

/** Stored event types after which the rail is read again. */
const RAIL_TYPES = new Set([
  "thread.created",
  "thread.titled",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "workspace.attached",
  "run.started",
  "attempt.started",
  "run.waiting",
  "run.resumed",
  "run.paused",
  "run.succeeded",
  "run.failed",
  "run.cancelled",
  "run.interrupted",
  "request.opened",
  "request.resolved",
  "request.cancelled",
]);
const END_TYPES = new Set(["run.succeeded", "run.failed", "run.cancelled", "run.interrupted"]);

const SETTINGS_KEY = "workbench.settings";
const decodeSaved = Schema.decodeUnknownOption(Schema.fromJsonString(Settings));

const savedSettings = (): Settings | undefined => {
  const raw = localStorage.getItem(SETTINGS_KEY);
  return raw === null ? undefined : Option.getOrUndefined(decodeSaved(raw));
};

const apply = (view: View | undefined, item: Feed): View | undefined => {
  if (view === undefined || item.thread !== view.thread) {
    return view;
  }
  if ("live" in item) {
    const live = withLive(view.live, item);
    return live === view.live ? view : { ...view, live };
  }
  if (item.gseq <= view.max) {
    return view;
  }
  return { ...view, events: [...view.events, item], max: item.gseq };
};

/** Settings that the catalog can run: a model of an available harness, a mode it holds. */
const usable = (settings: Settings, catalog: ReadonlyArray<CatalogEntry> | undefined): Settings => {
  if (catalog === undefined) {
    return settings;
  }
  const entry = catalog.find((e) => e.name === harnessOf(settings.model));
  if (entry === undefined || !entry.available) {
    const model = defaultModel(catalog);
    const { model: _model, effort: _effort, ...rest } = settings;
    return { ...rest, ...(model === undefined ? {} : { model }) };
  }
  return holds(entry, settings.mode).held ? settings : { ...settings, mode: "auto" };
};

export const App = () => {
  const [state, setState] = useState<StateResponse>();
  const [loadError, setLoadError] = useState<string>();
  const [catalog, setCatalog] = useState<ReadonlyArray<CatalogEntry>>();
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  const [connected, setConnected] = useState(false);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const [loaded, setView] = useState<View>();
  const [loadFailure, setLoadFailure] = useState<{ thread: string; message: string }>();
  const [diffVersion, setDiffVersion] = useState(0);
  const [inspector, setInspector] = useState<"auto" | "open" | "closed">("auto");
  const [tab, setTab] = useState<"changes" | "run">("changes");
  const [chosen, setChosen] = useState<Settings>(
    () => savedSettings() ?? { mode: "auto", delegate: true },
  );
  const [workspace, setWorkspace] = useState<WorkspaceMode>("local");

  const openThread = route.view === "thread" ? route.thread : undefined;
  const openRef = useRef(openThread);
  useLayoutEffect(() => {
    openRef.current = openThread;
  }, [openThread]);
  const buffer = useRef<Array<Feed>>([]);
  // The thread whose snapshot is in `loaded`: until it is the open one, its feed waits in `buffer`.
  const shownRef = useRef<string>(undefined);
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const detailTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const navigate = useCallback((next: Route) => {
    location.hash = hashOf(next);
  }, []);

  useEffect(() => {
    const changed = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);

  const refresh = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      void api.state().then(setState, () => {});
    }, 120);
  }, []);

  const refreshDetail = useCallback(() => {
    clearTimeout(detailTimer.current);
    detailTimer.current = setTimeout(() => {
      const thread = openRef.current;
      if (thread === undefined) {
        return;
      }
      void api.thread(thread).then(
        (detail) => setView((v) => (v?.thread === thread ? { ...v, detail } : v)),
        () => {},
      );
    }, 200);
  }, []);

  const onFeed = useCallback(
    (item: Feed) => {
      const open = openRef.current;
      if (item.thread === open) {
        if (shownRef.current === item.thread) {
          setView((current) => apply(current, item));
        } else {
          buffer.current.push(item);
        }
      }
      if ("live" in item) {
        return;
      }
      const type = item.event.type;
      if (RAIL_TYPES.has(type)) {
        refresh();
      }
      if (END_TYPES.has(type) && item.thread !== open) {
        setUnread((before) => new Set(before).add(item.thread));
      }
      if (item.thread === open) {
        if (type === "tool.completed" || END_TYPES.has(type)) {
          setDiffVersion((version) => version + 1);
        }
        if (type === "workspace.attached" || type === "attempt.started" || END_TYPES.has(type)) {
          refreshDetail();
        }
      }
    },
    [refresh, refreshDetail],
  );

  // The snapshot, then the feed after it.
  useEffect(() => {
    let stop: (() => void) | undefined;
    let live = true;
    const load = () =>
      api.state().then(
        (first) => {
          if (!live) {
            return;
          }
          setState(first);
          setLoadError(undefined);
          stop = follow(first.cursor, onFeed, setConnected);
        },
        (error: unknown) => {
          if (!live) {
            return;
          }
          setLoadError(error instanceof Error ? error.message : String(error));
          setTimeout(() => void load(), 2000);
        },
      );
    void load();
    void api.catalog().then(setCatalog, () => setCatalog([]));
    return () => {
      live = false;
      stop?.();
    };
  }, [onFeed]);

  // The open thread: its events from the store, the text its turns are saying, then the feed.
  // Until they come, the thread shown before stays in state but is not shown (`view` below).
  useEffect(() => {
    if (openThread === undefined) {
      return;
    }
    let live = true;
    buffer.current = [];
    shownRef.current = undefined;
    void api.thread(openThread).then(
      (detail) => {
        if (!live) {
          return;
        }
        const live_ = liveOf(detail.partials);
        let next: View | undefined = {
          thread: openThread,
          detail,
          events: detail.events,
          live: live_,
          max: detail.events.at(-1)?.gseq ?? 0,
        };
        for (const item of buffer.current) {
          if (item.thread === openThread && !inSnapshot(live_, item)) {
            next = apply(next, item);
          }
        }
        buffer.current = [];
        shownRef.current = openThread;
        setView(next);
        setLoadFailure(undefined);
        setUnread((before) => {
          if (!before.has(openThread)) {
            return before;
          }
          const without = new Set(before);
          without.delete(openThread);
          return without;
        });
        setChosen((before) => ({ ...before, ...detail.settings }));
        setInspector("auto");
      },
      (error: unknown) => {
        if (live) {
          setLoadFailure({
            thread: openThread,
            message:
              error instanceof ApiError && error.status === 404
                ? "This thread is gone."
                : error instanceof Error
                  ? error.message
                  : String(error),
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [openThread]);

  const view = loaded?.thread === openThread ? loaded : undefined;
  const viewError =
    loadFailure !== undefined && loadFailure.thread === openThread
      ? loadFailure.message
      : undefined;
  // What the user chose, as far as the catalog can run it.
  const settings = useMemo(() => usable(chosen, catalog), [chosen, catalog]);

  const blocks = useMemo(() => (view === undefined ? [] : fold(view.events, view.live)), [view]);
  const active = blocks.findLast((block) => isActive(block.state));
  const diff = useDiff(openThread, diffVersion);
  const hasChanges = diff !== undefined && diff.files.length > 0;
  const inspectorOpen =
    route.view === "thread" && (inspector === "open" || (inspector === "auto" && hasChanges));

  const threads = useMemo(() => state?.threads ?? [], [state]);
  const projects = useMemo(() => state?.projects ?? [], [state]);
  const thread = threads.find((t) => t.id === openThread) ?? view?.detail.thread;
  const project = projects.find(
    (p) => p.id === (route.view === "new" ? route.project : thread?.project),
  );

  const interrupt = useCallback(() => {
    if (active !== undefined) {
      void api.cancel(active.run).catch(() => {});
    }
  }, [active]);

  // Keyboard: ⌘K a new thread, ⌘I the inspector, Esc stops the turn.
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        const target = project?.id ?? projects[0]?.id;
        if (target !== undefined) {
          navigate({ view: "new", project: target });
        }
      }
      if (mod && event.key.toLowerCase() === "i" && route.view === "thread") {
        event.preventDefault();
        setInspector(inspectorOpen ? "closed" : "open");
      }
      if (event.key === "Escape" && !event.defaultPrevented && active !== undefined) {
        interrupt();
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [project, projects, navigate, route.view, inspectorOpen, active, interrupt]);

  // Home: the first project's new thread.
  useEffect(() => {
    if (route.view === "home" && projects[0] !== undefined) {
      navigate({ view: "new", project: projects[0].id });
    }
  }, [route.view, projects, navigate]);

  const changeSettings = (next: Settings) => {
    setChosen(next);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  };

  const submit = async (text: string, how: "send" | "steer" | "queue") => {
    if (route.view === "new" && project !== undefined) {
      const started = await api.newThread({
        project: project.id,
        message: text,
        workspace,
        settings,
      });
      refresh();
      navigate({ view: "thread", thread: started.thread });
      return;
    }
    if (openThread === undefined) {
      return;
    }
    if (how === "steer" && active !== undefined) {
      await api.steer(active.run, text, crypto.randomUUID());
      return;
    }
    await api.send(openThread, text, settings);
  };

  if (state === undefined) {
    return (
      <div className="boot">
        {loadError === undefined ? (
          <small>Opening Nest…</small>
        ) : (
          <>
            <b>The workbench server is not answering</b>
            <small>{loadError}. Trying again…</small>
          </>
        )}
      </div>
    );
  }

  const fakeSelected = harnessOf(settings.model) === "fake";
  const main = (() => {
    if (route.view === "bench") {
      return (
        <Bench
          threads={threads}
          catalog={catalog}
          onOpenThread={(id) => navigate({ view: "thread", thread: id })}
        />
      );
    }
    if (projects.length === 0) {
      return (
        <div className="welcome">
          <b>Add a project to start</b>
          <small>
            A project is a local directory, usually a git repository. Threads work in it, or in a
            worktree of their own. Use the + beside Projects in the rail.
          </small>
        </div>
      );
    }
    if (route.view === "new") {
      if (project === undefined) {
        return (
          <div className="welcome">
            <small>There is no such project.</small>
          </div>
        );
      }
      return (
        <div className="new-thread">
          <div className="new-thread-inner">
            <div className="new-thread-head">
              <b>New thread</b>
              <small>
                in {project.name} · <code>{project.path}</code>
              </small>
            </div>
            <Composer
              key={`new:${project.id}`}
              catalog={catalog}
              settings={settings}
              onSettings={changeSettings}
              workspace={{ value: workspace, git: project.git, onChange: setWorkspace }}
              running={false}
              onSubmit={submit}
              onInterrupt={() => {}}
              placeholder={`Ask the agent to work in ${project.name}…`}
              draftKey={`new:${project.id}`}
            />
            {fakeSelected ? (
              <div className="tips">
                <small>
                  The fake harness runs no model. Words in the message choose what it does:{" "}
                  <code>/slow</code> streams for a while (to stop, steer or restart),{" "}
                  <code>/edit</code> writes WORKBENCH.md, <code>/children 3</code> delegates to
                  three child threads, <code>/fail</code> fails.
                </small>
              </div>
            ) : null}
          </div>
        </div>
      );
    }
    if (route.view === "thread") {
      return (
        <div className="thread">
          <header className="thread-head">
            <span className="crumb">
              {project === undefined ? null : (
                <>
                  <button
                    type="button"
                    className="link-quiet"
                    onClick={() => navigate({ view: "new", project: project.id })}
                  >
                    {project.name}
                  </button>
                  <span className="crumb-sep">›</span>
                </>
              )}
              {thread?.origin.kind === "agent" ? (
                <>
                  <button
                    type="button"
                    className="link-quiet"
                    onClick={() =>
                      thread.origin.kind === "agent" &&
                      navigate({ view: "thread", thread: thread.origin.parentThread })
                    }
                  >
                    {threads.find(
                      (t) =>
                        t.origin.kind !== "agent" &&
                        thread.origin.kind === "agent" &&
                        t.id === thread.origin.parentThread,
                    )?.title ?? "Parent"}
                  </button>
                  <span className="crumb-sep">›</span>
                </>
              ) : null}
              <b>{thread?.title ?? "…"}</b>
            </span>
            <span className="spacer" />
            {view?.detail.data?.workspace === "worktree" ? (
              <span className="chip static" title={view.detail.workspace?.path}>
                {Icon.branch}
                {view.detail.workspace?.details["branch"] ?? "worktree"}
              </span>
            ) : null}
            <button
              type="button"
              className={`icon-button labelled${inspectorOpen ? " pressed" : ""}`}
              title="Changes (⌘I)"
              onClick={() => setInspector(inspectorOpen ? "closed" : "open")}
            >
              {hasChanges ? (
                <>
                  <span className="add">+{diff.files.reduce((s, f) => s + f.additions, 0)}</span>
                  <span className="remove">−{diff.files.reduce((s, f) => s + f.deletions, 0)}</span>
                </>
              ) : null}
              {Icon.panel}
            </button>
          </header>
          <div className="thread-scroll" ref={(element) => stickToBottom(element)}>
            {viewError !== undefined ? (
              <div className="welcome">
                <b>{viewError}</b>
              </div>
            ) : view === undefined ? (
              <div className="welcome">
                <small>Reading the thread from the store…</small>
              </div>
            ) : (
              <Transcript
                blocks={blocks}
                threads={threads}
                onOpenThread={(id) => navigate({ view: "thread", thread: id })}
                onOpenChanges={() => {
                  setTab("changes");
                  setInspector("open");
                }}
              />
            )}
          </div>
          {thread === undefined || viewError !== undefined ? null : (
            <div className="thread-composer">
              <Composer
                key={`thread:${thread.id}`}
                catalog={catalog}
                settings={settings}
                onSettings={changeSettings}
                running={active !== undefined}
                onSubmit={submit}
                onInterrupt={interrupt}
                placeholder={
                  active === undefined ? "Follow up…" : "Steer the running turn, or ⌘↵ to queue…"
                }
                draftKey={`thread:${thread.id}`}
              />
            </div>
          )}
        </div>
      );
    }
    return null;
  })();

  return (
    <div className={`app${inspectorOpen ? " with-inspector" : ""}`}>
      <Rail
        projects={projects}
        threads={threads}
        route={route}
        unread={unread}
        connected={connected}
        onNavigate={navigate}
        onAddProject={async (path) => {
          const added = await api.addProject(path);
          refresh();
          navigate({ view: "new", project: added.id });
        }}
        onArchive={(id) => {
          void api.archive(id).then(() => {
            refresh();
            if (openThread === id) {
              navigate({ view: "home" });
            }
          });
        }}
      />
      <main className="main">{main}</main>
      {inspectorOpen ? (
        <Inspector
          detail={view?.detail}
          diff={diff}
          tab={tab}
          onTab={setTab}
          onClose={() => setInspector("closed")}
        />
      ) : null}
    </div>
  );
};

/** Keeps a transcript scrolled to its end while the reader is there. */
const observed = new WeakSet<HTMLElement>();
const stickToBottom = (element: HTMLDivElement | null) => {
  if (element === null || observed.has(element)) {
    return;
  }
  observed.add(element);
  let pinned = true;
  element.addEventListener("scroll", () => {
    pinned = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  });
  new MutationObserver(() => {
    if (pinned) {
      element.scrollTop = element.scrollHeight;
    }
  }).observe(element, { childList: true, subtree: true, characterData: true });
  element.scrollTop = element.scrollHeight;
};
