// What any process may write: a dispatch (a queued run, in the thread it names or a new one), a
// cancel, an answer to a request, a change to a thread or a workspace. Each is one transaction
// of the store; the worker, wherever it runs, takes it from there.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Access from "./Access.ts";
import type * as Agent from "./Agent.ts";
import * as Agents from "./Agents.ts";
import {
  InvalidDispatch,
  storedErrorMessage,
  ThreadError,
  UnknownRequest,
  UnknownRun,
} from "./Errors.ts";
import type { DispatchError } from "./Errors.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import * as Harness from "./Harness.ts";
import * as History from "./History.ts";
import * as Models from "./Models.ts";
import { accessOf } from "./Policy.ts";
import type { Cancel, Runtime } from "./Runtime.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import * as Tool from "./Tool.ts";
import * as Workspace from "./Workspace.ts";

export interface DispatchOptions<D = unknown> {
  /**
   * The thread, by its id (`thr_...`): the next message of it. Messages on one thread run one
   * at a time, in order. Give it, or `key`, or neither for a new thread.
   */
  readonly thread?: string;
  /**
   * The thread by a key of the caller's, unique per agent in a project (a GitHub issue's
   * `github:owner/repo#12`): the thread that has it, or a new one that takes it.
   */
  readonly key?: string;
  /** The project a new thread is in, and where a key is looked up. Default: Nest's. */
  readonly project?: string;
  readonly message: string;
  /**
   * Files (by `path`, from the agent's working directory when relative) and resources (by `url`)
   * the message refers to: references, never bytes.
   */
  readonly attachments?: ReadonlyArray<Harness.Attachment>;
  /** The thread's title, when this dispatch creates it (or to rename it). Default: the message. */
  readonly title?: string;
  /**
   * The thread's creation data, for an agent with a `data` schema: recorded when this dispatch
   * creates the thread, and ignored on every later one.
   */
  readonly data?: D;
  /** Where the agent works, from the workspace's directory. */
  readonly cwd?: string;
  /** Where the run works, instead of the thread's or the agent's. */
  readonly workspace?: Workspace.Choice;
  /** The commit, branch or tag the run's worktree is put at. A later run goes on at the last. */
  readonly ref?: string;
  /** How permission requests are answered, instead of the agent's choice. */
  readonly permissions?: Harness.Permissions;
  /** How long each turn may take, instead of Nest's. */
  readonly turnTimeout?: Duration.Input;
  /**
   * How long a turn may go without a word from its harness before the attempt fails (`idle`)
   * and the next model is tried, instead of the agent's or Nest's; 0 never.
   */
  readonly idleTimeout?: Duration.Input;
  /**
   * The model to run on, as `harness/model` (or a harness's name alone, for its default), with
   * `options`. Instead of the agent's models; give this or `models`.
   */
  readonly model?: string;
  /**
   * The model's settings, as the catalog lists them for it: `{ effort: "high" }`. With no
   * `model`, for whichever model the run takes.
   */
  readonly options?: Models.Options;
  /** A failover list, tried in order, instead of the agent's models. */
  readonly models?: ReadonlyArray<Models.Entry>;
  /** Instructions for this run, after the agent's own (the default agent has none). */
  readonly instructions?: string;
  /**
   * What the harness's own tools may do in this run, instead of the agent's: a level, or the
   * level with the network, the shell and what a harness that cannot hold it does.
   */
  readonly access?: Access.Level | Events.RunAccess;
  /**
   * Tools for this run, beside the agent's. They run in this process, so only one that is the
   * store's worker takes them; a run another process takes up later fails without them.
   */
  readonly tools?: ReadonlyArray<Tool.Tool>;
  /**
   * A second dispatch with the same key, for the same agent in the project (and thread, when it
   * names one), gets the first one's run instead of a new one, unless that run failed or was
   * cancelled.
   */
  readonly idempotencyKey?: string;
  /** `retry` (the default): a run that failed releases its key. `once`: it holds it whatever. */
  readonly idempotency?: "retry" | "once";
  /** Cancels the thread's unfinished runs dispatched with the same key before this one starts. */
  readonly supersede?: string;
  /** Who dispatches it. Default: Nest's `actor`. */
  readonly actor?: Events.Actor;
  /**
   * Toolkits switched on (with their options as JSON, or `true`) or off (`false`) for this run,
   * over the agent's own.
   */
  readonly toolkits?: Agent.ToolkitOptions;
}

/** What a dispatch wrote: the run, new or the idempotency key's. */
export interface Dispatched {
  readonly run: Store.Run;
  readonly created: boolean;
}

const decodeAttachments = Schema.decodeUnknownEffect(Schema.Array(Harness.Attachment));

const attachmentsOf = (agent: string, given: ReadonlyArray<Harness.Attachment> = []) =>
  decodeAttachments(given).pipe(
    Effect.mapError(
      (issue) =>
        new InvalidDispatch({ reason: "invalid_attachments", agent, issues: String(issue) }),
    ),
  );

