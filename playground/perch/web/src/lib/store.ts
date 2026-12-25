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
import { api, follow, followChanges, pause } from "./api.ts";
import type { Catalog, Feed, MachineInfo, Providers, ThreadInfo, Timeline } from "./api.ts";
import { load, machine, save } from "./persist.ts";
import { isLive } from "./model.ts";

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
  /** The machine being added: it takes about a minute, and Settings may be closed meanwhile. */
  readonly newMachine: NewMachine;
}

export interface NewMachine {
  readonly name: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly busy: boolean;
  /** Why it could not be added, when it could not. */
  readonly wrong?: string;
}

export const NO_MACHINE: NewMachine = { name: "", settings: {}, busy: false };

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
  catalog: undefined,
  defaultModel: undefined,
  route: load<Route>("route", { kind: "home" }),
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
  newMachine: NO_MACHINE,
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

let asked = 0;
/** For each thing read, which request the answer kept last was to. */
const answered = new Map<string, number>();

/**
 * Keeps what `read` answers, unless a request for the same thing made after it has answered
 * already: on a slow connection answers do not come in order.
 */
const inOrder = async <T>(what: string, read: () => Promise<T>, keep: (value: T) => void) => {
  const number = ++asked;
  const value = await read();
  if (number > (answered.get(what) ?? 0)) {
    answered.set(what, number);
    keep(value);
  }
};

/** Reads until it has an answer, and says once why it had none: what starts the window needs it. */
const insist = async <T>(read: () => Promise<T>): Promise<T> => {
  for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
    try {
      return await read();
    } catch (error) {
      if (wait === 1000) {
        fail(error);
      }
      await pause(wait);
    }
  }
};

export const refreshMachines = () =>
  inOrder("machines", api.machines, (machines) =>
    setState((current) => ({ machines: keepRows(current.machines, machines) })),
  );

export const refreshProjects = () =>
  inOrder("projects", api.projects, (projects) => {
    setState({ projects });
    for (const project of projects) {
      void refreshGit(project.id).catch(() => {});
    }
  });

/** Reads a project's git, or keeps what `read` answers of it. */
export const refreshGit = (project: string, read = () => api.git(project)) =>
  inOrder(`git ${project}`, read, (info) =>
    setState((current) => ({ git: { ...current.git, [project]: info } })),
  );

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

const readThreads = () =>
  inOrder("threads", api.threads, (threads) =>
    setState((current) => ({
      threads: keepRows(
        current.threads,
        threads.filter((thread) => !thread.archived),
      ),
      threadsLoaded: true,
    })),
  );

const readArchived = () =>
  inOrder(
    "archived",
    () => api.threads({ archived: true }),
    (threads) =>
      setState((current) => ({
        archived: keepRows(
          current.archived ?? [],
          threads.filter((thread) => thread.archived),
        ),
      })),
  );

/** Reads the lists of threads again. It does not fail: the feed has them read after each change. */
export const refreshThreads = async () => {
  await Promise.allSettled([readThreads(), readArchived()]);
};

/** The starred models as the person has them, while Nest does not yet. */
let stars: ReadonlyArray<string> | undefined;
const withStars = (providers: Providers): Providers =>
  stars === undefined ? providers : { ...providers, favorites: stars };

export const refreshCatalog = (refresh = false) =>
  inOrder(
    "providers",
    () => Promise.all([api.catalog(refresh), api.defaultModel(), api.providers()]),
    ([catalog, defaultModel, providers]) =>
      setState({
        providers: withStars(providers),
        catalog,
        defaultModel:
          defaultModel === undefined
            ? undefined
            : { model: defaultModel.model, effort: defaultModel.options?.effort },
      }),
  );

/** Makes a change to the providers, their models or the saved lists: Nest answers with all of it. */
export const changeProviders = (change: ProvidersPageChange) =>
  inOrder(
    "providers",
    () => api.changeProviders(change),
    (providers) => setState({ providers: withStars(providers) }),
  );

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
const scheduleCatalog = soon(refreshCatalog, 80);

// --- the feed ----------------------------------------------------------------------------------

/** The reads of timelines in progress, each with what the feed brought of its thread since. */
const reads = new Set<{ readonly thread: string; readonly came: Array<Feed> }>();

/** `timelines` put in the state, and what was sent gone from `outgoing` once its run is in them. */
const shown = (current: State, timelines: Readonly<Record<string, Timeline>>) => {
  const outgoing = { ...current.outgoing };
  for (const [thread, { runs }] of Object.entries(timelines)) {
    const sent = outgoing[thread];
    if (sent !== undefined && sent.length > 0) {
      outgoing[thread] = sent.filter(({ run }) => !runs.some((each) => each.run === run));
    }
  }
  return { timelines: { ...current.timelines, ...timelines }, outgoing };
};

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
    for (const read of reads) {
      if (read.thread === thread) {
        read.came.push(item);
      }
    }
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
    Object.assign(now, shown(state, timelines));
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
 * Reads runs of a thread (one in a turn with what it has said so far), and folds into them what
 * the feed brought meanwhile: a delta they have already, the fold places by its offset once.
 */
