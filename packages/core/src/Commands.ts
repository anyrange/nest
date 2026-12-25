// What any process may write: a dispatch (a queued run, in the thread it names or a new one), a
// cancel, an answer to a request, a change to a thread or a workspace. Each is one transaction
// of the store; the worker, wherever it runs, takes it from there.
import { existsSync, realpathSync } from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Access from "./Access.ts";
import type * as Agent from "./Agent.ts";
import * as Agents from "./Agents.ts";
import {
  InvalidAnswer,
  InvalidDispatch,
  storedErrorMessage,
  ThreadError,
  UnknownRequest,
  UnknownRun,
} from "./Errors.ts";
import type { DispatchError } from "./Errors.ts";
import * as Budget from "./Budget.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import * as Follows from "./Follows.ts";
import * as Harness from "./Harness.ts";
import * as History from "./History.ts";
import * as Lineups from "./Lineups.ts";
import * as Models from "./Models.ts";
import { accessOf } from "./Policy.ts";
import type { Cancel, Runtime } from "./Runtime.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import * as Tool from "./Tool.ts";
import * as Workspace from "./Workspace.ts";

/** The options both shapes take alike: no Effect type here. */
export interface PlainDispatchOptions<D = unknown, E = unknown> {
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
   * What the message refers to or carries: files (by `path`, from the agent's working directory
   * when relative), resources (by `url`), bytes Nest keeps (by the `id` `attachments.put` gave),
   * or the bytes themselves (`data`, in base64), which the run's log then holds. A harness that
   * takes them gets them in its own form; for any other they are listed in the message's text.
   */
  readonly attachments?: ReadonlyArray<Harness.Attachment>;
  /** The thread's title, when this dispatch creates it (or to rename it). Default: the message. */
  readonly title?: string;
  /**
   * The thread's creation data, for an agent with a `data` schema, in the schema's input form:
   * recorded when this dispatch creates the thread, and ignored on every later one.
   */
  readonly data?: D;
  /**
   * This run's own data, for an agent with a `runData` schema, in the schema's input form:
   * recorded with the run, and given to its tools and its check, never to the model. Where `data`
   * is the thread's and never changes, each dispatch gives its own.
   */
  readonly runData?: E;
  /** Where the agent works, from the workspace's directory. */
  readonly cwd?: string;
  /** The commit, branch or tag the run's worktree is put at. A later run goes on at the last. */
  readonly ref?: string;
  /**
   * How permission requests are answered, instead of the agent's choice: `auto` at once by its
   * access, `ask` by someone through `run.requests` while the turn waits.
   */
  readonly permissions?: Harness.Permissions;
  /**
   * What the run and all it leads to may use together: `cost` in US dollars, `tokens`, or both.
   * With either used up, none of them starts another turn. The agent's own, where it is lower.
   */
  readonly budget?: Events.Budget;
  /**
   * The model to run on, as `harness/model` (or a harness's name alone, for its default), with
   * `options`. Default: the agent's models, else Nest's, else the saved default
   * (`nest.defaultModel`), else the default model of the first available harness. Give this or
   * `models`.
   */
  readonly model?: string;
  /**
   * The model's settings, as the catalog lists them for it: `{ effort: "high" }`. With no
   * `model`, for whichever model the run takes.
   */
  readonly options?: Models.Options;
  /**
   * A failover list, tried in order, instead of the agent's models; or the name of a saved one
   * (`Nest.models`). While no one has saved that one, it is as if it was left out.
   */
  readonly models?: Models.List | undefined;
  /** Instructions for this run, after the agent's own (the default agent has none). */
  readonly instructions?: string;
  /**
   * What the instructions do to the harness's own system prompt, instead of the agent's choice:
   * `append` adds to it, `replace` takes its place, where the harness can.
   */
  readonly instructionsMode?: Agent.InstructionsMode;
  /**
   * What the host knows of the moment (the file open, what is selected), for the agent to read
   * with this message alone: facts, not rules, and recorded with the run. It never makes the
   * thread begin a new session.
   */
  readonly context?: string;
  /**
   * The mode the harness works in, as it names its modes (`plan`), instead of the agent's:
   * `options.mode` by a shorter name, also with `models`.
   */
  readonly mode?: string;
  /**
   * MCP servers for the harness's agent, beside the agent's and Nest's: one takes the place of
   * another of its name. They are recorded with the run, `env` and `headers` too: one with a
   * secret belongs on the agent.
   */
  readonly mcpServers?: ReadonlyArray<Harness.McpServerConfig>;
  /**
   * Whether the workspace's files are kept before and after this run, to go back to
   * (`threads.rollback`), instead of the agent's choice.
   */
  readonly checkpoints?: boolean;
  /**
   * What the harness's own tools may do in this run, instead of the agent's: a level, or the
   * level with the network, the shell and what a harness that cannot hold it does.
   */
  readonly access?: Access.Level | Events.RunAccess;
  /**
   * The most the run, and what it causes, may do, whatever its agent may: for a host that passes
   * on what somebody else asks for. It lowers its agent's access, approvals and toolkits, and never
   * raises them.
   */
  readonly ceiling?: Events.Ceiling;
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
  /**
   * How long the run of an `idempotencyKey` holds it. `retry` (the default): until it fails, is
   * cancelled or is interrupted. `once`: whatever it ended in.
   */
  readonly idempotency?: "retry" | "once";
  /**
   * Cancels the thread's unfinished runs dispatched with the same key before this one starts;
   * they settle `cancelled` with `supersededBy`.
   */
  readonly supersede?: string;
  /** Who dispatches it. Default: Nest's `actor`. */
  readonly actor?: Events.Actor;
  /**
   * Toolkits switched on (with their options as JSON, or `true`) or off (`false`) for this run,
   * over the agent's own.
   */
  readonly toolkits?: Agent.ToolkitOptions;
  /**
   * A thread to tell once this run has ended, however it does: its next message says what came of
   * it, after `message`. It is a follow (`nest.follows`) made with the run.
   */
  readonly notify?: { readonly thread: string; readonly message?: string | undefined };
}