/** Whether a choice is a worktree, by its options or by id. */
export const isWorktree = (choice: Workspace.Choice | Events.WorkspaceChoice) =>
  choice === "worktree" || (typeof choice === "object" && !("path" in choice));

/** The states of a run that has not ended: it holds its thread's slot. */
export const OPEN_STATES: ReadonlyArray<Events.RunState> = [
  "queued",
  "running",
  "waiting_children",
  "paused",
];

/** A lease is live while it has not expired. */
const liveLease = (tx: Store.Tx, run: string) =>
  Effect.map(tx.runs.lease(run), (lease) =>
    Option.isSome(lease) && lease.value.expiresAt > tx.now
      ? Option.some(lease.value)
      : Option.none(),
  );

const cancelFields = (cancel: Cancel) => ({
  ...(cancel.by === undefined ? {} : { by: cancel.by }),
  ...(cancel.reason === undefined ? {} : { reason: cancel.reason }),
  ...(cancel.supersededBy === undefined ? {} : { supersededBy: cancel.supersededBy }),
});

/** Who Nest acts as for what follows from something else: a cancel's cascade. */
export const SYSTEM: Events.Actor = { kind: "system", id: "nest" };

/**
 * Cancels a run in a transaction: at once when no worker holds it (queued, paused, waiting for
 * its children, or its worker's lease ran out), and otherwise by asking the worker, through the
 * outbox. Its unfinished descendants are cancelled with it. Whether it settled here.
 */
export const cancelIn = Effect.fnUntraced(function* (
  tx: Store.Tx,
  run: Store.Run,
  cancel: Cancel,
): Effect.fn.Return<boolean, Store.StoreError | Store.ThreadKeyTaken> {
  if (Events.isSettled(run.state)) {
    return true;
  }
  const lease = yield* liveLease(tx, run.id);
  if (Option.isNone(lease) || run.state === "waiting_children") {
    yield* tx.append(Events.runStream(run.id), [
      Events.encode({ type: "run.cancelled", ...cancelFields(cancel) }),
    ]);
    yield* afterSettle(tx, run.id);
    return true;
  }
  const asked = yield* tx.outbox.byKey(`cancel:${run.id}`);
  if (Option.isNone(asked)) {
    yield* tx.append(Events.runStream(run.id), [
      { type: "run.cancel_requested", ...cancelFields(cancel) },
    ]);
    yield* tx.outbox.add({
      kind: "run.cancel",
      payload: { run: run.id, ...cancelFields(cancel) },
      dedupeKey: `cancel:${run.id}`,
    });
  }
  yield* cascade(tx, run.id);
  return false;
});

/** The run that caused a run: its parent, the run whose schedule fired it, or whose child's notify. */
export const causeOf = (run: Store.Run): string | undefined => {
  const origin = run.origin;
  switch (origin.kind) {
    case "agent":
      return origin.parentRun;
    case "schedule":
      return origin.ownerRun;
    case "child":
      return origin.parentRun;
    case "caller":
      return undefined;
  }
};

/**
 * The runs a run caused, and those they caused, whatever their state: its children, the runs
 * its schedules fired and its children's notify deliveries, down its tree.
 */
const descendantsOf = (tx: Store.Tx, run: Store.Run) =>
  Effect.map(tx.runs.list({ rootRun: run.rootRun }), (tree) => {
    const byId = new Map(tree.map((each) => [each.id, each]));
    const below = (each: Store.Run): boolean => {
      let cause = causeOf(each);
      for (let step = 0; cause !== undefined && step <= tree.length; step++) {
        if (cause === run.id) {
          return true;
        }
        const next = byId.get(cause);
        cause = next === undefined ? undefined : causeOf(next);
      }
      return false;
    };
    return tree.filter((each) => each.id !== run.id && below(each));
  });

/**
 * What a cancel reaches below a run: the schedules it and the runs below it made are disabled,
 * and the unfinished runs below it (its children and theirs, the runs those schedules fired,
 * notify deliveries) are cancelled, however many ended between.
 */
const cascade = (tx: Store.Tx, id: string) =>
  Effect.gen(function* () {
    const run = Option.getOrUndefined(yield* tx.runs.get(id));
    if (run === undefined) {
      return;
    }
    const below = yield* descendantsOf(tx, run);
    const owners = new Set([id, ...below.map((each) => each.id)]);
    for (const schedule of yield* tx.schedules.list({ project: run.project, enabled: true })) {
      if (schedule.ownerRun !== undefined && owners.has(schedule.ownerRun)) {
        yield* Executions.stop(
          tx,
          schedule,
          "cancelled",
          `run ${schedule.ownerRun} was cancelled.`,
        );
      }
    }
    for (const each of below) {
      if (!Events.isSettled(each.state)) {
        const now = Option.getOrUndefined(yield* tx.runs.get(each.id));
        if (now !== undefined && !Events.isSettled(now.state)) {
          yield* cancelIn(tx, now, {
            by: SYSTEM,
            reason: "parent_cancelled",
            supersededBy: undefined,
          });
        }
      }
    }
  });

