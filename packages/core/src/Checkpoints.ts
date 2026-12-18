// A checkpoint is the working tree of a repository as it was: a commit under a hidden ref,
// `refs/nest/checkpoints/<id>`, that no branch has. Each is made and restored through a copy of the
// index, so neither the user's branch, their `HEAD` nor what they staged changes.
//
// It holds the files git tracks and the new ones it does not ignore. What it does not hold is never
// lost to a restore: ignored files, repositories nested in this one, what is inside a submodule,
// and the paths a capture excluded, tracked or not, which a restore neither writes nor deletes.
//
// Its ref is written and deleted as itself (`--no-deref`), and only a ref under
// `refs/nest/checkpoints/` that is not a symbolic one is restored: a ref an agent pointed at a
// branch is never followed.
import { lstat, realpath, rm, rmdir } from "node:fs/promises";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { CheckpointEntry, CheckpointSnapshot } from "./Snapshots.ts";
import * as Workspace from "./Workspace.ts";

// --- errors and schemas ------------------------------------------------------------------------

/**
 * - `not_a_repo`: the directory is in no git working tree.
 * - `missing_checkpoint`: `ref` names no checkpoint, or no commit.
 * - `git_failed`: git, or the file system, refused something else; `cause` has its output.
 * - `unsafe_restore`: files no checkpoint holds are where a restore has to write; `cause` names
 *   them, and nothing was changed.
 */
export const CheckpointProblem = Schema.Literals([
  "not_a_repo",
  "missing_checkpoint",
  "git_failed",
  "unsafe_restore",
]);

export class CheckpointError extends Schema.TaggedError<CheckpointError>()("CheckpointError", {
  dir: Schema.String,
  reason: CheckpointProblem,
  ref: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const prefix = `Checkpoint of ${this.dir}`;
    switch (this.reason) {
      case "not_a_repo":
        return `${prefix}: the directory is not in a git working tree.`;
      case "missing_checkpoint":
        return `${prefix}: there is no "${this.ref ?? ""}".`;
      case "unsafe_restore":
        return `${prefix}: restoring "${this.ref ?? ""}" would delete files that are in no checkpoint (restore it with force to lose them).`;
      default:
        return `${prefix}: git failed.`;
    }
  }
}

export { CheckpointEntry, CheckpointSnapshot } from "./Snapshots.ts";

export interface CaptureOptions {
  /** Its name in the repository, shared by its worktrees. One captured again is replaced. */
  readonly id: string;
  readonly message?: string | undefined;
  /**
   * Files and directories to leave out, from the repository's root: the checkpoint keeps the list,
   * and its diffs and restores leave them out too.
   */
  readonly excludePaths?: ReadonlyArray<string> | undefined;
}

export interface RestoreOptions {
  /**
   * Delete what is in the way, also when no checkpoint holds it. Default `false`. An excluded path
   * is never deleted, forced or not.
   */
  readonly force?: boolean | undefined;
  /**
   * The commit the checkpoint was captured as: one the ref no longer names fails with
   * `missing_checkpoint`, and nothing is changed.
   */
  readonly expectedCommit?: string | undefined;
  /** Paths to leave as they are, beside those the checkpoint excluded, from the repository's root. */
  readonly excludePaths?: ReadonlyArray<string> | undefined;
}

export type Services = Workspace.Services;

// --- helpers -----------------------------------------------------------------------------------

const REFS = "refs/nest/checkpoints/";

/** The ref of a checkpoint by its id. */
export const refOf = (id: string): string => `${REFS}${id}`;

/** Staging or writing a large working tree takes longer than most commands. */
const TIMEOUT = Duration.minutes(10);

/** How often a restore looks for files created since, while something may still create them. */
const MAX_PASSES = 100;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Nest",
  GIT_AUTHOR_EMAIL: "nest@localhost",
  GIT_COMMITTER_NAME: "Nest",
  GIT_COMMITTER_EMAIL: "nest@localhost",
};

/** The last line of the message of a checkpoint that leaves paths out. */
const EXCLUDED = "Nest-Excluded: ";
const ExcludedPaths = Schema.fromJsonString(Schema.Array(Schema.String));

const git = (root: string, args: ReadonlyArray<string>, options: Workspace.GitOptions = {}) =>
  Workspace.runGit(root, args, { timeout: TIMEOUT, ...options });

const line = ({ stdout }: Workspace.GitOutput) => stdout.trim();

const isCheckpointError = Schema.is(CheckpointError);
const isWorkspaceError = Schema.is(Workspace.WorkspaceError);