export interface DispatchOptions<D = unknown, E = unknown> extends PlainDispatchOptions<D, E> {
  /**
   * Keeps `cwd` inside the workspace with symbolic links resolved: the run fails where it leads
   * out. For a caller that may not raise access (HTTP without `raiseAccess`).
   */
  readonly restrictCwd?: boolean;
  /** Where the run works, instead of the thread's or the agent's. */
  readonly workspace?: Workspace.Choice;
  /** How long each turn may take, instead of Nest's. */
  readonly turnTimeout?: Duration.Input;
  /**
   * How long a turn may go without a word from its harness before the attempt fails (`idle`)
   * and the next model is tried, instead of the agent's or Nest's; 0 never.
   */
  readonly idleTimeout?: Duration.Input;
  /**
   * How long the run may wait in all, paused, for a usage limit to reset, instead of Nest's; 0
   * fails it at once, with when each model is back in its attempts.
   */
  readonly maxPause?: Duration.Input;
}

/** What a dispatch wrote: the run, new or the idempotency key's. */
export interface Dispatched {
  readonly run: Store.Run;
  readonly created: boolean;
}

const decodeAttachments = Schema.decodeUnknownEffect(Schema.Array(Harness.Attachment));

/** The most attachments one message carries, each reference to the same one counted. */
export const MAX_ATTACHMENTS = 32;

/** The most bytes one message's attachments hold in all, decoded: those given and those kept. */
export const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

/** Why a message's attachments are too many or too large; none when they are not. */
export const attachmentsProblem = (count: number, bytes: number): string | undefined =>
  count > MAX_ATTACHMENTS
    ? `a message carries ${MAX_ATTACHMENTS} attachments at most, and this one has ${count}.`
    : bytes > MAX_ATTACHMENT_BYTES
      ? `a message's attachments hold ${MAX_ATTACHMENT_BYTES} bytes at most in all, and these hold ${bytes}.`
      : undefined;

/** The bytes an attachment holds, as far as they are known before it is read. */
export const attachmentBytes = (attachment: Harness.Attachment): number =>
  "data" in attachment
    ? Harness.base64Size(attachment.data)
    : "id" in attachment
      ? (attachment.size ?? 0)
      : 0;

/**
 * A message's attachments, checked: one Nest keeps is there, and is recorded with what it is;
 * there are not too many, nor too many bytes in all.
 */