// --- children --------------------------------------------------------------------------------------

/** How a child ended, as its parent is told. */
export const outcomeOf = (run: Store.Run): Events.ChildOutcome => ({
  run: run.id,
  thread: run.thread,
  agent: run.agent,
  state: Events.isSettled(run.state) ? run.state : "interrupted",
  ...(run.text === undefined ? {} : { text: run.text }),
  ...(run.output === undefined ? {} : { output: run.output }),
  ...(run.state === "failed" ? { error: storedErrorMessage(run.error) } : {}),
  ...(run.state === "cancelled" && run.cancelReason !== undefined
    ? { error: `cancelled: ${run.cancelReason}` }
    : {}),
});

/**
 * Whether a wait on `targets` is met: `all` when every one has ended, `any` when one has; with
 * `failFast`, as soon as one ended in anything but success.
 */
export const isMet = (
  targets: ReadonlyArray<Store.Run>,
  mode: "all" | "any",
  failFast: boolean,
): boolean => {
  const ended = targets.filter((target) => Events.isSettled(target.state));
  if (failFast && ended.some((target) => target.state !== "succeeded")) {
    return true;
  }
  return mode === "all" ? ended.length === targets.length : ended.length > 0;
};

/** The input that resumes a run after its wait: what has ended, and what still runs. */
export const childrenInput = (
  wait: string,
  mode: "all" | "any",
  targets: ReadonlyArray<Store.Run>,
): Extract<Events.TurnInput, { readonly kind: "children" }> => ({
  kind: "children",
  wait,
  mode,
  settled: targets.flatMap((target) => (Events.isSettled(target.state) ? [outcomeOf(target)] : [])),
  running: targets.flatMap((target) => (Events.isSettled(target.state) ? [] : [target.id])),
});

/** The runs of these ids, as the transaction has them. */
export const runsIn = (tx: Store.Tx, ids: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(ids, (id) => tx.runs.get(id)),
    (found) => found.flatMap((run) => (Option.isSome(run) ? [run.value] : [])),
  );

/**
 * What follows a run's end, in the transaction that ended it: its own wait and resume rows go;
 * a cancel cascades to its descendants; a run waiting on it whose wait is now met is resumed (an
 * outbox row for the worker); a child started with `notify` is delivered to its parent's thread;
 * the steers no harness was asked to take are queued, or cancelled with it (`Steers`); the execution
 * of a schedule it is the run of ends, or is to be tried again (`Executions`); and its toolkits'
 * `release` is a row for the worker, whichever process ended it.
 */
export const afterSettle = Effect.fnUntraced(function* (
  tx: Store.Tx,
  id: string,
): Effect.fn.Return<void, Store.StoreError | Store.ThreadKeyTaken> {
  const found = yield* tx.runs.get(id);
  if (Option.isNone(found) || !Events.isSettled(found.value.state)) {
    return;
  }
  const run = found.value;
  // First, while what asked for its cancel is still there to see.
  yield* Steers.onRunEnd(tx, id);
  // A run that has ended holds no lease, whoever held it last.
  const lease = yield* tx.runs.lease(id);
  if (Option.isSome(lease)) {
    yield* tx.runs.releaseLease({ run: id, owner: lease.value.owner });
  }
  for (const key of [
    `resume:${id}`,
    `children:${id}`,
    `wake:${id}`,
    `cancel:${id}`,
    `timeout:${id}`,
  ]) {
    const row = yield* tx.outbox.byKey(key);
    if (Option.isSome(row)) {
      yield* tx.outbox.remove(row.value.id);
    }
  }
  yield* tx.waits.clear(id);
  if (run.state === "cancelled") {
    yield* cascade(tx, id);
  }
  for (const waiter of yield* tx.waits.waiters(id)) {
    const targets = yield* runsIn(tx, waiter.targets);
    if (!isMet(targets, waiter.mode, waiter.failFast)) {
      continue;
    }
    yield* tx.waits.clear(waiter.run);
    const wake = yield* tx.outbox.byKey(`wake:${waiter.run}`);
    if (Option.isSome(wake)) {
      yield* tx.outbox.remove(wake.value.id);
    }
    yield* tx.outbox.add({
      kind: "run.resume",
      payload: { run: waiter.run, wait: waiter.wait, reason: "children" },
      dedupeKey: `children:${waiter.run}`,
    });
  }
  if (run.notify === true && run.parentRun !== undefined) {
    yield* tx.outbox.add({
      kind: "child.notify",
      payload: { child: id, parentRun: run.parentRun },
      dedupeKey: `notify:${id}`,
    });
  }
  // A scheduled run: what came of its execution, or the execution's next run.
  yield* Executions.onRunEnd(tx, run);
  // Its toolkits' cleanup, by whichever process is the worker, however the run ended.
  yield* tx.outbox.add({
    kind: "run.release",
    payload: { run: id },
    dedupeKey: `release:${id}`,
  });
});

