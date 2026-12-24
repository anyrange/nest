// The window's side of the wire: Nest's own routes (`/nest/*`) and the app's (`/api/*`), on the
// backend, with Perch's token. On another machine they are that machine's, reached through this
// one's (`/nest/machines/:id/app/*`): the same routes under another base. What comes back is decoded with Nest's schemas (`nest/schemas`)
// and the app's (`shared/api.ts`), never cast.
import * as Schema from "effect/Schema";
import type { ProvidersPageChange } from "nest";
import {
  AttachmentMeta,
  CatalogEntry as CatalogEntrySchema,
  DiffResult,
  FeedEvent,
  ListedAgent,
  Machine,
  MachineKindInfo,
  MachineStatus,
  ModelOptions,
  PlanUsage,
  ProvidersPage,
  Request as NestRequest,
  Run,
  Thread,
  ThreadTimeline,
  WorkspaceRecord,
} from "nest/schemas";

import {
  ApiError as ApiErrorBody,
  Boot,
  FileHits,
  GitInfo,
  Places,
  Project,
  Projects,
} from "../../../shared/api.ts";
import type { AccessMode, AddProjectBody, ThreadData } from "../../../shared/api.ts";

import { machine } from "./persist.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly tag: string | undefined;
  readonly reason: string | undefined;
  constructor(status: number, message: string, tag?: string, reason?: string) {
    super(message);
    this.status = status;
    this.tag = tag;
    this.reason = reason;
  }
}

/** Where the routes of the machine the window is on are. */
const base = machine === undefined ? "" : `/nest/machines/${encodeURIComponent(machine.id)}/app`;

/** The window's token: from Electron's preload, else from the page's own address. */
const connection = (() => {
  const bridge = window.perch;
  if (bridge !== undefined) {
    return { token: bridge.token };
  }
  const fromHash = /token=([^&]+)/.exec(window.location.hash)?.[1];
  if (fromHash !== undefined) {
    try {
      sessionStorage.setItem("perch.token", fromHash);
    } catch {
      // private window: kept for this page only
    }
    history.replaceState(null, "", window.location.pathname);
  }
  let stored: string | null;
  try {
    stored = sessionStorage.getItem("perch.token");
  } catch {
    stored = null;
  }
  return { token: fromHash ?? stored ?? "" };
})();

const headers = (extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${connection.token}`,
  ...extra,
});

const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(ApiErrorBody));

const call = async <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  path: string,
  init: { readonly method?: string; readonly body?: unknown; readonly at?: string } = {},
): Promise<S["Type"]> => {
  const response = await fetch(`${init.at ?? base}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: headers(init.body === undefined ? {} : { "content-type": "application/json" }),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    const error = decodeError(text);
    throw new ApiError(
      response.status,
      error._tag === "Some" ? error.value.error : `${response.status} ${response.statusText}`,
      error._tag === "Some" ? error.value.tag : undefined,
      error._tag === "Some" ? error.value.reason : undefined,
    );
  }
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text === "" ? "null" : text);
};

const Nothing = Schema.Unknown;
const Accepted = Schema.Struct({ run: Schema.String, thread: Schema.String });
const SteerAnswer = Schema.Struct({
  outcome: Schema.String,
  steer: Schema.String,
  run: Schema.optional(Schema.String),
});
const Interrupted = Schema.Struct({ interrupted: Schema.Boolean });
const Head = Schema.Struct({ gseq: Schema.Number });
const DefaultModel = Schema.Struct({
  model: Schema.String,
  options: Schema.optional(ModelOptions),
});
const Compacted = Schema.Struct({
  beforeTokens: Schema.optional(Schema.Number),
  afterTokens: Schema.optional(Schema.Number),
  summary: Schema.optional(Schema.String),
});

