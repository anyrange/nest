// What a diff and a checkpoint of a workspace's files come to, as values. `Workspace.ts` and
// `Checkpoints.ts` make them with git; here are the schemas alone, with nothing of Node's, so that
// a client can decode one in a browser.
import * as Schema from "effect/Schema";

/** One file a diff changes. Its paths are from the repository's root, with `/`. */
export const DiffFile = Schema.Struct({
  path: Schema.String,
  /** Where it was, when it was renamed or copied. */
  oldPath: Schema.optional(Schema.String),
  /** `untracked`: new in the working tree, and not in the index. */
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "copied", "untracked"]),
  /** Lines, `0` for a binary file. */
  additions: Schema.Number,
  deletions: Schema.Number,
  binary: Schema.Boolean,
});
export type DiffFile = typeof DiffFile.Type;

export const DiffResult = Schema.Struct({
  /** The commit compared from: none in a repository without commits. */
  base: Schema.optional(Schema.String),
  /** The commit compared to: none for the working tree. */
  head: Schema.optional(Schema.String),
  /** Every file, whether or not `patch` was cut. */
  files: Schema.Array(DiffFile),
  /** The unified diff, up to its last whole line within `maxPatchBytes`. */
  patch: Schema.String,
  truncated: Schema.Boolean,
  totalAdditions: Schema.Number,
  totalDeletions: Schema.Number,
});
export type DiffResult = typeof DiffResult.Type;

export const CheckpointSnapshot = Schema.Struct({
  id: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
  /** The commit `HEAD` was at: none in a repository without commits. */
  head: Schema.optional(Schema.String),
  /** The working tree was as `HEAD` has it, so the checkpoint is that commit. */
  cleanHead: Schema.Boolean,
});
export type CheckpointSnapshot = typeof CheckpointSnapshot.Type;

export const CheckpointEntry = Schema.Struct({
  id: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
});
export type CheckpointEntry = typeof CheckpointEntry.Type;
