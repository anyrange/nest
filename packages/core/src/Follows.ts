// "When this is over, tell that thread": a follow waits for runs to end, threads to have nothing
// left to do and signals to come, all of them or any, and is met once. What is here runs in the
// transactions that make those things so: the one that ends a run, or that records a signal, meets
// the follows that waited for it and adds a row for the worker, which tells their threads
// (`Following.tell`). Nothing polls, and nothing is lost when a process stops in between.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FollowError } from "./Errors.ts";
import * as Events from "./Events.ts";
import type * as Store from "./Store.ts";

/** The outbox rows of a follow: its thread is told, and its time is up. */
export const TELL = "follow.tell";
export const EXPIRE = "follow.expire";

export const Payload = Schema.Struct({ follow: Schema.String });

/** How long one that ended is kept to be read. */
const KEPT = 7 * 24 * 60 * 60 * 1000;

/** The most things one follow waits for. */
export const MAX_TARGETS = 64;

/** The states of a run that has not ended. */
export const OPEN = Events.RunState.literals.filter((state) => !Events.isSettled(state));

const isoOf = (millis: number) => new Date(millis).toISOString();

export interface MakeOptions {
  readonly runs?: ReadonlyArray<string> | undefined;
  readonly threads?: ReadonlyArray<string> | undefined;
  readonly signals?: ReadonlyArray<string> | undefined;
  readonly mode?: "all" | "any" | undefined;
  /** The thread it tells, whose project's signals it hears. */
  readonly thread: string;
  readonly message?: string | undefined;
  /** Epoch milliseconds. */
  readonly until?: number | undefined;
  /** Signals that came after this `seq` count. Default: those that come from now on. */
  readonly after?: number | undefined;
  readonly owner?:
    | { readonly run: string; readonly tree: Events.Tree; readonly ceiling: Events.Ceiling }
    | undefined;
  readonly createdBy?: Events.Actor | undefined;
}

const unique = (given: ReadonlyArray<string> | undefined) => [...new Set(given ?? [])];

const invalid = (issues: string) => Effect.fail(new FollowError({ reason: "invalid", issues }));

/** Makes a follow; it may be met at once, by what is over already. */
export const make = Effect.fnUntraced(function* (tx: Store.Tx, options: MakeOptions) {
  const thread = Option.getOrUndefined(yield* tx.threads.get(options.thread));
  if (thread === undefined || thread.deletedAt !== undefined || thread.archived) {
    return yield* invalid(
      thread === undefined
        ? `there is no thread ${options.thread} to tell.`
        : `thread ${thread.id}, which it would tell, is archived or deleted.`,
    );
  }
  const runs = unique(options.runs);
  const threads = unique(options.threads);
  const signals = unique(options.signals);
  const count = runs.length + threads.length + signals.length;
  if (count === 0 || count > MAX_TARGETS) {
    return yield* invalid(`it follows between 1 and ${MAX_TARGETS} runs, threads and signals.`);
  }
  if (signals.includes("")) {
    return yield* invalid("a signal has a name.");
  }
  if (threads.includes(thread.id)) {
    return yield* invalid(`thread ${thread.id} would follow itself.`);
  }
  for (const id of runs) {
    const run = Option.getOrUndefined(yield* tx.runs.get(id));
    if (run === undefined) {
      return yield* invalid(`there is no run ${id}.`);
    }
    if (run.thread === thread.id) {
      return yield* invalid(`run ${id} is of thread ${thread.id}, which it would tell.`);
    }
  }
  for (const id of threads) {
    if (Option.isNone(yield* tx.threads.get(id))) {
      return yield* invalid(`there is no thread ${id}.`);
    }
  }
  if (options.until !== undefined && Number.isNaN(new Date(options.until).getTime())) {
    return yield* invalid("its timeout is past the last date there is.");
  }
  const heard: Array<Store.Heard> = [];
  if (options.after !== undefined) {
    for (const name of signals) {
      const [first] = yield* tx.signals.list({
        project: thread.project,
        name,
        after: options.after,
        limit: 1,
      });
      if (first !== undefined) {
        heard.push(heardOf(first));
      }
    }
  }
  const follow: Store.Follow = {
    id: Events.makeId("flw"),
    project: thread.project,
    runs,
    threads,
    signals,
    mode: options.mode ?? "all",
    thread: thread.id,
    ...(options.message === undefined || options.message.trim() === ""
      ? {}
      : { message: options.message.trim() }),
    state: "waiting",
    heard,
    ...(options.until === undefined ? {} : { until: isoOf(options.until) }),
    ...(options.owner === undefined
      ? {}
      : {
          ownerRun: options.owner.run,
          tree: options.owner.tree,
          ceiling: options.owner.ceiling,
        }),
    ...(options.createdBy === undefined ? {} : { createdBy: options.createdBy }),
    createdAt: isoOf(tx.now),
  };
  yield* tx.follows.prune(isoOf(tx.now - KEPT));
  yield* tx.follows.put(follow);
  if (yield* isMet(tx, follow, yield* busyThreads(tx))) {
    return yield* meet(tx, follow);
  }
  if (options.until !== undefined) {
    yield* tx.outbox.add({
      kind: EXPIRE,
      payload: { follow: follow.id },
      runAt: options.until,
      dedupeKey: `${EXPIRE}:${follow.id}`,
    });
  }
  return follow;
});