/** Every failure as a `CheckpointError` about `dir`, as the caller gave it. */
const failure =
  (dir: string, ref?: string) =>
  (cause: unknown): CheckpointError => {
    if (isCheckpointError(cause)) {
      return cause;
    }
    const about = { dir, cause, ...(ref === undefined ? {} : { ref }) };
    if (isWorkspaceError(cause)) {
      if (cause.reason === "not_git") {
        return new CheckpointError({ ...about, reason: "not_a_repo" });
      }
      if (cause.reason === "invalid_ref") {
        return new CheckpointError({
          ...about,
          reason: "missing_checkpoint",
          ref: cause.name ?? ref,
        });
      }
    }
    return new CheckpointError({ ...about, reason: "git_failed" });
  };

/** The paths the checkpoint at `commit` left out. */
const excludedBy = Effect.fnUntraced(function* (root: string, commit: string) {
  const { stdout } = yield* git(root, ["cat-file", "commit", commit]);
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  return last.startsWith(EXCLUDED)
    ? yield* Schema.decodeEffect(ExcludedPaths)(last.slice(EXCLUDED.length))
    : [];
});

/** A path as `excludePaths` gives it, from the root: without `./` before it or `/` after it. */
const normalized = (given: string): string => given.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");

/** Those of `obstacles` that an excluded path is, or is inside: a restore must not delete them. */
const holdingExcluded = (
  obstacles: ReadonlyArray<string>,
  excluded: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const roots = excluded.flatMap((given) => {
    const root = normalized(given);
    return root === "" ? [] : [root];
  });
  return obstacles.filter((obstacle) => {
    const at = normalized(obstacle);
    return roots.some(
      (root) => root === at || root.startsWith(`${at}/`) || at.startsWith(`${root}/`),
    );
  });
};

/**
 * The git directory `dir` is in, absolute: a working tree's, or a bare repository's (a mirror),
 * which has no working tree. The refs of every worktree of a repository are reached from it.
 */
const gitDirOf = (dir: string) =>
  git(dir, ["rev-parse", "--absolute-git-dir"]).pipe(
    Effect.map(({ stdout }) => stdout.replace(/\r?\n$/, "")),
    Effect.mapError(
      (cause) =>
        new Workspace.WorkspaceError({
          workspace: dir,
          reason: "not_git",
          command: "git",
          cause,
        }),
    ),
  );

/**
 * The commit a checkpoint's ref names, refused unless it is a checkpoint's: under
 * `refs/nest/checkpoints/`, not a symbolic ref, and the `expected` commit where one is given.
 */
const checkpointCommit = Effect.fnUntraced(function* (
  dir: string,
  root: string,
  ref: string,
  expected: string | undefined,
) {
  const refused = (why: string) =>
    new CheckpointError({ dir, reason: "missing_checkpoint", ref, cause: new Error(why) });
  if (!ref.startsWith(REFS) || ref.length === REFS.length) {
    return yield* refused(`${ref} is not under ${REFS}.`);
  }
  yield* git(root, ["check-ref-format", ref]).pipe(
    Effect.mapError(() => refused(`${ref} is not a ref's name.`)),
  );
  const symbolic = yield* git(root, ["symbolic-ref", "--quiet", ref], { exitCodes: [0, 1, 128] });
  if (symbolic.exitCode === 0) {
    return yield* refused(`${ref} is a symbolic ref, to ${line(symbolic)}.`);
  }
  const { exitCode } = yield* git(root, ["show-ref", "--verify", "--quiet", ref], {
    exitCodes: [0, 1],
  });
  if (exitCode !== 0) {
    return yield* refused(`There is no ${ref}.`);
  }
  const commit = yield* Workspace.commitAt(root, ref);
  if (expected !== undefined && commit !== expected) {
    return yield* refused(`${ref} names ${commit}, not the checkpoint's ${expected}.`);
  }
  return commit;
});

const untrackedFiles = (
  root: string,
  env: Readonly<Record<string, string>>,
  scope: ReadonlyArray<string>,
) =>
  git(root, ["ls-files", "--others", "--exclude-standard", "-z", ...scope], { env }).pipe(
    Effect.map(Workspace.pathsOf),
  );

/** Reads what changed on disk into a copied index, with the files the user marked unchanged. */
const refresh = (root: string, env: Readonly<Record<string, string>>) =>
  // It answers 1 when some did change.
  git(root, ["update-index", "-q", "--really-refresh"], { env, exitCodes: [0, 1] });

/** The files whose content, kind or mode on disk is not the copied index's; submodules aside. */
const changedFiles = (
  root: string,
  env: Readonly<Record<string, string>>,
  scope: ReadonlyArray<string>,
) =>
  git(root, ["diff-files", "--name-only", "--ignore-submodules=all", "-z", ...scope], { env }).pipe(
    Effect.map(Workspace.pathsOf),
  );

