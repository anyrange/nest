// The window's state: a small store that React reads with `useSyncExternalStore`. Its truth is
// Nest's: the thread list from `GET /threads`, a thread as a chat shows it from `GET
// /threads/:id/timeline`, and one feed (`GET /events`) that keeps both current. Each event is
// folded into the open timelines with Nest's own `applyEvent`, and stored events that change a
// thread's row ask for the list again. What did not change stays the same object, so a view that
// selects it does not render: a delta renders the item it is in, and a list read again the rows
// that differ.
import { useSyncExternalStore } from "react";

import type { ProvidersPageChange } from "nest";
import { applyEvent } from "nest/schemas";

import type { Boot, GitInfo, Project } from "../../../shared/api.ts";
import { api, follow, followChanges } from "./api.ts";
import type {
  Catalog,
  Feed,
  MachineInfo,
  Providers,
  RequestInfo,
  ThreadInfo,
  Timeline,
} from "./api.ts";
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
  /** Why the machine the window is on could not be opened, when it could not. */
  readonly down: string | undefined;
  /** The other machines this one reaches. */
  readonly machines: ReadonlyArray<MachineInfo>;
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
  /** Nest's providers as Settings shows them, with the starred models and the saved lists. */
  readonly providers: Providers | undefined;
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
  down: undefined,
  machines: [],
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
  providers: undefined,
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

const KEPT = ["route", "unread", "collapsed", "sidebar", "inspector", "inspectorTab"] as const;