const heardOf = ({ id, name, payload, at }: Store.Signal): Store.Heard => ({
  id,
  name,
  ...(payload === undefined ? {} : { payload }),
  at,
});

const NotifyPayload = Schema.Struct({ parentRun: Schema.String });
const decodeNotify = Schema.decodeUnknownOption(NotifyPayload);

/**
 * The threads that have something left to do: a run that has not ended, their own or one a run of
 * theirs caused, or word of one that did, which is still to be told to them.
 */
const busyThreads = Effect.fnUntraced(function* (tx: Store.Tx) {
  const busy = new Set<string>();
  const seen = new Set<string>();
  const climb = Effect.fnUntraced(function* (id: string | undefined) {
    let next = id;
    while (next !== undefined && !seen.has(next)) {
      seen.add(next);
      const run: Store.Run | undefined = Option.getOrUndefined(yield* tx.runs.get(next));
      if (run === undefined) {
        return;
      }
      busy.add(run.thread);
      next = Events.causeOf(run.origin);
    }
  });
  for (const run of yield* tx.runs.list({ states: OPEN })) {
    yield* climb(run.id);
  }
  for (const row of yield* tx.outbox.list({ kind: "child.notify" })) {
    if (row.parked === undefined) {
      yield* climb(Option.getOrUndefined(decodeNotify(row.payload))?.parentRun);
    }
  }
  for (const follow of yield* tx.follows.list({ states: ["met"] })) {
    busy.add(follow.thread);
  }
  return busy;
});

/** Whether what a follow waits for has come. */
const isMet = Effect.fnUntraced(function* (
  tx: Store.Tx,
  follow: Store.Follow,
  busy: ReadonlySet<string>,
) {
  const came: Array<boolean> = follow.signals.map((name) =>
    follow.heard.some((signal) => signal.name === name),
  );
  for (const id of follow.runs) {
    const run = Option.getOrUndefined(yield* tx.runs.get(id));
    came.push(run === undefined || Events.isSettled(run.state));
  }
  for (const id of follow.threads) {
    came.push(!busy.has(id));
  }
  return follow.mode === "all" ? came.every(Boolean) : came.some(Boolean);
});

const meet = Effect.fnUntraced(function* (tx: Store.Tx, follow: Store.Follow, timedOut?: true) {
  const met: Store.Follow = {
    ...follow,
    state: "met",
    ...(timedOut === true ? { timedOut: true } : {}),
    endedAt: isoOf(tx.now),
  };
  yield* tx.follows.put(met);
  yield* dropRow(tx, `${EXPIRE}:${follow.id}`);
  yield* tx.outbox.add({
    kind: TELL,
    payload: { follow: follow.id },
    dedupeKey: `${TELL}:${follow.id}`,
  });
  return met;
});

