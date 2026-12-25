// Reading Nest's records for the window: model names from the catalog, a thread's status as a row
// shows it, what a new machine is called.
import type { ModelSelection } from "nest";

import type { Catalog, ThreadInfo, Timeline } from "./api.ts";

// --- models ------------------------------------------------------------------------------------

/** One text for a provider's model, by which a picker has its rows and finds their icons. */
export const keyOf = ({ provider, model }: Pick<ModelSelection, "provider" | "model">): string =>
  `${provider}/${model}`;

export const effortOf = ({ options }: ModelSelection): string | undefined => {
  const effort = options?.["effort"];
  return typeof effort === "string" ? effort : undefined;
};

/** The model of a key at an effort; it keeps the other settings it had, when it is `before`. */
export const selectionOf = (
  key: string,
  effort?: string,
  before?: ModelSelection,
): ModelSelection => {
  const slash = key.indexOf("/");
  const { effort: _effort, ...kept } =
    before !== undefined && keyOf(before) === key ? { ...before.options } : {};
  const options = { ...kept, ...(effort === undefined ? {} : { effort }) };
  return {
    provider: key.slice(0, slash),
    model: key.slice(slash + 1),
    ...(Object.keys(options).length === 0 ? {} : { options }),
  };
};

export interface ModelChoice {
  readonly provider: string;
  readonly providerLabel: string;
  /** As its provider names it. */
  readonly model: string;
  readonly label: string;
  readonly efforts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly defaultEffort: string | undefined;
  /** Whether it has a mode that plans and changes nothing. */
  readonly plans: boolean;
  /** Switched off in Settings: a picker leaves it out. */
  readonly hidden: boolean;
}

/** Every model of the catalog, provider by provider. */
export const modelsOf = (catalog: Catalog | undefined): ReadonlyArray<ModelChoice> =>
  (catalog ?? []).flatMap((entry) =>
    entry.models.map((model) => {
      const effort = model.options.find(
        (option) => option.role === "reasoning" || option.id === "effort",
      );
      return {
        provider: entry.name,
        providerLabel: entry.label,
        model: model.id,
        label: model.label ?? model.id,
        efforts:
          effort?.values.map((value) => ({ id: value.id, label: value.label ?? value.id })) ?? [],
        defaultEffort: typeof effort?.default === "string" ? effort.default : undefined,
        plans: model.options.some(
          (option) => option.role === "mode" && option.values.some(({ id }) => id === "plan"),
        ),
        hidden: model.hidden === true,
      };
    }),
  );

/** A selection's model in the catalog; for `default`, the one its provider runs on then. */
export const findModel = (catalog: Catalog | undefined, selection: ModelSelection | undefined) => {
  const entry = catalog?.find(({ name }) => name === selection?.provider);
  const id = selection?.model === "default" ? entry?.defaultModel : selection?.model;
  return modelsOf(catalog).find(
    ({ provider, model }) => provider === selection?.provider && model === id,
  );
};

/** What a model is called: by the catalog where it has it, else as its provider names it. */
export const modelLabel = (
  catalog: Catalog | undefined,
  selection: ModelSelection | undefined,
): string =>
  findModel(catalog, selection)?.label ??
  (selection === undefined || selection.model === "default"
    ? `Default model${selection === undefined ? "" : ` (${selection.provider})`}`
    : selection.model);

/** The model a new thread starts on: the saved default, else the first available provider's. */
export const startingModel = (
  catalog: Catalog | undefined,
  saved: ModelSelection | undefined,
): ModelSelection | undefined => {
  if (findModel(catalog, saved) !== undefined) {
    return saved;
  }
  const entry =
    (catalog ?? []).find((each) => each.available && each.name !== "demo") ??
    (catalog ?? []).find((each) => each.available);
  const model = entry?.defaultModel ?? entry?.models[0]?.id;
  if (entry === undefined || model === undefined) {
    return undefined;
  }
  const key = keyOf({ provider: entry.name, model });
  return selectionOf(key, findModel(catalog, selectionOf(key))?.defaultEffort);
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
