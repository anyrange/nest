// What the window shows of a project's checkout beside what Nest knows: its branch, the branches a
// worktree may start from, and its files for an @-mention.
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import type { FileHits, GitInfo } from "../shared/api.ts";

const run = promisify(execFile);

/**
 * What git does not take from the environment: the variables that point it at another repository,
 * which a git hook that started Perch sets, and the ways to ask for a password, which nobody
 * would see.
 */
const ENV = {
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
  GIT_WORK_TREE: undefined,
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

/** Runs git in `cwd`, on the repository there, and gives what it printed. */
export const git = async (cwd: string, args: ReadonlyArray<string>) =>
  (
    await run("git", [...args], {
      cwd,
      env: { ...process.env, ...ENV },
      maxBuffer: 32 * 1024 * 1024,
    })
  ).stdout;

/** The top of the git checkout `dir` is in, or `undefined` for none. */
export const gitRoot = async (dir: string): Promise<string | undefined> => {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim() || undefined;
  } catch {
    return undefined;
  }
};

/** The branches under `refs/<under>`, the last committed to first. */
const refs = (dir: string, under: "heads" | "remotes"): Promise<ReadonlyArray<string>> =>
  // Not `refname:short`: that is `heads/<name>` where a tag has the name too.
  git(dir, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:lstrip=2)",
    `refs/${under}`,
  ]).then(
    (out) => out.split("\n").filter((line) => line !== "" && !line.endsWith("/HEAD")),
    () => [],
  );

export const gitInfo = async (dir: string): Promise<GitInfo> => {
  if ((await gitRoot(dir)) === undefined) {
    return { repo: false, branches: [] };
  }
  const [branch, head, branches, remotes] = await Promise.all([
    git(dir, ["branch", "--show-current"]).then(
      (out) => out.trim() || undefined,
      () => undefined,
    ),
    git(dir, ["rev-parse", "--short", "HEAD"]).then(
      (out) => out.trim() || undefined,
      () => undefined,
    ),
    refs(dir, "heads"),
    refs(dir, "remotes"),
  ]);
  return {
    repo: true,
    ...(branch === undefined ? {} : { branch }),
    ...(head === undefined ? {} : { head }),
    branches,
    remotes,
  };
};

/**
 * Switches the checkout at `dir` to `branch`; `origin/name` makes a local `name` that tracks it.
 * Git refuses when uncommitted changes would be lost, and its words are the error.
 */
export const checkout = async (dir: string, branch: string) => {
  const remote = /^[^/]+\/(.+)$/.exec(branch);
  const local = (await git(dir, ["branch", "--list", branch])).trim() !== "";
  const args =
    local || remote === null
      ? ["switch", "--", branch]
      : (await git(dir, ["branch", "--list", remote[1] ?? ""])).trim() !== ""
        ? ["switch", "--", remote[1] ?? ""]
        : ["switch", "--track", branch];
  try {
    await git(dir, args);
  } catch (error) {
    const said =
      error instanceof Error && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : String(error);
    throw new GitError(said.split("\n").find((line) => line.startsWith("error:")) ?? said);
  }
};

export class GitError extends Error {
  override readonly name = "GitError";
}

const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "target",
  ".venv",
]);
const LIMIT = 20_000;

/** Every file of a directory: git's list where it is a checkout, else a walk that skips the usual. */
const allFiles = async (dir: string): Promise<ReadonlyArray<string>> => {
  if ((await gitRoot(dir)) !== undefined) {
    const list = async (...which: ReadonlyArray<string>) =>
      (await git(dir, ["ls-files", "-z", ...which])).split("\0").filter((path) => path !== "");
    const [files, deleted] = await Promise.all([
      list("--cached", "--others", "--exclude-standard"),
      list("--deleted"),
    ]);
    const gone = new Set(deleted);
    // A file in conflict is listed once for each side.
    return [...new Set(files)].filter((path) => !gone.has(path));
  }
  const found: Array<string> = [];
  const walk = async (relative: string): Promise<void> => {
    if (found.length >= LIMIT) {
      return;
    }
    const entries = await readdir(NodePath.join(dir, relative), { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (SKIP.has(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        found.push(path);
      }
    }
  };
  await walk("");
  return found;
};

/** A fuzzy score: every character of the query in order, closer together and later in the path is better. */
const score = (path: string, query: string): number | undefined => {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  if (name.startsWith(query)) {
    return 1000 - path.length;
  }
  if (lower.includes(query)) {
    return 500 - path.length;
  }
  let at = 0;
  let gaps = 0;
  for (const char of query) {
    const next = lower.indexOf(char, at);
    if (next === -1) {
      return undefined;
    }
    gaps += next - at;
    at = next + 1;
  }
  return 100 - gaps - path.length / 10;
};

export const searchFiles = async (dir: string, query: string, limit = 30): Promise<FileHits> => {
  const files = await allFiles(dir);
  const wanted = query.trim().toLowerCase();
  if (wanted === "") {
    return { files: files.slice(0, limit) };
  }
  const hits = files
    .map((path) => ({ path, score: score(path, wanted) }))
    .filter((hit): hit is { path: string; score: number } => hit.score !== undefined)
    .sort((a, b) => b.score - a.score);
  return { files: hits.slice(0, limit).map((hit) => hit.path) };
};
