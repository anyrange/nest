// A workspace is the directory a run works in: Nest's own (`current`), another directory
// (`{ path }`), or a git worktree of the thread's own (`worktree`), which Nest makes, records in
// its store and removes. The agent's harness runs its own tools there; a tool or a result check of
// the application's runs commands there with `exec`, on the host.
import { createHash, randomUUID } from "node:crypto";
import { link, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { childEnv } from "./childEnv.ts";
import type * as Events from "./Events.ts";
import type { DiffFile, DiffResult } from "./Snapshots.ts";

// --- errors ------------------------------------------------------------------------------------

/**
 * - `not_found`: there is no such workspace.
 * - `no_directory`: the directory a run is to work in (`workspace`) does not exist: moved, or deleted.
 * - `not_git`: a worktree was asked for outside a git repository.
 * - `command_failed`: a command it needs (`command`, such as `git`) failed; `cause` has its output.
 * - `uncommitted`: its worktree has uncommitted changes, so it was kept.
 * - `in_use`: a run that has not ended works in it.
 * - `invalid_ref`: `name` is not a ref it can be put at.
 * - `invalid_repository`: its repository URL carries a credential; give it through `auth`, git's
 *   credential helpers or the environment instead.
 * - `auth`: the credential for its repository could not be had.
 * - `io`: a directory could not be read or made.
 */
export const WorkspaceProblem = Schema.Literals([
  "not_found",
  "no_directory",
  "not_git",
  "command_failed",
  "uncommitted",
  "in_use",
  "invalid_ref",
  "invalid_repository",
  "auth",
  "io",
]);

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  workspace: Schema.String,
  reason: WorkspaceProblem,
  command: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const prefix = `Workspace ${this.workspace}`;
    switch (this.reason) {
      case "not_found":
        return `${prefix}: there is no such workspace.`;
      case "no_directory":
        return `The directory ${this.workspace} does not exist: it may have been moved or deleted.`;
      case "not_git":
        return `${prefix}: the directory is not in a git repository, so it cannot have worktrees.`;
      case "command_failed":
        return `${prefix}: ${this.command ?? "a command"} failed.`;
      case "uncommitted":
        return `${prefix}: its worktree has uncommitted changes, so it was kept (remove it with force to lose them).`;
      case "in_use":
        return `${prefix}: a run that has not ended works in it.`;
      case "invalid_ref":
        return `${prefix}: "${this.name ?? ""}" is not a ref it can be put at.`;
      case "invalid_repository":
        return `${prefix}: a repository URL must not carry a credential; give it with \`auth\`, or let git's credential helper or the environment give it.`;
      case "auth":
        return `${prefix}: the credential for its repository could not be had (auth failed).`;
      default:
        return `${prefix}: a directory could not be read or made.`;
    }
  }
}

// --- the workspace a run has -------------------------------------------------------------------

export const ExecResult = Schema.Struct({
  /** `null` when the command was stopped (by the timeout, or a signal). */
  exitCode: Schema.NullOr(Schema.Number),
  /** Its stdout and stderr together, the last part when it was long. */
  output: Schema.String,
  truncated: Schema.Boolean,
  timedOut: Schema.Boolean,
});
export type ExecResult = typeof ExecResult.Type;

export interface ExecOptions {
  /** From the workspace. Default: the workspace. */
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Default 2 minutes. */
  readonly timeout?: Duration.Input | undefined;
}

/** The workspace of a run, as its tools and its check see it. */
export interface Workspace {
  /** The record's id, for a worktree; none for `current` or a path. */
  readonly id: string | undefined;
  readonly kind: "current" | "path" | "worktree";
  /** The directory the agent works in. */
  readonly path: string;
  /**
   * Runs a shell command (`sh -c`) there, on the host, and waits for it. Give it what a model
   * chose through `env` (`"git show \"$REV:$FILE\""` with `env: { REV, FILE }`), never in the
   * command's text.
   */
  readonly exec: (
    command: string,
    options?: ExecOptions,
  ) => Effect.Effect<ExecResult, WorkspaceError>;
}

// --- changes -----------------------------------------------------------------------------------

export { DiffFile, DiffResult } from "./Snapshots.ts";

export interface DiffOptions {
  /** The commit, branch or tag to compare from. Default `HEAD`. */
  readonly fromRef?: string | undefined;
  /** The commit, branch or tag to compare to. Default: the working tree. */
  readonly toRef?: string | undefined;
  readonly ignoreWhitespace?: boolean | undefined;
  /** Default 256,000. */
  readonly maxPatchBytes?: number | undefined;
  /** Whether files that are new and not in the index count, in the working tree. Default `true`. */
  readonly includeUntracked?: boolean | undefined;
  /** Files and directories to leave out, from the repository's root. */
  readonly excludePaths?: ReadonlyArray<string> | undefined;
}

/** What `diff`, the checkpoints and worktrees need of the host. */
export type Services = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path;

// --- choices -----------------------------------------------------------------------------------

/**
 * A credential for an `http(s)` repository: what HTTP Basic auth sends. For a GitHub App
 * installation token, `{ username: "x-access-token", password: token }`.
 */
export interface GitCredential {
  readonly username: string;
  readonly password: string | Redacted.Redacted<string>;
}

/**
 * What gives a repository's credential, called before each clone or fetch of its mirror and never
 * cached by Nest: an async function (the plain API), or an Effect (`nest/effect`).
 */
export type GitAuth =
  | (() => Promise<GitCredential>)
  | Effect.Effect<GitCredential, WorkspaceError>
  | (() => Effect.Effect<GitCredential, WorkspaceError>);