/** A dispatch checked against Nest's agents, harnesses and toolkits, ready to be written. */
export interface Plan {
  readonly id: string;
  /** The agent as the run has it: the dispatch's instructions and access over its own. */
  readonly agent: Agents.Named;
  /** The access the dispatch asked for, as recorded. */
  readonly access: Events.RunAccess | undefined;
  readonly tools: ReadonlyArray<Tool.Tool>;
  readonly options: DispatchOptions;
  readonly models: ReadonlyArray<Models.ModelRef>;
  readonly permissions: Harness.Permissions;
  readonly attachments: ReadonlyArray<Harness.Attachment>;
  readonly actor: Events.Actor;
  readonly project: string;
  readonly turnTimeout: number | undefined;
  readonly idleTimeout: number | undefined;
  /** For a run another run caused: the most it may do. */
  readonly ceiling: Events.Ceiling | undefined;
}

/** What a write may add to a dispatch, for a run Nest starts itself. */
export interface Extra {
  /** Why it runs. Default: the caller dispatched it. */
  readonly origin?: Events.Origin;
  /** What its first turn takes, instead of the message. */
  readonly input?: Events.TurnInput;
  readonly limits?: Events.TreeLimits;
  readonly notify?: boolean;
}

/** Whether a value is plain JSON, as an event records it: no function, no class instance. */
const isJson = (value: unknown): boolean => {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJson);
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value).every(isJson);
  }
  return false;
};

const isRunAccess = Schema.is(Events.RunAccess);
const isLevel = Schema.is(Access.Level);

/** A dispatch's access, as recorded: a level alone is `{ level }`. */
const runAccessOf = (
  agent: string,
  given: DispatchOptions["access"],
): Effect.Effect<Events.RunAccess | undefined, InvalidDispatch> => {
  if (given === undefined) {
    return Effect.succeed(undefined);
  }
  if (isLevel(given)) {
    return Effect.succeed({ level: given });
  }
  return isRunAccess(given)
    ? Effect.succeed(given)
    : Effect.fail(
        new InvalidDispatch({
          reason: "invalid_access",
          agent,
          issues:
            'access is "none", "read", "workspace" or "full", or { level?, network?, shell?, enforce? }.',
        }),
      );
};

/** Saves the model a dispatch runs on when nothing else names one; gives it as it was saved. */
export const setDefaultModel = Effect.fn("Nest.setDefaultModel")(function* (
  rt: Runtime,
  model: string,
  options: Models.Options = {},
) {
  const checked = yield* Agents.checkDefault(rt.harnesses, rt.catalog, model, options);
  yield* rt.store.transaction((tx) => tx.defaultModel.set(checked));
  return checked;
});

