// How events change the thread, run, request and steer projections: one fold, run by the store
// as it appends, and again by a rebuild. It reads only the event and what was folded before it,
// never a clock, so a rebuild from the same events gives the same rows. A rule an event breaks is
// a problem `Store` turns into an error, and its transaction rolls back.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import * as Models from "./Models.ts";
import type { Run, Thread, ThreadStatus } from "./Records.ts";
import type { Failure, Rows } from "./Rows.ts";

/** What the fold reads and writes: the projections as the transaction sees them. */
export type View = Pick<
  Rows,
  | "activeRun"
  | "putRequest"
  | "putRun"
  | "putSteer"
  | "putThread"
  | "request"
  | "requests"
  | "run"
  | "steer"
  | "steerByKey"
  | "thread"
  | "threadByKey"
>;

export type Problem =
  | { readonly reason: "invalid"; readonly detail: string }
  | {
      readonly reason: "key_taken";
      readonly project: string;
      readonly key: string;
      readonly thread: string;
    };

const invalid = (detail: string): Problem => ({ reason: "invalid", detail });

/** Whose an event is, for its envelope. */
export interface Owner {
  readonly project: string;
  readonly thread: string;
  readonly run?: string;
}

const RUN_TYPES =
  /^(?:(?:run|job|step|attempt|request|session|problem|turn|message|reasoning|tool|subagent|context|permission|question|plan|commands|compaction|result)\.|usage$)/;

/** Those that may be on either stream: a session is compacted between its runs too. */
const EITHER_TYPES: ReadonlySet<string> = new Set(["compaction.completed", "compaction.failed"]);

/** How many of a thread's checkpoints its row has: the newest. Its events have them all. */
const MAX_CHECKPOINTS = 200;

/**
 * The thread and run an event belongs to, from its stream: a thread's first event and a run's
 * name them, and every later one is its stream's.
 */
export const ownerOf = Effect.fnUntraced(function* (
  view: View,
  stream: Events.StreamRef,
  fields: Events.Fields,
  event: Events.Event | undefined,
  seq: number,
): Effect.fn.Return<Owner | Problem, Failure> {
  if (stream.kind === "thread") {
    if (RUN_TYPES.test(fields.type) && !EITHER_TYPES.has(fields.type)) {
      return invalid(`a ${fields.type} event belongs on a run's stream, not thread ${stream.id}'s`);
    }
    if (event?.type === "thread.created") {
      if (event.thread !== stream.id) {
        return invalid(`thread.created names ${event.thread} on the stream of ${stream.id}`);
      }
      if (seq !== 0) {
        return invalid(`thread ${stream.id} already exists`);
      }
      return { project: event.project, thread: stream.id };
    }
    const thread = yield* view.thread(stream.id);
    return thread === undefined
      ? invalid(`there is no thread ${stream.id}: its first event is thread.created`)
      : { project: thread.project, thread: thread.id };
  }
  if (Events.THREAD_EVENTS.has(fields.type)) {
    return invalid(`a ${fields.type} event belongs on a thread's stream, not run ${stream.id}'s`);
  }
  if (event?.type === "run.started") {
    if (event.run !== stream.id) {
      return invalid(`run.started names ${event.run} on the stream of ${stream.id}`);
    }
    if (seq !== 0) {
      return invalid(`run ${stream.id} already exists`);
    }
    return { project: event.project, thread: event.thread, run: stream.id };
  }
  const run = yield* view.run(stream.id);
  if (run === undefined) {
    return invalid(`there is no run ${stream.id}: its first event is run.started`);
  }
  // Nothing follows a run's end, of any type: a worker that lost the run writes nothing more.
  if (Events.isSettled(run.state)) {
    return invalid(`run ${run.id} has ended (${run.state}): ${fields.type} cannot follow`);
  }
  return { project: run.project, thread: run.thread, run: run.id };
});

export const isProblem = (value: Owner | Problem): value is Problem => "reason" in value;

/** A thread's status: from the run holding its slot, or from its last run. */
const statusOf = Effect.fnUntraced(function* (
  view: View,
  thread: Thread,
): Effect.fn.Return<ThreadStatus, Failure> {
  const active = yield* view.activeRun(thread.id);
  if (active !== undefined) {
    switch (active.state) {
      case "queued":
        return "queued";
      case "waiting_children":
        return "waiting_children";
      case "paused":
        return "paused";
      default: {
        const open = yield* view.requests({ run: active.id, status: "open" });
        if (open.some(({ kind }) => kind === "question")) {
          return "waiting_question";
        }
        return open.length > 0
          ? "waiting_approval"
          : active.state === "waiting"
            ? "waiting"
            : "running";
      }
    }
  }
  const last = thread.lastRun === undefined ? undefined : yield* view.run(thread.lastRun);
  return last?.state === "failed" || last?.state === "interrupted" ? last.state : "idle";
});