const attachmentsOf = Effect.fnUntraced(function* (
  rt: Runtime,
  agent: string,
  given: ReadonlyArray<Harness.Attachment> = [],
): Effect.fn.Return<ReadonlyArray<Harness.Attachment>, InvalidDispatch> {
  const invalid = (issues: string, cause?: unknown) =>
    new InvalidDispatch({
      reason: "invalid_attachments",
      agent,
      issues,
      ...(cause === undefined ? {} : { cause }),
    });
  const decoded = yield* decodeAttachments(given).pipe(
    Effect.mapError((issue) => invalid(String(issue))),
  );
  const tooMany = attachmentsProblem(decoded.length, 0);
  if (tooMany !== undefined) {
    return yield* invalid(tooMany);
  }
  const checked = yield* Effect.forEach(decoded, (attachment) => {
    if (!("id" in attachment)) {
      return Effect.succeed(attachment);
    }
    return rt.attachments.meta(attachment.id).pipe(
      Effect.mapError((error) => invalid(error.message, error)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(invalid(`there is no attachment ${attachment.id}.`)),
          onSome: (meta) => {
            const name = attachment.name ?? meta.name;
            return Effect.succeed<Harness.Attachment>({
              id: meta.id,
              mediaType: attachment.mediaType ?? meta.mediaType,
              ...(name === undefined ? {} : { name }),
              size: meta.size,
            });
          },
        }),
      ),
    );
  });
  const tooLarge = attachmentsProblem(
    checked.length,
    checked.reduce((total, attachment) => total + attachmentBytes(attachment), 0),
  );
  if (tooLarge !== undefined) {
    return yield* invalid(tooLarge);
  }
  return checked;
});

/** The mode a dispatch asks for: its own, or the one of its model's options. */
const modeOf = (
  agent: string,
  mode: string | undefined,
  options: Models.Options | undefined,
  given: Models.Options | undefined,
): Effect.Effect<string | undefined, InvalidDispatch> => {
  const invalid = (issues: string) =>
    Effect.fail(new InvalidDispatch({ reason: "invalid_mode", agent, issues }));
  if (mode !== undefined && given?.mode !== undefined && mode !== given.mode) {
    return invalid(`mode is "${mode}", and options.mode "${given.mode}": give one.`);
  }
  const asked = mode ?? options?.mode;
  return asked?.trim() === "" ? invalid("a mode has a name.") : Effect.succeed(asked);
};

/** Whether a choice is a worktree, by its options or by id. */
export const isWorktree = (choice: Workspace.Choice | Events.WorkspaceChoice) =>
  choice === "worktree" || (typeof choice === "object" && !("path" in choice));

/** The states of a run that has not ended: it holds its thread's slot. */
export const OPEN_STATES: ReadonlyArray<Events.RunState> = [
  "queued",
  "running",
  "waiting_children",
  "waiting",
  "paused",
];

/** A lease is live while it has not expired. */
const liveLease = (tx: Store.Tx, run: string) =>
  Effect.map(tx.runs.lease(run), (lease) =>
    Option.isSome(lease) && lease.value.expiresAt > tx.now
      ? Option.some(lease.value)
      : Option.none(),
  );

/** A cancel, as its events and its outbox row have it. */
export const cancelFields = (cancel: Cancel) => ({
  ...(cancel.by === undefined ? {} : { by: cancel.by }),
  ...(cancel.reason === undefined ? {} : { reason: cancel.reason }),
  ...(cancel.supersededBy === undefined ? {} : { supersededBy: cancel.supersededBy }),
});

/** Who Nest acts as for what follows from something else: a cancel's cascade. */
export const SYSTEM: Events.Actor = { kind: "system", id: "nest" };

/**
 * Cancels a run in a transaction: at once when no worker holds it (queued, paused, waiting, or its
 * worker's lease ran out), and otherwise by asking the worker, through the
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
  if (Option.isNone(lease) || run.state === "waiting_children" || run.state === "waiting") {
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

/** The run that caused a run (`Events.causeOf`). */
export const causeOf = (run: Store.Run): string | undefined => Events.causeOf(run.origin);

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
    yield* Follows.onRunsCancelled(tx, owners);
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
  ...(run.worktree === undefined ? {} : { worktree: run.worktree }),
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

/** Whether a run stands for one on another machine, by its agent's name (`Elsewhere`). */
const isElsewhere = (agent: string) => agent.includes("@");

/**
 * What follows a run's end, in the transaction that ended it: its own wait and resume rows go;
 * a cancel cascades to its descendants; a run waiting on it whose wait is now met is resumed (an
 * outbox row for the worker); a child started with `notify` is delivered to its parent's thread;
 * a thread that follows it is told (`Follows`);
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
    `interrupt:${id}`,
    `timeout:${id}`,
  ]) {
    const row = yield* tx.outbox.byKey(key);
    if (Option.isSome(row)) {
      yield* tx.outbox.remove(row.value.id);
    }
  }
  yield* tx.waits.clear(id);
  // One that stands for a run on another machine: that one is cancelled too, once it hears of it.
  if (run.state === "cancelled" && isElsewhere(run.agent)) {
    yield* tx.outbox.add({
      kind: "machine.cancel",
      payload: { run: id },
      dedupeKey: `machine:${id}`,
    });
  }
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
  // Those who wait for it, or for its thread, to be over.
  yield* Follows.look(tx);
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
  /** The model's settings beside the effort, by their `id`. */
  readonly modelOptions: Readonly<Record<string, Models.OptionValue>> | undefined;
  readonly mode: string | undefined;
  readonly permissions: Harness.Permissions;
  readonly attachments: ReadonlyArray<Harness.Attachment>;
  /** The run's own data, as JSON. */
  readonly runData: unknown;
  readonly actor: Events.Actor;
  readonly project: string;
  readonly turnTimeout: number | undefined;
  readonly idleTimeout: number | undefined;
  readonly maxPause: number | undefined;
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
const isBudget = Schema.is(Events.Budget);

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
  const { model: ref, options: settings } = checked;
  yield* rt.store.transaction((tx) =>
    Lineups.set(tx, Lineups.DEFAULT, {
      models: [ref],
      ...(settings === undefined ? {} : { options: settings }),
    }),
  );
  return checked;
});