/** Takes away the outbox row of a key, if there is one. */
export const dropRow = Effect.fnUntraced(function* (tx: Store.Tx, key: string) {
  const row = yield* tx.outbox.byKey(key);
  if (Option.isSome(row)) {
    yield* tx.outbox.remove(row.value.id);
  }
});

/**
 * Meets those of `waiting` that are met. One that is met gives its thread something to do, so those
 * that wait for that thread are judged after it, and wait on.
 */
const meetAll = Effect.fnUntraced(function* (
  tx: Store.Tx,
  waiting: ReadonlyArray<Store.Follow>,
  busyNow: ReadonlySet<string>,
) {
  const busy = new Set(busyNow);
  let met = yield* Effect.filter(waiting, (follow) => isMet(tx, follow, busy));
  for (let [first] = met; first !== undefined; [first] = met) {
    const next =
      met.find((follow) => !met.some((other) => follow.threads.includes(other.thread))) ?? first;
    yield* meet(tx, next);
    busy.add(next.thread);
    met = yield* Effect.filter(met, (follow) =>
      follow === next ? Effect.succeed(false) : isMet(tx, follow, busy),
    );
  }
});

/** Meets the follows whose runs and threads are over: after whatever may have been the last of them. */
export const look = Effect.fnUntraced(function* (tx: Store.Tx) {
  const waiting = (yield* tx.follows.list({ states: ["waiting"] })).filter(
    (follow) => follow.runs.length + follow.threads.length > 0,
  );
  if (waiting.length === 0) {
    return;
  }
  const busy = waiting.some((follow) => follow.threads.length > 0)
    ? yield* busyThreads(tx)
    : new Set<string>();
  yield* meetAll(tx, waiting, busy);
});

/** Has the follows of its project that wait for a signal hear it: each the first of its name. */
export const hear = Effect.fnUntraced(function* (tx: Store.Tx, signal: Store.Signal) {
  const waiting = (yield* tx.follows.list({ project: signal.project, states: ["waiting"] })).filter(
    (follow) =>
      follow.signals.includes(signal.name) &&
      !follow.heard.some((each) => each.name === signal.name),
  );
  if (waiting.length === 0) {
    return;
  }
  const heard = waiting.map((follow) => ({
    ...follow,
    heard: [...follow.heard, heardOf(signal)],
  }));
  yield* Effect.forEach(heard, tx.follows.put, { discard: true });
  yield* meetAll(tx, heard, yield* busyThreads(tx));
});

/** Its time is up: it tells what has come so far. */
export const expire = Effect.fnUntraced(function* (tx: Store.Tx, id: string) {
  const follow = Option.getOrUndefined(yield* tx.follows.get(id));
  if (follow?.state === "waiting") {
    yield* meet(tx, follow, true);
  }
});

/** Ends one that tells nobody, unless it had ended. */
export const end = Effect.fnUntraced(function* (
  tx: Store.Tx,
  follow: Store.Follow,
  state: "cancelled" | "dropped",
  reason: string | undefined,
) {
  if (follow.state !== "waiting" && follow.state !== "met") {
    return;
  }
  yield* tx.follows.put({
    ...follow,
    state,
    ...(reason === undefined ? {} : { reason }),
    endedAt: isoOf(tx.now),
  });
  yield* dropRow(tx, `${EXPIRE}:${follow.id}`);
  yield* dropRow(tx, `${TELL}:${follow.id}`);
});

/** Cancels the follows of runs that were cancelled. */
export const onRunsCancelled = Effect.fnUntraced(function* (
  tx: Store.Tx,
  runs: ReadonlySet<string>,
) {
  for (const follow of yield* tx.follows.list({ states: ["waiting", "met"] })) {
    if (follow.ownerRun !== undefined && runs.has(follow.ownerRun)) {
      yield* end(tx, follow, "cancelled", `run ${follow.ownerRun} was cancelled.`);
    }
  }
});

/** Drops the follows that would tell a thread that is archived or deleted now. */
export const onThreadGone = Effect.fnUntraced(function* (tx: Store.Tx, thread: string) {
  for (const follow of yield* tx.follows.list({ thread, states: ["waiting", "met"] })) {
    yield* end(tx, follow, "dropped", `thread ${thread} was archived or deleted.`);
  }
});