const readTimeline = async (thread: string, options: Parameters<typeof api.timeline>[1]) => {
  const read = { thread, came: [] };
  reads.add(read);
  try {
    let timeline = await api.timeline(thread, options);
    for (const item of read.came) {
      timeline = applyEvent(timeline, item);
    }
    return timeline;
  } finally {
    reads.delete(read);
  }
};

/** The last read of each thread's newest runs, while it is in progress: the one that counts. */
const newest = new Map<string, symbol>();

/**
 * Reads a thread's timeline: the newest runs first, as they are what is seen, and a page of those
 * before them after.
 */
export const loadTimeline = async (thread: string, force = false) => {
  if (!force && (state.timelines[thread] !== undefined || newest.has(thread))) {
    return;
  }
  const read = Symbol(thread);
  newest.set(thread, read);
  try {
    const timeline = await readTimeline(thread, { limit: NEWEST });
    if (newest.get(thread) !== read) {
      return;
    }
    setState((current) => ({
      ...shown(current, { [thread]: timeline }),
      timelineErrors: Object.fromEntries(
        Object.entries(current.timelineErrors).filter(([key]) => key !== thread),
      ),
    }));
    // What is seen does not wait for it, nor fail with it: the button reads it too.
    void loadOlder(thread).catch(() => {});
  } catch (error) {
    if (newest.get(thread) === read) {
      setState((current) => ({
        timelineErrors: {
          ...current.timelineErrors,
          [thread]: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  } finally {
    if (newest.get(thread) === read) {
      newest.delete(thread);
    }
  }
};

/** Reads older runs of a thread, before the oldest the timeline has. */
export const loadOlder = async (thread: string) => {
  const timeline = state.timelines[thread];
  if (timeline === undefined || !timeline.hasMore || timeline.nextCursor === undefined) {
    return;
  }
  const { nextCursor } = timeline;
  const older = await readTimeline(thread, { limit: PAGE, beforeRun: nextCursor });
  setState((current) => {
    const now = current.timelines[thread];
    // Read again meanwhile, or this page is there already.
    if (now?.nextCursor !== nextCursor) {
      return {};
    }
    return shown(current, {
      [thread]: {
        ...now,
        runs: [...older.runs, ...now.runs],
        hasMore: older.hasMore,
        nextCursor: older.nextCursor,
      },
    });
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
  const isSaving = stars !== undefined;
  stars = models;
  setState({ providers: { ...providers, favorites: models } });
  if (!isSaving) {
    void saveStars().catch((error: unknown) => {
      stars = undefined;
      fail(error);
      scheduleCatalog();
    });
  }
};

/** Sends the stars, and again while they change: the whole list goes each time, one at a time. */
const saveStars = async () => {
  for (let models = stars; models !== undefined; models = stars) {
    await changeProviders({ type: "favorites", models });
    if (stars === models) {
      stars = undefined;
    }
  }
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

/** What the feed says of its connection. Text streamed while there was none is in no event after. */
const onFeed = (feed: "live" | "reconnecting") => {
  const isBack = feed === "live" && state.feed === "reconnecting";
  setState({ feed });
  if (isBack) {
    for (const [thread, { runs }] of Object.entries(state.timelines)) {
      if (runs.some(isLive)) {
        void loadTimeline(thread, true);
      }
    }
  }
};

const readHead = () => Promise.all([api.boot(), api.head()]);

let started = false;
export const start = async () => {
  if (started) {
    return;
  }
  started = true;
  void insist(refreshMachines);
  // Another machine that does not answer is said in place of a thread, with a way back.
  const [boot, head] = await (machine === undefined ? insist(readHead) : readHead()).catch(
    (error: unknown) => {
      started = false;
      setState({ down: error instanceof Error ? error.message : String(error) });
      throw error;
    },
  );
  setState({ boot, down: undefined });
  // Read the state as of `head`, then follow from it: nothing is missed and nothing is read twice.
  void follow(head.gseq, onEvent, onFeed);
  void followChanges(scheduleCatalog);
  void insist(refreshProjects);
  void insist(refreshCatalog);
  await Promise.all([insist(readThreads), insist(readArchived)]);
  const { route, threads, archived = [] } = state;
  if (route.kind === "thread") {
    if ([...threads, ...archived].some((thread) => thread.id === route.thread)) {
      void loadTimeline(route.thread);
    } else {
      setState({ route: { kind: "home" } });
    }
  }
};