/** The options both shapes take alike: no Effect type here. */
export interface PlainWorktreeOptions {
  readonly kind: "worktree";
  /**
   * The repository: a path, or a URL to clone. A URL is kept as a bare mirror under `mirrors`
   * and fetched before each run; its credentials come from `auth`, or from git's credential
   * helpers or the environment, never from the URL. Default: the repository Nest runs in.
   */
  readonly repository?: string | undefined;
  /** The commit, branch or tag a new worktree starts from, when a run gives no ref. Default `HEAD`. */
  readonly base?: string | undefined;
  /** `thread` (the default): until it is removed. `run`: removed when each run settles. */
  readonly retain?: "thread" | "run" | undefined;
  /** Where worktrees go. Default `$NEST_HOME/worktrees` (`~/.nest/worktrees`). */
  readonly directory?: string | undefined;
  /** Where mirrors of repositories by URL go. Default `$NEST_HOME/repos` (`~/.nest/repos`). */
  readonly mirrors?: string | undefined;
}

/** A worktree's options, as an agent gives them: a dispatch gives the same, but no `auth`. */
export interface WorktreeOptions extends PlainWorktreeOptions {
  /**
   * The credential for a repository by an `http(s)` URL, asked for before each clone or fetch of
   * its mirror. It reaches git only in that one command's environment, as an `Authorization`
   * header: never in its arguments, the URL, the mirror's config, the worktree or the store.
   */
  readonly auth?: GitAuth | undefined;
  /** How long one clone or fetch of a mirror may take. Default 30 minutes. */
  readonly mirrorTimeout?: Duration.Input | undefined;
}

/**
 * Where a run works:
 *
 * - `"current"` (the default): Nest's own directory, its `cwd`. `{ path }`: another directory.
 * - `"worktree"`, or `worktree({ ... })`: a git worktree of the thread's own, on a branch
 *   `nest/<id>` (or detached at a run's `ref`), which Nest records and removes.
 * - `{ worktree: id }`: a worktree Nest made before (`nest.workspaces.list()`), continued.
 */
export type Choice =
  | "current"
  | { readonly path: string }
  | "worktree"
  | WorktreeOptions
  | { readonly worktree: string };

/** A worktree with options: `workspace: worktree({ repository, retain: "run" })`. */
export const worktree = (options: Omit<WorktreeOptions, "kind"> = {}): WorktreeOptions => ({
  ...options,
  kind: "worktree",
});

/** Whether a value is a workspace choice. */
export const isChoice = (value: unknown): value is Choice =>
  value === "current" ||
  value === "worktree" ||
  (Predicate.hasProperty(value, "path") && typeof value.path === "string") ||
  (Predicate.hasProperty(value, "worktree") && typeof value.worktree === "string") ||
  (Predicate.hasProperty(value, "kind") && value.kind === "worktree");

/**
 * A choice as a dispatch records it: JSON, without `auth` or the directories, which are the
 * agent's to give.
 */
export const recorded = (choice: Choice): Events.WorkspaceChoice => {
  if (typeof choice === "string" || "path" in choice || "worktree" in choice) {
    return choice;
  }
  return {
    kind: "worktree",
    ...(choice.repository === undefined ? {} : { repository: choice.repository }),
    ...(choice.base === undefined ? {} : { base: choice.base }),
    ...(choice.retain === undefined ? {} : { retain: choice.retain }),
  };
};

/** The id of a worktree of a thread's own: readable, and safe as a directory and branch name. */
export const idOf = (thread: string): string => {
  const slug = thread
    .toLowerCase()
    .replace(/^thr_/, "")
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 12);
  const hash = createHash("sha256").update(thread).digest("hex");
  return `thread-${slug === "" ? "t" : slug}-${hash.slice(0, 8)}`;
};

// --- commands ----------------------------------------------------------------------------------

const MAX_OUTPUT = 32_000;
const DEFAULT_TIMEOUT = Duration.minutes(2);
const MIRROR_TIMEOUT = Duration.minutes(30);

/**
 * What a mirror fetches, and where: the remote's branches under `refs/remotes/origin/`, its tags
 * and pull requests as they are. Its own branches, `refs/heads/nest/*` (a worktree's), are in no
 * refspec, so `fetch --prune` never touches them. (A `clone --mirror` fetches `refs/*:refs/*`,
 * and its prune deleted them.)
 */
const MIRROR_REFSPECS = [
  "+refs/heads/*:refs/remotes/origin/*",
  "+refs/tags/*:refs/tags/*",
  "+refs/pull/*:refs/pull/*",
] as const;

interface RunOptions {
  readonly cwd?: string | undefined;
  /** `undefined` removes a variable the command would otherwise inherit. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeout?: Duration.Input | undefined;
}

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];

/** Runs a command to its end, with Nest's environment less its own credentials, output bounded. */
export const run = (
  spawner: Spawner,
  workspace: string,
  argv: ReadonlyArray<string>,
  options: RunOptions,
): Effect.Effect<ExecResult, WorkspaceError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const [command = "", ...args] = argv;
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(command, args, {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            env: childEnv(options.env),
            extendEnv: true,
            stdin: "ignore",
            forceKillAfter: Duration.seconds(2),
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) => new WorkspaceError({ workspace, reason: "command_failed", command, cause }),
          ),
        );
      let output = "";
      let truncated = false;
      const collect = handle.all.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            output += chunk;
            if (output.length > MAX_OUTPUT * 2) {
              output = output.slice(-MAX_OUTPUT);
              truncated = true;
            }
          }),
        ),
        Effect.ignore,
      );
      const finished = yield* collect.pipe(
        Effect.andThen(handle.exitCode.pipe(Effect.option)),
        Effect.timeoutOption(options.timeout ?? DEFAULT_TIMEOUT),
      );
      if (output.length > MAX_OUTPUT) {
        output = output.slice(-MAX_OUTPUT);
        truncated = true;
      }
      const exitCode = Option.flatten(finished);
      return {
        exitCode: Option.isSome(exitCode) ? Number(exitCode.value) : null,
        output,
        truncated,
        timedOut: Option.isNone(finished),
      };
    }),
  );

/** A workspace on the host at `path`, whose `exec` runs `sh -c` there. */
export const onHost = (
  spawner: Spawner,
  pathService: Path.Path,
  workspace: {
    readonly id: string | undefined;
    readonly kind: Workspace["kind"];
    readonly path: string;
  },
): Workspace => ({
  ...workspace,
  exec: (command, options = {}) =>
    run(spawner, workspace.id ?? workspace.path, ["sh", "-c", command], {
      cwd: pathService.resolve(workspace.path, options.cwd ?? "."),
      env: options.env,
      timeout: options.timeout,
    }),
});