const onDisk = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: (cause) => cause });

const hasCode = (error: unknown, codes: ReadonlyArray<string>): boolean =>
  Predicate.hasProperty(error, "code") &&
  typeof error.code === "string" &&
  codes.includes(error.code);

/**
 * What stands where `files` have to be written: a directory in a file's place, or a file (or a
 * link) in a directory's.
 */
const obstacles = async (
  root: string,
  files: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const kinds = new Map<string, "directory" | "file" | "none">();
  const kindOf = async (file: string) => {
    const known = kinds.get(file);
    if (known !== undefined) {
      return known;
    }
    const kind = await lstat(`${root}/${file}`).then(
      (info) => (info.isDirectory() ? "directory" : "file"),
      (error: unknown) => {
        if (hasCode(error, ["ENOENT", "ENOTDIR"])) {
          return "none" as const;
        }
        throw error;
      },
    );
    kinds.set(file, kind);
    return kind;
  };
  const found = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const at = parts.slice(0, depth).join("/");
      const kind = await kindOf(at);
      if (kind !== "none" && (kind === "directory") === (depth === parts.length)) {
        found.add(at);
      }
      if (kind !== "directory") {
        break;
      }
    }
  }
  return [...found];
};

/** Those of `directories` that are repositories, which git does not list in a file's place. */
const repositories = async (
  root: string,
  directories: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const found: Array<string> = [];
  for (const directory of directories) {
    const isRepository = await lstat(`${root}/${directory}/.git`).then(
      () => true,
      (error: unknown) => {
        if (hasCode(error, ["ENOENT", "ENOTDIR"])) {
          return false;
        }
        throw error;
      },
    );
    if (isRepository) {
      found.push(directory);
    }
  }
  return found;
};

/** Deletes files, and the directories that leaves empty, except `keep` and those it is in. */
const deleteFiles = async (
  path: Path.Path,
  root: string,
  files: ReadonlyArray<string>,
  keep: string,
): Promise<void> => {
  const parents = new Set<string>();
  for (const file of files) {
    const target = path.join(root, file);
    await rm(target, { force: true });
    parents.add(path.dirname(target));
  }
  for (const parent of parents) {
    for (
      let directory = parent;
      directory !== root && !`${keep}${path.sep}`.startsWith(`${directory}${path.sep}`);
      directory = path.dirname(directory)
    ) {
      try {
        await rmdir(directory);
      } catch (error) {
        if (hasCode(error, ["ENOENT"])) {
          continue;
        }
        if (hasCode(error, ["ENOTEMPTY", "EEXIST"])) {
          break;
        }
        throw error;
      }
    }
  }
};

// --- operations --------------------------------------------------------------------------------

/**
 * Records the working tree of the repository `dir` is in, all of it, under `refOf(id)`. The commit
 * is `HEAD` itself when the files are as it has them and nothing is excluded, and a child of it
 * otherwise.
 */
