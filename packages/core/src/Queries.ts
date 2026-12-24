// What any process may read: runs and threads as the store's projections fold them, a run's
// events, the feed of every event (with the live deltas of this process's runs), a thread's or a
// run's events for export, and what a run came to.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  NoResult,
  readError,
  RunCancelled,
  RunInterrupted,
  ThreadError,
  UnknownRun,
} from "./Errors.ts";
import type { RunError } from "./Errors.ts";
import * as Events from "./Events.ts";
import * as History from "./History.ts";
import type { Runtime } from "./Runtime.ts";
import * as Store from "./Store.ts";
import * as Timeline from "./Timeline.ts";

/** What an agent answered. */
export interface RunResult<A = unknown> {
  /** The typed result, or the final message for an agent without one. */
  readonly output: A;
  /** The agent's final message. */
  readonly text: string;
  /** The model that answered; empty for a job, which none does. */
  readonly model: string;
  /** What the run used over its turns, as far as its harnesses report it. */
  readonly usage?: Events.UsageTotals | undefined;
  /** For a run in a worktree: its commits, its branch, and whether it left changes uncommitted. */
  readonly worktree?: Events.WorktreeReport | undefined;
}

/** Which runs `runs.list` lists, newest first. */
export interface RunsListOptions {
  readonly project?: string;
  readonly agent?: string;
  readonly thread?: string;
  /** The runs a run started: its children. */
  readonly parentRun?: string;
  /** The runs of a tree, by its root run (the root among them). */
  readonly rootRun?: string;
  /** The runs dispatched with this key. */
  readonly idempotencyKey?: string;
  readonly states?: ReadonlyArray<Events.RunState>;
  /** Dispatched at or after this ISO time. */
  readonly since?: string;
  readonly limit?: number;
}

/** Which threads `threads.list` lists, most recently changed first. */
export interface ThreadsListOptions {
  readonly project?: string;
  readonly agent?: string;
  /** Archived threads too. */
  readonly archived?: boolean;
  readonly limit?: number;
}

/** A message of a thread and what came of it. */
export interface TranscriptEntry {
  readonly run: string;
  readonly message: string;
  readonly state: Events.RunState;
  readonly text?: string;
  readonly output?: unknown;
  readonly model?: string;
  readonly at: string;
}

/** A thread with its runs, oldest first, and its transcript. */
export interface ThreadDetail {
  readonly thread: Store.Thread;
  readonly runs: ReadonlyArray<Store.Run>;
  readonly transcript: ReadonlyArray<TranscriptEntry>;
}

/** Which events `events` gives: after a `gseq`, of a project, thread or run, of some types. */
export interface EventsFilter extends Omit<Store.EventFilter, "after"> {
  /**
   * After this `gseq`: the last one you have, to go on without repeats. `"now"` is the store's
   * head as the feed starts: only what comes from then on. Default: from the first.
   */
  readonly after?: number | "now" | undefined;
  /** The worker's live deltas too, when this process is the worker. Default true. */
  readonly live?: boolean;
}

const LIVE_TYPES = new Set([
  "message.started",
  "message.delta",
  "reasoning.started",
  "reasoning.delta",
  "tool.updated",
  "tool.output.delta",
  "step.progress",
  "usage",
]);

const matchesLive = (event: Events.Live, filter: EventsFilter) =>
  (filter.project === undefined || event.project === filter.project) &&
  (filter.thread === undefined || event.thread === filter.thread) &&
  (filter.run === undefined || event.run === filter.run) &&
  (filter.types === undefined || filter.types.includes(event.event.type));

/** The live events of this process, as a feed sees them. */
const liveFeed = (rt: Runtime, filter: EventsFilter): Stream.Stream<Events.FeedEvent> =>
  filter.live === false ||
  (filter.types !== undefined && !filter.types.some((type) => LIVE_TYPES.has(type)))
    ? Stream.empty
    : Stream.fromPubSub(rt.live).pipe(Stream.filter((event) => matchesLive(event, filter)));

/**
 * A stored event, or a live one held until the feed has given the stored event it came after:
 * the two come by different ways, and a delta must not pass the message before it.
 */