// --- worktrees ---------------------------------------------------------------------------------

/**
 * Git never asks for a password or a passphrase: with no terminal to answer it, a prompt would
 * hang the command until its timeout. The same settings as t3code's `GitVcsDriverCore.ts`.
 */
export const GIT_ENV: Readonly<Record<string, string>> = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

/**
 * A worktree another process is adding at this moment (`git worktree add` is outside the
 * mirror's lock) has a `HEAD` of no commit yet, and a fetch refuses the whole repository for it.
 */
const isHalfMade = (error: WorkspaceError) =>
  error.cause instanceof Error && /bad object worktrees\//.test(error.cause.message);

/** A repository given as a URL (to clone), not as a path. */
export const isUrl = (repository: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(repository) || /^[^/\\]+@[^/:]+:/.test(repository);

/**
 * Whether a URL carries a credential: any user part of an http(s) URL (a token goes there), or
 * a password in any other.
 */
export const hasCredential = (repository: string): boolean => {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i.exec(repository);
  if (match === null) {
    return false;
  }
  const [, scheme = "", user = ""] = match;
  return /^https?$/i.test(scheme) || user.includes(":");
};

/** The credential `auth` gives, or a `WorkspaceError` with the reason `auth`. */
const credentialOf = (id: string, auth: GitAuth): Effect.Effect<GitCredential, WorkspaceError> => {
  const failed = (cause: unknown) => new WorkspaceError({ workspace: id, reason: "auth", cause });
  const asked: Effect.Effect<GitCredential, unknown> = Effect.isEffect(auth)
    ? auth
    : Effect.suspend(() => {
        const given = auth();
        return Effect.isEffect(given)
          ? given
          : Effect.tryPromise({ try: () => given, catch: (cause) => cause });
      });
  return asked.pipe(
    Effect.catchDefect((cause) => Effect.fail(cause)),
    Effect.flatMap((credential) =>
      Predicate.hasProperty(credential, "username") &&
      typeof credential.username === "string" &&
      Predicate.hasProperty(credential, "password") &&
      (typeof credential.password === "string" || Redacted.isRedacted(credential.password))
        ? Effect.succeed(credential)
        : Effect.fail(new Error("auth gave no { username, password }.")),
    ),
    Effect.mapError(failed),
  );
};

/**
 * The environment that gives git a credential for one command: an `Authorization` header for the
 * repository's origin, by `GIT_CONFIG_COUNT` after any the environment already has, so it is in
 * no argument and no config file. Git's tracing, which could print it, is off for the command.
 */
export const authEnv = (
  url: string,
  credential: GitCredential,
  inherited: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const origin = new URL(url).origin;
  const count = Number.parseInt(inherited["GIT_CONFIG_COUNT"] ?? "0", 10);
  const index = Number.isInteger(count) && count > 0 ? count : 0;
  const password =
    typeof credential.password === "string"
      ? credential.password
      : Redacted.value(credential.password);
  const basic = Buffer.from(`${credential.username}:${password}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${origin}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Basic ${basic}`,
    GIT_TRACE: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_CURL_VERBOSE: undefined,
    GIT_TRACE_REDACT: "1",
  };
};

/** A mirror's directory name: the repository's name and a hash of its URL. */
const mirrorName = (url: string) => {
  const name = (url.replace(/\/+$/, "").split(/[/:]/).at(-1) ?? "repo")
    .replace(/\.git$/, "")
    .replaceAll(/[^A-Za-z0-9._-]/g, "-");
  return `${name || "repo"}-${createHash("sha256").update(url).digest("hex").slice(0, 12)}.git`;
};

/** What `acquire` is asked for. */
export interface AcquireRequest {
  readonly id: string;
  /** Nest's own directory: the repository a worktree is made from when its options name none. */
  readonly root: string;
  readonly options: Omit<WorktreeOptions, "kind">;
  /** What the store keeps of it, to find it again rather than make it. */
  readonly details: Readonly<Record<string, string>> | undefined;
  /** The commit or ref the run wants it at. Never starts with `-`. */
  readonly ref: string | undefined;
}

/** A worktree as `acquire` made or found it. */
export interface Made {
  /** The directory the agent works in: the repository's root, or the project's in it. */
  readonly path: string;
  readonly details: Readonly<Record<string, string>>;
}

/** What a run did in a worktree: `Worktrees.report`. */
export interface WorkReport {
  readonly branch?: string;
  readonly commits: ReadonlyArray<{ readonly sha: string; readonly subject: string }>;
  readonly uncommitted: boolean;
}

/** The most commits a report lists. */
const REPORTED_COMMITS = 100;

/** Makes, finds and removes worktrees, with one clone or fetch of a mirror at a time. */
export interface Worktrees {
  readonly acquire: (request: AcquireRequest) => Effect.Effect<Made, WorkspaceError>;
  /**
   * The worktree's uncommitted changes, as `git status --porcelain` lists them: none (`""`) for
   * one that has none or is gone.
   */
  readonly uncommitted: (
    id: string,
    details: Readonly<Record<string, string>>,
  ) => Effect.Effect<string, WorkspaceError>;
  /** The commit a worktree is at. */
  readonly head: (id: string, worktree: string) => Effect.Effect<string, WorkspaceError>;
  /**
   * What was done in a worktree since `start` (a commit): its commits since, oldest first (the
   * last 100 at most), the branch it is on (none when detached), and whether it has uncommitted changes.
   */
  readonly report: (
    id: string,
    worktree: string,
    start: string,
  ) => Effect.Effect<WorkReport, WorkspaceError>;
  /** Refuses when the worktree has uncommitted changes, unless `force`. */
  readonly remove: (
    id: string,
    details: Readonly<Record<string, string>>,
    force: boolean,
  ) => Effect.Effect<void, WorkspaceError>;
}

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Predicate.hasProperty(error, "code") && error.code !== "ESRCH";
  }
};