const restatus = Effect.fnUntraced(function* (
  view: View,
  id: string,
  at?: string,
): Effect.fn.Return<void, Failure> {
  const thread = yield* view.thread(id);
  if (thread === undefined) {
    return;
  }
  const status = yield* statusOf(view, thread);
  if (status !== thread.status || at !== undefined) {
    yield* view.putThread({ ...thread, status, ...(at === undefined ? {} : { updatedAt: at }) });
  }
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Folds a steer's event into it: `pending`, perhaps `delivering`, then settled, once. */
const applySteer = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
  event:
    | typeof Events.SteerRequested.Type
    | typeof Events.SteerDelivering.Type
    | typeof Events.SteerSettled.Type,
): Effect.fn.Return<Problem | undefined, Failure> {
  const at = stored.at;
  const steer = yield* view.steer(event.steer);
  if (event.type === "steer.requested") {
    const run = yield* view.run(event.run);
    if (run === undefined || run.thread !== stored.thread) {
      return invalid(`thread ${stored.thread} has no run ${event.run} to steer`);
    }
    if (steer !== undefined) {
      return invalid(`steer ${event.steer} already exists`);
    }
    if (
      event.idempotencyKey !== undefined &&
      (yield* view.steerByKey(event.run, event.idempotencyKey)) !== undefined
    ) {
      return invalid(`run ${event.run} has a steer with the key "${event.idempotencyKey}" already`);
    }
    yield* view.putSteer({
      id: event.steer,
      gseq: stored.gseq,
      run: run.id,
      thread: run.thread,
      project: run.project,
      status: "pending",
      input: event.input,
      ...(event.idempotencyKey === undefined ? {} : { idempotencyKey: event.idempotencyKey }),
      ...(event.by === undefined ? {} : { by: event.by }),
      ...(event.queue === undefined ? {} : { queue: event.queue }),
      createdAt: at,
    });
    return undefined;
  }
  if (steer === undefined || steer.thread !== stored.thread) {
    return invalid(`thread ${stored.thread} has no steer ${event.steer}`);
  }
  if (event.type === "steer.delivering") {
    if (steer.status !== "pending") {
      return invalid(`steer ${steer.id} is ${steer.status}: it is not handed over again`);
    }
    yield* view.putSteer({
      ...steer,
      status: "delivering",
      worker: event.worker,
      turn: event.turn,
    });
    return undefined;
  }
  if (steer.status !== "pending" && steer.status !== "delivering") {
    return invalid(`steer ${steer.id} is already ${steer.status}`);
  }
  if ((event.outcome === "queued") !== (event.queuedRun !== undefined)) {
    return invalid(`steer ${steer.id}: a queued steer, and no other, names its run`);
  }
  yield* view.putSteer({
    ...steer,
    status: event.outcome,
    ...(event.queuedRun === undefined ? {} : { queuedRun: event.queuedRun }),
    ...(event.reason === undefined ? {} : { reason: event.reason }),
    ...(event.detail === undefined ? {} : { detail: event.detail }),
    settledAt: at,
  });
  return undefined;
});

/** Takes runs back: the conversation goes on from `event.run`, as if they had not been. */
const rollBack = Effect.fnUntraced(function* (
  view: View,
  thread: Thread,
  next: Mutable<Thread>,
  event: typeof Events.ThreadRolledBack.Type,
): Effect.fn.Return<Problem | undefined, Failure> {
  const target = event.run === undefined ? undefined : yield* view.run(event.run);
  if (event.run !== undefined && target?.thread !== thread.id) {
    return invalid(`thread ${thread.id} has no run ${event.run} to go back to`);
  }
  for (const id of event.runs) {
    const run = yield* view.run(id);
    if (run?.thread !== thread.id) {
      return invalid(`thread ${thread.id} has no run ${id} to take back`);
    }
    if (!Events.isSettled(run.state)) {
      return invalid(`run ${id} has not ended: it cannot be taken back`);
    }
  }
  next.rolledBackRuns = [...new Set([...(thread.rolledBackRuns ?? []), ...event.runs])];
  if (event.run === undefined) {
    delete next.lastRun;
  } else {
    next.lastRun = event.run;
  }
  delete next.contextUsed;
  delete next.contextSize;
  // A run from before Nest kept the window it left has only what its own usage says.
  foldContext(next, target?.usage);
  foldContext(next, target);
  next.status = yield* statusOf(view, next);
  return undefined;
});

