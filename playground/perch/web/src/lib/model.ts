// Reading Nest's records for the window: model names from the catalog, a thread's status as a row
// shows it, what a new machine is called.
import type { Catalog, ThreadInfo, Timeline } from "./api.ts";

export interface ModelChoice {
  readonly id: string;
  readonly harness: string;
  readonly harnessLabel: string;
  readonly label: string;
  readonly efforts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly defaultEffort: string | undefined;
  /** Switched off in Settings: a picker leaves it out. */
  readonly hidden: boolean;
}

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
        harnessLabel: entry.label,
        label: model.label ?? model.id,
        efforts:
          effort?.values.map((value) => ({ id: value.id, label: value.label ?? value.id })) ?? [],
        defaultEffort: typeof effort?.default === "string" ? effort.default : undefined,
        hidden: model.hidden === true,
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

export const isLive = ({ state }: Timeline["runs"][number]) =>
  state === "running" ||
  state === "queued" ||
  state === "waiting_children" ||
  state === "waiting" ||
  state === "paused";

export type RowStatus = "running" | "waiting" | "failed" | "unread" | "idle";

export const rowStatus = (thread: ThreadInfo, unread: boolean): RowStatus => {
  switch (thread.status) {
    case "running":
    case "queued":
    case "waiting_children":
    case "waiting":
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
  waiting: "Waiting for its time",
  paused: "Paused for a usage limit",
  failed: "Failed",
  interrupted: "Interrupted",
};

// --- machines ----------------------------------------------------------------------------------

/** What a machine is called unless the person says: `box` for `me@box.example.com`, an IP whole. */
export const machineName = (host: string): string => {
  const at =
    host
      .trim()
      .replace(/^ssh:\/\//, "")
      .split("@")
      .at(-1) ?? "";
  const ipv6 = /^\[([^\]]+)\]/.exec(at)?.[1] ?? (at.split(":").length > 2 ? at : undefined);
  if (ipv6 !== undefined) {
    // A name starts with a letter or a digit, and has no colon.
    return ipv6.replaceAll(/[^\w.]+/g, "-").replace(/^-/, "");
  }
  const name = at.split(/[:/]/)[0] ?? "";
  return /^[\d.]+$/.test(name) ? name : (name.split(".")[0] ?? "");
};
