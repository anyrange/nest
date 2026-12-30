// Worktrees no one needs any more give their disk space back: by rules the host gives, the worker
// removes a worktree's directory, every hour, and `nest.workspaces.clean` does it at once. What was
// committed stays on its branch and Nest keeps the worktree's record, so the thread's next run has
// it made again where it was. One with work that would be lost is left as it is.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Commands from "./Commands.ts";
import { withCauses } from "./errorText.ts";
import type { Runtime } from "./Runtime.ts";
import type { Cleaned } from "./Records.ts";
import type * as Store from "./Store.ts";
import type * as Workspace from "./Workspace.ts";

/** Which worktrees are cleaned: those any one of these is true of. */
export interface Rules {
  /** Nothing happened on a thread that works in it for this long. */
  readonly idle?: Duration.Input | undefined;
  /** Every thread that works in it is archived, or deleted. */
  readonly archived?: boolean | undefined;
  /**
   * What was committed in it is all in the branch it was started from, or its remote's: merged,
   * rebased or squashed. The remote of a repository on this machine is fetched first.
   */
  readonly merged?: boolean | undefined;
}

/** What is wrong with rules, or nothing. */
export const problemOf = (rules: Rules): string | undefined => {
  if (rules.idle === undefined) {
    return undefined;
  }
  const idle = Option.map(Duration.fromInput(rules.idle), Duration.toMillis);
  return Option.isSome(idle) && idle.value >= 0 && Number.isFinite(idle.value)
    ? undefined
    : "is a length of time, 0 or more and not without end.";
};

/** Cleans the worktrees `rules` are true of. */
export const clean = Effect.fn("Nest.cleanWorkspaces")(function* (rt: Runtime, rules: Rules) {
  const { store, worktrees } = rt;
  const now = yield* Clock.currentTimeMillis;
  const before =
    rules.idle === undefined
      ? undefined
      : now - Duration.toMillis(Duration.fromInputUnsafe(rules.idle));
  const records = (yield* store.workspaces.list()).filter(
    ({ details }) => details["cleanedAt"] === undefined,
  );
  if (rules.merged === true) {
    // One worktree of each repository says what to fetch. Without the network, what was last
    // fetched is asked.
    const repositories = new Map(records.map((record) => [record.details["repo"], record]));
    yield* Effect.forEach(
      repositories.values(),
      ({ id, details }) =>
        Effect.catch(worktrees.refresh(id, details), (error) =>
          Effect.logDebug(`Nest: ${withCauses(error)}`),
        ),
      { discard: true },
    );
  }

  /** Which rule is true of a worktree. */
  const reasonFor = Effect.fnUntraced(function* (
    record: Store.WorkspaceRecord,
    users: ReadonlyArray<Store.Thread>,
  ) {
    if (rules.archived === true && users.every(({ archived }) => archived)) {
      return "archived" as const;
    }
    const last = Math.max(
      ...[record.createdAt, ...users.map(({ updatedAt }) => updatedAt)].map((at) => Date.parse(at)),
    );
    if (before !== undefined && last <= before) {
      return "idle" as const;
    }
    return rules.merged === true && (yield* worktrees.isMerged(record.id, record.details))
      ? ("merged" as const)
      : undefined;
  });

  const cleaned: Array<Cleaned["cleaned"][number]> = [];
  const kept: Array<Cleaned["kept"][number]> = [];
  const cleanOne = Effect.fnUntraced(function* (id: string) {
    // As it is now that no run of this process is taking it.
    const record = Option.getOrUndefined(yield* store.workspaces.get(id));
    if (
      record === undefined ||
      record.details["cleanedAt"] !== undefined ||
      !(yield* worktrees.present(record.details))
    ) {
      return;
    }
    const users = yield* Commands.threadsIn(rt, id);
    const because = yield* reasonFor(record, users);
    if (because === undefined) {
      return;
    }
    const keep = (reason: Cleaned["kept"][number]["reason"]) => {
      kept.push({ id, because, reason });
    };
    if (yield* Commands.isInUse(rt, id, users)) {
      return keep("in_use");
    }
    const { details } = record;
    yield* Effect.gen(function* () {
      if ((yield* worktrees.uncommitted(id, details)) !== "") {
        return keep("uncommitted");
      }
      if (yield* worktrees.isLoose(id, details)) {
        return keep("unreachable");
      }
      const tip = yield* worktrees.head(id, details["path"] ?? "");
      yield* rt.local.closeThreads(users.map((thread) => thread.id));
      yield* worktrees.remove(id, details, false);
      yield* store.transaction((tx) =>
        tx.workspaces.put({
          ...record,
          details: { ...details, tip, cleanedAt: new Date(now).toISOString() },
        }),
      );
      cleaned.push({ id, because });
    }).pipe(
      Effect.catchTag("WorkspaceError", (error) =>
        Effect.andThen(
          Effect.logWarning(`Nest: ${withCauses(error)}`),
          Effect.sync(() => keep("failed")),
        ),
      ),
    );
  });
  for (const { id } of records) {
    yield* cleanOne(id).pipe(
      worktrees.exclusively(id),
      // One whose repository is gone, say, stops none of the others.
      Effect.catchTag("WorkspaceError", (error) => Effect.logWarning(`Nest: ${withCauses(error)}`)),
    );
  }
  return { cleaned, kept } satisfies Cleaned;
});

const EVERY = Duration.hours(1);

/** Cleans by the host's rules, as Nest starts and every hour, while this process is the worker. */
export const watch = (rt: Runtime, rules: Rules): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (rt.local.isWorker()) {
      const { cleaned } = yield* clean(rt, rules);
      if (cleaned.length > 0) {
        yield* Effect.logInfo(`Nest: cleaned ${cleaned.map(({ id }) => id).join(", ")}`);
      }
    }
  }).pipe(
    Effect.catch((error) => Effect.logWarning(`Nest: no cleaning: ${withCauses(error)}`)),
    Effect.andThen(Effect.sleep(EVERY)),
    Effect.forever,
  );

/** What the host says of every worktree (`Options.worktrees`). */
export interface Options {
  /**
   * The options every worktree has where neither its preset nor its dispatch says: its `setup`,
   * what to `copy`, its `branch`. A function gives those of a project or a repository.
   */
  readonly defaults?: Defaults | ((about: DefaultsAbout) => Defaults) | undefined;
  /** Which worktrees give their disk space back, looked at every hour. Default: none. */
  readonly cleanup?: Rules | undefined;
}

export type Defaults = Omit<Workspace.WorktreeOptions, "kind" | "repository">;

/** What a worktree is of, for the options it has by default. */
export interface DefaultsAbout {
  readonly project: string;
  /** The repository its preset or its dispatch named; none for Nest's own. */
  readonly repository: string | undefined;
}