/** Checks a dispatch: the agent, its models and access, attachments, workspace, ref, toolkits. */
export const prepare = Effect.fn("Nest.prepare")(function* (
  rt: Runtime,
  agentOrName: Agent.Any | string | undefined,
  options: DispatchOptions,
  ceiling?: Events.Ceiling,
): Effect.fn.Return<Plan, DispatchError> {
  const named = yield* Agents.resolve(rt.agents, agentOrName);
  if (options.thread !== undefined && options.key !== undefined) {
    return yield* new InvalidDispatch({ reason: "thread_and_key", agent: named.name });
  }
  const runAccess = yield* runAccessOf(named.name, options.access);
  const agent = Agents.effective(named, {
    instructions: options.instructions,
    access: runAccess,
    ceiling,
  });
  const models = yield* Agents.modelsFor(
    rt.harnesses,
    rt.catalog,
    agent,
    { model: options.model, options: options.options, models: options.models },
    rt.config.models,
    rt.store.defaultModel.get,
  );
  const permissions =
    ceiling?.permissions === "ask" ? "ask" : (options.permissions ?? agent.permissions);
  yield* Agents.checkAccess(rt.harnesses, agent, models, permissions);
  const tools = options.tools ?? [];
  if (tools.length > 0) {
    const problem = Tool.problemOf(tools);
    if (problem !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        agent: agent.name,
        issues: problem,
      });
    }
    const own = agent.data === undefined ? agent.tools(undefined) : [];
    const clash = tools.find((tool) => own.some((each) => each.name === tool.name));
    if (clash !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        agent: agent.name,
        issues: `the agent has a tool named ${clash.name} already.`,
      });
    }
    if (!rt.local.isWorker()) {
      return yield* new InvalidDispatch({ reason: "tools_need_worker", agent: agent.name });
    }
  }
  const attachments = yield* attachmentsOf(agent.name, options.attachments);
  const workspace = options.workspace;
  if (workspace !== undefined && !Workspace.isChoice(workspace)) {
    return yield* new InvalidDispatch({ reason: "invalid_workspace", agent: agent.name });
  }
  if (workspace !== undefined && typeof workspace === "object" && "worktree" in workspace) {
    const record = yield* rt.store.workspaces.get(workspace.worktree);
    if (Option.isNone(record)) {
      return yield* new InvalidDispatch({
        reason: "invalid_workspace",
        agent: agent.name,
        issues: `there is no worktree ${workspace.worktree}.`,
      });
    }
  }
  const ref = options.ref;
  if (ref !== undefined && (ref === "" || ref.startsWith("-"))) {
    return yield* new InvalidDispatch({
      reason: "invalid_ref",
      agent: agent.name,
      issues: `"${ref}" is not a ref: a ref names a commit, branch or tag, and does not start with "-".`,
    });
  }
  if (ref !== undefined && workspace !== undefined && !isWorktree(workspace)) {
    return yield* new InvalidDispatch({
      reason: "invalid_ref",
      agent: agent.name,
      issues: "a ref was given for a run that works in no worktree.",
    });
  }
  for (const [name, given] of Object.entries(options.toolkits ?? {})) {
    const kit = rt.toolkits.get(name);
    const problem =
      kit === undefined
        ? `there is no toolkit ${name}; toolkits: ${[...rt.toolkits.keys()].join(", ")}.`
        : !isJson(given)
          ? `toolkit ${name}'s options for a dispatch are JSON: a function goes on the agent.`
          : given === false
            ? undefined
            : kit.check(given === true ? {} : given, {
                agent: agent.name,
                agents: new Set(rt.agents.keys()),
                access: (name_) => {
                  const named = rt.agents.get(name_);
                  return named === undefined ? undefined : accessOf(named, named.permissions);
                },
              });
    if (problem !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_toolkits",
        agent: agent.name,
        issues: problem,
      });
    }
  }
  return {
    id: Events.makeRunId(),
    agent,
    access: runAccess,
    tools,
    options,
    models,
    permissions,
    attachments,
    actor: options.actor ?? rt.config.actor,
    project: options.project ?? rt.config.project,
    turnTimeout:
      options.turnTimeout === undefined
        ? undefined
        : Duration.toMillis(Duration.fromInputUnsafe(options.turnTimeout)),
    idleTimeout:
      options.idleTimeout === undefined
        ? undefined
        : Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout)),
    ceiling,
  } satisfies Plan;
});

