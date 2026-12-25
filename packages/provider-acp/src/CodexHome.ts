// Two accounts of Codex on one home, as t3code has them (its "shadow home"): the account's own home
// holds its `auth.json` and what comes of it, and everything else there is a link into the home
// it shares. So the sessions, the config and the skills are the same whichever account runs, and a
// thread goes on when a person changes accounts. Codex's databases are not linked, as SQLite would
// give a link a second journal: Codex opens the shared ones by `CODEX_SQLITE_HOME`.
//
// Nothing of a person's is ever replaced: a home that has files of its own is refused.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { codeOf } from "./Paths.ts";

/** What Codex may make at any time: there from the start, so that it is made in the shared home. */
const SHARED = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;

/** Says that a home was set up here, and which one it shares: its links may be made anew. */
const MARKER = ".nest-account-home";

/** A lock of what is shared, which Codex may have made in the account's home first. */
const LOCK = ".sqlite-maintenance.lock";

/** What stays the account's: its sign-in, the models that has, its databases, and what is no state. */
const isOwn = (name: string): boolean =>
  ["auth.json", "auth.lock", "log", "memories", "tmp", ".DS_Store", MARKER].includes(name) ||
  /^models_cache(?:\.[^.]+)?\.json$/.test(name) ||
  /\.sqlite(?:-wal|-shm|-journal)?$/i.test(name);

export interface Homes {
  /** The home whose state both use. */
  readonly shared: string;
  /** The home of this account alone. */
  readonly account: string;
}

/** A path as the disk has it, as far as it is there. */
const real = (path: string): string => {
  try {
    // Not `realpathSync` itself, which leaves the case a path was typed in as it is.
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
};

const isWithin = (path: string, directory: string): boolean => {
  const way = relative(directory, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
};

type Entry = { readonly type: "none" | "own" } | { readonly type: "link"; readonly to: string };

const entryAt = (path: string): Entry => {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found === undefined
    ? { type: "none" }
    : found.isSymbolicLink()
      ? { type: "link", to: resolve(dirname(path), readlinkSync(path)) }
      : { type: "own" };
};

/**
 * Takes a link or a file away; one another process took first is gone as well. Not `rmSync`, which
 * in some versions of Node refuses a link to a directory.
 */
const unlink = (path: string): void => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (entryAt(path).type !== "none") {
      throw error;
    }
  }
};

const namesIn = (directory: string): ReadonlyArray<string> =>
  existsSync(directory) ? readdirSync(directory) : [];

/** The home these links were made to, where the account's home was set up before. */
const sharedBefore = ({ account }: Homes): string | undefined => {
  try {
    return readFileSync(join(account, MARKER), "utf8").trim();
  } catch {
    return undefined;
  }
};

const namesOf = ({ shared }: Homes): ReadonlyArray<string> =>
  [...new Set([...SHARED, ...namesIn(shared)])].filter((name) => !isOwn(name));

/** Why the account's home cannot be one, told to a person; `undefined` when it can. Changes nothing. */
export const problem = (homes: Homes): string | undefined => {
  const { shared, account } = homes;
  const [ours, theirs] = [real(account), real(shared)];
  if (ours === theirs) {
    return `The account's home, ${account}, is the home it shares: give it a folder of its own.`;
  }
  if (isWithin(ours, theirs) || isWithin(theirs, ours)) {
    return `The account's home, ${account}, and the home it shares, ${shared}, cannot be one within the other.`;
  }
  try {
    if (entryAt(join(account, "auth.json")).type === "link") {
      return `${join(account, "auth.json")} is a link: an account's home keeps a sign-in of its own.`;
    }
    const before = sharedBefore(homes);
    for (const name of namesOf(homes)) {
      const path = join(account, name);
      const entry = entryAt(path);
      const isLinked =
        entry.type === "link" &&
        (entry.to === join(shared, name) ||
          (before !== undefined && entry.to === join(before, name)));
      // Once it is set up, what Codex makes there that was not in the shared home yet, or writes in
      // place of its link, is the account's from then on.
      const isKept =
        entry.type === "none" ||
        (entry.type === "own" && before !== undefined && !SHARED.some((each) => each === name));
      if (!isLinked && !isKept) {
        return `${path} is there already, and not a link to ${join(shared, name)}: an account's home shares all but its sign-in. Give a folder that is empty or new.`;
      }
    }
  } catch (error) {
    return `The account's home, ${account}, could not be read${codeOf(error)}.`;
  }
  return undefined;
};

/** Makes the account's home what it is to be, or says why it cannot be. */
export const prepare = (homes: Homes): string | undefined => {
  const wrong = problem(homes);
  if (wrong !== undefined) {
    return wrong;
  }
  const { shared, account } = homes;
  try {
    mkdirSync(account, { recursive: true, mode: 0o700 });
    for (const name of SHARED) {
      mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
    }
    for (const name of namesOf(homes)) {
      const [link, target] = [join(account, name), join(shared, name)];
      const entry = entryAt(link);
      if (entry.type === "link" && entry.to === target) {
        continue;
      }
      if (entry.type === "own" && name !== LOCK) {
        continue;
      }
      if (entry.type !== "none") {
        unlink(link);
      }
      try {
        symlinkSync(target, link);
      } catch (error) {
        // Another process that sets the same home up was first.
        const now = entryAt(link);
        if (now.type !== "link" || now.to !== target) {
          throw error;
        }
      }
    }
    writeFileSync(join(account, MARKER), `${shared}\n`);
  } catch (error) {
    return `The account's home, ${account}, could not be set up to share ${shared}${codeOf(error)}.`;
  }
  return undefined;
};