export type Catalog = ReadonlyArray<typeof CatalogEntrySchema.Type>;
export type CatalogEntry = typeof CatalogEntrySchema.Type;
export type ThreadInfo = typeof Thread.Type;
export type RunInfo = typeof Run.Type;
export type RequestInfo = typeof NestRequest.Type;
export type Timeline = typeof ThreadTimeline.Type;
export type Diff = typeof DiffResult.Type;
export type Feed = typeof FeedEvent.Type;
export type Attachment = typeof AttachmentMeta.Type;
export type Usage = typeof PlanUsage.Type;
export type Providers = typeof ProvidersPage.Type;
export type MachineInfo = typeof Machine.Type;
export type MachineKind = typeof MachineKindInfo.Type;
export type MachineState = typeof MachineStatus.Type;
export type Workspace = typeof WorkspaceRecord.Type;

/** What a message is sent with, as the composer chose it. */
export interface SendSettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly access: AccessMode;
  readonly plan: boolean;
  readonly delegate: boolean;
}

const accessOf = (mode: AccessMode) => {
  switch (mode) {
    case "read":
      return { access: "read", permissions: "auto" } as const;
    case "ask":
      return { access: "workspace", permissions: "ask" } as const;
    case "auto":
      return { access: "workspace", permissions: "auto" } as const;
    case "full":
      return { access: "full", permissions: "auto" } as const;
  }
};

const dispatchBody = (settings: SendSettings) => ({
  ...(settings.model === undefined ? {} : { model: settings.model }),
  ...(settings.effort === undefined ? {} : { options: { effort: settings.effort } }),
  ...accessOf(settings.access),
  ...(settings.plan ? { mode: "plan" } : {}),
  ...(settings.delegate && settings.access !== "read"
    ? {}
    : { toolkits: { orchestration: false } }),
});

const icons = new Map<string, Promise<string | undefined>>();

/** A project's icon as an object URL, fetched once: an `<img>` cannot send the token. */
export const projectIcon = (project: string) => {
  let icon = icons.get(project);
  if (icon === undefined) {
    icon = fetch(`${base}/api/projects/${project}/icon`, { headers: headers() })
      .then(async (response) =>
        response.ok ? URL.createObjectURL(await response.blob()) : undefined,
      )
      .catch(() => undefined);
    icons.set(project, icon);
  }
  return icon;
};

/** Routes of the machine the person is at, whichever the window is on. */
const HERE = { at: "" };