/** Writes a checked dispatch in a transaction: the thread (found or new), and its run, queued. */
export const write = Effect.fnUntraced(function* (
  tx: Store.Tx,
  plan: Plan,
  extra: Extra = {},
): Effect.fn.Return<Dispatched, DispatchError | Store.StoreError | Store.ThreadKeyTaken> {
  const { agent, options, id, actor, project, attachments, models, permissions } = plan;
  const workspace = options.workspace;
  const ref = options.ref;
  const origin = extra.origin ?? { kind: "caller", actor };
  const releases = (state: Events.RunState) =>
    options.idempotency !== "once" &&
    (state === "failed" || state === "cancelled" || state === "interrupted");
  let thread: Store.Thread | undefined;
  if (options.thread !== undefined) {
    const found = yield* tx.threads.get(options.thread);
    if (Option.isNone(found)) {
      return yield* new ThreadError({ thread: options.thread, reason: "not_found" });
    }
    thread = found.value;
    if (thread.deletedAt !== undefined) {
      return yield* new ThreadError({ thread: thread.id, reason: "deleted" });
    }
    if (thread.agent !== agent.name) {
      return yield* new InvalidDispatch({
        reason: "wrong_agent",
        agent: agent.name,
        thread: thread.id,
        issues: thread.agent,
      });
    }
    if (options.project !== undefined && thread.project !== options.project) {
      return yield* new InvalidDispatch({
        reason: "wrong_project",
        agent: agent.name,
        thread: thread.id,
        issues: `it is in ${thread.project}, not ${options.project}`,
      });
    }
  } else if (options.key !== undefined) {
    thread = Option.getOrUndefined(
      yield* tx.threads.byKey({ project, agent: agent.name, key: options.key }),
    );
  }
  const inProject = thread?.project ?? project;
  if (options.idempotencyKey !== undefined) {
    const [prior] = yield* tx.runs.list({
      project: inProject,
      agent: agent.name,
      ...(thread === undefined ? {} : { thread: thread.id }),
      idempotencyKey: options.idempotencyKey,
      order: "desc",
      limit: 1,
    });
    if (prior !== undefined && !releases(prior.state)) {
      return { run: prior, created: false } satisfies Dispatched;
    }
  }
  const data = yield* Agents.dataFor(agent, options.data, thread !== undefined);
  const threadId = thread?.id ?? Events.makeThreadId();
  if (thread === undefined) {
    yield* tx.append(Events.threadStream(threadId), [
      Events.encode({
        type: "thread.created",
        thread: threadId,
        project: inProject,
        agent: agent.name,
        ...(options.key === undefined ? {} : { key: options.key }),
        title: options.title ?? History.titleOf(options.message),
        ...(data === undefined ? {} : { data }),
        origin,
      }),
    ]);
  } else if (options.title !== undefined && options.title !== thread.title) {
    yield* tx.append(Events.threadStream(threadId), [
      Events.encode({ type: "thread.titled", title: options.title, by: actor }),
    ]);
  }
  if (options.supersede !== undefined && thread !== undefined) {
    const older = yield* tx.runs.list({
      thread: thread.id,
      supersede: options.supersede,
      states: OPEN_STATES,
    });
    for (const old of older) {
      yield* cancelIn(tx, old, { by: actor, reason: "superseded", supersededBy: id });
    }
  }
  // A ref is for a worktree: the dispatch's, the thread's, or the agent's own (a function of
  // the data is checked when the run starts).
  const fixed = typeof agent.workspace === "function" ? undefined : (agent.workspace ?? "current");
  const choice = workspace ?? (thread?.workspace === undefined ? fixed : "worktree");
  if (ref !== undefined && choice !== undefined && !isWorktree(choice)) {
    return yield* new InvalidDispatch({
      reason: "invalid_ref",
      agent: agent.name,
      issues: "a ref was given for a run that works in no worktree.",
    });
  }
  // With no ref of its own, a run goes on at the ref its thread's last run was at.
  const runRef =
    ref ??
    (thread === undefined || (workspace !== undefined && !isWorktree(workspace))
      ? undefined
      : (yield* tx.runs.list({ thread: thread.id, order: "desc" })).find(
          (earlier) => earlier.ref !== undefined,
        )?.ref);
  const previousRun = thread?.lastRun;
  yield* tx.append(Events.runStream(id), [
    Events.encode({
      type: "run.started",
      run: id,
      thread: threadId,
      project: inProject,
      agent: agent.name,
      ...(previousRun === undefined ? {} : { previousRun }),
      origin,
      input: extra.input ?? {
        kind: "message",
        text: options.message,
        ...(attachments.length === 0 ? {} : { attachments }),
      },
      models: models.map(Models.entryOf),
      permissions,
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(options.supersede === undefined ? {} : { supersede: options.supersede }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(workspace === undefined ? {} : { workspace: Workspace.recorded(workspace) }),
      ...(runRef === undefined ? {} : { ref: runRef }),
      ...(plan.turnTimeout === undefined ? {} : { turnTimeout: plan.turnTimeout }),
      ...(plan.idleTimeout === undefined ? {} : { idleTimeout: plan.idleTimeout }),
      ...(options.toolkits === undefined ? {} : { toolkits: options.toolkits }),
      ...(extra.limits === undefined ? {} : { limits: extra.limits }),
      ...(extra.notify === true ? { notify: true } : {}),
      ...(options.instructions === undefined || options.instructions.trim() === ""
        ? {}
        : { instructions: options.instructions.trim() }),
      ...(plan.access === undefined ? {} : { access: plan.access }),
      ...(plan.ceiling === undefined ? {} : { ceiling: plan.ceiling }),
      ...(plan.tools.length === 0 ? {} : { tools: plan.tools.map((tool) => tool.name) }),
    }),
  ]);
  const run = yield* tx.runs.get(id);
  if (Option.isNone(run)) {
    return yield* Effect.die(new Error(`run ${id} was not folded`));
  }
  return { run: run.value, created: true } satisfies Dispatched;
});

/** Writes a dispatch: the thread (found or new), and its run, queued. */
export const dispatch = Effect.fn("Nest.dispatch")(function* (
  rt: Runtime,
  agentOrName: Agent.Any | string | undefined,
  options: DispatchOptions,
): Effect.fn.Return<Dispatched, DispatchError> {
  const plan = yield* prepare(rt, agentOrName, options);
  // The run's own tools are here before the worker can take it.
  if (plan.tools.length > 0) {
    rt.dispatchTools.set(plan.id, plan.tools);
  }
  const dispatched = yield* rt.store
    .transaction((tx) => write(tx, plan))
    .pipe(Effect.onError(() => Effect.sync(() => rt.dispatchTools.delete(plan.id))));
  if (dispatched.run.id !== plan.id) {
    rt.dispatchTools.delete(plan.id);
  }
  return dispatched;
});

/** How long a cancel waits to see the run end. */
const CANCEL_WAIT = Duration.seconds(10);

/** Waits (a while at most) for a run to settle. */
export const settled = (rt: Runtime, run: string, within: Duration.Input = CANCEL_WAIT) =>
  rt.store
    .events({ run, types: Events.SETTLE_TYPES })
    .pipe(Stream.runHead, Effect.timeoutOption(within), Effect.ignore);

/**
 * Cancels a run, from any process: the worker of this process stops it at once; otherwise it
 * settles here when no worker holds it, or the worker is asked and this waits to see it end.
 */
export const cancel = Effect.fn("Nest.cancel")(function* (
  rt: Runtime,
  id: string,
  options: { readonly actor?: Events.Actor; readonly reason?: string } = {},
) {
  const info: Cancel = {
    by: options.actor ?? rt.config.actor,
    reason: options.reason,
    supersededBy: undefined,
  };
  if (yield* rt.local.stop(id, info)) {
    return;
  }
  const done = yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const run = yield* tx.runs.get(id);
        if (Option.isNone(run)) {
          return yield* new UnknownRun({ run: id });
        }
        return yield* cancelIn(tx, run.value, info);
      }),
    ),
  );
  if (!done) {
    yield* settled(rt, id);
  }
});