let kept = state;
subscribe(() => {
  const before = kept;
  kept = state;
  for (const key of KEPT) {
    if (before[key] !== state[key]) {
      save(key, state[key]);
    }
  }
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

export const refreshMachines = async () => {
  const machines = await api.machines();
  setState((current) => ({ machines: keepRows(current.machines, machines) }));
};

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

/** The rows as read, each the same object as before when it says the same. */
const keepRows = <Row extends { readonly id: string }>(
  before: ReadonlyArray<Row>,
  read: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  const known = new Map(before.map((row) => [row.id, row]));
  const rows = read.map((row) => {
    const was = known.get(row.id);
    return was !== undefined && JSON.stringify(was) === JSON.stringify(row) ? was : row;
  });
  return rows.length === before.length && rows.every((row, index) => row === before[index])
    ? before
    : rows;
};

const readThreads = async () => {
  const threads = await api.threads();
  setState((current) => ({
    threads: keepRows(
      current.threads,
      threads.filter((thread) => !thread.archived),
    ),
    threadsLoaded: true,
  }));
};

const readArchived = async () => {
  const threads = await api.threads({ archived: true });
  setState((current) => ({
    archived: keepRows(
      current.archived ?? [],
      threads.filter((thread) => thread.archived),
    ),
  }));
};

export const refreshThreads = async () => {
  await Promise.all([readThreads(), readArchived()]);
};

export const refreshRequests = async () => {
  const requests = await api.requests();
  setState((current) => ({ requests: keepRows(current.requests, requests) }));
};

export const refreshCatalog = async (refresh = false) => {
  const [catalog, defaultModel, providers] = await Promise.all([
    api.catalog(refresh),
    api.defaultModel(),
    api.providers(),
  ]);
  setState({
    providers,
    catalog,
    defaultModel:
      defaultModel === undefined
        ? undefined
        : { model: defaultModel.model, effort: defaultModel.options?.effort },
  });
};

/** Makes a change to the providers, their models or the saved lists: Nest answers with all of it. */
export const changeProviders = async (change: ProvidersPageChange) => {
  setState({ providers: await api.changeProviders(change) });
};

/** Gives Nest the models starred and switched off here, once. */
const moveModels = async () => {
  const starred = load<ReadonlyArray<string>>("favoriteModels", []);
  const { favorites = [], providers = [] } = state.providers ?? {};
  if (starred.length > 0) {
    await changeProviders({ type: "favorites", models: [...new Set([...favorites, ...starred])] });
  }
  save("favoriteModels", undefined);
  const hidden = Object.keys(load<Record<string, true>>("hiddenModels", {}));
  for (const { id } of providers) {
    const own = hidden
      .filter((model) => model.startsWith(`${id}/`))
      .map((model) => model.slice(id.length + 1));
    if (own.length > 0) {
      await changeProviders({ type: "update", id, changes: { hiddenModels: own } });
    }
  }
  save("hiddenModels", undefined);
};

/**
 * Reads again some time after it is asked to, once for all that ask meanwhile. One asked for
 * while it reads is another read after it, so answers come in order and the last is current.
 */
const soon = (read: () => Promise<void>, ms: number) => {
  let asked = false;
  let busy = false;
  const wait = () => {
    busy = true;
    setTimeout(() => {
      asked = false;
      void read()
        .catch(() => {})
        .then(() => {
          busy = false;
          if (asked) {
            wait();
          }
        });
    }, ms);
  };
  return () => {
    asked = true;
    if (!busy) {
      wait();
    }
  };
};
const scheduleThreads = soon(readThreads, 120);
const scheduleArchived = soon(readArchived, 120);
const scheduleRequests = soon(refreshRequests, 80);
const scheduleCatalog = soon(refreshCatalog, 80);

// --- the feed ----------------------------------------------------------------------------------

/** The feed's events for each thread whose timeline is being read, to fold in once it comes. */
const loading = new Map<string, Array<Feed>>();

const SETTLED = new Set(["run.succeeded", "run.failed", "run.cancelled", "run.interrupted"]);

const STATUS_TYPES = /^(thread\.|run\.|turn\.(started|completed)|request\.|attempt\.)/;
const ARCHIVE_TYPES = new Set(["thread.archived", "thread.unarchived", "thread.deleted"]);
const FILE_TYPES = new Set([
  "tool.completed",
  "checkpoint.captured",
  "run.succeeded",
  "thread.rolled_back",
]);

/** What came of the feed since the last frame: folded together, so a frame renders once. */
let arrived: Array<Feed> = [];

const takeArrived = () => {
  const items = arrived;
  arrived = [];
  const timelines: Record<string, Timeline> = {};
  const changed = new Set<string>();
  const unread = new Set<string>();
  for (const item of items) {
    const { thread } = item;
    const { type } = item.event;
    loading.get(thread)?.push(item);
    const timeline = timelines[thread] ?? state.timelines[thread];
    if (timeline !== undefined) {
      const next = applyEvent(timeline, item);
      if (next !== timeline) {
        timelines[thread] = next;
      }
    }
    if ("live" in item) {
      continue;
    }
    if (STATUS_TYPES.test(type)) {
      scheduleThreads();
    }
    if (ARCHIVE_TYPES.has(type)) {
      scheduleArchived();
    }
    if (
      type.startsWith("request.") ||
      type.startsWith("permission.") ||
      type.startsWith("question.")
    ) {
      scheduleRequests();
    }
    if (FILE_TYPES.has(type)) {
      changed.add(thread);
    }
    if (SETTLED.has(type)) {
      const open = state.route.kind === "thread" && state.route.thread === thread;
      if (!open || !document.hasFocus()) {
        unread.add(thread);
      }
      if (type === "run.failed" && !open) {
        const title = state.threads.find((each) => each.id === thread)?.title ?? "A thread";
        toast(`${title} failed`, "error");
      }
    }
  }
  const now: { -readonly [K in keyof State]?: State[K] } = {};
  if (Object.keys(timelines).length > 0) {
    now.timelines = { ...state.timelines, ...timelines };
  }
  if (changed.size > 0) {
    now.changes = {
      ...state.changes,
      ...Object.fromEntries([...changed].map((id) => [id, (state.changes[id] ?? 0) + 1])),
    };
  }
  if ([...unread].some((id) => state.unread[id] === undefined)) {
    now.unread = {
      ...state.unread,
      ...Object.fromEntries([...unread].map((id) => [id, true as const])),
    };
  }
  if (Object.keys(now).length > 0) {
    setState(now);
  }
};

let frame: number | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const nextFrame = () => {
  cancelAnimationFrame(frame ?? 0);
  clearTimeout(timer);
  frame = undefined;
  takeArrived();
};

const onEvent = (item: Feed) => {
  arrived.push(item);
  if (frame === undefined) {
    frame = requestAnimationFrame(nextFrame);
    // A window that is not seen has no frames.
    timer = setTimeout(nextFrame, 200);
  }
};

/** The runs a thread opens on, and those read at a time before them. */
const NEWEST = 6;
const PAGE = 40;

/**
 * Reads a thread's timeline (in a turn, with what it has said so far), and folds into it what the
 * feed brought meanwhile: a delta it has already, the fold places by its offset once. The newest
 * runs come first, as they are what is seen, and a page of those before them after.
 */
export const loadTimeline = async (thread: string, force = false) => {
  if (!force && (state.timelines[thread] !== undefined || loading.has(thread))) {
    return;
  }
  loading.set(thread, []);
  try {
    let timeline = await api.timeline(thread, { limit: NEWEST });
    for (const item of loading.get(thread) ?? []) {
      timeline = applyEvent(timeline, item);
    }
    setState((current) => ({
      timelines: { ...current.timelines, [thread]: timeline },
      timelineErrors: Object.fromEntries(
        Object.entries(current.timelineErrors).filter(([key]) => key !== thread),
      ),
    }));
    // What is seen does not wait for it, nor fail with it: the button reads it too.
    void loadOlder(thread).catch(() => {});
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
  const older = await api.timeline(thread, { limit: PAGE, beforeRun: timeline.nextCursor });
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
export const toggleFavorite = (model: string) => {
  const { providers } = state;
  if (providers === undefined) {
    return;
  }
  const { favorites } = providers;
  const models = favorites.includes(model)
    ? favorites.filter((each) => each !== model)
    : [...favorites, model];
  setState({ providers: { ...providers, favorites: models } });
  void changeProviders({ type: "favorites", models }).catch((error: unknown) => {
    fail(error);
    scheduleCatalog();
  });
};

/** Settings is a dialog over the window, open on one of its sections. */
export const openSettings = (section = "providers") => setState({ settings: section });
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
  void refreshMachines().catch(fail);
  const [boot, head] = await Promise.all([api.boot(), api.head()]).catch((error: unknown) => {
    started = false;
    setState({ down: error instanceof Error ? error.message : String(error) });
    throw error;
  });
  setState({ boot, down: undefined });
  // Read the state as of `head`, then follow from it: nothing is missed and nothing is read twice.
  follow(head.gseq, onEvent, (feed) => setState({ feed }));
  await Promise.all([
    refreshProjects(),
    refreshThreads(),
    refreshRequests(),
    refreshCatalog().catch(fail),
  ]);
  // What a Perch before this one kept in the window, and Nest keeps now.
  void moveModels().catch(fail);
  void followChanges(scheduleCatalog);
  const route = state.route;
  if (route.kind === "thread") {
    if (state.threads.some((thread) => thread.id === route.thread)) {
      void loadTimeline(route.thread);
    } else {
      setState({ route: { kind: "home" } });
    }
  }
};