/** Saves the models a person marked, in order; gives them as they were saved. */
export const setFavorites = Effect.fn("Nest.models.setFavorites")(function* (
  rt: Runtime,
  refs: ReadonlyArray<string>,
) {
  // Only that each is one: a favourite stays while its harness is away.
  if (refs.length > 0) {
    yield* Agents.parseModels(Agents.DEFAULT, refs);
  }
  return yield* rt.store.transaction((tx) =>
    Effect.andThen(Lineups.setFavorites(tx, refs), Lineups.favorites(tx)),
  );
});

/** Saves a list of models by a name; gives it as it was saved. */
export const setModels = Effect.fn("Nest.models.set")(function* (
  rt: Runtime,
  name: string,
  entries: ReadonlyArray<Models.Entry>,
) {
  const models = yield* Agents.checkLineup(rt.harnesses, rt.catalog, name, entries);
  yield* rt.store.transaction((tx) => Lineups.set(tx, name, { models }));
  return models;
});

/**
 * What of a dispatch only an agent takes, for one of a job: the first it has. A job runs on no
 * harness, so access given to it would hold nothing; one another run caused is held by its ceiling,
 * which its own agents are under.
 */
const agentOnly = (options: DispatchOptions, called: boolean): string | undefined =>
  (called && options.access !== undefined ? "access" : undefined) ??
  (called && options.permissions !== undefined ? "permissions" : undefined) ??
  (
    [
      "model",
      "models",
      "options",
      "tools",
      "instructions",
      "context",
      "mode",
      "mcpServers",
      "workspace",
      "ref",
      "cwd",
    ] as const
  ).find((name) => options[name] !== undefined);

