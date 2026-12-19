// The window's state: a small store that React reads with `useSyncExternalStore`. Its truth is
// Nest's: the thread list from `GET /threads`, a thread as a chat shows it from `GET
// /threads/:id/timeline`, and one feed (`GET /events`) that keeps both current. Each event is
// folded into the open timelines with Nest's own `applyEvent`, and stored events that change a
// thread's row ask for the list again.
import { useSyncExternalStore } from "react";

import { applyEvent } from "nest/schemas";

import type { Boot, CustomAgent, GitInfo, Project } from "../../../shared/api.ts";
import { api, follow } from "./api.ts";
import type { Catalog, Feed, RequestInfo, ThreadInfo, Timeline } from "./api.ts";
import { load, save } from "./persist.ts";

export type Route =
  | { readonly kind: "home"; readonly project?: string | undefined }
  | { readonly kind: "thread"; readonly thread: string };

export type InspectorTab = "changes" | "runs" | "files";

export interface Toast {
  readonly id: number;
  readonly text: string;
  readonly tone: "info" | "error";
}

export interface State {
  readonly boot: Boot | undefined;
  readonly feed: "connecting" | "live" | "reconnecting";
  readonly projects: ReadonlyArray<Project>;
  readonly threads: ReadonlyArray<ThreadInfo>;
  readonly threadsLoaded: boolean;
  readonly archived: ReadonlyArray<ThreadInfo> | undefined;
  readonly requests: ReadonlyArray<RequestInfo>;
  readonly catalog: Catalog | undefined;
  readonly defaultModel:
    | { readonly model: string; readonly effort?: string | undefined }
    | undefined;
  readonly route: Route;
  readonly timelines: Readonly<Record<string, Timeline>>;
  readonly timelineErrors: Readonly<Record<string, string>>;
  readonly unread: Readonly<Record<string, true>>;
  readonly collapsed: Readonly<Record<string, true>>;
  readonly git: Readonly<Record<string, GitInfo>>;
  readonly sidebar: boolean;
  readonly inspector: boolean;
  readonly inspectorTab: InspectorTab;
  readonly palette: boolean;
  /** The add-a-project dialog is open. */
  readonly adding: boolean;
  readonly showArchived: boolean;
  readonly toasts: ReadonlyArray<Toast>;
  /** Bumped whenever a thread's files may have changed, for the diff to read again. */
  readonly changes: Readonly<Record<string, number>>;
  /**
   * Messages sent and not yet in their thread's timeline, shown at once as T3 does: each holds the
   * run Nest made for it once the dispatch answers, and goes when the timeline has that run.
   */
  readonly outgoing: Readonly<Record<string, ReadonlyArray<Outgoing>>>;
  /** Models switched off in Settings, which the model picker leaves out. */
  readonly hiddenModels: Readonly<Record<string, true>>;
  /** Models starred in the model picker, in the order they were starred. */
  readonly favoriteModels: ReadonlyArray<string>;
  /** The ACP agents added in Settings. */
  readonly agents: ReadonlyArray<CustomAgent>;
  /** The built-in harnesses removed in Settings. */
  readonly removedHarnesses: ReadonlyArray<string>;
  /** The open section of the Settings dialog, when it is open. */
  readonly settings: string | undefined;
}

export interface Outgoing {
  readonly key: string;
  readonly text: string;
  readonly attachments: number;
  readonly at: string;
  readonly run?: string;
}

const initial: State = {
  boot: undefined,
  feed: "connecting",
  projects: [],
  threads: [],
  threadsLoaded: false,
  archived: undefined,
  requests: [],
  catalog: undefined,
  defaultModel: undefined,
  // A route saved when Settings was a page of its own opens the home view instead.
  route: ((saved: Route) =>
    saved.kind === "thread" || saved.kind === "home" ? saved : { kind: "home" })(
    load<Route>("route", { kind: "home" }),
  ),
  timelines: {},
  timelineErrors: {},
  unread: load("unread", {}),
  collapsed: load("collapsed", {}),
  git: {},
  sidebar: load("sidebar", true),
  inspector: load("inspector", false),
  inspectorTab: load("inspectorTab", "changes"),
  palette: false,
  outgoing: {},
  hiddenModels: load("hiddenModels", {}),
  favoriteModels: load("favoriteModels", []),
  agents: [],
  removedHarnesses: [],
  settings: undefined,
  adding: false,
  showArchived: false,
  toasts: [],
  changes: {},
};