const inOrder = (
  held: { high: number; waiting: ReadonlyArray<Events.Live> },
  event: Events.FeedEvent,
): readonly [typeof held, ReadonlyArray<Events.FeedEvent>] => {
  if (Events.isLive(event)) {
    return event.after <= held.high
      ? [held, [event]]
      : [{ ...held, waiting: [...held.waiting, event] }, []];
  }
  const high = Math.max(held.high, event.gseq);
  const due = held.waiting.filter((live) => live.after <= high);
  const waiting = held.waiting.filter((live) => live.after > high);
  return [{ high, waiting }, [event, ...due]];
};

const eventsAfter = (
  rt: Runtime,
  filter: EventsFilter & { readonly after: number | undefined },
): Stream.Stream<Events.FeedEvent, Store.StoreError> => {
  const { live: _live, after, ...rest } = filter;
  const stored: Store.EventFilter = { ...rest, ...(after === undefined ? {} : { after }) };
  // Merged by hand, into a buffer: with `Stream.merge` (whose sides hand over through a queue of
  // no capacity) a reader that pulls one at a time, as the plain API's iterator does, missed live
  // events, left in the side's subscription.
  const merged = Stream.callback<Events.FeedEvent, Store.StoreError>(
    (queue) => {
      const into = <E>(stream: Stream.Stream<Events.FeedEvent, E>) =>
        Stream.runForEach(stream, (event) => Queue.offer(queue, event));
      return Effect.all([into(rt.store.events(stored)), into(liveFeed(rt, filter))], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.catchCause((cause) => Queue.failCause(queue, cause)),
        Effect.forkScoped,
      );
    },
    { bufferSize: 1024 },
  );
  // With only some types, the stored event a delta follows may not be in the feed: no order then.
  return filter.types === undefined
    ? Stream.mapAccum(merged, () => ({ high: filter.after ?? 0, waiting: [] }), inOrder)
    : merged;
};

/**
 * Every event that matches, in order: those stored, then each new one as any process commits
 * it, with the live deltas of the runs this process works merged in, each after the stored
 * event it followed. It does not end.
 */
export const events = (
  rt: Runtime,
  given: EventsFilter = {},
): Stream.Stream<Events.FeedEvent, Store.StoreError> =>
  given.after === "now"
    ? Stream.unwrap(Effect.map(rt.store.head, (head) => eventsAfter(rt, { ...given, after: head })))
    : eventsAfter(rt, { ...given, after: given.after });

const isSettle = (event: Events.FeedEvent) =>
  !Events.isLive(event) && Events.SETTLE_TYPES.includes(event.event.type);

/**
 * A run's events as they come: those stored after `after` (a `gseq`), the live deltas while this
 * process runs it, and each new one, until the one that settles it. Fails for no such run.
 */
export const follow = (
  rt: Runtime,
  id: string,
  options: { readonly after?: number; readonly live?: boolean } = {},
): Stream.Stream<Events.FeedEvent, Store.StoreError | UnknownRun> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const run = yield* rt.store.runs.get(id);
      if (Option.isNone(run)) {
        return yield* new UnknownRun({ run: id });
      }
      const after = options.after ?? 0;
      if (Events.isSettled(run.value.state)) {
        const stored = yield* rt.store.stream(Events.runStream(id));
        return Stream.fromIterable(stored.filter((event) => event.gseq > after));
      }
      return events(rt, { run: id, after, live: options.live ?? true }).pipe(
        Stream.takeUntil(isSettle),
      );
    }),
  );

/** How many a `limit` asks for, as a store takes it: whole, and none below 1. */
const countOf = (limit: number) =>
  Number.isNaN(limit) ? 0 : Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(limit)));

/** Runs, newest first. */
export const listRuns = (rt: Runtime, options: RunsListOptions = {}) =>
  rt.store.runs.list({
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
    ...(options.parentRun === undefined ? {} : { parentRun: options.parentRun }),
    ...(options.rootRun === undefined ? {} : { rootRun: options.rootRun }),
    ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
    ...(options.states === undefined ? {} : { states: options.states }),
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.limit === undefined ? {} : { limit: countOf(options.limit) }),
    order: "desc",
  });