/** Checks a dispatch: the agent, its models and access, attachments, workspace, ref, toolkits. */
export const prepare = Effect.fn("Nest.prepare")(function* (
  rt: Runtime,
  agentOrName: Agent.Any | string | undefined,
  options: DispatchOptions,
  /** What the run that causes this one may do; `undefined` for a caller's own dispatch. */
  cause?: Events.Ceiling,
): Effect.fn.Return<Plan, DispatchError> {
  const ceiling = cause ?? options.ceiling;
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
  const job = agent.job !== undefined;
  const refused = job ? agentOnly(options, cause === undefined) : undefined;
  if (refused !== undefined) {
    return yield* new InvalidDispatch({
      reason: "not_an_agent",
      agent: agent.name,
      issues: `it takes no ${refused}`,
    });
  }
  if (!job) {
    // What another process changed of the providers is there before one is looked for.
    yield* rt.providers.sync;
  }
  const { models, options: modelOptions } = job
    ? { models: [], options: undefined }
    : yield* Agents.modelsFor(
        rt.harnesses,
        rt.catalog,
        agent,
        { model: options.model, options: options.options, models: options.models },
        rt.config.models,
        (name) => Lineups.get(rt.store, name),
      );
  const mode = yield* modeOf(agent.name, options.mode, modelOptions, options.options);
  const servers = Agents.mcpServersProblem(options.mcpServers ?? []);
  if (servers !== undefined) {
    return yield* new InvalidDispatch({
      reason: "invalid_mcp_servers",
      agent: agent.name,
      issues: servers,
    });
  }
  const permissions =
    ceiling?.permissions === "ask" ? "ask" : (options.permissions ?? agent.permissions);
  if (!job) {
    yield* Agents.checkAccess(rt.harnesses, agent, models, permissions);
  }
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
  if ([options.budget, agent.budget].some((each) => each !== undefined && !isBudget(each))) {
    return yield* new InvalidDispatch({
      reason: "invalid_budget",
      agent: agent.name,
      issues: "a budget is { cost?, tokens? }: US dollars and tokens, each more than 0.",
    });
  }
  const attachments = yield* attachmentsOf(rt, agent.name, options.attachments);
  const runData = yield* Agents.runDataFor(agent, options.runData);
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
    modelOptions: Models.settingsOf(modelOptions),
    mode,
    permissions,
    attachments,
    runData,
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
    maxPause:
      options.maxPause === undefined
        ? undefined
        : Duration.toMillis(Duration.fromInputUnsafe(options.maxPause)),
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
  // A thread whose files are being put back takes no message until they are.
  if (
    thread !== undefined &&
    (yield* rollbackHolds(tx, tx.now)).some((hold) => hold.thread === thread?.id)
  ) {
    return yield* new ThreadError({ thread: thread.id, reason: "busy" });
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
      : yield* Steers.lastRefOf(tx, thread));
  const previousRun = thread?.lastRun;
  // A run another led to is under the budget of its tree's root.
  const isRoot = !("rootRun" in origin) || origin.rootRun === undefined;
  const budget = isRoot ? Budget.lower(agent.budget, options.budget) : undefined;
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
      ...(options.restrictCwd === true ? { restrictCwd: true } : {}),
      ...(workspace === undefined ? {} : { workspace: Workspace.recorded(workspace) }),
      ...(runRef === undefined ? {} : { ref: runRef }),
      ...(plan.turnTimeout === undefined ? {} : { turnTimeout: plan.turnTimeout }),
      ...(plan.idleTimeout === undefined ? {} : { idleTimeout: plan.idleTimeout }),
      ...(plan.maxPause === undefined ? {} : { maxPause: plan.maxPause }),
      ...(options.toolkits === undefined ? {} : { toolkits: options.toolkits }),
      ...(extra.limits === undefined ? {} : { limits: extra.limits }),
      ...(budget === undefined ? {} : { budget }),
      ...(extra.notify === true ? { notify: true } : {}),
      ...(options.instructions === undefined || options.instructions.trim() === ""
        ? {}
        : { instructions: options.instructions.trim() }),
      ...(options.instructionsMode === undefined
        ? {}
        : { instructionsMode: options.instructionsMode }),
      ...(options.context === undefined || options.context.trim() === ""
        ? {}
        : { context: options.context.trim() }),
      ...(plan.runData === undefined ? {} : { runData: plan.runData }),
      ...(plan.mode === undefined ? {} : { mode: plan.mode }),
      ...(plan.modelOptions === undefined ? {} : { modelOptions: plan.modelOptions }),
      ...(options.mcpServers === undefined || options.mcpServers.length === 0
        ? {}
        : { mcpServers: options.mcpServers }),
      ...(options.checkpoints === undefined ? {} : { checkpoints: options.checkpoints }),
      ...(plan.access === undefined ? {} : { access: plan.access }),
      ...(plan.ceiling === undefined ? {} : { ceiling: plan.ceiling }),
      ...(plan.tools.length === 0 ? {} : { tools: plan.tools.map((tool) => tool.name) }),
    }),
  ]);
  const run = yield* tx.runs.get(id);
  if (Option.isNone(run)) {
    return yield* Effect.die(new Error(`run ${id} was not folded`));
  }
  if (options.notify !== undefined) {
    yield* Follows.make(tx, {
      runs: [id],
      thread: options.notify.thread,
      message: options.notify.message,
      createdBy: actor,
    }).pipe(
      Effect.catchTag("FollowError", (error) =>
        Effect.fail(
          new InvalidDispatch({
            reason: "invalid_notify",
            agent: agent.name,
            issues: error.issues ?? error.message,
          }),
        ),
      ),
    );
  }
  return { run: run.value, created: true } satisfies Dispatched;
});

/**
 * Writes a run that goes on as `last`, the last of its thread, did: with its models, its access
 * and all else its dispatch gave, so that it is in the same session.
 */
