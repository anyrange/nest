// What the window shows of a project's checkout beside what Nest knows: its branch, how much is
// not committed, the branches a worktree may start from, and its files for an @-mention.
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import type { FileHits, GitInfo } from "../shared/api.ts";

const run = promisify(execFile);

const git = async (cwd: string, args: ReadonlyArray<string>) =>
  (await run("git", [...args], { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;

/** The top of the git checkout `dir` is in, or `undefined` for none. */
export const gitRoot = async (dir: string): Promise<string | undefined> => {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim() || undefined;
  } catch {
    return undefined;
  }
};

export const gitInfo = async (dir: string): Promise<GitInfo> => {
  if ((await gitRoot(dir)) === undefined) {
    return { repo: false, dirty: 0, branches: [] };
  }
  const [branch, head, status, branches, remotes] = await Promise.all([
    git(dir, ["branch", "--show-current"]).then(
      (out) => out.trim() || undefined,
      () => undefined,
    ),
    git(dir, ["rev-parse", "--short", "HEAD"]).then(
      (out) => out.trim() || undefined,
      () => undefined,
    ),
    git(dir, ["status", "--porcelain"]).then(
      (out) => out,
      () => "",
    ),
    git(dir, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "refs/heads",
    ]).then(
      (out) => out.split("\n").filter((line) => line !== ""),
      () => [],
    ),
    git(dir, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "refs/remotes",
    ]).then(
      (out) =>
        out
          .split("\n")
          .filter((line) => line !== "" && !line.endsWith("/HEAD") && line.includes("/")),
      () => [],
    ),
  ]);
  return {
    repo: true,
    ...(branch === undefined ? {} : { branch }),
    ...(head === undefined ? {} : { head }),
    dirty: status.split("\n").filter((line) => line.trim() !== "").length,
    branches: branches.slice(0, 50),
    remotes: remotes.slice(0, 50),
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
    const out = await git(dir, ["ls-files", "--cached", "--others", "--exclude-standard"]);
    return out.split("\n").filter((line) => line !== "");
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
    return { files: files.slice(0, limit), truncated: files.length > limit };
  }
  const hits = files
    .map((path) => ({ path, score: score(path, wanted) }))
    .filter((hit): hit is { path: string; score: number } => hit.score !== undefined)
    .sort((a, b) => b.score - a.score);
  return { files: hits.slice(0, limit).map((hit) => hit.path), truncated: hits.length > limit };
};