/** Threads not deleted, most recently changed first. */
export const listThreads = (rt: Runtime, options: ThreadsListOptions = {}) =>
  rt.store.threads.list({
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.archived === true ? {} : { archived: false }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });

/** A thread's messages and answers, from its runs. */
export const transcriptOf = (runs: ReadonlyArray<Store.Run>): Array<TranscriptEntry> =>
  runs.map((run) => ({
    run: run.id,
    message: History.textOf(run.input),
    state: run.state,
    ...(run.text === undefined ? {} : { text: run.text }),
    ...(run.output === undefined ? {} : { output: run.output }),
    ...(run.model === undefined ? {} : { model: run.model }),
    at: run.createdAt,
  }));

/** A thread with its runs and transcript; none for no such thread, or a deleted one. */
export const readThread = Effect.fnUntraced(function* (rt: Runtime, id: string) {
  const thread = yield* rt.store.threads.get(id);
  if (Option.isNone(thread) || thread.value.deletedAt !== undefined) {
    return Option.none<ThreadDetail>();
  }
  const runs = yield* rt.store.runs.list({ thread: id });
  return Option.some<ThreadDetail>({
    thread: thread.value,
    runs,
    transcript: transcriptOf(runs.filter((run) => !Store.isRolledBack(thread.value, run.id))),
  });
});

/** How many ended runs are kept folded for the next timeline that has them. */
const MAX_FOLDED = 400;

/** Which page of a thread's timeline `threads.timeline` gives. */
export interface TimelineOptions {
  /** How many runs it has at most: the newest. Default: all. */
  readonly limit?: number;
  /** Only runs before this one: another page's `nextCursor`. */
  readonly beforeRun?: string;
  /** Whether subagents have their own work as `items`. Default `true`. */
  readonly includeSubagentItems?: boolean;
}

/**
 * A thread as a chat shows it: its runs with their messages, tools, plans and requests, from the
 * stored events and, in the worker's process, what its runs' turns have said so far of what the
 * store has not yet (a message in progress). Feed `events({ thread, after })` to
 * `Timeline.applyEvent` to keep it current.
 */
export const timeline = Effect.fn("Nest.timeline")(function* (
  rt: Runtime,
  id: string,
  options: TimelineOptions = {},
) {
  const folded = new Map<string, Timeline.FoldedRun>();
  // One snapshot, read in one transaction: the rows, the thread's events and its runs', all as
  // of the same head. A feed from the timeline's `after` then misses no event committed meanwhile.
  const read = yield* rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const head = yield* tx.head;
      const thread = Option.getOrUndefined(yield* tx.threads.get(id));
      if (thread === undefined || thread.deletedAt !== undefined) {
        return yield* new ThreadError({
          thread: id,
          reason: thread === undefined ? "not_found" : "deleted",
        });
      }
      const runs = yield* tx.runs.list({ thread: id });
      const own = yield* tx.stream(Events.threadStream(id));
      const { page } = Timeline.pageOf({ ...options, thread, runs }, (run) =>
        Store.isRolledBack(thread, run),
      );
      const owned = Timeline.ownersOf(runs, own);
      const events: Array<Events.Stored> = [...own];
      for (const run of page) {
        if (!Events.isSettled(run.state)) {
          events.push(...(yield* tx.stream(Events.runStream(run.id))));
          continue;
        }
        // Nothing of an ended run changes but what the thread says of it: it is folded once.
        const extra = owned.get(run.id) ?? [];
        const key = [
          options.includeSubagentItems !== false,
          ...extra.map((event) => (Events.isLive(event) ? 0 : event.gseq)),
        ].join();
        const known = rt.folded.get(run.id);
        const fold =
          known?.key === key
            ? known.fold
            : Timeline.foldRun(
                run,
                [...(yield* tx.stream(Events.runStream(run.id))), ...extra],
                options,
              );
        // The ones read last are the ones kept.
        rt.folded.delete(run.id);
        rt.folded.set(run.id, { key, fold });
        folded.set(run.id, fold);
      }
      for (const oldest of rt.folded.keys()) {
        if (rt.folded.size <= MAX_FOLDED) {
          break;
        }
        rt.folded.delete(oldest);
      }
      return { thread, runs, page, head, events };
    }),
  );
  const { thread, runs } = read;
  // What this process's runs have said of what the store has not completed (the message so far),
  // as of the same head: a feed from the timeline's `after` goes on from there, and the fold
  // takes a delta it has by its offset once.
  const unfinished = read.page.flatMap((run) =>
    (rt.unfinished.get(run.id) ?? []).filter((live) => live.after <= read.head),
  );
  const built = Timeline.buildTimeline(
    { ...options, thread, runs, events: [...read.events, ...unfinished] },
    (run) => folded.get(run.id),
  );
  // An older page's runs do not say how the context is now.
  const contextUsed = built.hasNewer ? thread.contextUsed : built.contextUsed;
  const contextSize = built.contextSize ?? thread.contextSize;
  const { contextUsed: _used, ...rest } = built;
  return {
    ...rest,
    ...(contextUsed === undefined ? {} : { contextUsed }),
    ...(contextSize === undefined ? {} : { contextSize }),
  } satisfies Timeline.ThreadTimeline;
});