export const goOn = Effect.fnUntraced(function* (
  tx: Store.Tx,
  last: Store.Run,
  next: {
    readonly id: string;
    readonly origin: Events.Origin;
    readonly input: Events.TurnInput;
    /** The names of the tools it has of `last`'s dispatch. */
    readonly tools: ReadonlyArray<string>;
  },
) {
  const {
    models,
    permissions,
    cwd,
    restrictCwd,
    workspace,
    ref,
    turnTimeout,
    idleTimeout,
    maxPause,
    toolkits,
    limits,
    instructions,
    instructionsMode,
    context,
    runData,
    mode,
    modelOptions,
    mcpServers,
    checkpoints,
    access,
    ceiling,
  } = last;
  yield* tx.append(Events.runStream(next.id), [
    Events.encode({
      type: "run.started",
      run: next.id,
      thread: last.thread,
      project: last.project,
      agent: last.agent,
      previousRun: last.id,
      origin: next.origin,
      input: next.input,
      models,
      permissions,
      ...(cwd === undefined ? {} : { cwd }),
      ...(restrictCwd === undefined ? {} : { restrictCwd }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(ref === undefined ? {} : { ref }),
      ...(turnTimeout === undefined ? {} : { turnTimeout }),
      ...(idleTimeout === undefined ? {} : { idleTimeout }),
      ...(maxPause === undefined ? {} : { maxPause }),
      ...(toolkits === undefined ? {} : { toolkits }),
      ...(limits === undefined ? {} : { limits }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(instructionsMode === undefined ? {} : { instructionsMode }),
      ...(context === undefined ? {} : { context }),
      ...(runData === undefined ? {} : { runData }),
      ...(mode === undefined ? {} : { mode }),
      ...(modelOptions === undefined ? {} : { modelOptions }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(checkpoints === undefined ? {} : { checkpoints }),
      ...(access === undefined ? {} : { access }),
      ...(ceiling === undefined ? {} : { ceiling }),
      ...(next.tools.length === 0 ? {} : { tools: next.tools }),
    }),
  ]);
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

/** The kind of the outbox row that asks the worker to compact a thread's context. */
export const COMPACT = "thread.compact";

// --- rollback reservations -----------------------------------------------------------------------

/**
 * The kind of the outbox row a rollback holds while it puts files back: no worker claims it, and
 * while it is there, no run of its thread is dispatched, and no run of its thread or of its
 * workspace starts. It holds until `expiresAt`, should its process stop before it lets go.
 */
export const ROLLBACK = "thread.rollback";

export const RollbackHold = Schema.Struct({
  thread: Schema.String,
  /** The directory whose files go back, its symbolic links resolved. */
  path: Schema.optional(Schema.String),
  /** Epoch milliseconds. */
  expiresAt: Schema.Number,
});
export type RollbackHold = typeof RollbackHold.Type;

const decodeHold = Schema.decodeUnknownOption(RollbackHold);

/** The key of a thread's rollback row: one rollback of a thread at a time. */
export const rollbackKey = (thread: string) => `rollback:${thread}`;

/** The rollbacks under way, as the store has them at `now`. */
export const rollbackHolds = (reads: Pick<Store.Reads, "outbox">, now: number) =>
  Effect.map(reads.outbox.list({ kind: ROLLBACK }), (rows) =>
    rows.flatMap((row) =>
      Option.toArray(decodeHold(row.payload)).filter((hold) => hold.expiresAt > now),
    ),
  );

/** A directory with its symbolic links resolved, as far as it exists. */
export const realDirectory = (dir: string): string => {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
};

/**
 * The canonical Git working-tree root containing `dir`, or `realDirectory(dir)` when `dir` is not
 * inside a Git working tree. Used for rollback reservations because a restore rewrites the whole
 * working tree, not just one subdirectory of it.
 */
export const workingTreeRoot = (dir: string): string => {
  const real = realDirectory(dir);
  let current = real;
  for (;;) {
    if (existsSync(NodePath.join(current, ".git"))) {
      return current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return real;
    }
    current = parent;
  }
};

/**
 * Whether a run must wait for a rollback: one of its thread's, or of the directory it works in.
 * Read in the transaction that would start it.
 */
export const heldBack = Effect.fnUntraced(function* (
  rt: Omit<Runtime, "local">,
  tx: Store.Tx,
  run: Store.Run,
) {
  const holds = yield* rollbackHolds(tx, tx.now);
  if (holds.length === 0) {
    return false;
  }
  if (holds.some((hold) => hold.thread === run.thread)) {
    return true;
  }
  const paths = new Set(holds.flatMap((hold) => (hold.path === undefined ? [] : [hold.path])));
  const named = rt.agents.get(run.agent);
  const thread = Option.getOrUndefined(yield* tx.threads.get(run.thread));
  if (paths.size === 0 || named === undefined || thread === undefined) {
    return false;
  }
  const place = yield* Agents.placeOf(
    Agents.effective(named, run),
    { root: rt.config.root, path: Context.get(rt.services, Path.Path) },
    thread,
    run,
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (place === undefined) {
    return false;
  }
  if (paths.has(workingTreeRoot(place.path))) {
    return true;
  }
  return run.cwd !== undefined && paths.has(workingTreeRoot(NodePath.resolve(place.path, run.cwd)));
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

/**
 * Ends a run's turn in progress where it is, from any process: the run ends with what its agent
 * had said (`succeeded`, or `NoResult` where it owes a typed result), its children go on, and
 * the thread's next message goes on in the same session. Waits (a while at most) for that.
 * Whether there was a turn to end: a run that is queued, paused, waiting for its children or
 * ended is left as it is.
 */
export const interrupt = Effect.fn("Nest.interrupt")(function* (
  rt: Runtime,
  id: string,
  options: { readonly actor?: Events.Actor; readonly reason?: string } = {},
) {
  const by = options.actor ?? rt.config.actor;
  const known = yield* rt.store.runs.get(id);
  if (Option.isSome(known) && rt.agents.get(known.value.agent)?.job !== undefined) {
    // A job has no turn.
    return false;
  }
  // Where this process runs its turn, the turn records the request itself, fenced on its lease.
  if (!(yield* rt.local.interrupt(id, { by, reason: options.reason }))) {
    const asked = yield* Store.keyNotTaken(
      rt.store.transaction((tx) =>
        Effect.gen(function* () {
          const run = yield* tx.runs.get(id);
          if (Option.isNone(run)) {
            return yield* new UnknownRun({ run: id });
          }
          // One whose worker is gone is the next worker's to recover; one this process works
          // has no turn in progress, or it would have taken the interrupt above.
          const lease = yield* liveLease(tx, id);
          if (
            run.value.state !== "running" ||
            Option.isNone(lease) ||
            lease.value.owner === rt.local.owner
          ) {
            return false;
          }
          const dedupeKey = `interrupt:${id}`;
          if (Option.isNone(yield* tx.outbox.byKey(dedupeKey))) {
            const payload = {
              by,
              ...(options.reason === undefined ? {} : { reason: options.reason }),
            };
            yield* tx.append(Events.runStream(id), [
              { type: "run.interrupt_requested", ...payload },
            ]);
            yield* tx.outbox.add({
              kind: "run.interrupt",
              payload: { run: id, ...payload },
              dedupeKey,
            });
          }
          return true;
        }),
      ),
    );
    if (!asked) {
      return false;
    }
  }
  yield* settled(rt, id);
  return true;
});

export interface SteerOptions {
  readonly attachments?: ReadonlyArray<Harness.Attachment>;
  readonly actor?: Events.Actor;
  /**
   * The caller's name for this steer, one per run: asking again with it, from any process, is
   * the same steer, whose outcome it gives, whatever came of it.
   */
  readonly idempotencyKey?: string;
  /**
   * What becomes of it when no turn takes it. By default it is the thread's next message
   * (`queued`); with `false` it is dropped (`not_taken`), for a message that is worth nothing
   * once the turn is over.
   */
  readonly queue?: boolean;
}

/** What came of a steer, with its id; see `Steers` for when it is which. */
export type Steered =
  | { readonly outcome: "accepted"; readonly steer: string }
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Store.Run }
  | { readonly outcome: "not_taken"; readonly steer: string; readonly reason: string }
  | { readonly outcome: "uncertain"; readonly steer: string }
  | { readonly outcome: "cancelled"; readonly steer: string };

/**
 * Asks for a message to be added to a run's turn in progress, from any process, and waits for
 * what came of it: the store's worker hands it to the turn, and where no turn takes it, it is
 * the thread's next message, held to all the run was, or, with `queue: false`, nothing.
 */
export const steer = Effect.fnUntraced(function* (
  rt: Runtime,
  run: Store.Run,
  text: string,
  options: SteerOptions = {},
): Effect.fn.Return<Steered, DispatchError> {
  if (rt.agents.get(run.agent)?.job !== undefined) {
    return yield* new InvalidDispatch({
      reason: "not_an_agent",
      agent: run.agent,
      thread: run.thread,
      issues: "it has no turn to steer",
    });
  }
  const attachments = yield* attachmentsOf(rt, run.agent, options.attachments);
  const steer = yield* Steers.ask(rt.store, run, {
    input: { kind: "steer", text, ...(attachments.length === 0 ? {} : { attachments }) },
    by: options.actor ?? rt.config.actor,
    idempotencyKey: options.idempotencyKey,
    queue: options.queue,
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
  if (steer.status === "not_taken") {
    return { outcome: "not_taken", steer: steer.id, reason: steer.reason ?? "no_turn" };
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

const decodeAnswer = Schema.decodeUnknownEffect(Harness.RequestAnswer);
const decodeQuestions = Schema.decodeUnknownOption(Harness.QuestionRequest);

/** What is wrong with the answers to a question request, if anything. */
const answersProblem = (
  asked: Harness.QuestionRequest,
  { answers, cancelled }: Harness.QuestionAnswer,
): string | undefined => {
  const known = new Map(asked.questions.map((question) => [question.id, question]));
  for (const [id, given] of Object.entries(answers)) {
    const question = known.get(id);
    if (question === undefined) {
      return `it has no question "${id}" (it has ${[...known.keys()].join(", ")}).`;
    }
    const each = typeof given === "string" ? [given] : given;
    if (each.length > 1 && question.multiSelect !== true) {
      return `question "${id}" takes one answer.`;
    }
    const offered = question.options ?? [];
    const other = each.find((text) => !offered.some((option) => option.id === text));
    if (other !== undefined && offered.length > 0 && question.allowFreeText !== true) {
      return `question "${id}" does not offer "${other}" (it offers ${offered.map((option) => option.id).join(", ")}).`;
    }
  }
  const missing = asked.questions.find(({ id }) => !Object.hasOwn(answers, id));
  return missing === undefined || cancelled === true
    ? undefined
    : `question "${missing.id}" has no answer (decline them all with cancelled: true).`;
};

/** An answer checked against what its request asks, as the store keeps it. */
const checkAnswer = (request: Store.Request, response: unknown) => {
  const invalid = (issues?: string) =>
    new InvalidAnswer({
      request: request.id,
      kind: request.kind,
      ...(issues === undefined ? {} : { issues }),
    });
  return decodeAnswer(response).pipe(
    Effect.mapError((error) => invalid(error.message)),
    Effect.flatMap((decoded): Effect.Effect<Harness.RequestAnswer, InvalidAnswer> => {
      if (request.kind === "approval") {
        return Harness.isDecision(decoded) ? Effect.succeed(decoded) : Effect.fail(invalid());
      }
      if (!Harness.isQuestionAnswer(decoded)) {
        return Effect.fail(invalid());
      }
      const asked = Option.getOrUndefined(decodeQuestions(request.payload));
      const problem = asked === undefined ? undefined : answersProblem(asked, decoded);
      return problem === undefined ? Effect.succeed(decoded) : Effect.fail(invalid(problem));
    }),
  );
};

/**
 * Answers an open request, from any process: the worker waiting for it reads the answer. An
 * approval takes a `Decision`, a question a `QuestionAnswer` to its questions.
 */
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
            response: yield* checkAnswer(found.value, response),
            by: options.actor ?? rt.config.actor,
          }),
        ]);
        // A job that waits for it holds nothing: the worker takes it up again.
        const run = Option.getOrUndefined(yield* tx.runs.get(found.value.run));
        if (run?.waiting?.requests?.includes(request) === true) {
          yield* tx.outbox.add({
            kind: "run.resume",
            payload: { run: run.id, wait: run.waiting.wait, reason: "answer" },
            dedupeKey: `children:${run.id}`,
          });
        }
      }),
    ),
  );
});

/**
 * Disables the schedules of a thread, and drops the follows that would tell it, in the transaction
 * that archives or deletes it.
 */
const onThreadGone = (tx: Store.Tx, thread: string) =>
  Effect.gen(function* () {
    for (const schedule of yield* tx.schedules.list({ thread, enabled: true })) {
      yield* Executions.stop(tx, schedule, "thread", `thread ${thread} was archived or deleted.`);
    }
    yield* Follows.onThreadGone(tx, thread);
  });

/** A thread in a transaction; fails for no such thread, or a deleted one. */
export const threadIn = Effect.fnUntraced(function* (tx: Store.Tx, thread: string) {
  const found = yield* tx.threads.get(thread);
  if (Option.isNone(found)) {
    return yield* new ThreadError({ thread, reason: "not_found" });
  }
  if (found.value.deletedAt !== undefined) {
    return yield* new ThreadError({ thread, reason: "deleted" });
  }
  return found.value;
});

/** Gives a thread another title. */
export const rename = Effect.fn("Nest.rename")(function* (
  rt: Runtime,
  thread: string,
  title: string,
  options: { readonly actor?: Events.Actor } = {},
) {
  yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        if ((yield* threadIn(tx, thread)).title !== title) {
          yield* tx.append(Events.threadStream(thread), [
            Events.encode({
              type: "thread.titled",
              title,
              by: options.actor ?? rt.config.actor,
            }),
          ]);
        }
      }),
    ),
  );
});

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
        if ((yield* threadIn(tx, thread)).archived === archived) {
          return;
        }
        yield* tx.append(Events.threadStream(thread), [
          Events.encode({
            type: archived ? "thread.archived" : "thread.unarchived",
            by: options.actor ?? rt.config.actor,
          }),
        ]);
        if (archived) {
          yield* onThreadGone(tx, thread);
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
        yield* onThreadGone(tx, thread);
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
