// A thread's changes, for the inspector: git's diff of the directory its runs work in, against
// HEAD (the project's own checkout) or the commit its worktree started from, with the files git
// does not track yet. Nest reports what a run committed in a worktree when it ends, but has no diff
// of a workspace to give, so the app asks git itself.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import type { DiffFile, DiffLine } from "../shared/api.ts";

const run = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_UNTRACKED = 40;
const MAX_UNTRACKED_BYTES = 256 * 1024;

const git = async (cwd: string, args: ReadonlyArray<string>) =>
  (await run("git", [...args], { cwd, maxBuffer: MAX_BUFFER })).stdout;

/** Unified diff text as files, hunks and numbered lines. */
export const parseDiff = (text: string): Array<DiffFile> => {
  const files: Array<{
    path: string;
    oldPath?: string;
    status: DiffFile["status"];
    additions: number;
    deletions: number;
    binary: boolean;
    hunks: Array<{ header: string; lines: Array<DiffLine> }>;
  }> = [];
  let oldLine = 0;
  let newLine = 0;
  for (const line of text.split("\n")) {
    const file = files.at(-1);
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      files.push({
        path: match?.[2] ?? line.slice(11),
        status: "modified",
        additions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
      });
    } else if (file === undefined) {
      continue;
    } else if (line.startsWith("new file mode")) {
      file.status = "added";
    } else if (line.startsWith("deleted file mode")) {
      file.status = "deleted";
    } else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = line.slice("rename from ".length);
    } else if (line.startsWith("Binary files ")) {
      file.binary = true;
    } else if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = Number(match?.[1] ?? 0);
      newLine = Number(match?.[2] ?? 0);
      file.hunks.push({ header: line, lines: [] });
    } else {
      const hunk = file.hunks.at(-1);
      if (hunk === undefined || line.startsWith("\\")) {
        continue;
      }
      if (line.startsWith("+")) {
        hunk.lines.push({ kind: "add", text: line.slice(1), new: newLine++ });
        file.additions++;
      } else if (line.startsWith("-")) {
        hunk.lines.push({ kind: "remove", text: line.slice(1), old: oldLine++ });
        file.deletions++;
      } else if (line.startsWith(" ")) {
        hunk.lines.push({ kind: "context", text: line.slice(1), old: oldLine++, new: newLine++ });
      }
    }
  }
  return files;
};

/** An untracked file as an added one. */
const untrackedFile = async (cwd: string, path: string): Promise<DiffFile> => {
  const full = NodePath.join(cwd, path);
  const size = (await stat(full)).size;
  const content = size > MAX_UNTRACKED_BYTES ? undefined : await readFile(full);
  const binary = content === undefined || content.includes(0);
  const lines = binary ? [] : content.toString("utf8").replace(/\n$/, "").split("\n");
  return {
    path,
    status: "untracked",
    additions: lines.length,
    deletions: 0,
    binary,
    hunks: binary
      ? []
      : [
          {
            header: `@@ -0,0 +1,${lines.length} @@`,
            lines: lines.map((text, index) => ({ kind: "add" as const, text, new: index + 1 })),
          },
        ],
  };
};

/** The changes in `cwd` since `base` (default `HEAD`), with untracked files. */
export const diffOf = async (
  cwd: string,
  base = "HEAD",
): Promise<{ readonly files: ReadonlyArray<DiffFile>; readonly base: string }> => {
  const hasHead = await git(cwd, ["rev-parse", "--verify", "--quiet", base]).then(
    () => true,
    () => false,
  );
  const tracked = hasHead
    ? parseDiff(
        await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-M", "--relative", base, "--"]),
      )
    : [];
  const others = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter((path) => path !== "")
    .slice(0, MAX_UNTRACKED);
  const untracked = await Promise.all(others.map((path) => untrackedFile(cwd, path)));
  return { files: [...tracked, ...untracked], base: hasHead ? base : "nothing committed" };
};
