// What the backend and the window say to each other beside Nest's own routes. Nest's routes
// (`/nest/*`) carry threads, runs, the feed, the catalog and requests; these are the app's own
// records and the machine around them: projects, git, files.
import * as Schema from "effect/Schema";

/** A local directory the person works in. Its `id` is also the Nest `project` its threads are in. */
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  git: Schema.Boolean,
  addedAt: Schema.String,
});
export type Project = typeof Project.Type;

export const Projects = Schema.Array(Project);

/** Where a thread works: its project's own checkout, or a worktree of its own. */
export const WorkspaceMode = Schema.Literals(["local", "worktree"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

/** A thread's creation data: the agent reads its workspace from it. */
export const ThreadData = Schema.Struct({
  project: Schema.String,
  root: Schema.String,
  workspace: WorkspaceMode,
  /** The branch or commit a worktree starts from. */
  base: Schema.optional(Schema.String),
});
export type ThreadData = typeof ThreadData.Type;

/** How much a message may do, as the composer offers it. */
export const AccessMode = Schema.Literals(["read", "ask", "auto", "full"]);
export type AccessMode = typeof AccessMode.Type;

/** A project from a folder on disk, a new repository by name, or a clone, in `parent`. */
export const AddProjectBody = Schema.Union([
  Schema.Struct({ path: Schema.String }),
  Schema.Struct({ create: Schema.String, parent: Schema.optional(Schema.String) }),
  Schema.Struct({ clone: Schema.String, parent: Schema.optional(Schema.String) }),
]);
export type AddProjectBody = typeof AddProjectBody.Type;
/** Where a new or cloned project goes unless told otherwise. */
export const Places = Schema.Struct({ parent: Schema.String });
export type Places = typeof Places.Type;
export const CheckoutBody = Schema.Struct({ branch: Schema.String });
export const RenameProjectBody = Schema.Struct({ name: Schema.String });
export const OpenBody = Schema.Struct({
  path: Schema.String,
  with: Schema.optional(Schema.Literals(["finder", "editor", "terminal"])),
});

export const GitInfo = Schema.Struct({
  repo: Schema.Boolean,
  branch: Schema.optional(Schema.String),
  head: Schema.optional(Schema.String),
  /** Files changed and not committed. */
  dirty: Schema.Number,
  branches: Schema.Array(Schema.String),
  /** Branches of its remotes, as `origin/name`, newest first. */
  remotes: Schema.optional(Schema.Array(Schema.String)),
});
export type GitInfo = typeof GitInfo.Type;

export const FileHits = Schema.Struct({
  files: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
});
export type FileHits = typeof FileHits.Type;

export const Boot = Schema.Struct({
  version: Schema.String,
  dataDir: Schema.String,
  home: Schema.String,
  fake: Schema.Boolean,
  agent: Schema.String,
});
export type Boot = typeof Boot.Type;

export const ApiError = Schema.Struct({
  error: Schema.String,
  tag: Schema.optional(Schema.String),
});

/** An ACP agent the person added, beside the built-in harnesses: Nest runs it by its command. */
export const CustomAgent = Schema.Struct({
  /** Its harness name in Nest, and its id here. */
  id: Schema.String,
  label: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The ACP registry's id, when it came from there. */
  registryId: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
});
export type CustomAgent = typeof CustomAgent.Type;

/** An agent of the ACP registry, as Perch offers it. */
export const RegistryAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  /** How Perch would start it on this machine; absent when it has no way for this platform. */
  via: Schema.optional(Schema.Literals(["npx", "uvx", "binary"])),
  /** Whether it is added already. */
  added: Schema.Boolean,
});
export type RegistryAgent = typeof RegistryAgent.Type;

/** Perch's own harnesses, by name: removed in Settings and added back from the same sheet. */
export const BUILT_IN: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  demo: "Demo",
};

export const AddAgentBody = Schema.Union([
  Schema.Struct({ registry: Schema.String }),
  Schema.Struct({ builtin: Schema.String }),
  Schema.Struct({
    label: Schema.String,
    command: Schema.String,
    args: Schema.optional(Schema.Array(Schema.String)),
  }),
]);
export type AddAgentBody = typeof AddAgentBody.Type;
