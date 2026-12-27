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
});
export type Project = typeof Project.Type;

export const Projects = Schema.Array(Project);

/** Where a thread works: its project's own checkout, or a worktree of its own. */
export const WorkspaceMode = Schema.Literals(["local", "worktree"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

/** The preset the server has for what every message shares (`server/preset.ts`), by its name. */
export const PRESET = "perch";

/** A thread's creation data: its workspace is made from it. */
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

/** The folder a clone of `url` (or GitHub's `owner/repo`) gets: its last part without `.git`. */
export const cloneName = (url: string) =>
  url
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .at(-1)
    ?.replace(/\.git$/, "") ?? "";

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
  branches: Schema.Array(Schema.String),
  /** Branches of its remotes, as `origin/name`, newest first. */
  remotes: Schema.optional(Schema.Array(Schema.String)),
});
export type GitInfo = typeof GitInfo.Type;

export const FileHits = Schema.Struct({ files: Schema.Array(Schema.String) });
export type FileHits = typeof FileHits.Type;

/** What one model used on one day, on the window's clock. */
export const UsageRow = Schema.Struct({
  /** `2026-01-31`. */
  day: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  runs: Schema.Int,
  /** What no cache had. */
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  /** Its thinking too, which `reasoning` has alone. */
  output: Schema.Number,
  reasoning: Schema.Number,
  /** In US dollars; left out where the provider told none. */
  cost: Schema.optional(Schema.Number),
  /** The tokens nobody told a cost of. */
  uncosted: Schema.Number,
});
export type UsageRow = typeof UsageRow.Type;

export const UsageReport = Schema.Struct({
  /** Every day asked for, oldest first. */
  days: Schema.Array(Schema.String),
  rows: Schema.Array(UsageRow),
});
export type UsageReport = typeof UsageReport.Type;

export const Boot = Schema.Struct({
  dataDir: Schema.String,
  fake: Schema.Boolean,
});
export type Boot = typeof Boot.Type;

export const ApiError = Schema.Struct({
  error: Schema.String,
  reason: Schema.optional(Schema.String),
});