const mirroredRef = (ref: string): string | undefined => {
  if (!ref.startsWith("refs/")) {
    return `refs/remotes/origin/${ref}`;
  }
  if (ref.startsWith("refs/heads/") && !ref.startsWith("refs/heads/nest/")) {
    return `refs/remotes/origin/${ref.slice("refs/heads/".length)}`;
  }
  return undefined;
};

export const makeWorktrees: Effect.Effect<Worktrees, never, Services> = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mirrorLocks = new Map<string, Semaphore.Semaphore>();
  const home = () => process.env["NEST_HOME"] ?? path.join(homedir(), ".nest");

  /** Runs git for its stdout alone: what it warns of, or traces, is no part of its answer. */
  const git = (
    id: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options: Pick<GitOptions, "env" | "stdin" | "timeout"> = {},
  ) =>
    runGit(cwd, args, { ...options, userConfig: true }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.mapError(
        ({ cause }) =>
          new WorkspaceError({ workspace: id, reason: "command_failed", command: "git", cause }),
      ),
    );
  /** Whether a ref names a commit there. */
  const resolves = (id: string, repo: string, ref: string) =>
    git(id, repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  /** What is not committed, whatever the user's configuration has `git status` leave out. */
  const statusOf = (id: string, worktree: string) =>
    git(id, worktree, ["status", "--porcelain", "--untracked-files=normal"]);
  const exists = (id: string, file: string) =>
    fs
      .exists(file)
      .pipe(Effect.mapError((cause) => new WorkspaceError({ workspace: id, reason: "io", cause })));
  const makeDirectory = (id: string, dir: string) =>
    fs
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.mapError((cause) => new WorkspaceError({ workspace: id, reason: "io", cause })));

  /**
   * Serializes the clones and fetches of a mirror across processes sharing `$NEST_HOME/repos`, so
   * they cannot collide on git's own locks. The lock file has its holder's pid and a token of its
   * own, and its time is refreshed while it is held: it is taken over once the holder has died, or
   * has not refreshed it for `staleMs`.
   */
  const withMirrorFileLock = <A, E, R>(
    id: string,
    mirrors: string,
    target: string,
    timeout: Duration.Input,
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | WorkspaceError, R> => {
    const lockFile = `${target}.lock`;
    const mine = `${process.pid}\n${randomUUID()}\n`;
    const timeoutMs = Math.max(Duration.toMillis(Duration.fromInputUnsafe(timeout)), 10_000);
    const staleMs = timeoutMs + 60_000;
    const attempt = Effect.tryPromise({
      try: async () => {
        const tmp = `${lockFile}.${randomUUID()}`;
        await writeFile(tmp, mine, "utf8");
        try {
          await link(tmp, lockFile);
          return true;
        } catch (error) {
          if (Predicate.hasProperty(error, "code") && error.code === "EEXIST") {
            return false;
          }
          throw error;
        } finally {
          await unlink(tmp).catch(() => undefined);
        }
      },
      catch: (cause) => new WorkspaceError({ workspace: id, reason: "io", cause }),
    });
    const clearStale = Effect.promise(async () => {
      const [info, seen] = await Promise.all([stat(lockFile), readFile(lockFile, "utf8")]);
      const pid = Number.parseInt(seen, 10);
      const dead = pid > 0 && !isProcessAlive(pid);
      if (!dead && Date.now() - info.mtimeMs <= staleMs) {
        return;
      }
      // Moved aside before it is removed: another process may have cleared it since it was read,
      // and what stands there now be the lock of a live one, which is then put back.
      const aside = `${lockFile}.${randomUUID()}`;
      await rename(lockFile, aside);
      if ((await readFile(aside, "utf8")) !== seen) {
        await link(aside, lockFile).catch(() => undefined);
      }
      await unlink(aside);
    }).pipe(Effect.ignoreCause);
    const whenMine = (operation: () => Promise<void>) =>
      Effect.promise(async () => {
        if ((await readFile(lockFile, "utf8")) === mine) {
          await operation();
        }
      }).pipe(Effect.ignoreCause);
    const refresh = whenMine(() => utimes(lockFile, new Date(), new Date())).pipe(
      Effect.delay("20 seconds"),
      Effect.forever,
    );
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* makeDirectory(id, mirrors);
        const deadline = Date.now() + timeoutMs;
        while (!(yield* attempt)) {
          yield* clearStale;
          if (Date.now() >= deadline) {
            return yield* new WorkspaceError({
              workspace: id,
              reason: "io",
              cause: new Error(`Timed out waiting for mirror lock ${lockFile}.`),
            });
          }
          yield* restore(Effect.sleep(Duration.millis(25 + Math.floor(Math.random() * 50))));
        }
        return yield* restore(Effect.raceFirst(body, refresh)).pipe(
          Effect.ensuring(whenMine(() => unlink(lockFile))),
        );
      }),
    );
  };

  /** Fetches a mirror; a `fresh` one, which `clone --bare` just made, is first given its layout. */
  const fetchMirror = Effect.fnUntraced(function* (
    id: string,
    target: string,
    options: Pick<GitOptions, "env" | "timeout">,
    fresh = false,
  ) {
    if (fresh) {
      const [first, ...rest] = MIRROR_REFSPECS;
      yield* git(id, target, ["config", "--replace-all", "remote.origin.fetch", first]);
      for (const refspec of rest) {
        yield* git(id, target, ["config", "--add", "remote.origin.fetch", refspec]);
      }
      // The branches the clone made as its own, which are the remote's: deleted in one
      // `update-ref` transaction rather than with a git for each.
      const heads = yield* git(id, target, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
      yield* git(id, target, ["update-ref", "--stdin", "-z"], {
        stdin: heads
          .split("\n")
          .filter((ref) => ref !== "")
          .map((ref) => `delete ${ref}\0\0`)
          .join(""),
      });
    }
    yield* git(id, target, ["fetch", "--prune", "--quiet", "origin"], options).pipe(
      Effect.retry({ while: isHalfMade, schedule: Schedule.spaced("100 millis"), times: 50 }),
    );
    // The remote is asked for its default branch when `refs/remotes/origin/HEAD` is missing, or
    // names a branch that is gone (the default one renamed).
    if (!(yield* resolves(id, target, "refs/remotes/origin/HEAD"))) {
      yield* git(id, target, ["remote", "set-head", "origin", "--auto"], options).pipe(
        Effect.ignore,
      );
    }
  });

  /** The mirror of a repository by URL, cloned the first time and fetched every other. */
  const mirror = Effect.fnUntraced(function* (
    id: string,
    url: string,
    options: Omit<WorktreeOptions, "kind">,
  ) {
    if (hasCredential(url)) {
      return yield* new WorkspaceError({ workspace: id, reason: "invalid_repository" });
    }
    if (options.auth !== undefined && !/^https?:\/\//i.test(url)) {
      return yield* new WorkspaceError({
        workspace: id,
        reason: "auth",
        cause: new Error("auth is for a repository by an http(s) URL."),
      });
    }
    const auth = options.auth;
    const withAuth: Effect.Effect<Record<string, string | undefined>, WorkspaceError> = auth ===
    undefined
      ? Effect.succeed({})
      : credentialOf(id, auth).pipe(Effect.map((credential) => authEnv(url, credential)));
    const timeout = options.mirrorTimeout ?? MIRROR_TIMEOUT;
    const mirrors = path.resolve(options.mirrors ?? path.join(home(), "repos"));
    const target = path.join(mirrors, mirrorName(url));
    let lock = mirrorLocks.get(target);
    if (lock === undefined) {
      lock = yield* Semaphore.make(1);
      mirrorLocks.set(target, lock);
    }
    yield* lock.withPermits(1)(
      withMirrorFileLock(
        id,
        mirrors,
        target,
        timeout,
        Effect.gen(function* () {
          if (yield* exists(id, target)) {
            yield* fetchMirror(id, target, { env: yield* withAuth, timeout });
            return;
          }
          // Cloned beside its place and moved there once complete, so a clone that fails never
          // leaves a part of a mirror a later run would take for one.
          const partial = `${target}.partial-${randomUUID()}`;
          const access = { env: yield* withAuth, timeout };
          yield* git(id, mirrors, ["clone", "--bare", "--quiet", "--", url, partial], access).pipe(
            Effect.andThen(fetchMirror(id, partial, access, true)),
            Effect.andThen(
              fs
                .rename(partial, target)
                .pipe(
                  Effect.catch((error) =>
                    exists(id, target).pipe(
                      Effect.flatMap((made) =>
                        made
                          ? Effect.void
                          : Effect.fail(
                              new WorkspaceError({ workspace: id, reason: "io", cause: error }),
                            ),
                      ),
                    ),
                  ),
                ),
            ),
            Effect.ensuring(
              fs.remove(partial, { recursive: true, force: true }).pipe(Effect.ignore),
            ),
          );
        }),
      ),
    );
    return target;
  });

  /** The repository worktrees are made from, and the project's directory inside one. */
  const repositoryOf = Effect.fnUntraced(function* (
    id: string,
    root: string,
    options: Omit<WorktreeOptions, "kind">,
  ) {
    const notGit = (cause: WorkspaceError) =>
      new WorkspaceError({ workspace: id, reason: "not_git", command: "git", cause });
    if (options.repository === undefined) {
      const repo = yield* git(id, root, ["rev-parse", "--show-toplevel"]).pipe(
        Effect.mapError(notGit),
      );
      return { repo, prefix: yield* git(id, root, ["rev-parse", "--show-prefix"]) };
    }
    if (isUrl(options.repository)) {
      return { repo: yield* mirror(id, options.repository, options), prefix: "" };
    }
    const repo = path.resolve(root, options.repository);
    yield* git(id, repo, ["rev-parse", "--git-dir"]).pipe(Effect.mapError(notGit));
    return { repo, prefix: "" };
  });

  const commitOf = (id: string, repo: string, ref: string, mirrored: boolean) =>
    resolveRef(repo, ref, mirrored).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(
        ({ cause }) =>
          new WorkspaceError({ workspace: id, reason: "invalid_ref", name: ref, cause }),
      ),
    );

  const acquire = Effect.fn("Workspace.acquire")(function* (request: AcquireRequest) {
    const { id, ref, options } = request;
    const stored = request.details;
    // A worktree found again is made from the repository it was made from.
    const repoOptions =
      stored?.["repository"] !== undefined && options.repository === undefined
        ? { ...options, repository: stored["repository"] }
        : options;
    const { repo, prefix } =
      stored?.["repo"] !== undefined && !isUrl(repoOptions.repository ?? "")
        ? { repo: stored["repo"], prefix: stored["prefix"] ?? "" }
        : yield* repositoryOf(id, request.root, repoOptions);
    const mirrored = isUrl(repoOptions.repository ?? "");
    const commit = ref === undefined ? undefined : yield* commitOf(id, repo, ref, mirrored);
    const atRef = commit === undefined ? {} : { ref: ref ?? "", commit };
    const base = options.base ?? stored?.["base"] ?? "HEAD";
    if (stored?.["path"] !== undefined) {
      const worktree = stored["path"];
      if (!(yield* exists(id, worktree))) {
        // Removed by hand: made again at the run's ref, or on its branch, or at its commit.
        yield* git(id, repo, ["worktree", "prune"]);
        yield* git(
          id,
          repo,
          commit === undefined && stored["branch"] !== undefined
            ? ["worktree", "add", worktree, stored["branch"]]
            : [
                "worktree",
                "add",
                "--detach",
                worktree,
                commit ?? stored["commit"] ?? (yield* commitOf(id, repo, base, mirrored)),
              ],
        );
      } else if (commit !== undefined) {
        // Moved to the run's ref; refused when what is there would be lost.
        yield* git(id, worktree, ["checkout", "--quiet", "--detach", commit]);
      }
      return {
        path: path.resolve(worktree, prefix),
        details: { ...stored, ...atRef },
      } satisfies Made;
    }
    const directory = path.resolve(options.directory ?? path.join(home(), "worktrees"));
    const repoName = path.basename(repo).replace(/\.git$/, "");
    let worktree = path.join(directory, repoName, id);
    for (let suffix = 2; yield* exists(id, worktree); suffix++) {
      worktree = path.join(directory, repoName, `${id}-${suffix}`);
    }
    yield* makeDirectory(id, path.dirname(worktree));
    const kept = {
      repo,
      path: worktree,
      ...(prefix === "" ? {} : { prefix }),
      ...(options.repository === undefined ? {} : { repository: options.repository }),
    };
    if (commit !== undefined) {
      // At a ref, the worktree is detached: it is for looking at that commit.
      yield* git(id, repo, ["worktree", "add", "--detach", worktree, commit]);
      return {
        path: path.resolve(worktree, prefix),
        details: { ...kept, base, ...atRef },
      } satisfies Made;
    }
    const baseCommit = yield* commitOf(id, repo, base, mirrored);
    const branch = `nest/${id}`;
    const branchExists = yield* resolves(id, repo, `refs/heads/${branch}`);
    yield* git(
      id,
      repo,
      branchExists
        ? ["worktree", "add", worktree, branch]
        : ["worktree", "add", "-b", branch, worktree, baseCommit],
    );
    return {
      path: path.resolve(worktree, prefix),
      details: { ...kept, branch, base, baseCommit },
    } satisfies Made;
  });

  const remove = Effect.fn("Workspace.remove")(function* (
    id: string,
    details: Readonly<Record<string, string>>,
    force: boolean,
  ) {
    const { repo, path: worktree, branch, baseCommit } = details;
    if (repo === undefined || worktree === undefined) {
      return;
    }
    if (yield* exists(id, worktree)) {
      const status = yield* statusOf(id, worktree);
      if (status !== "" && !force) {
        return yield* new WorkspaceError({
          workspace: id,
          reason: "uncommitted",
          cause: new Error(`${worktree} has uncommitted changes:\n${status}`),
        });
      }
      yield* git(id, repo, ["worktree", "remove", ...(force ? ["--force"] : []), worktree]);
    }
    yield* git(id, repo, ["worktree", "prune"]);
    // The branch goes too when nothing was committed on it; otherwise, or when git cannot tell, it
    // keeps the work.
    if (branch !== undefined && baseCommit !== undefined) {
      const ahead = yield* git(id, repo, ["rev-list", "--count", `${baseCommit}..${branch}`]).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (ahead === "0") {
        yield* git(id, repo, ["branch", "-D", branch]).pipe(Effect.ignore);
      }
    }
  });

  const uncommitted = Effect.fn("Workspace.uncommitted")(function* (
    id: string,
    details: Readonly<Record<string, string>>,
  ) {
    const worktree = details.path;
    if (worktree === undefined || !(yield* exists(id, worktree))) {
      return "";
    }
    return yield* statusOf(id, worktree);
  });

  const report = Effect.fn("Workspace.report")(function* (
    id: string,
    worktree: string,
    start: string,
  ) {
    const log = yield* git(id, worktree, [
      "log",
      "--reverse",
      "--no-show-signature",
      `--max-count=${REPORTED_COMMITS}`,
      "--format=%H%x09%s",
      `${start}..HEAD`,
    ]);
    const commits = log
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const tab = line.indexOf("\t");
        return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
      });
    const branch = yield* git(id, worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
      Effect.orElseSucceed(() => ""),
    );
    const status = yield* statusOf(id, worktree);
    return {
      ...(branch === "" ? {} : { branch }),
      commits,
      uncommitted: status !== "",
    } satisfies WorkReport;
  });

  const head = (id: string, worktree: string) => git(id, worktree, ["rev-parse", "HEAD"]);

  return { acquire, uncommitted, head, report, remove };
});