type Context = Pick<Events.UsageTotals, "contextUsed" | "contextSize">;

/** A thread's or a run's context window, with what was told of it since. */
const foldContext = (next: Mutable<Context>, told: Context | undefined): void => {
  if (told?.contextUsed !== undefined) {
    next.contextUsed = told.contextUsed;
  }
  if (told?.contextSize !== undefined) {
    next.contextSize = told.contextSize;
  }
};

/** The thread's context window, as one of its runs tells it. */
const tellContext = Effect.fnUntraced(function* (
  view: View,
  id: string,
  told: Context,
): Effect.fn.Return<void, Failure> {
  const thread = yield* view.thread(id);
  if (thread !== undefined && (told.contextUsed ?? told.contextSize) !== undefined) {
    const next: Mutable<Thread> = { ...thread };
    foldContext(next, told);
    yield* view.putThread(next);
  }
});

const applyThread = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
  event: Events.Event,
): Effect.fn.Return<Problem | undefined, Failure> {
  const at = stored.at;
  if (event.type === "thread.created") {
    if (event.key !== undefined) {
      const holder = yield* view.threadByKey(event.project, event.key);
      if (holder !== undefined) {
        return {
          reason: "key_taken",
          project: event.project,
          key: event.key,
          thread: holder.id,
        };
      }
    }
    yield* view.putThread({
      id: event.thread,
      project: event.project,
      ...(event.key === undefined ? {} : { key: event.key }),
      title: event.title,
      ...(event.data === undefined ? {} : { data: event.data }),
      origin: event.origin,
      archived: false,
      status: "idle",
      runs: 0,
      createdAt: at,
      updatedAt: at,
    });
    return undefined;
  }
  const thread = yield* view.thread(stored.thread);
  if (thread === undefined) {
    return invalid(`there is no thread ${stored.thread}`);
  }
  if (thread.deletedAt !== undefined) {
    return invalid(`thread ${thread.id} was deleted`);
  }
  const next: Mutable<Thread> = { ...thread, updatedAt: at };
  switch (event.type) {
    case "thread.titled":
      next.title = event.title;
      break;
    case "workspace.attached":
      next.workspace = { id: event.id, kind: event.kind, path: event.path };
      break;
    case "thread.archived":
      next.archived = true;
      break;
    case "thread.unarchived":
      next.archived = false;
      break;
    case "thread.deleted":
      next.deletedAt = at;
      break;
    case "thread.forked":
      if (thread.runs > 0 || thread.forkedFrom !== undefined) {
        return invalid(`thread ${thread.id} has begun already: it cannot be made a fork`);
      }
      next.forkedFrom = {
        thread: event.from,
        ...(event.run === undefined ? {} : { run: event.run }),
        ...(event.session === undefined ? {} : { session: event.session }),
      };
      break;
    case "checkpoint.captured":
      next.checkpoints = [
        // One captured again under its id replaces the one before.
        ...(thread.checkpoints ?? []).filter(({ checkpoint }) => checkpoint !== event.checkpoint),
        {
          checkpoint: event.checkpoint,
          ...(event.run === undefined ? {} : { run: event.run }),
          ...(event.turn === undefined ? {} : { turn: event.turn }),
          ...(event.when === undefined ? {} : { when: event.when }),
          ...(event.commit === undefined ? {} : { commit: event.commit }),
          ...(event.workspace === undefined ? {} : { workspace: event.workspace }),
          ...(event.path === undefined ? {} : { path: event.path }),
          ...(event.repository === undefined ? {} : { repository: event.repository }),
          at,
        },
      ].slice(-MAX_CHECKPOINTS);
      break;
    case "compaction.completed": {
      // Between runs, so the last one is left with the smaller window too.
      foldContext(next, { contextUsed: event.afterTokens });
      const last = thread.lastRun === undefined ? undefined : yield* view.run(thread.lastRun);
      if (last !== undefined && event.afterTokens !== undefined) {
        yield* view.putRun({ ...last, contextUsed: event.afterTokens });
      }
      break;
    }
    case "thread.rolled_back": {
      const problem = yield* rollBack(view, thread, next, event);
      if (problem !== undefined) {
        return problem;
      }
      break;
    }
    case "steer.requested":
    case "steer.delivering":
    case "steer.settled": {
      const problem = yield* applySteer(view, stored, event);
      if (problem !== undefined) {
        return problem;
      }
      break;
    }
    default:
      return undefined;
  }
  yield* view.putThread(next);
  return undefined;
});

