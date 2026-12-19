// Reading Nest's records for the window: model names from the catalog, a thread's place in the
// tree of threads its runs started, its status as a row shows it, times in words.
import type { Catalog, CatalogEntry, ThreadInfo } from "./api.ts";

export interface ModelChoice {
  readonly id: string;
  readonly harness: string;
  readonly harnessLabel: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly efforts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly defaultEffort: string | undefined;
  readonly available: boolean;
}

export const harnessLabel = (entry: CatalogEntry) => entry.label;

/** Every model of the catalog, harness by harness. */
export const modelsOf = (catalog: Catalog | undefined): ReadonlyArray<ModelChoice> =>
  (catalog ?? []).flatMap((entry) =>
    entry.models.map((model) => {
      const effort = model.options.find(
        (option) => option.role === "reasoning" || option.id === "effort",
      );
      return {
        id: `${entry.name}/${model.id}`,
        harness: entry.name,
        harnessLabel: harnessLabel(entry),
        label: model.label ?? model.id,
        description: model.description,
        efforts:
          effort?.values.map((value) => ({ id: value.id, label: value.label ?? value.id })) ?? [],
        defaultEffort: typeof effort?.default === "string" ? effort.default : undefined,
        available: entry.available,
      };
    }),
  );

export const findModel = (catalog: Catalog | undefined, id: string | undefined) =>
  id === undefined ? undefined : modelsOf(catalog).find((model) => model.id === id);

/** The label of a model id, from the catalog where it has it. */
export const modelLabel = (catalog: Catalog | undefined, id: string | undefined): string => {
  if (id === undefined) {
    return "Default model";
  }
  return findModel(catalog, id)?.label ?? id.slice(id.indexOf("/") + 1);
};

/** The model a new thread starts on: the saved default, else the first available harness's. */
export const startingModel = (
  catalog: Catalog | undefined,
  saved: { readonly model: string; readonly effort?: string | undefined } | undefined,
): { model: string | undefined; effort: string | undefined } => {
  if (saved !== undefined && findModel(catalog, saved.model) !== undefined) {
    return { model: saved.model, effort: saved.effort };
  }
  const entry =
    (catalog ?? []).find((each) => each.available && each.name !== "demo") ??
    (catalog ?? []).find((each) => each.available);
  if (entry === undefined) {
    return { model: undefined, effort: undefined };
  }
  const id = entry.defaultModel ?? entry.models[0]?.id;
  if (id === undefined) {
    return { model: undefined, effort: undefined };
  }
  return {
    model: `${entry.name}/${id}`,
    effort: findModel(catalog, `${entry.name}/${id}`)?.defaultEffort,
  };
};

// --- threads -----------------------------------------------------------------------------------

export interface ThreadNode {
  readonly thread: ThreadInfo;
  readonly children: ReadonlyArray<ThreadNode>;
}

/** The parent thread of one a run started. */
export const parentOf = (thread: ThreadInfo): string | undefined =>
  thread.origin.kind === "agent" ? thread.origin.parentThread : undefined;

/** A project's threads as a tree: children under the thread whose run started them. */
/**
 * The sidebar's rows. A thread another thread started is a thread like any other, as in T3:
 * one row each, in the order given. Its parent is shown inside it, above its first message.
 */
export const treeOf = (threads: ReadonlyArray<ThreadInfo>): ReadonlyArray<ThreadNode> =>
  threads.map((thread) => ({ thread, children: [] }));

export type RowStatus = "running" | "waiting" | "failed" | "unread" | "idle";

export const rowStatus = (thread: ThreadInfo, unread: boolean): RowStatus => {
  switch (thread.status) {
    case "running":
    case "queued":
    case "waiting_children":
    case "paused":
      return "running";
    case "waiting_approval":
    case "waiting_question":
      return "waiting";
    case "failed":
    case "interrupted":
      return unread ? "failed" : "idle";
    case "idle":
      return unread ? "unread" : "idle";
  }
};

/**
 * The word a row shows at its right: "waiting" while its run is blocked on the person (an
 * approval, a question) or on its child threads, "working" while it otherwise goes on, "done"
 * when it finished and the person has not opened it since. A failed thread has its red dot.
 */
export const rowBadge = (
  thread: ThreadInfo,
  unread: boolean,
): "working" | "waiting" | "done" | undefined => {
  if (thread.status === "waiting_children") {
    return "waiting";
  }
  const status = rowStatus(thread, unread);
  return status === "running"
    ? "working"
    : status === "waiting"
      ? "waiting"
      : status === "unread"
        ? "done"
        : undefined;
};

export const statusWords: Record<ThreadInfo["status"], string> = {
  idle: "Idle",
  // A run waits in the queue only for the moment before its session takes it: to the person it
  // is already working, as in T3.
  queued: "Working",
  running: "Working",
  waiting_approval: "Waiting for approval",
  waiting_question: "Waiting for an answer",
  waiting_children: "Waiting for child threads",
  paused: "Paused for a usage limit",
  failed: "Failed",
  interrupted: "Interrupted",
};

// --- words -------------------------------------------------------------------------------------

export const ago = (iso: string | undefined, now = Date.now()): string => {
  if (iso === undefined) {
    return "";
  }
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) {
    return "now";
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.round(hours / 24);
  if (days < 7) {
    return `${days}d`;
  }
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

export const duration = (from: string | undefined, to: string | undefined): string => {
  if (from === undefined) {
    return "";
  }
  const ms = (to === undefined ? Date.now() : Date.parse(to)) - Date.parse(from);
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
};

export const tokens = (count: number | undefined): string => {
  if (count === undefined) {
    return "–";
  }
  if (count < 1000) {
    return String(count);
  }
  if (count < 1_000_000) {
    return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  }
  return `${(count / 1_000_000).toFixed(1)}M`;
};

/** A path relative to a root, for display. */
export const relative = (path: string, root: string | undefined): string => {
  if (root !== undefined && path.startsWith(`${root}/`)) {
    return path.slice(root.length + 1);
  }
  return path;
};

export const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const dirname = (path: string) => {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "" : path.slice(0, at);
};