// --- diffs -------------------------------------------------------------------------------------

const MAX_PATCH_BYTES = 256_000;
const MAX_STDERR = 8000;

/**
 * The user's configuration that would let a command on a copied index run their hooks, disturb the
 * files their own index shares, or fail over line endings.
 */
const GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.splitIndex=false",
  "splitIndex.sharedIndexExpire=never",
  "core.ignoreStat=false",
  "core.safecrlf=false",
  "core.quotePath=false",
].flatMap((setting) => ["-c", setting]);

export interface GitOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdin?: string | undefined;
  /** Stops git once it has printed more than this. Default: all of it is read. */
  readonly maxBytes?: number | undefined;
  /** The exit codes that are answers rather than failures. Default only `0`. */
  readonly exitCodes?: ReadonlyArray<number> | undefined;
  readonly timeout?: Duration.Input | undefined;
  /** Keeps the user's configuration, and so their hooks. Default `false`: `GIT_CONFIG` is over it. */
  readonly userConfig?: boolean | undefined;
}

export interface GitOutput {
  readonly exitCode: number;
  /** Its stdout alone, as printed. */
  readonly stdout: string;
  readonly truncated: boolean;
}

/** Runs git in `dir` for its stdout, whole and untrimmed, where `run` keeps the end of both. */
export const runGit = (
  dir: string,
  args: ReadonlyArray<string>,
  options: GitOptions = {},
): Effect.Effect<GitOutput, WorkspaceError, ChildProcessSpawner.ChildProcessSpawner> => {
  const failed = (cause: unknown) =>
    new WorkspaceError({ workspace: dir, reason: "command_failed", command: "git", cause });
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        "git",
        ["-C", dir, ...(options.userConfig === true ? [] : GIT_CONFIG), ...args],
        {
          // Without optional locks, reading never rewrites the user's index.
          env: childEnv({
            ...GIT_ENV,
            GIT_OPTIONAL_LOCKS: "0",
            ...options.env,
          }),
          extendEnv: true,
          stdin:
            options.stdin === undefined ? "ignore" : Stream.succeed(Buffer.from(options.stdin)),
          forceKillAfter: Duration.seconds(2),
        },
      ),
    );
    let stderr = "";
    const errors = yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderr = (stderr + chunk).slice(-MAX_STDERR);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    const chunks: Array<Uint8Array> = [];
    let bytes = 0;
    yield* handle.stdout.pipe(
      Stream.runForEachWhile((chunk) =>
        Effect.sync(() => {
          chunks.push(chunk);
          bytes += chunk.length;
          return bytes <= maxBytes;
        }),
      ),
    );
    if (bytes > maxBytes) {
      const stdout = Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8");
      return { exitCode: 0, stdout, truncated: true };
    }
    const exitCode = Number(yield* handle.exitCode);
    yield* Fiber.join(errors);
    if (!(options.exitCodes ?? [0]).includes(exitCode)) {
      return yield* Effect.fail(
        new Error(`git ${args.join(" ")} exited with ${exitCode}: ${stderr.trim()}`),
      );
    }
    return { exitCode, stdout: Buffer.concat(chunks).toString("utf8"), truncated: false };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout ?? DEFAULT_TIMEOUT,
      orElse: () => Effect.fail(new Error(`git ${args.join(" ")} timed out.`)),
    }),
    Effect.mapError(failed),
  );
};