export const capture: (
  dir: string,
  options: CaptureOptions,
) => Effect.Effect<CheckpointSnapshot, CheckpointError, Services> = Effect.fn(
  "Checkpoints.capture",
)(
  function* (dir: string, options: CaptureOptions) {
    const { id, excludePaths = [] } = options;
    const root = yield* Workspace.repositoryRoot(dir);
    const ref = refOf(id);
    yield* git(root, ["check-ref-format", ref]);
    const head = yield* Workspace.headCommit(root);
    // From the user's index rather than from `HEAD`: it has the files they added though ignored,
    // leaves out those a sparse checkout does, and spares reading what did not change.
    const env = yield* Workspace.copiedIndex(root);
    yield* refresh(root, env);
    const scope = Workspace.everythingBut(excludePaths);
    // What is excluded is left out also when git tracks it: out of the copied index, so out of
    // the checkpoint's tree, which a restore then neither writes nor deletes it by.
    const kept = excludePaths.map(normalized).filter((path) => path !== "");
    if (kept.length > 0) {
      const tracked = Workspace.pathsOf(
        yield* git(
          root,
          ["ls-files", "--cached", "-z", "--", ...kept.map((path) => `:(top,literal)${path}`)],
          { env },
        ),
      );
      if (tracked.length > 0) {
        yield* git(root, ["update-index", "--force-remove", "-z", "--stdin"], {
          env,
          stdin: tracked.map((file) => `${file}\0`).join(""),
        });
      }
    }
    // A repository in a tracked file's place is nested as any other once that file is gone.
    const changed = yield* changedFiles(root, env, scope);
    const replaced = yield* onDisk(async () => repositories(root, await obstacles(root, changed)));
    if (replaced.length > 0) {
      yield* git(root, ["update-index", "--force-remove", "-z", "--stdin"], {
        env,
        stdin: replaced.map((file) => `${file}\0`).join(""),
      });
    }
    const nested = (yield* untrackedFiles(root, env, scope)).filter((file) => file.endsWith("/"));
    const sparse = yield* git(root, [
      "config",
      "--type=bool",
      "--default=false",
      "--get",
      "core.sparseCheckout",
    ]);
    yield* git(
      root,
      [
        "add",
        "--all",
        // Also the new files outside a sparse checkout, which a restore would take for later ones.
        ...(line(sparse) === "true" ? ["--sparse"] : []),
        ...Workspace.everythingBut([...excludePaths, ...nested]),
      ],
      { env },
    );
    const tree = line(yield* git(root, ["write-tree"], { env }));
    const cleanHead =
      head !== undefined &&
      excludePaths.length === 0 &&
      tree === line(yield* git(root, ["rev-parse", `${head}^{tree}`]));
    const message = [
      options.message ?? `nest checkpoint ${id}`,
      ...(excludePaths.length === 0
        ? []
        : [`${EXCLUDED}${Schema.encodeSync(ExcludedPaths)(excludePaths)}`]),
    ].join("\n\n");
    const commit = cleanHead
      ? head
      : line(
          yield* git(
            root,
            ["commit-tree", tree, ...(head === undefined ? [] : ["-p", head]), "-m", message],
            { env: IDENTITY },
          ),
        );
    // The ref itself, also where something made it a symbolic ref to a branch.
    yield* git(root, ["update-ref", "--no-deref", ref, commit]);
    return { id, ref, commit, ...(head === undefined ? {} : { head }), cleanHead };
  },
  Effect.scoped,
  (effect, dir, options) => Effect.mapError(effect, failure(dir, refOf(options.id))),
);

/**
 * What changed from a checkpoint to another, or to the working tree, as `Workspace.diff` gives it.
 * Either ref may be any commit's. `fromRef` and `toRef` in `options` are not read.
 */
export const diff: (
  dir: string,
  fromRef: string,
  toRef?: string,
  options?: Workspace.DiffOptions,
) => Effect.Effect<Workspace.DiffResult, CheckpointError, Services> = Effect.fn("Checkpoints.diff")(
  function* (dir: string, fromRef: string, toRef?: string, options: Workspace.DiffOptions = {}) {
    const root = yield* Workspace.repositoryRoot(dir);
    const excluded: Array<string> = [...(options.excludePaths ?? [])];
    for (const ref of toRef === undefined ? [fromRef] : [fromRef, toRef]) {
      excluded.push(...(yield* excludedBy(root, yield* Workspace.commitAt(root, ref))));
    }
    return yield* Workspace.diff(dir, { ...options, fromRef, toRef, excludePaths: excluded });
  },
  (effect, dir, fromRef) => Effect.mapError(effect, failure(dir, fromRef)),
);

/**
 * Puts the files of the repository `dir` is in back as `ref` has them: those changed or deleted
 * since are written, and those created since, staged or not, are deleted. `HEAD`, the branch and
 * the index stay, so `git status` shows the difference. What the checkpoint does not hold stays
 * too, by the ignore rules of the checkpoint: when some of it is where a file has to go, it fails
 * with `unsafe_restore` before it changes anything, unless `force`.
 */