export const api = {
  // --- the machines this one reaches
  machines: () => call(Schema.Array(Machine), "/nest/machines", HERE),
  machineKinds: () => call(Schema.Array(MachineKindInfo), "/nest/machine-kinds", HERE),
  machineStatus: (id: string) => call(MachineStatus, `/nest/machines/${id}/status`, HERE),
  /** Sets the machine up, where its kind does: the first time takes about a minute. */
  addMachine: (body: {
    readonly name: string;
    readonly kind: string;
    readonly settings: Readonly<Record<string, string>>;
  }) => call(Machine, "/nest/machines", { ...HERE, body }),
  updateMachine: (id: string, force: boolean) =>
    call(Nothing, `/nest/machines/${id}/update`, { ...HERE, body: { force } }),
  removeMachine: (id: string) =>
    call(Nothing, `/nest/machines/${id}`, { ...HERE, method: "DELETE" }),

  // --- the app's own routes
  boot: () => call(Boot, "/api/boot"),
  projects: () => call(Projects, "/api/projects"),
  addProject: (body: AddProjectBody) => call(Project, "/api/projects", { body }),
  places: () => call(Places, "/api/places"),
  checkout: (project: string, branch: string) =>
    call(GitInfo, `/api/projects/${project}/checkout`, { body: { branch } }),
  renameProject: (id: string, name: string) =>
    call(Project, `/api/projects/${id}`, { method: "PATCH", body: { name } }),
  removeProject: (id: string) => call(Nothing, `/api/projects/${id}`, { method: "DELETE" }),
  git: (project: string, path?: string) =>
    call(
      GitInfo,
      `/api/projects/${project}/git${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`,
    ),
  files: (project: string, query: string, path?: string) =>
    call(
      FileHits,
      `/api/projects/${project}/files?q=${encodeURIComponent(query)}${path === undefined ? "" : `&path=${encodeURIComponent(path)}`}`,
    ),
  open: (path: string, app: "finder" | "editor" | "terminal") =>
    call(Nothing, "/api/open", { body: { path, with: app } }),

  // --- Nest's routes
  /** All that Settings shows of the providers, and any change it makes of them. */
  providers: () => call(ProvidersPage, "/nest/providers-page"),
  changeProviders: (change: ProvidersPageChange) =>
    call(ProvidersPage, "/nest/providers-page", { body: change }),
  agents: () => call(Schema.Array(ListedAgent), "/nest/provider-registry"),
  catalog: (refresh = false) =>
    call(Schema.Array(CatalogEntrySchema), `/nest/catalog${refresh ? "?refresh=1" : ""}`),
  defaultModel: () =>
    call(DefaultModel, "/nest/default-model").catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) {
        return undefined;
      }
      throw error;
    }),
  setDefaultModel: (model: string, effort?: string) =>
    call(DefaultModel, "/nest/default-model", {
      method: "PUT",
      body: { model, ...(effort === undefined ? {} : { options: { effort } }) },
    }),
  planUsage: (harness: string) => call(PlanUsage, `/nest/plan-usage/${harness}`),
  head: () => call(Head, "/nest/events/head"),
  threads: (options: { archived?: boolean; limit?: number } = {}) =>
    call(
      Schema.Array(Thread),
      `/nest/threads?limit=${options.limit ?? 500}${options.archived === true ? "&archived=1" : ""}`,
    ),
  timeline: (thread: string, options: { limit?: number; beforeRun?: string } = {}) =>
    call(
      ThreadTimeline,
      `/nest/threads/${thread}/timeline?limit=${options.limit ?? 30}${options.beforeRun === undefined ? "" : `&beforeRun=${options.beforeRun}`}`,
    ),
  runs: (thread: string) => call(Schema.Array(Run), `/nest/runs?thread=${thread}&limit=200`),
  run: (id: string) => call(Schema.Unknown, `/nest/runs/${id}`),
  threadDiff: (thread: string) =>
    call(DiffResult, `/nest/threads/${thread}/diff?includeUntracked=1`),
  runDiff: (run: string) => call(DiffResult, `/nest/runs/${run}/diff?includeUntracked=1`),
  workspaces: (thread?: string) =>
    call(
      Schema.Array(WorkspaceRecord),
      `/nest/workspaces${thread === undefined ? "" : `?thread=${thread}`}`,
    ),
  requests: () => call(Schema.Array(NestRequest), "/nest/requests"),
  newThread: (
    message: string,
    data: ThreadData,
    settings: SendSettings,
    attachments: ReadonlyArray<{ id: string }>,
    agent: string,
  ) =>
    call(Accepted, `/nest/agents/${agent}/runs`, {
      body: {
        message,
        project: data.project,
        data,
        ...dispatchBody(settings),
        ...(attachments.length === 0 ? {} : { attachments }),
      },
    }),
  send: (
    thread: string,
    message: string,
    settings: SendSettings,
    attachments: ReadonlyArray<{ id: string }>,
    agent: string,
  ) =>
    call(Accepted, `/nest/agents/${agent}/runs`, {
      body: {
        thread,
        message,
        ...dispatchBody(settings),
        ...(attachments.length === 0 ? {} : { attachments }),
      },
    }),
  steer: (run: string, message: string, key: string, attachments: ReadonlyArray<{ id: string }>) =>
    call(SteerAnswer, `/nest/runs/${run}/steer`, {
      body: { message, idempotencyKey: key, ...(attachments.length === 0 ? {} : { attachments }) },
    }),
  interrupt: (run: string) =>
    call(Interrupted, `/nest/runs/${run}/interrupt`, { body: { reason: "Stopped in Perch" } }),
  cancel: (run: string) =>
    call(Nothing, `/nest/runs/${run}/cancel`, { body: { reason: "Cancelled in Perch" } }),
  answer: (request: string, answer: unknown) =>
    call(Nothing, `/nest/requests/${request}`, { body: answer }),
  rename: (thread: string, title: string) =>
    call(Thread, `/nest/threads/${thread}`, { method: "PATCH", body: { title } }),
  archive: (thread: string, archived: boolean) =>
    call(Thread, `/nest/threads/${thread}`, { method: "PATCH", body: { archived } }),
  remove: (thread: string, force = false) =>
    call(Nothing, `/nest/threads/${thread}${force ? "?force=1" : ""}`, { method: "DELETE" }),
  fork: (thread: string, fromRun?: string) =>
    call(Thread, `/nest/threads/${thread}/fork`, {
      body: fromRun === undefined ? {} : { fromRun },
    }),
  compact: (thread: string) => call(Compacted, `/nest/threads/${thread}/compact`, { body: {} }),
  rollback: (thread: string, toRun?: string) =>
    call(Schema.Unknown, `/nest/threads/${thread}/rollback`, {
      body: toRun === undefined ? {} : { toRun },
    }),
  attach: async (file: File): Promise<Attachment> => {
    const response = await fetch(`${base}/nest/attachments`, {
      method: "POST",
      headers: headers({
        "content-type": file.type === "" ? "application/octet-stream" : file.type,
        "x-attachment-name": encodeURIComponent(file.name),
      }),
      body: file,
    });
    const text = await response.text();
    if (!response.ok) {
      const error = decodeError(text);
      throw new ApiError(
        response.status,
        error._tag === "Some" ? error.value.error : "Upload failed",
      );
    }
    return Schema.decodeUnknownSync(Schema.fromJsonString(AttachmentMeta))(text);
  },
  attachmentUrl: (id: string) =>
    `${base}/nest/attachments/${id}?token=${encodeURIComponent(connection.token)}`,
};

