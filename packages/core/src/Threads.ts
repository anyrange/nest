// What may be done with the conversation a thread is, between its runs: a copy of it, as it was
// after a run; going back to one, and the files with it; a smaller context for its session; and
// what its runs changed in its files. Any process may ask for each: a session is the worker's, so
// what needs one is asked of it, and goes on without one where it can.
import { existsSync } from "node:fs";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Agents from "./Agents.ts";
import * as Checkpoints from "./Checkpoints.ts";
import * as Commands from "./Commands.ts";
import { readCompactError, ThreadError, UnknownRun } from "./Errors.ts";
import type { CompactError } from "./Errors.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import type { Cancel, Runtime } from "./Runtime.ts";
import * as Store from "./Store.ts";
import * as Workspace from "./Workspace.ts";

// --- the conversation --------------------------------------------------------------------------

/** The thread's runs that were not rolled back, oldest first. */
const activeRuns = (reads: Pick<Store.Reads, "runs">, thread: Store.Thread) =>
  Effect.map(reads.runs.list({ thread: thread.id }), (runs) =>
    runs.filter((run) => !Store.isRolledBack(thread, run.id)),
  );

const read = Effect.fnUntraced(function* (rt: Runtime, id: string) {
  return yield* Option.match(yield* rt.store.threads.get(id), {
    onNone: () => Effect.fail(new ThreadError({ thread: id, reason: "not_found" })),
    onSome: (thread) =>
      thread.deletedAt === undefined
        ? Effect.succeed(thread)
        : Effect.fail(new ThreadError({ thread: id, reason: "deleted" })),
  });
});

// --- checkpoints -------------------------------------------------------------------------------

const decodeCaptured = Schema.decodeUnknownOption(Events.CheckpointCaptured);
type Captured = typeof Events.CheckpointCaptured.Type;

/** Where each of a thread's checkpoints was taken, by its id, as its event says. */
const capturedOf = (rt: Runtime, thread: string) =>
  Effect.map(
    rt.store.stream(Events.threadStream(thread)),
    (events) =>
      new Map(
        events
          .flatMap(({ event }) => Option.toArray(decodeCaptured(event)))
          .map((captured) => [captured.checkpoint, captured] as const),
      ),
  );

/**
 * The directory a checkpoint was taken in, where it is still there as it was: the worktree it
 * names still Nest's, at the same place. None where it is gone: nothing is put back, or read,
 * elsewhere. One that recorded no place (an older Nest's) is the thread's.
 */
const checkpointDirectory = Effect.fnUntraced(function* (
  rt: Runtime,
  thread: Store.Thread,
  captured: Captured | undefined,
) {
  if (captured?.path === undefined) {
    const run = captured?.run === undefined ? undefined : yield* rt.store.runs.get(captured.run);
    return yield* directoryOf(
      rt,
      thread,
      run === undefined ? undefined : Option.getOrUndefined(run),
    );
  }
  if (captured.workspace !== undefined) {
    const record = yield* rt.store.workspaces.get(captured.workspace);
    if (Option.isNone(record) || record.value.path !== captured.path) {
      return undefined;
    }
  }
  return existsSync(captured.path) ? captured.path : undefined;
});

/**
 * The directory a diff reads: where the checkpoints it names were taken, else the thread's.
 * Fails where one was taken in a workspace that is gone.
 */
const diffDirectory = Effect.fnUntraced(function* (
  rt: Runtime,
  thread: Store.Thread,
  run: Store.Run | undefined,
  refs: ReadonlyArray<string | undefined>,
) {
  const captured = yield* capturedOf(rt, thread.id);
  const named = refs.flatMap((ref) => {
    const found = ref === undefined ? undefined : captured.get(ref);
    return found?.path === undefined ? [] : [found];
  });
  const first = named[0];
  if (first === undefined) {
    return yield* directoryOf(rt, thread, run);
  }
  return yield* checkpointDirectory(rt, thread, first);
});

// --- fork --------------------------------------------------------------------------------------

export interface ForkOptions {
  /**
   * The last run the copy has: one that, with every run before it, has ended. Default: the last
   * of the runs that have ended before the first that has not.
   */
  readonly fromRun?: string;
  /** Default: the thread's own. */
  readonly title?: string;
  readonly actor?: Events.Actor;
}