/** The root of the working tree `dir` is in, or a `WorkspaceError` with the reason `not_git`. */
export const repositoryRoot = (dir: string) =>
  runGit(dir, ["rev-parse", "--show-toplevel"]).pipe(
    Effect.map(({ stdout }) => stdout.replace(/\r?\n$/, "")),
    Effect.mapError(
      (cause) => new WorkspaceError({ workspace: dir, reason: "not_git", command: "git", cause }),
    ),
  );

/**
 * The repository `dir` is in, for another worktree of it: its own checkout, or a bare repository, and
 * never the linked worktree `dir` may be, which may be removed before the other is. `prefix` is
 * where in the working tree `dir` is.
 */
export const sharedRepository = (dir: string) =>
  runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-prefix"]).pipe(
    Effect.map(({ stdout }) => {
      const [common = "", prefix = ""] = stdout.split(/\r?\n/);
      return { repository: basename(common) === ".git" ? dirname(common) : common, prefix };
    }),
    Effect.mapError(
      (cause) => new WorkspaceError({ workspace: dir, reason: "not_git", command: "git", cause }),
    ),
  );

/**
 * The commit a ref names, or a `WorkspaceError` with the reason `invalid_ref`. A name a branch and
 * a tag share is the branch's: git alone would take the tag. In a mirror (`mirrored`), a name the
 * remote has (`main`, `HEAD`, `refs/heads/main`) is its `refs/remotes/origin/` one: the mirror
 * keeps no branch of the remote's as its own.
 */