export const restore: (
  dir: string,
  ref: string,
  options?: RestoreOptions,
) => Effect.Effect<void, CheckpointError, Services> = Effect.fn("Checkpoints.restore")(
  function* (dir: string, ref: string, options: RestoreOptions = {}) {
    const path = yield* Path.Path;
    const root = yield* Workspace.repositoryRoot(dir);
    const commit = yield* checkpointCommit(dir, root, ref, options.expectedCommit);
    const excluded = [...(yield* excludedBy(root, commit)), ...(options.excludePaths ?? [])];
    const scope = Workspace.everythingBut(excluded);
    const env = yield* Workspace.copiedIndex(root);
    // First, as git does not replace an entry that is marked unchanged and is not.
    yield* refresh(root, env);
    // The copy now has the checkpoint's files alone: one created since is untracked in it, also
    // when the user's index has it.
    yield* git(root, ["read-tree", "--reset", commit], { env });
    yield* refresh(root, env);
    const changed = yield* changedFiles(root, env, scope);
    const inTheWay = yield* onDisk(() => obstacles(root, changed));
    // An excluded path is never deleted to make way, forced or not. The files to write are none
    // of them already: `scope` leaves them out.
    const guarded = holdingExcluded(inTheWay, excluded);
    if (guarded.length > 0) {
      return yield* new CheckpointError({
        dir,
        reason: "unsafe_restore",
        ref,
        cause: new Error(`Excluded, and in the way: ${guarded.slice(0, 20).join(", ")}`),
      });
    }
    if (inTheWay.length > 0 && options.force !== true) {
      const there = ["--", ...inTheWay.map((file) => `:(top,literal)${file}`)];
      const all = Workspace.pathsOf(
        yield* git(root, ["ls-files", "--others", "-z", ...there], { env }),
      );
      const known = new Set(yield* untrackedFiles(root, env, there));
      const kept = new Set(yield* untrackedFiles(root, env, scope));
      const lost = [
        ...(yield* onDisk(() => repositories(root, inTheWay))),
        ...all.filter((file) => file.endsWith("/") || !known.has(file) || !kept.has(file)),
      ];
      if (lost.length > 0) {
        return yield* new CheckpointError({
          dir,
          reason: "unsafe_restore",
          ref,
          cause: new Error(`In the way: ${lost.slice(0, 20).join(", ")}`),
        });
      }
    }
    if (changed.length > 0) {
      yield* git(root, ["checkout-index", "--force", "--quiet", "-z", "--stdin"], {
        env,
        stdin: changed.map((file) => `${file}\0`).join(""),
      });
    }

    // Deleted by name: `git clean` deletes a new directory whole, with an excluded path in it. The
    // checkpoint's `.gitignore` files are back by now. Those created since go first, and alone:
    // they may hide files created since, or show ones the checkpoint ignored.
    const keep = yield* onDisk(() => realpath(dir));
    for (let pass = 0; ; pass++) {
      const created = (yield* untrackedFiles(root, env, scope)).filter(
        (file) => !file.endsWith("/"),
      );
      if (created.length === 0) {
        break;
      }
      if (pass === MAX_PASSES) {
        return yield* Effect.fail(
          new Error(`Files are still being created: ${created.slice(0, 20).join(", ")}`),
        );
      }
      const rules = created.filter((file) => path.basename(file) === ".gitignore");
      yield* onDisk(() => deleteFiles(path, root, rules.length > 0 ? rules : created, keep));
    }
  },
  Effect.scoped,
  (effect, dir, ref) => Effect.mapError(effect, failure(dir, ref)),
);

/** The checkpoints of the repository `dir` is in, by id; a bare one (a mirror) too. */
export const list: (
  dir: string,
) => Effect.Effect<ReadonlyArray<CheckpointEntry>, CheckpointError, Services> = Effect.fn(
  "Checkpoints.list",
)(
  function* (dir: string) {
    const root = yield* gitDirOf(dir);
    const { stdout } = yield* git(root, [
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      REFS,
    ]);
    return stdout
      .split("\n")
      .filter((entry) => entry !== "")
      .map((entry) => {
        const space = entry.indexOf(" ");
        const ref = entry.slice(space + 1);
        return { id: ref.slice(REFS.length), ref, commit: entry.slice(0, space) };
      });
  },
  (effect, dir) => Effect.mapError(effect, failure(dir)),
);

/**
 * Forgets a checkpoint, by its ref, in a working tree or a bare repository (a mirror). Any other
 * ref is refused: it is the user's. A symbolic ref is deleted itself, never what it points to.
 */
export const remove: (dir: string, ref: string) => Effect.Effect<void, CheckpointError, Services> =
  Effect.fn("Checkpoints.remove")(
    function* (dir: string, ref: string) {
      const root = yield* gitDirOf(dir);
      const { exitCode } =
        ref.startsWith(REFS) && ref.length > REFS.length
          ? yield* git(root, ["show-ref", "--verify", "--quiet", ref], { exitCodes: [0, 1] })
          : { exitCode: 1 };
      // A symbolic ref answers to `show-ref` as what it points to: it goes as itself too.
      const symbolic =
        exitCode === 0 || !ref.startsWith(REFS)
          ? undefined
          : yield* git(root, ["symbolic-ref", "--quiet", ref], { exitCodes: [0, 1, 128] });
      if (exitCode !== 0 && symbolic?.exitCode !== 0) {
        return yield* new CheckpointError({ dir, reason: "missing_checkpoint", ref });
      }
      yield* git(root, ["update-ref", "--no-deref", "-d", ref]);
    },
    (effect, dir, ref) => Effect.mapError(effect, failure(dir, ref)),
  );