/**
 * Makes a thread that goes on as this one was after a run: the same agent, data, project and
 * workspace (one worktree for both, unless it goes with each run). Where its harness can copy a
 * session, and the copy is of all it has, the first run goes on in the harness's own; otherwise
 * it is told what was said. The thread itself is not changed, and the copy has no key.
 */
export const fork = Effect.fn("Nest.fork")(function* (
  rt: Runtime,
  id: string,
  options: ForkOptions = {},
) {
  const source = yield* read(rt, id);
  const runs = yield* activeRuns(rt.store, source);
  // A copy is of a conversation as it was: never past a run that has not ended, to one after it.
  const open = runs.findIndex((run) => !Events.isSettled(run.state));
  const settled = open === -1 ? runs : runs.slice(0, open);
  let last: Store.Run | undefined;
  if (options.fromRun === undefined) {
    last = settled.at(-1);
  } else {
    const at = runs.findIndex((run) => run.id === options.fromRun);
    if (at === -1) {
      return yield* new UnknownRun({ run: options.fromRun });
    }
    if (open !== -1 && open <= at) {
      return yield* new ThreadError({ thread: id, reason: "busy" });
    }
    last = runs[at];
  }
  const copy = Events.makeThreadId();
  // A session's copy has all the session heard: only as the thread is now, after an answer.
  const copied =
    last !== undefined && last.state === "succeeded" && runs.at(-1)?.id === last.id
      ? yield* rt.local.forkSession(id, copy)
      : undefined;
  const session =
    copied !== undefined && copied.of === last?.session && copied.model === last.model
      ? { model: copied.model, id: copied.id }
      : undefined;
  const by = options.actor ?? rt.config.actor;
  return yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const thread = yield* Commands.threadIn(tx, id);
        const run = last?.id ?? thread.forkedFrom?.run;
        const record =
          thread.workspace === undefined
            ? Option.none<Store.WorkspaceRecord>()
            : yield* tx.workspaces.get(thread.workspace.id);
        yield* tx.append(Events.threadStream(copy), [
          Events.encode({
            type: "thread.created",
            thread: copy,
            project: thread.project,
            agent: thread.agent,
            title: options.title ?? thread.title,
            ...(thread.data === undefined ? {} : { data: thread.data }),
            origin: { kind: "caller", actor: by },
          }),
          Events.encode({
            type: "thread.forked",
            from: id,
            ...(run === undefined ? {} : { run }),
            ...(session === undefined ? {} : { session }),
            by,
          }),
          ...(thread.workspace === undefined ||
          Option.isNone(record) ||
          record.value.retain === "run"
            ? []
            : [Events.encode({ type: "workspace.attached", ...thread.workspace })]),
        ]);
        return yield* Commands.threadIn(tx, copy);
      }),
    ),
  );
});

// --- rollback ----------------------------------------------------------------------------------

export interface RollbackOptions {
  /** The last run the thread still has: those after it are taken back. */
  readonly toRun?: string;
  /**
   * The checkpoint its files are put back to (`thread.checkpoints`); with no `toRun`, the runs
   * since it are taken back with them.
   */
  readonly checkpoint?: string;
  /** Cancels the runs that have not ended, and lets files no checkpoint has be overwritten. */
  readonly force?: boolean;
  readonly actor?: Events.Actor;
}

/** What a rollback did. */
export interface RolledBack {
  readonly thread: Store.Thread;
  /** The runs taken back, oldest first. */
  readonly runs: ReadonlyArray<string>;
  /** The last run it still has; none when it has none. */
  readonly run?: string;
  /** The checkpoint its files were put back to; none when there was none to put them back to. */
  readonly checkpoint?: string;
}