const resolveRef = (root: string, ref: string, mirrored: boolean) => {
  const invalid = (cause?: unknown) =>
    new WorkspaceError({ workspace: root, reason: "invalid_ref", name: ref, cause });
  if (ref === "" || ref.startsWith("-")) {
    return Effect.fail(invalid());
  }
  const resolve = (name: string) =>
    runGit(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
    );
  const fallback = mirrored ? mirroredRef(ref) : undefined;
  const asGiven =
    fallback === undefined
      ? resolve(ref)
      : resolve(ref).pipe(
          Effect.catch((error) => resolve(fallback).pipe(Effect.mapError(() => error))),
        );
  return (
    ref.startsWith("refs/")
      ? asGiven
      : resolve(`${mirrored ? "refs/remotes/origin" : "refs/heads"}/${ref}`).pipe(
          Effect.catch(() => asGiven),
        )
  ).pipe(Effect.mapError(invalid));
};

/** The commit a ref names, or a `WorkspaceError` with the reason `invalid_ref`. */
export const commitAt = (root: string, ref: string) => resolveRef(root, ref, false);

/** The commit `HEAD` is at: none in a repository without commits. */
export const headCommit = (root: string) =>
  runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { exitCodes: [0, 1] }).pipe(
    Effect.map(({ stdout }) => (stdout === "" ? undefined : stdout.trim())),
  );

/** `excludePaths`, from the root: without `./` before one or `/` after it, and none that is empty. */
export const excludedPaths = (excludePaths: ReadonlyArray<string>): ReadonlyArray<string> =>
  excludePaths.flatMap((given) => {
    const excluded = given.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    return excluded === "" ? [] : [excluded];
  });

/** The pathspecs, from the root, of everything but `excludePaths`. */
export const everythingBut = (excludePaths: ReadonlyArray<string> = []): ReadonlyArray<string> => [
  "--",
  ".",
  ...excludedPaths(excludePaths).map((excluded) => `:(top,exclude,literal)${excluded}`),
];

/** The paths of git's `-z` output. */
export const pathsOf = ({ stdout }: GitOutput): ReadonlyArray<string> =>
  stdout.split("\0").filter((entry) => entry !== "");

const isWorkspaceError = Schema.is(WorkspaceError);

/**
 * A copy of the index, removed with the scope, as the environment of the commands that use it:
 * they can change it, and the user's own index is never written.
 */
export const copiedIndex = Effect.fnUntraced(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "nest-index-" });
    const copy = path.join(directory, "index");
    const { stdout } = yield* runGit(root, ["rev-parse", "--git-path", "index"]);
    const index = path.resolve(root, stdout.replace(/\r?\n$/, ""));
    // A repository nothing was ever added to has none.
    if (yield* fs.exists(index)) {
      const modified = Option.getOrUndefined((yield* fs.stat(index)).mtime)?.getTime() ?? 0;
      yield* fs.copyFile(index, copy);
      // Git reads again what changed no earlier than its index was written, as its time alone does
      // not tell. A copy that looked newer would hide those changes.
      const before = new Date(Math.max(modified - 1000, 0));
      yield* fs.utimes(copy, before, before);
    }
    return { GIT_INDEX_FILE: copy };
  },
  (effect, root) =>
    Effect.mapError(effect, (cause) =>
      isWorkspaceError(cause)
        ? cause
        : new WorkspaceError({ workspace: root, reason: "io", cause }),
    ),
);

/** `text` up to its last whole line within `maxBytes`, or its last whole character. */
const cut = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text).subarray(0, maxBytes);
  const line = bytes.lastIndexOf("\n") + 1;
  return line > 0
    ? bytes.subarray(0, line).toString("utf8")
    : bytes.toString("utf8").replace(/\uFFFD$/, "");
};