const decodeFeed = Schema.decodeUnknownOption(Schema.fromJsonString(FeedEvent));

/**
 * What a route of Nest's sends as server-sent events, a block at a time, until it ends. Read with
 * `fetch` and parsed here: `EventSource` cannot send the token (FINDINGS.md).
 */
const blocksOf = async function* (path: string, signal: AbortSignal) {
  const response = await fetch(`${base}${path}`, { headers: headers(), signal });
  if (!response.ok || response.body === null) {
    throw new Error(`The feed answered ${response.status}.`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return;
    }
    buffer += chunk.value;
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      yield buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
  }
};

const dataOf = (block: string) =>
  block
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6))
    .join("\n");

const pause = async (ms: number) => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/** Tells of each change to the providers, the catalog and the saved models, for as long as it runs. */
export const followChanges = async (onChange: () => void): Promise<never> => {
  for (;;) {
    try {
      for await (const block of blocksOf("/nest/changes", new AbortController().signal)) {
        if (dataOf(block) !== "") {
          onChange();
        }
      }
    } catch {
      // dropped: try again
    }
    await pause(1000);
    // One may have been missed meanwhile.
    onChange();
  }
};

/** Follows Nest's `GET /events` after `cursor`, reconnecting after the last stored event it had. */
export const follow = (
  cursor: number,
  onEvent: (item: Feed) => void,
  onStatus: (status: "live" | "reconnecting") => void,
): (() => void) => {
  let last = cursor;
  let stopped = false;
  let controller = new AbortController();
  const connect = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const path = `/nest/events?after=${last}&coalesceMs=40`;
        for await (const block of blocksOf(path, controller.signal)) {
          if (block.startsWith(": sync")) {
            onStatus("live");
            continue;
          }
          const item = decodeFeed(dataOf(block));
          if (item._tag === "None") {
            continue;
          }
          if (!("live" in item.value)) {
            last = Math.max(last, item.value.gseq);
          }
          onEvent(item.value);
        }
      } catch {
        // dropped: try again
      }
      if (!stopped) {
        onStatus("reconnecting");
        await pause(1000);
      }
    }
  };
  void connect();
  return () => {
    stopped = true;
    controller.abort();
  };
};