/** The runs a rollback takes back, and the checkpoint its files go back to. */
const planOf = (
  thread: Store.Thread,
  runs: ReadonlyArray<Store.Run>,
  options: RollbackOptions,
):
  | { readonly gone: ReadonlyArray<Store.Run>; readonly checkpoint: string | undefined }
  | { readonly unknown: "run" | "checkpoint" } => {
  const kept = thread.checkpoints ?? [];
  const indexOf = (id: string | undefined) => runs.findIndex((run) => run.id === id);
  const given = kept.find(({ checkpoint }) => checkpoint === options.checkpoint);
  if (options.checkpoint !== undefined && given === undefined) {
    return { unknown: "checkpoint" };
  }
  if (options.toRun !== undefined) {
    const at = indexOf(options.toRun);
    if (at === -1) {
      return { unknown: "run" };
    }
    const next = runs[at + 1];
    const found =
      given ??
      // Nothing is taken back, or put back, by going to the last run.
      (next === undefined
        ? undefined
        : (kept.findLast(({ run, when }) => run === options.toRun && when === "after") ??
          kept.find(({ run, when }) => run === next.id && when === "before")));
    return { gone: runs.slice(at + 1), checkpoint: found?.checkpoint };
  }
  if (given !== undefined) {
    const at = indexOf(given.run);
    const from = given.when === "before" ? at : at + 1;
    // One of a run since taken back says nothing of those there are: the files alone go back.
    return { gone: at === -1 ? [] : runs.slice(from), checkpoint: given.checkpoint };
  }
  const last = runs.at(-1);
  return {
    gone: last === undefined ? [] : [last],
    checkpoint: kept.find(({ run, when }) => run === last?.id && when === "before")?.checkpoint,
  };
};

/** How long a rollback holds its thread and workspace at most, should its process stop. */
const HOLD_MILLIS = 30 * 60_000;

/** The thread's open runs, and those of other threads that work in the working tree of `dir`. */
const openIn = Effect.fnUntraced(function* (rt: Runtime, id: string, dir: string | undefined) {
  const open = yield* rt.store.runs.list({ states: Commands.OPEN_STATES });
  const root = dir === undefined ? undefined : Commands.workingTreeRoot(dir);
  const others: Array<Store.Run> = [];
  for (const run of open) {
    if (run.thread === id || root === undefined) {
      continue;
    }
    const thread = Option.getOrUndefined(yield* rt.store.threads.get(run.thread));
    if (thread === undefined) {
      continue;
    }
    const there = yield* directoryOf(rt, thread, run).pipe(Effect.orElseSucceed(() => undefined));
    if (there === undefined) {
      continue;
    }
    const cwdRoot =
      run.cwd === undefined
        ? undefined
        : Commands.workingTreeRoot(Context.get(rt.services, Path.Path).resolve(there, run.cwd));
    if (Commands.workingTreeRoot(there) === root || cwdRoot === root) {
      others.push(run);
    }
  }
  return { own: open.filter((run) => run.thread === id), others };
});

/** Whether a run is at work now: running, or held by a worker that may be starting it. */
const atWork = (rt: Runtime, run: Store.Run) =>
  run.state === "running"
    ? Effect.succeed(true)
    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.map(rt.store.runs.lease(run.id), (lease) =>
          Option.exists(lease, ({ expiresAt }) => expiresAt > now),
        ),
      );

/**
 * Takes the thread back to where it was after a run (`toRun`), or at a checkpoint; with neither,
 * before its last run. The runs after that stay in the store, and are no longer part of the
 * conversation: the next one begins a new session, told what came before them. Its files go back
 * to the checkpoint of that moment, when one was kept, in the directory it was taken in. Refuses
 * while a run of it has not ended, unless `force`, and while a run of another thread works in that
 * directory. While its files go back it holds the thread and the directory: no message of the
 * thread is dispatched, and no run of either starts.
 */