const DIFF_STATUS: Readonly<Record<string, DiffFile["status"]>> = {
  A: "added",
  C: "copied",
  D: "deleted",
  R: "renamed",
};

/** The files of `git diff --raw --numstat -z`: every raw record comes before the counts. */
const diffFiles = (
  output: string,
  untracked: ReadonlySet<string>,
  ignoreWhitespace: boolean,
): ReadonlyArray<DiffFile> => {
  const records = output.split("\0");
  const changes = new Map<string, { status: string; oldPath?: string; sameMode: boolean }>();
  const counts = new Map<string, readonly [additions: string, deletions: string]>();
  for (let index = 0; index < records.length; index++) {
    const record = records[index] ?? "";
    if (record.startsWith(":")) {
      const [oldMode = "", newMode = "", , , status = ""] = record.slice(1).split(" ");
      const first = records[++index] ?? "";
      const moved = /^[RC]/.test(status);
      const path = moved ? (records[++index] ?? "") : first;
      // An unmerged path has a record of its own (`U`) beside the one for its change.
      if (status !== "U" || !changes.has(path)) {
        changes.set(path, {
          status: status.slice(0, 1),
          ...(moved ? { oldPath: first } : {}),
          sameMode: oldMode === newMode,
        });
      }
    } else {
      const [additions = "", deletions, ...rest] = record.split("\t");
      if (deletions !== undefined) {
        const named = rest.join("\t");
        // A moved file's two paths are records of their own.
        index += named === "" ? 2 : 0;
        counts.set(named === "" ? (records[index] ?? "") : named, [additions, deletions]);
      }
    }
  }
  return [...changes].flatMap(([path, { status, oldPath, sameMode }]) => {
    const count = counts.get(path);
    const [additions, deletions] = count ?? ["0", "0"];
    const nothing = additions === "0" && deletions === "0";
    // Git lists a file whose whitespace alone changed, though `-w` leaves it out of the patch.
    if (ignoreWhitespace && status === "M" && sameMode && nothing) {
      return [];
    }
    return [
      {
        path,
        ...(oldPath === undefined ? {} : { oldPath }),
        status:
          status === "A" && untracked.has(path) ? "untracked" : (DIFF_STATUS[status] ?? "modified"),
        additions: Number.parseInt(additions, 10) || 0,
        deletions: Number.parseInt(deletions, 10) || 0,
        binary: additions === "-",
      } satisfies DiffFile,
    ];
  });
};

/**
 * What changed in the repository `dir` is in, from one commit to another, or to its working tree:
 * staged or not, and with the files git does not know yet. All of the repository, also when `dir`
 * is a directory of it. A new file is `renamed` when it is a deleted one moved. A repository
 * nested in this one is left out, and so is what changed inside a submodule. It writes nothing.
 */
export const diff: (
  dir: string,
  options?: DiffOptions,
) => Effect.Effect<DiffResult, WorkspaceError, Services> = Effect.fn("Workspace.diff")(function* (
  dir: string,
  options: DiffOptions = {},
) {
  const root = yield* repositoryRoot(dir);
  const base =
    options.fromRef === undefined
      ? yield* headCommit(root)
      : yield* commitAt(root, options.fromRef);
  const head = options.toRef === undefined ? undefined : yield* commitAt(root, options.toRef);
  const hashOfNothing = (type: "blob" | "tree") =>
    runGit(root, ["hash-object", "-t", type, "--stdin"]).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
    );
  const from = base ?? (yield* hashOfNothing("tree"));
  const scope = everythingBut(options.excludePaths);

  let env: Readonly<Record<string, string>> = {};
  let untracked: ReadonlySet<string> = new Set();
  if (head === undefined) {
    env = yield* copiedIndex(root);
    const others = yield* runGit(
      root,
      ["ls-files", "--others", "--exclude-standard", "-z", ...scope],
      { env },
    );
    // A nested repository is listed as a directory.
    untracked = new Set(pathsOf(others).filter((file) => !file.endsWith("/")));
    let compared = untracked;
    if (options.includeUntracked === false && untracked.size > 0) {
      // What `from` has is no new file: a checkpoint records the untracked ones.
      const recorded = new Set(
        pathsOf(yield* runGit(root, ["ls-tree", "-r", "--name-only", "-z", from])),
      );
      compared = new Set([...untracked].filter((file) => recorded.has(file)));
    }
    if (compared.size > 0) {
      // Entered in the copy as empty files, which git then compares with what is on disk.
      const empty = yield* hashOfNothing("blob");
      yield* runGit(root, ["update-index", "--add", "--replace", "-z", "--index-info"], {
        env,
        stdin: [...compared].map((file) => `100644 ${empty} 0\t${file}\0`).join(""),
      });
    }
  }

  const command = (format: ReadonlyArray<string>) => [
    "diff",
    ...format,
    ...(options.ignoreWhitespace === true ? ["-w"] : []),
    // The same output whatever the user's configuration has.
    "--find-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--ignore-submodules=dirty",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    from,
    ...(head === undefined ? [] : [head]),
    ...scope,
  ];
  const maxBytes = Math.max(0, Math.floor(options.maxPatchBytes ?? MAX_PATCH_BYTES));
  const [listed, patch] = yield* Effect.all(
    [
      runGit(root, command(["--raw", "--numstat", "-z"]), { env }),
      runGit(root, command(["--patch", "--unified=3"]), { env, maxBytes }),
    ],
    { concurrency: 2 },
  );
  const files = diffFiles(listed.stdout, untracked, options.ignoreWhitespace === true);
  // Bytes that are no UTF-8 grow when they are decoded, so what git printed may still be too long.
  const truncated = patch.truncated || Buffer.byteLength(patch.stdout) > maxBytes;
  return {
    ...(base === undefined ? {} : { base }),
    ...(head === undefined ? {} : { head }),
    files,
    patch: truncated ? cut(patch.stdout, maxBytes) : patch.stdout,
    truncated,
    totalAdditions: files.reduce((total, file) => total + file.additions, 0),
    totalDeletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}, Effect.scoped);