/**
 * A thread's events (its own and its runs') or a run's, in order, as far as the store has them
 * now: what `nest export` writes, one JSON line each.
 */
export const exportEvents = Effect.fnUntraced(function* (
  rt: Runtime,
  target: { readonly thread: string } | { readonly run: string },
) {
  if ("run" in target) {
    const run = yield* rt.store.runs.get(target.run);
    if (Option.isNone(run)) {
      return yield* new UnknownRun({ run: target.run });
    }
    return yield* rt.store.stream(Events.runStream(target.run));
  }
  const collected: Array<Events.Stored> = [
    ...(yield* rt.store.stream(Events.threadStream(target.thread))),
  ];
  for (const run of yield* rt.store.runs.list({ thread: target.thread })) {
    collected.push(...(yield* rt.store.stream(Events.runStream(run.id))));
  }
  return collected.toSorted((a, b) => a.gseq - b.gseq);
});

/** What a settled run came to, as its handle's `await` gives it. */
export const exitOf = (
  rt: Runtime,
  run: Store.Run,
): Effect.Effect<Exit.Exit<RunResult, RunError>> => {
  switch (run.state) {
    case "succeeded": {
      const schema = rt.agents.get(run.agent)?.result;
      const text = run.text ?? "";
      const model = run.model ?? "";
      const usage = {
        ...(run.usage === undefined ? {} : { usage: run.usage }),
        ...(run.worktree === undefined ? {} : { worktree: run.worktree }),
      };
      if (schema === undefined) {
        return Effect.succeed(Exit.succeed({ output: text, text, model, ...usage }));
      }
      return schema.decode(run.output).pipe(
        Effect.map(({ value }) => Exit.succeed({ output: value, text, model, ...usage })),
        Effect.catch((error) =>
          Effect.succeed(
            Exit.fail(
              new NoResult({ agent: run.agent, reason: "invalid_stored", cause: new Error(error) }),
            ),
          ),
        ),
      );
    }
    case "failed":
      return Effect.succeed(Exit.fail(readError(run.error)));
    case "cancelled":
      return Effect.succeed(
        Exit.fail(
          new RunCancelled({
            run: run.id,
            ...(run.cancelledBy === undefined ? {} : { by: run.cancelledBy }),
            ...(run.cancelReason === undefined ? {} : { reason: run.cancelReason }),
            ...(run.supersededBy === undefined ? {} : { supersededBy: run.supersededBy }),
          }),
        ),
      );
    default:
      return Effect.succeed(Exit.fail(new RunInterrupted({ run: run.id })));
  }
};

/** The run once it has settled, from any process: waits on the store's feed. */
export const settledRun = Effect.fnUntraced(function* (rt: Runtime, id: string) {
  const now = yield* rt.store.runs.get(id);
  if (Option.isNone(now)) {
    return yield* new UnknownRun({ run: id });
  }
  if (!Events.isSettled(now.value.state)) {
    yield* Stream.runHead(rt.store.events({ run: id, types: Events.SETTLE_TYPES }));
  }
  const after = yield* rt.store.runs.get(id);
  return Option.getOrElse(after, () => now.value);
});
