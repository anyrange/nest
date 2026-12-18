// The one agent the workbench runs: a coding agent in a project, as t3code runs one, with the
// harness's own system prompt and tools. A thread's creation data says where it works (the
// project's directory, or a worktree of its own); each message says the model, the access and
// whether it may delegate, as the composer chose them.
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { defineAgent, worktree } from "nest";
import type { AccessChoice, DispatchOptions, RunInfo } from "nest";

import { ThreadData } from "../shared/api.ts";
import type { AccessMode, Settings } from "../shared/api.ts";

export const AGENT = "coder";

/** The agent, with its worktrees under `dataDir`. */
export const coder = (dataDir: string) =>
  defineAgent({
    name: AGENT,
    description: "A coding agent working in one of the workbench's projects.",
    data: Schema.toStandardSchemaV1(ThreadData),
    // Each message gives its own access (the composer's mode). The agent's own is the middle one,
    // `workspace`, because a child thread is refused when its agent's access is above the access
    // its parent's run has (not lowered to it): at `full` here, no `read` or `workspace` run could
    // delegate. A `full` message raises it, which the plain API allows (FINDINGS.md).
    access: "workspace",
    permissions: "auto",
    // A restart of the server goes on with the turn it cut off, as a desktop app would.
    onInterrupted: "resume",
    workspace: (data) =>
      data.workspace === "worktree"
        ? worktree({
            repository: data.root,
            directory: NodePath.join(dataDir, "worktrees"),
            mirrors: NodePath.join(dataDir, "repos"),
          })
        : { path: data.root },
    toolkits: {
      orchestration: {
        // A child thread works in the same project, the same way.
        agents: [{ agent: AGENT, data: (parent: ThreadData) => parent }],
        maxDepth: 2,
        maxChildren: 6,
        maxRuns: 24,
      },
    },
  });

/** A composer's access mode as Nest's access and permissions. */
export const accessOf = (
  mode: AccessMode,
): { readonly access: AccessChoice; readonly permissions: "auto" | "ask" } => {
  switch (mode) {
    case "read":
      return { access: "read", permissions: "auto" };
    case "ask":
      return { access: "workspace", permissions: "ask" };
    case "auto":
      return { access: "workspace", permissions: "auto" };
    case "full":
      return { access: "full", permissions: "auto" };
  }
};

/** What a dispatch of a message takes from its settings. */
export const dispatchOptionsOf = (
  settings: Settings,
): Pick<DispatchOptions, "model" | "options" | "access" | "permissions" | "toolkits"> => ({
  ...(settings.model === undefined ? {} : { model: settings.model }),
  ...(settings.effort === undefined ? {} : { options: { effort: settings.effort } }),
  ...accessOf(settings.mode),
  // The agent has the orchestration toolkit; a message that may not delegate turns it off. A
  // read-only run cannot start a child of this agent, whose access is above it.
  ...(settings.delegate && settings.mode !== "read" ? {} : { toolkits: { orchestration: false } }),
});

/** A run's settings back from what the store recorded of it. */
export const settingsOf = (
  run: Pick<RunInfo, "models" | "access" | "permissions" | "toolkits">,
): Settings => {
  const first = run.models[0];
  const model = typeof first === "string" ? first : first?.model;
  const effort = typeof first === "string" ? undefined : first?.effort;
  const level = run.access?.level;
  const mode: AccessMode =
    level === "read"
      ? "read"
      : level === "workspace"
        ? run.permissions === "ask"
          ? "ask"
          : "auto"
        : "full";
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    mode,
    delegate: run.toolkits?.["orchestration"] !== false,
  };
};