const started = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
  event: typeof Events.RunStarted.Type,
): Effect.fn.Return<Problem | undefined, Failure> {
  const thread = yield* view.thread(event.thread);
  if (thread === undefined) {
    return invalid(`run ${event.run} names thread ${event.thread}, which does not exist`);
  }
  if (thread.deletedAt !== undefined) {
    return invalid(`thread ${thread.id} was deleted`);
  }
  if (thread.project !== event.project) {
    return invalid(
      `run ${event.run} is in ${event.project}, but thread ${thread.id} is in ${thread.project}`,
    );
  }
  if ((yield* view.run(event.run)) !== undefined) {
    return invalid(`run ${event.run} already exists`);
  }
  const origin = event.origin;
  const tree =
    origin.kind === "agent"
      ? { parentRun: origin.parentRun, rootRun: origin.rootRun, depth: origin.depth }
      : origin.kind !== "caller" && origin.rootRun !== undefined
        ? { rootRun: origin.rootRun, depth: origin.depth ?? 0 }
        : { rootRun: event.run, depth: 0 };
  yield* view.putRun({
    id: event.run,
    gseq: stored.gseq,
    thread: event.thread,
    project: event.project,
    ...(event.preset === undefined ? {} : { preset: event.preset }),
    ...(event.job === undefined ? {} : { job: event.job }),
    ...(event.asChild === true ? { asChild: true } : {}),
    state: "queued",
    ...(event.previousRun === undefined ? {} : { previousRun: event.previousRun }),
    origin,
    ...tree,
    ...(event.trace === undefined ? {} : { trace: event.trace }),
    input: event.input,
    models: event.models,
    permissions: event.permissions,
    ...(event.idempotencyKey === undefined ? {} : { idempotencyKey: event.idempotencyKey }),
    ...(event.supersede === undefined ? {} : { supersede: event.supersede }),
    ...(event.cwd === undefined ? {} : { cwd: event.cwd }),
    ...(event.restrictCwd === true ? { restrictCwd: true } : {}),
    ...(event.workspace === undefined ? {} : { workspace: event.workspace }),
    ...(event.ref === undefined ? {} : { ref: event.ref }),
    ...(event.turnTimeout === undefined ? {} : { turnTimeout: event.turnTimeout }),
    ...(event.budget === undefined ? {} : { budget: event.budget }),
    ...(event.idleTimeout === undefined ? {} : { idleTimeout: event.idleTimeout }),
    ...(event.maxPause === undefined ? {} : { maxPause: event.maxPause }),
    ...(event.timeout === undefined ? {} : { timeout: event.timeout }),
    ...(event.wrapUp === undefined ? {} : { wrapUp: event.wrapUp }),
    ...(event.concurrency === undefined ? {} : { concurrency: event.concurrency }),
    ...(event.toolkits === undefined ? {} : { toolkits: event.toolkits }),
    ...(event.limits === undefined ? {} : { limits: event.limits }),
    ...(event.notify === true ? { notify: true } : {}),
    ...(event.instructions === undefined ? {} : { instructions: event.instructions }),
    ...(event.instructionsMode === undefined ? {} : { instructionsMode: event.instructionsMode }),
    ...(event.context === undefined ? {} : { context: event.context }),
    ...(event.runData === undefined ? {} : { runData: event.runData }),
    ...(event.mode === undefined ? {} : { mode: event.mode }),
    ...(event.mcpServers === undefined ? {} : { mcpServers: event.mcpServers }),
    ...(event.checkpoints === undefined ? {} : { checkpoints: event.checkpoints }),
    ...(event.access === undefined ? {} : { access: event.access }),
    ...(event.result === undefined ? {} : { result: event.result }),
    ...(event.resultRetries === undefined ? {} : { resultRetries: event.resultRetries }),
    ...(event.onInterrupted === undefined ? {} : { onInterrupted: event.onInterrupted }),
    ...(event.skills === undefined ? {} : { skills: event.skills }),
    ...(event.reportProblems === undefined ? {} : { reportProblems: event.reportProblems }),
    ...(event.freshContext === true ? { freshContext: true } : {}),
    ...(event.ceiling === undefined ? {} : { ceiling: event.ceiling }),
    ...(event.tools === undefined ? {} : { tools: event.tools }),
    ...(event.code === undefined ? {} : { code: event.code }),
    attempts: 0,
    problems: [],
    openRequests: 0,
    createdAt: stored.at,
    updatedAt: stored.at,
  });
  yield* view.putThread({
    ...thread,
    runs: thread.runs + 1,
    lastRun: event.run,
    updatedAt: stored.at,
  });
  yield* restatus(view, thread.id);
  return undefined;
});