export interface SteerOptions {
  readonly attachments?: ReadonlyArray<Harness.Attachment>;
  readonly actor?: Events.Actor;
  /**
   * The caller's name for this steer, one per run: asking again with it, from any process, is
   * the same steer, whose outcome it gives, whatever came of it.
   */
  readonly idempotencyKey?: string;
}

/** What came of a steer, with its id; see `Steers` for when it is which. */
export type Steered =
  | { readonly outcome: "accepted"; readonly steer: string }
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Store.Run }
  | { readonly outcome: "uncertain"; readonly steer: string }
  | { readonly outcome: "cancelled"; readonly steer: string };

/**
 * Asks for a message to be added to a run's turn in progress, from any process, and waits for
 * what came of it: the store's worker hands it to the turn, and where no turn takes it, it is
 * the thread's next message, held to all the run was.
 */
export const steer = Effect.fnUntraced(function* (
  rt: Runtime,
  run: Store.Run,
  text: string,
  options: SteerOptions = {},
): Effect.fn.Return<Steered, DispatchError> {
  const attachments = yield* attachmentsOf(run.agent, options.attachments);
  const steer = yield* Steers.ask(rt.store, run, {
    input: { kind: "steer", text, ...(attachments.length === 0 ? {} : { attachments }) },
    by: options.actor ?? rt.config.actor,
    idempotencyKey: options.idempotencyKey,
  });
  if (steer.status === "accepted" || steer.status === "cancelled") {
    return { outcome: steer.status, steer: steer.id };
  }
  if (steer.status === "queued") {
    const queued = yield* rt.store.runs.get(steer.queuedRun ?? "");
    return Option.isSome(queued)
      ? { outcome: "queued", steer: steer.id, run: queued.value }
      : yield* Effect.die(new Error(`steer ${steer.id} names no run`));
  }
  if (steer.status === "failed") {
    return yield* new InvalidDispatch({
      reason: "invalid_toolkits",
      agent: run.agent,
      thread: run.thread,
      ...(steer.detail === undefined ? {} : { issues: steer.detail }),
    });
  }
  return { outcome: "uncertain", steer: steer.id };
});

/** Answers an open request, from any process: the worker waiting for it reads the answer. */
export const answer = Effect.fn("Nest.answer")(function* (
  rt: Runtime,
  request: string,
  response: unknown,
  options: { readonly actor?: Events.Actor; readonly run?: string } = {},
) {
  yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const found = yield* tx.requests.get(request);
        if (
          Option.isNone(found) ||
          found.value.status !== "open" ||
          (options.run !== undefined && found.value.run !== options.run)
        ) {
          return yield* new UnknownRequest({ request });
        }
        yield* tx.append(Events.runStream(found.value.run), [
          Events.encode({
            type: "request.resolved",
            request,
            response,
            by: options.actor ?? rt.config.actor,
          }),
        ]);
      }),
    ),
  );
});

/** Disables the schedules of a thread, in the transaction that archives or deletes it. */
export const disableSchedules = (tx: Store.Tx, thread: string) =>
  Effect.flatMap(tx.schedules.list({ thread, enabled: true }), (schedules) =>
    Effect.forEach(
      schedules,
      (schedule) =>
        Executions.stop(tx, schedule, "thread", `thread ${thread} was archived or deleted.`),
      { discard: true },
    ),
  );

/** Archives or unarchives a thread. */
export const setArchived = Effect.fn("Nest.archive")(function* (
  rt: Runtime,
  thread: string,
  archived: boolean,
  options: { readonly actor?: Events.Actor } = {},
) {
  yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const found = yield* tx.threads.get(thread);
        if (Option.isNone(found)) {
          return yield* new ThreadError({ thread, reason: "not_found" });
        }
        if (found.value.deletedAt !== undefined) {
          return yield* new ThreadError({ thread, reason: "deleted" });
        }
        if (found.value.archived === archived) {
          return;
        }
        yield* tx.append(Events.threadStream(thread), [
          Events.encode({
            type: archived ? "thread.archived" : "thread.unarchived",
            by: options.actor ?? rt.config.actor,
          }),
        ]);
        if (archived) {
          yield* disableSchedules(tx, thread);
        }
      }),
    ),
  );
});