export const rollback = Effect.fn("Nest.rollback")(function* (
  rt: Runtime,
  id: string,
  options: RollbackOptions = {},
) {
  const force = options.force === true;
  const by = options.actor ?? rt.config.actor;
  const before = yield* read(rt, id);
  const missing = (dir: string) =>
    new Checkpoints.CheckpointError({
      dir,
      reason: "missing_checkpoint",
      ref: options.checkpoint ?? "",
    });
  const failed = (unknown: "run" | "checkpoint") =>
    unknown === "run"
      ? new UnknownRun({ run: options.toRun ?? "" })
      : missing(before.workspace?.path ?? rt.config.root);
  const first = planOf(before, yield* activeRuns(rt.store, before), options);
  if ("unknown" in first) {
    return yield* failed(first.unknown);
  }
  const busy = new ThreadError({ thread: id, reason: "busy" });

  // Where its files go back, when they do: the directory the checkpoint was taken in.
  const held =
    first.checkpoint === undefined
      ? undefined
      : yield* checkpointDirectory(rt, before, (yield* capturedOf(rt, id)).get(first.checkpoint));
  // Its files are put back where they were kept, or nowhere: nothing is cancelled for that.
  if (first.checkpoint !== undefined && held === undefined) {
    return yield* missing(before.workspace?.path ?? rt.config.root);
  }
  const holdPath = held === undefined ? undefined : Commands.workingTreeRoot(held);
  if ((yield* openIn(rt, id, held)).others.length > 0) {
    return yield* busy;
  }

  // Nothing of the thread runs while its files go back, nor anything else in its working tree.
  const cancel: Cancel = { by, reason: "rolled_back", supersededBy: undefined };
  const asked = yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        yield* Commands.threadIn(tx, id);
        const key = Commands.rollbackKey(id);
        const activeHolds = yield* Commands.rollbackHolds(tx, tx.now);
        if (
          activeHolds.some(
            (hold) => hold.thread === id || (holdPath !== undefined && hold.path === holdPath),
          )
        ) {
          return yield* busy;
        }
        const holding = yield* tx.outbox.byKey(key);
        if (Option.isSome(holding)) {
          // Expired hold from a process that stopped before letting go.
          yield* tx.outbox.remove(holding.value.id);
        }
        const open = yield* tx.runs.list({ thread: id, states: Commands.OPEN_STATES });
        if (open.length > 0 && !force) {
          return yield* busy;
        }
        yield* tx.outbox.add({
          kind: Commands.ROLLBACK,
          payload: {
            thread: id,
            ...(holdPath === undefined ? {} : { path: holdPath }),
            expiresAt: tx.now + HOLD_MILLIS,
          } satisfies Commands.RollbackHold,
          // Never due: no worker claims it.
          runAt: Store.PARKED_AT,
          dedupeKey: key,
        });
        const unsettled: Array<string> = [];
        for (const run of open) {
          if (!(yield* Commands.cancelIn(tx, run, cancel))) {
            unsettled.push(run.id);
          }
        }
        return unsettled;
      }),
    ),
  );
  const release = Store.retryTransient(
    rt.store.transaction((tx) =>
      Effect.flatMap(tx.outbox.byKey(Commands.rollbackKey(id)), (row) =>
        Option.isSome(row) ? tx.outbox.remove(row.value.id) : Effect.void,
      ),
    ),
  ).pipe(Effect.ignore);

  return yield* Effect.gen(function* () {
    for (const run of asked) {
      if (!(yield* rt.local.stop(run, cancel))) {
        yield* Commands.settled(rt, run);
      }
    }
    // Its files are not put back under a run that has not ended, however long it takes to.
    for (const run of asked) {
      const now = yield* rt.store.runs.get(run);
      if (Option.isSome(now) && !Events.isSettled(now.value.state)) {
        return yield* busy;
      }
    }
    // One of another thread that began in its directory before the hold: none now starts.
    for (const run of (yield* openIn(rt, id, held)).others) {
      if (yield* atWork(rt, run)) {
        return yield* busy;
      }
    }
    yield* rt.local.closeThreads([id]);

    // Read again: a run cancelled just now may have left a checkpoint.
    const now = yield* read(rt, id);
    const plan = planOf(now, yield* activeRuns(rt.store, now), options);
    if ("unknown" in plan) {
      return yield* failed(plan.unknown);
    }
    if (plan.checkpoint !== undefined) {
      const kept = now.checkpoints?.find(({ checkpoint }) => checkpoint === plan.checkpoint);
      const where = (yield* capturedOf(rt, id)).get(plan.checkpoint);
      const run = kept?.run === undefined ? undefined : yield* rt.store.runs.get(kept.run);
      const dir =
        where?.path === undefined
          ? yield* directoryOf(rt, now, run === undefined ? undefined : Option.getOrUndefined(run))
          : yield* checkpointDirectory(rt, now, where);
      if (dir === undefined) {
        return yield* missing(rt.config.root);
      }
      const targetRoot = Commands.workingTreeRoot(dir);
      // A working tree the hold does not cover must be reserved transactionally before restoring.
      if (holdPath !== undefined && targetRoot !== holdPath) {
        return yield* busy;
      }
      if (holdPath === undefined) {
        yield* Store.keyNotTaken(
          rt.store.transaction((tx) =>
            Effect.gen(function* () {
              const activeHolds = yield* Commands.rollbackHolds(tx, tx.now);
              if (activeHolds.some((hold) => hold.thread !== id && hold.path === targetRoot)) {
                return yield* busy;
              }
              const key = Commands.rollbackKey(id);
              const existingHold = yield* tx.outbox.byKey(key);
              if (Option.isSome(existingHold)) {
                yield* tx.outbox.remove(existingHold.value.id);
              }
              yield* tx.outbox.add({
                kind: Commands.ROLLBACK,
                payload: {
                  thread: id,
                  path: targetRoot,
                  expiresAt: tx.now + HOLD_MILLIS,
                } satisfies Commands.RollbackHold,
                runAt: Store.PARKED_AT,
                dedupeKey: key,
              });
            }),
          ),
        );
        for (const other of (yield* openIn(rt, id, dir)).others) {
          if (yield* atWork(rt, other)) {
            return yield* busy;
          }
        }
      }
      const commit = where?.commit ?? kept?.commit;
      yield* Checkpoints.restore(dir, Checkpoints.refOf(plan.checkpoint), {
        force,
        ...(commit === undefined ? {} : { expectedCommit: commit }),
      }).pipe(Effect.provideContext(rt.services));
    }
    const gone = new Set(plan.gone.map((run) => run.id));
    const { checkpoint } = plan;
    return yield* Store.keyNotTaken(
      rt.store.transaction((tx) =>
        Effect.gen(function* () {
          const thread = yield* Commands.threadIn(tx, id);
          const runs = yield* activeRuns(tx, thread);
          if (runs.some((run) => !Events.isSettled(run.state))) {
            return yield* busy;
          }
          const taken = runs.flatMap((run) => (gone.has(run.id) ? [run.id] : []));
          const last = runs.findLast((run) => !gone.has(run.id))?.id;
          if (taken.length > 0 || checkpoint !== undefined) {
            yield* tx.append(Events.threadStream(id), [
              Events.encode({
                type: "thread.rolled_back",
                ...(last === undefined ? {} : { run: last }),
                runs: taken,
                ...(checkpoint === undefined ? {} : { checkpoint }),
                by,
              }),
            ]);
          }
          const holding = yield* tx.outbox.byKey(Commands.rollbackKey(id));
          if (Option.isSome(holding)) {
            yield* tx.outbox.remove(holding.value.id);
          }
          return {
            thread: yield* Commands.threadIn(tx, id),
            runs: taken,
            ...(last === undefined ? {} : { run: last }),
            ...(checkpoint === undefined ? {} : { checkpoint }),
          } satisfies RolledBack;
        }),
      ),
    );
  }).pipe(Effect.ensuring(release));
});