let state = initial;
const listeners = new Set<() => void>();

export const getState = () => state;

export const setState = (change: Partial<State> | ((current: State) => Partial<State>)) => {
  const next = typeof change === "function" ? change(state) : change;
  state = { ...state, ...next };
  for (const listener of listeners) {
    listener();
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useStore = <T>(select: (state: State) => T): T =>
  useSyncExternalStore(subscribe, () => select(state));

// --- persistence of what the person arranged ---------------------------------------------------

subscribe(() => {
  save("route", state.route);
  save("unread", state.unread);
  save("collapsed", state.collapsed);
  save("sidebar", state.sidebar);
  save("inspector", state.inspector);
  save("inspectorTab", state.inspectorTab);
  save("hiddenModels", state.hiddenModels);
  save("favoriteModels", state.favoriteModels);
});

// --- toasts ------------------------------------------------------------------------------------

let toastId = 0;
export const toast = (text: string, tone: Toast["tone"] = "info") => {
  const id = ++toastId;
  setState((current) => ({ toasts: [...current.toasts, { id, text, tone }] }));
  setTimeout(
    () => setState((current) => ({ toasts: current.toasts.filter((each) => each.id !== id) })),
    tone === "error" ? 7000 : 3500,
  );
};

export const fail = (error: unknown) => {
  toast(error instanceof Error ? error.message : String(error), "error");
};

// --- loading -----------------------------------------------------------------------------------

export const refreshProjects = async () => {
  const projects = await api.projects();
  setState({ projects });
  for (const project of projects) {
    void refreshGit(project.id);
  }
};

export const refreshGit = async (project: string) => {
  const info = await api.git(project).catch(() => undefined);
  if (info !== undefined) {
    setState((current) => ({ git: { ...current.git, [project]: info } }));
  }
};

export const refreshThreads = async () => {
  const [threads, archived] = await Promise.all([api.threads(), api.threads({ archived: true })]);
  setState({
    threads: threads.filter((thread) => !thread.archived),
    archived: archived.filter((thread) => thread.archived),
    threadsLoaded: true,
  });
};

export const refreshRequests = async () => {
  setState({ requests: await api.requests() });
};

export const refreshCatalog = async (refresh = false) => {
  const [catalog, defaultModel, agents, removedHarnesses] = await Promise.all([
    api.catalog(refresh),
    api.defaultModel(),
    api.agents().catch(() => state.agents),
    api.removedHarnesses().catch(() => state.removedHarnesses),
  ]);
  setState({
    agents,
    removedHarnesses,
    catalog,
    defaultModel:
      defaultModel === undefined
        ? undefined
        : { model: defaultModel.model, effort: defaultModel.options?.effort },
  });
};

let threadsTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleThreads = () => {
  clearTimeout(threadsTimer);
  threadsTimer = setTimeout(() => void refreshThreads().catch(() => {}), 120);
};
let requestsTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleRequests = () => {
  clearTimeout(requestsTimer);
  requestsTimer = setTimeout(() => void refreshRequests().catch(() => {}), 80);
};

// --- the feed ----------------------------------------------------------------------------------

/** The feed's events for each thread whose timeline is being read, to fold in once it comes. */
const loading = new Map<string, Array<Feed>>();

const SETTLED = new Set(["run.succeeded", "run.failed", "run.cancelled", "run.interrupted"]);

const STATUS_TYPES = /^(thread\.|run\.|turn\.(started|completed)|request\.|attempt\.)/;
const FILE_TYPES = new Set([
  "tool.completed",
  "checkpoint.captured",
  "run.succeeded",
  "thread.rolled_back",
]);

const onEvent = (item: Feed) => {
  const thread = item.thread;
  const type = item.event.type;
  const pending = loading.get(thread);
  if (pending !== undefined) {
    pending.push(item);
  }
  const timeline = state.timelines[thread];
  if (timeline !== undefined) {
    const next = applyEvent(timeline, item);
    if (next !== timeline) {
      setState((current) => ({ timelines: { ...current.timelines, [thread]: next } }));
    }
  }
  if ("live" in item) {
    return;
  }
  if (STATUS_TYPES.test(type)) {
    scheduleThreads();
  }
  if (
    type.startsWith("request.") ||
    type.startsWith("permission.") ||
    type.startsWith("question.")
  ) {
    scheduleRequests();
  }
  if (FILE_TYPES.has(type)) {
    setState((current) => ({
      changes: { ...current.changes, [thread]: (current.changes[thread] ?? 0) + 1 },
    }));
  }
  if (SETTLED.has(type)) {
    const open = state.route.kind === "thread" && state.route.thread === thread;
    if (!open || !document.hasFocus()) {
      setState((current) => ({ unread: { ...current.unread, [thread]: true } }));
    }
    if (type === "run.failed" && !open) {
      const title = state.threads.find((each) => each.id === thread)?.title ?? "A thread";
      toast(`${title} failed`, "error");
    }
  }
};

/**
 * Reads a thread's timeline (in a turn, with what it has said so far), and folds into it what the
 * feed brought meanwhile: a delta it has already, the fold places by its offset once.
 */
export const loadTimeline = async (thread: string, force = false) => {
  if (!force && (state.timelines[thread] !== undefined || loading.has(thread))) {
    return;
  }
  loading.set(thread, []);
  try {
    let timeline = await api.timeline(thread, { limit: 40 });
    for (const item of loading.get(thread) ?? []) {
      timeline = applyEvent(timeline, item);
    }
    setState((current) => ({
      timelines: { ...current.timelines, [thread]: timeline },
      timelineErrors: Object.fromEntries(
        Object.entries(current.timelineErrors).filter(([key]) => key !== thread),
      ),
    }));
  } catch (error) {
    setState((current) => ({
      timelineErrors: {
        ...current.timelineErrors,
        [thread]: error instanceof Error ? error.message : String(error),
      },
    }));
  } finally {
    loading.delete(thread);
  }
};

/** Reads older runs of a thread, before the oldest the timeline has. */
export const loadOlder = async (thread: string) => {
  const timeline = state.timelines[thread];
  if (timeline === undefined || !timeline.hasMore || timeline.nextCursor === undefined) {
    return;
  }
  const older = await api.timeline(thread, { limit: 40, beforeRun: timeline.nextCursor });
  setState((current) => {
    const now = current.timelines[thread];
    if (now === undefined) {
      return {};
    }
    const known = new Set(now.runs.map((run) => run.run));
    return {
      timelines: {
        ...current.timelines,
        [thread]: {
          ...now,
          runs: [...older.runs.filter((run) => !known.has(run.run)), ...now.runs],
          hasMore: older.hasMore,
          ...(older.nextCursor === undefined ? {} : { nextCursor: older.nextCursor }),
        },
      },
    };
  });
};

// --- navigation --------------------------------------------------------------------------------

/** Stars a model in the picker, or takes its star away. */
export const toggleFavorite = (model: string) =>
  setState((current) => ({
    favoriteModels: current.favoriteModels.includes(model)
      ? current.favoriteModels.filter((each) => each !== model)
      : [...current.favoriteModels, model],
  }));

/** Settings is a dialog over the window, open on one of its sections. */
export const openSettings = (section = "general") => setState({ settings: section });
export const closeSettings = () => setState({ settings: undefined });

export const go = (route: Route) => {
  setState((current) => {
    if (route.kind !== "thread") {
      return { route };
    }
    const { [route.thread]: _seen, ...unread } = current.unread;
    return { route, unread };
  });
  if (route.kind === "thread") {
    void loadTimeline(route.thread);
  }
};

window.addEventListener("focus", () => {
  if (state.route.kind === "thread" && state.unread[state.route.thread] !== undefined) {
    const { [state.route.thread]: _seen, ...unread } = state.unread;
    setState({ unread });
  }
});

// --- start -------------------------------------------------------------------------------------

let started = false;
export const start = async () => {
  if (started) {
    return;
  }
  started = true;
  const [boot, head] = await Promise.all([api.boot(), api.head()]);
  setState({ boot });
  // Read the state as of `head`, then follow from it: nothing is missed and nothing is read twice.
  follow(head.gseq, onEvent, (feed) => setState({ feed }));
  await Promise.all([
    refreshProjects(),
    refreshThreads(),
    refreshRequests(),
    refreshCatalog().catch(fail),
  ]);
  const route = state.route;
  if (route.kind === "thread") {
    if (state.threads.some((thread) => thread.id === route.thread)) {
      void loadTimeline(route.thread);
    } else {
      setState({ route: { kind: "home" } });
    }
  }
};