/** The threads, not deleted, that work in a workspace record. */
const threadsIn = (rt: Runtime, id: string) =>
  Effect.map(rt.store.threads.list(), (threads) =>
    threads.filter((thread) => thread.workspace?.id === id),
  );

/**
 * Removes a workspace record and its worktree for good. Refuses while a run of a thread in it
 * has not ended, and a worktree with uncommitted work, unless `force`.
 */
export const removeWorkspace = Effect.fn("Nest.removeWorkspace")(function* (
  rt: Runtime,
  id: string,
  options: { readonly force?: boolean; readonly except?: string } = {},
) {
  const record = yield* rt.store.workspaces.get(id);
  if (Option.isNone(record)) {
    return yield* new Workspace.WorkspaceError({ workspace: id, reason: "not_found" });
  }
  const force = options.force === true;
  const users = yield* threadsIn(rt, id);
  const ids = users.map((thread) => thread.id);
  for (const thread of ids) {
    const open = yield* rt.store.runs.list({ thread, states: OPEN_STATES });
    if (open.length > 0 && !force && thread !== options.except) {
      return yield* new Workspace.WorkspaceError({ workspace: id, reason: "in_use" });
    }
  }
  yield* rt.local.closeThreads(ids);
  yield* rt.worktrees.remove(id, record.value.details, force);
  yield* rt.store.transaction((tx) => tx.workspaces.remove(id));
});

/**
 * Deletes a thread: its key is free again, and its worktree goes when no other thread works in
 * it. Its events stay. Refuses while it has runs that have not ended, unless `force`, which
 * cancels them. The check and the delete are one transaction, so no run starts on the thread
 * between them; its worktree goes once nothing can run in it.
 */
export const removeThread = Effect.fn("Nest.removeThread")(function* (
  rt: Runtime,
  thread: string,
  options: { readonly force?: boolean; readonly actor?: Events.Actor } = {},
) {
  const found = yield* rt.store.threads.get(thread);
  if (Option.isNone(found)) {
    return yield* new ThreadError({ thread, reason: "not_found" });
  }
  if (found.value.deletedAt !== undefined) {
    return;
  }
  const force = options.force === true;
  const by = options.actor ?? rt.config.actor;
  // Its worktree, when no other thread works in it: kept, and the thread too, while it has
  // uncommitted changes, unless `force`.
  const workspace = found.value.workspace;
  const record =
    workspace === undefined
      ? undefined
      : Option.getOrUndefined(yield* rt.store.workspaces.get(workspace.id));
  const others =
    workspace === undefined
      ? []
      : (yield* threadsIn(rt, workspace.id)).filter((other) => other.id !== thread);
  const drops = record !== undefined && others.length === 0 ? record : undefined;
  const changes =
    drops === undefined || force ? "" : yield* rt.worktrees.uncommitted(drops.id, drops.details);
  if (drops !== undefined && changes !== "") {
    return yield* new Workspace.WorkspaceError({
      workspace: drops.id,
      reason: "uncommitted",
      cause: new Error(`${drops.details.path ?? drops.path} has uncommitted changes:\n${changes}`),
    });
  }
  const cancel: Cancel = { by, reason: undefined, supersededBy: undefined };
  const asked = yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const now = yield* tx.threads.get(thread);
        if (Option.isNone(now) || now.value.deletedAt !== undefined) {
          return [];
        }
        const open = yield* tx.runs.list({ thread, states: OPEN_STATES });
        if (open.length > 0 && !force) {
          return yield* new ThreadError({ thread, reason: "busy" });
        }
        const unsettled: Array<string> = [];
        for (const run of open) {
          if (!(yield* cancelIn(tx, run, cancel))) {
            unsettled.push(run.id);
          }
        }
        yield* Steers.onThreadDelete(tx, thread);
        yield* tx.append(Events.threadStream(thread), [
          Events.encode({ type: "thread.deleted", by }),
        ]);
        yield* disableSchedules(tx, thread);
        return unsettled;
      }),
    ),
  );
  // The runs a worker was asked to cancel stop before their worktree goes.
  for (const run of asked) {
    if (!(yield* rt.local.stop(run, cancel))) {
      yield* settled(rt, run);
    }
  }
  yield* rt.local.closeThreads([thread]);
  if (drops !== undefined) {
    yield* rt.worktrees.remove(drops.id, drops.details, force);
    yield* rt.store.transaction((tx) => tx.workspaces.remove(drops.id));
  }
});