// --- compaction --------------------------------------------------------------------------------

export interface CompactOptions {
  /** What the summary should keep, for a harness that takes it. */
  readonly instructions?: string;
}

const decodeCompleted = Schema.decodeUnknownOption(Events.CompactionCompleted);
const decodeFailed = Schema.decodeUnknownOption(Events.CompactionFailed);

/** How long past a turn's own limit a caller waits for another process's word of a compaction. */
const PATIENCE = 30_000;

/**
 * Has the harness compact the context of a thread's session, between its runs, and gives what it
 * says of it: nothing (`{}`) for a thread with no session to go on in. Fails with
 * `UnsupportedCapability` where its harness cannot, and `ThreadError` `busy` while it runs.
 */
export const compact = Effect.fn("Nest.compactThread")(function* (
  rt: Runtime,
  id: string,
  options: CompactOptions = {},
): Effect.fn.Return<Harness.CompactionResult, CompactError> {
  const { instructions } = options;
  yield* read(rt, id);
  if ((yield* rt.store.runs.list({ thread: id, states: Commands.OPEN_STATES })).length > 0) {
    return yield* new ThreadError({ thread: id, reason: "busy" });
  }
  if (rt.local.isWorker()) {
    return yield* rt.local.compact(id, instructions);
  }
  // The session is in the worker's process: asked for there, and what comes of it read here.
  const request = Events.makeId("cmp");
  const after = yield* rt.store.head;
  yield* rt.store.transaction((tx) =>
    tx.outbox.add({
      kind: Commands.COMPACT,
      payload: { thread: id, request, ...(instructions === undefined ? {} : { instructions }) },
      dedupeKey: `compact:${request}`,
    }),
  );
  const timeoutMillis = rt.config.turnTimeoutMillis + PATIENCE;
  const told = yield* rt.store
    .events({ thread: id, types: ["compaction.completed", "compaction.failed"], after })
    .pipe(
      Stream.map(({ event }) => event),
      Stream.filter((event) => event["request"] === request),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(timeoutMillis)),
      Effect.map(Option.flatten),
    );
  if (Option.isNone(told)) {
    return yield* new Harness.HarnessError({
      kind: "timeout",
      harness: "Nest",
      reason: "timeout",
      timeoutMillis,
    });
  }
  const failure = decodeFailed(told.value);
  if (Option.isSome(failure)) {
    return yield* Effect.fail(readCompactError(failure.value.error));
  }
  return Option.match(decodeCompleted(told.value), {
    onNone: () => ({}),
    onSome: ({ type: _type, request: _request, ...result }) => result,
  });
});