/** Ends a run's open requests with it: none outlives its run. */
const cancelOpen = Effect.fnUntraced(function* (
  view: View,
  run: string,
  at: string,
): Effect.fn.Return<void, Failure> {
  for (const request of yield* view.requests({ run, status: "open" })) {
    yield* view.putRequest({
      ...request,
      status: "cancelled",
      reason: "run_ended",
      resolvedAt: at,
    });
  }
});

const applyRun = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
  event: Events.Event,
): Effect.fn.Return<Problem | undefined, Failure> {
  if (event.type === "run.started") {
    return yield* started(view, stored, event);
  }
  const run = yield* view.run(stored.run ?? "");
  if (run === undefined) {
    return invalid(`there is no run ${stored.run ?? ""}`);
  }
  const at = stored.at;
  const next: Mutable<Run> = { ...run, updatedAt: at };
  const ended = Events.isSettled(run.state);
  const lifecycle = (allowed?: ReadonlyArray<Events.RunState>): Problem | undefined =>
    ended
      ? invalid(`run ${run.id} has ended (${run.state}): ${event.type} cannot follow`)
      : allowed !== undefined && !allowed.includes(run.state)
        ? invalid(`run ${run.id} is ${run.state}: ${event.type} cannot follow`)
        : undefined;
  switch (event.type) {
    case "attempt.started": {
      const problem = lifecycle(["queued", "running"]);
      if (problem !== undefined) {
        return problem;
      }
      next.state = "running";
      next.attempts = run.attempts + 1;
      next.startedAt = run.startedAt ?? at;
      next.model = event.model;
      next.session = event.session;
      delete next.settings;
      break;
    }
    case "job.started": {
      const problem = lifecycle(["queued", "running"]);
      if (problem !== undefined) {
        return problem;
      }
      next.state = "running";
      next.startedAt = run.startedAt ?? at;
      break;
    }
    case "session.updated": {
      const settings = Events.settingsAfter(run.settings, event);
      if (settings !== undefined) {
        next.settings = settings;
      }
      break;
    }
    case "run.waiting": {
      const problem = lifecycle(["running"]);
      if (problem !== undefined) {
        return problem;
      }
      next.state = Events.waitingState(event);
      next.waiting = {
        wait: event.wait,
        mode: event.mode,
        targets: event.targets,
        ...(event.requests === undefined ? {} : { requests: event.requests }),
        ...(event.signals === undefined ? {} : { signals: event.signals }),
        ...(event.until === undefined ? {} : { until: event.until }),
      };
      break;
    }
    case "run.paused": {
      const problem = lifecycle(["queued", "running"]);
      if (problem !== undefined) {
        return problem;
      }
      next.state = "paused";
      if (event.until === undefined) {
        delete next.pausedUntil;
      } else {
        next.pausedUntil = event.until;
      }
      break;
    }
    case "run.resumed": {
      const problem = lifecycle();
      if (problem !== undefined) {
        return problem;
      }
      next.state = "running";
      delete next.pausedUntil;
      delete next.waiting;
      if (event.input !== undefined) {
        next.resumeInput = event.input;
      }
      break;
    }
    case "run.succeeded":
    case "run.failed":
    case "run.cancelled":
    case "run.interrupted": {
      const problem = lifecycle();
      if (problem !== undefined) {
        return problem;
      }
      next.state = Events.SETTLED_BY[event.type];
      next.endedAt = at;
      next.openRequests = 0;
      if (event.type !== "run.interrupted" && event.worktree !== undefined) {
        next.worktree = event.worktree;
      }
      delete next.pausedUntil;
      delete next.waiting;
      if (event.type === "run.succeeded") {
        next.text = event.text;
        if (event.model !== undefined) {
          next.model = event.model;
        }
        if (event.output !== undefined) {
          next.output = event.output;
        }
        if (event.usage !== undefined) {
          next.usage = event.usage;
          yield* tellContext(view, run.thread, event.usage);
        }
      } else if (event.type === "run.failed") {
        next.error = event.error;
      } else if (event.type === "run.cancelled") {
        if (event.by !== undefined) {
          next.cancelledBy = event.by;
        }
        if (event.reason !== undefined) {
          next.cancelReason = event.reason;
        }
        if (event.supersededBy !== undefined) {
          next.supersededBy = event.supersededBy;
        }
      }
      foldContext(next, yield* view.thread(run.thread));
      yield* cancelOpen(view, run.id, at);
      break;
    }
    case "compaction.completed":
      yield* tellContext(view, run.thread, { contextUsed: event.afterTokens });
      break;
    case "problem.reported":
      next.problems = [
        ...run.problems,
        {
          problem: event.problem,
          ...(event.details === undefined ? {} : { details: event.details }),
          at,
        },
      ];
      break;
    case "request.opened": {
      if (ended) {
        return invalid(`run ${run.id} has ended: it opens no request`);
      }
      if ((yield* view.request(event.request)) !== undefined) {
        return invalid(`request ${event.request} already exists`);
      }
      yield* view.putRequest({
        id: event.request,
        run: run.id,
        thread: run.thread,
        project: run.project,
        kind: event.kind,
        status: "open",
        payload: event.payload,
        createdAt: at,
      });
      next.openRequests = run.openRequests + 1;
      break;
    }
    case "request.resolved":
    case "request.cancelled": {
      const request = yield* view.request(event.request);
      if (request === undefined || request.run !== run.id) {
        return invalid(`run ${run.id} has no request ${event.request}`);
      }
      if (request.status !== "open") {
        return invalid(`request ${event.request} is already ${request.status}`);
      }
      yield* view.putRequest(
        event.type === "request.resolved"
          ? {
              ...request,
              status: "resolved",
              response: event.response,
              ...(event.by === undefined ? {} : { resolvedBy: event.by }),
              resolvedAt: at,
            }
          : {
              ...request,
              status: "cancelled",
              ...(event.reason === undefined ? {} : { reason: event.reason }),
              resolvedAt: at,
            },
      );
      next.openRequests = Math.max(0, run.openRequests - 1);
      break;
    }
    default:
      break;
  }
  yield* view.putRun(next);
  yield* restatus(view, run.thread, Events.isSettled(next.state) ? at : undefined);
  return undefined;
});

const decodeUsage = Schema.decodeUnknownOption(Events.UsageTotals);
const decodeSelection = Schema.decodeUnknownOption(Models.ModelSelection);

/** What each model used, with more of one of them. */
const withUsage = (
  used: ReadonlyArray<Events.ModelUsage>,
  { provider, model }: Models.ModelSelection,
  more: Events.UsageTotals,
): ReadonlyArray<Events.ModelUsage> => {
  const known = used.some((each) => Models.sameModel(each, { provider, model }));
  return known
    ? used.map((each) =>
        Models.sameModel(each, { provider, model })
          ? { ...each, usage: Events.addUsage(each.usage, more) }
          : each,
      )
    : [...used, { provider, model, usage: Events.addUsage(undefined, more) }];
};

/** What a turn used, to the account of the model that was trying: a failed attempt's counts too. */
const applyUsage = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
): Effect.fn.Return<void, Failure> {
  const run = stored.run === undefined ? undefined : yield* view.run(stored.run);
  const usage = decodeUsage(stored.event);
  // What a run on another machine used names its model: the run here has none (`Elsewhere`).
  const named = Option.getOrUndefined(decodeSelection(stored.event["model"]));
  const model = named ?? run?.model;
  if (run === undefined || Option.isNone(usage)) {
    return;
  }
  yield* tellContext(view, run.thread, usage.value);
  if (model === undefined) {
    return;
  }
  yield* view.putRun({
    ...run,
    ...(named === undefined ? {} : { usage: Events.addUsage(run.usage, usage.value) }),
    usageByModel: withUsage(run.usageByModel ?? [], model, usage.value),
  });
});

/** Folds one stored event into the projections; an event of a type not folded changes nothing. */
export const apply = Effect.fnUntraced(function* (
  view: View,
  stored: Events.Stored,
  event: Events.Event | undefined,
): Effect.fn.Return<Problem | undefined, Failure> {
  if (stored.event.type === "usage") {
    yield* applyUsage(view, stored);
    return undefined;
  }
  if (event === undefined) {
    return undefined;
  }
  return stored.stream.kind === "thread"
    ? yield* applyThread(view, stored, event)
    : yield* applyRun(view, stored, event);
});