// --- changes -----------------------------------------------------------------------------------

/** The directory a run of a thread worked in, or its next one will; none where it is not made. */
const directoryOf = Effect.fnUntraced(function* (
  rt: Runtime,
  thread: Store.Thread,
  run: Store.Run | undefined,
) {
  const given = rt.agents.get(thread.agent);
  // An agent this Nest does not have: its thread's worktree, or where Nest is.
  return given === undefined
    ? (thread.workspace?.path ?? rt.config.root)
    : (yield* Agents.placeOf(
        given,
        { root: rt.config.root, path: Context.get(rt.services, Path.Path) },
        thread,
        run,
      ))?.path;
});

/** A ref as `git` takes it: a checkpoint is named by its id. */
const refNamed = (ref: string) => (ref.startsWith("cp_") ? Checkpoints.refOf(ref) : ref);

const diffIn = (
  rt: Runtime,
  dir: string,
  from: string | undefined,
  to: string | undefined,
  options: Workspace.DiffOptions,
) =>
  Effect.gen(function* () {
    const fromRef = options.fromRef ?? from;
    const toRef = options.toRef ?? to;
    if (fromRef === undefined && toRef === undefined) {
      return yield* Workspace.diff(dir, options);
    }
    return yield* Checkpoints.diff(
      dir,
      refNamed(fromRef ?? "HEAD"),
      toRef === undefined ? undefined : refNamed(toRef),
      options,
    );
  }).pipe(Effect.provideContext(rt.services));

const decodeWorktree = Schema.decodeUnknownOption(Events.RunWorktree);

/** The commit a run's worktree was at when the run first took it; none for one in no worktree. */
const headOf = (rt: Runtime, run: Store.Run | undefined) =>
  run === undefined
    ? Effect.succeed(undefined)
    : Effect.map(
        rt.store.stream(Events.runStream(run.id)),
        (events) =>
          events
            .flatMap(({ event }) => Option.toArray(decodeWorktree(event)))
            .map(({ head }) => head)[0],
      );

const checkpointOf = (
  thread: Store.Thread,
  run: Store.Run | undefined,
  when: "before" | "after",
) => {
  const kept = (thread.checkpoints ?? []).filter(
    (each) => each.run !== undefined && each.run === run?.id && each.when === when,
  );
  return (when === "before" ? kept[0] : kept.at(-1))?.checkpoint;
};

const noDirectory = (thread: Store.Thread) =>
  new Workspace.WorkspaceError({
    workspace: thread.workspace?.id ?? Workspace.idOf(thread.agent, thread.id),
    reason: "not_found",
  });

/**
 * What the thread changed in its files: from before its first run, by the checkpoint then or the
 * commit its worktree began at, to now. With neither, what is not committed. `fromRef` and
 * `toRef` may be checkpoints' ids.
 */
export const diffThread = Effect.fn("Nest.diffThread")(function* (
  rt: Runtime,
  id: string,
  options: Workspace.DiffOptions = {},
) {
  const thread = yield* read(rt, id);
  const runs = yield* activeRuns(rt.store, thread);
  const from =
    options.fromRef ?? checkpointOf(thread, runs[0], "before") ?? (yield* headOf(rt, runs[0]));
  const dir = yield* diffDirectory(rt, thread, runs.at(-1), [from, options.toRef]);
  if (dir === undefined) {
    return yield* noDirectory(thread);
  }
  return yield* diffIn(rt, dir, from, undefined, options);
});

/**
 * What a run changed: from the checkpoint before it to the one after, or, where none were kept,
 * from the commit its worktree was at to the one the thread's next run found, or to now.
 */
export const diffRun = Effect.fn("Nest.diffRun")(function* (
  rt: Runtime,
  id: string,
  options: Workspace.DiffOptions = {},
) {
  const run = yield* Option.match(yield* rt.store.runs.get(id), {
    onNone: () => Effect.fail(new UnknownRun({ run: id })),
    onSome: Effect.succeed,
  });
  const thread = yield* read(rt, run.thread);
  const next = (yield* rt.store.runs.list({ thread: thread.id })).find(
    (each) => each.gseq > run.gseq,
  );
  const from = options.fromRef ?? checkpointOf(thread, run, "before") ?? (yield* headOf(rt, run));
  const to =
    options.toRef ??
    checkpointOf(thread, run, "after") ??
    checkpointOf(thread, next, "before") ??
    (yield* headOf(rt, next));
  const dir = yield* diffDirectory(rt, thread, run, [from, to]);
  if (dir === undefined) {
    return yield* noDirectory(thread);
  }
  return yield* diffIn(rt, dir, from, to, options);
});

/** What changed in a worktree Nest made: by default, what is not committed. */
export const diffWorkspace = Effect.fn("Nest.diffWorkspace")(function* (
  rt: Runtime,
  id: string,
  options: Workspace.DiffOptions = {},
) {
  const record = yield* rt.store.workspaces.get(id);
  if (Option.isNone(record)) {
    return yield* new Workspace.WorkspaceError({ workspace: id, reason: "not_found" });
  }
  return yield* diffIn(rt, record.value.path, undefined, undefined, options);
});

// --- removal -----------------------------------------------------------------------------------

/**
 * Deletes a thread (`Commands.removeThread`), and with it the checkpoints kept for it, which its
 * repository would hold for good. One that cannot be removed stops nothing.
 */
export const remove = Effect.fn("Nest.remove")(function* (
  rt: Runtime,
  id: string,
  options?: Parameters<typeof Commands.removeThread>[2],
) {
  const { store } = rt;
  const thread = Option.getOrUndefined(yield* store.threads.get(id));
  const kept = (thread?.checkpoints ?? []).length > 0;
  const record =
    thread?.workspace === undefined
      ? undefined
      : Option.getOrUndefined(yield* store.workspaces.get(thread.workspace.id));
  yield* Commands.removeThread(rt, id, options);
  if (thread === undefined || !kept) {
    return;
  }
  // Each in the repository it was taken in, as it recorded; one that did not record it (an older
  // Nest's) in the repository its thread's worktree was made from, as its worktree may be gone.
  const fallback =
    record?.details["repo"] ??
    (yield* directoryOf(rt, thread, undefined).pipe(Effect.orElseSucceed(() => undefined))) ??
    rt.config.root;
  const byRepository = new Map<string, Array<Captured>>();
  for (const captured of (yield* capturedOf(rt, id)).values()) {
    const repository = captured.repository ?? fallback;
    byRepository.set(repository, [...(byRepository.get(repository) ?? []), captured]);
  }
  yield* Effect.forEach(
    byRepository,
    ([repository, checkpoints]) =>
      Effect.forEach(
        checkpoints,
        ({ checkpoint, path }) => {
          const ref = Checkpoints.refOf(checkpoint);
          return Checkpoints.remove(repository, ref).pipe(
            // The repository may have moved: the directory it was taken in has the same refs.
            Effect.catch((error) =>
              path === undefined || path === repository
                ? Effect.fail(error)
                : Checkpoints.remove(path, ref),
            ),
            Effect.catch((error) =>
              Effect.logDebug(`Nest: a checkpoint of ${id} was not removed: ${error.message}`),
            ),
          );
        },
        { discard: true },
      ),
    { discard: true },
  ).pipe(Effect.provideContext(rt.services));
});
