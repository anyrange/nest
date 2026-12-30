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
import * as Struct from "effect/Struct";

import * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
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
import { definedOf } from "./definedOf.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import * as Follows from "./Follows.ts";
import * as Harness from "./Harness.ts";
import * as History from "./History.ts";
import * as Lineups from "./Lineups.ts";
import * as Models from "./Models.ts";
import type { Cancel, Runtime } from "./Runtime.ts";
import * as Schemas from "./Schemas.ts";
import * as Steers from "./Steers.ts";
import * as Tracing from "./Tracing.ts";
import * as Store from "./Store.ts";
import * as TimeLimits from "./TimeLimits.ts";
import * as Tool from "./Tool.ts";
import * as Workspace from "./Workspace.ts";

/** The options both shapes take alike: no Effect type here. */
export interface PlainDispatchOptions<D = unknown, E = unknown> extends Preset.RunOptions {
  /**
   * The thread, by its id (`thr_...`): the next message of it. Messages on one thread run one
   * at a time, in order. Give it, or `key`, or neither for a new thread.
   */
  readonly thread?: string;
  /**
   * The thread by a key of the caller's, unique in a project (a GitHub issue's
   * `github:owner/repo#12`): the thread that has it, or a new one that takes it.
   */
  readonly key?: string;
  /** The project a new thread is in, and where a key is looked up. Default: Nest's. */
  readonly project?: string;
  readonly message: string;
  /**
   * What the message refers to or carries: files (by `path`, from the agent's working directory
   * when relative), resources (by `url`), bytes Nest keeps (by the `id` `attachments.put` gave),
   * or the bytes themselves (`data`, in base64), which the run's log then holds. A provider that
   * takes them gets them in its own form; for any other they are listed in the message's text.
   */
  readonly attachments?: ReadonlyArray<Harness.Attachment>;
  /** The thread's title, when this dispatch creates it (or to rename it). Default: the message. */
  readonly title?: string;
  /**
   * The thread's creation data, for a preset with a `data` schema, in the schema's input form:
   * recorded when this dispatch creates the thread, and ignored on every later one.
   */
  readonly data?: D;
  /**
   * This run's own data, for a preset with a `runData` schema, in the schema's input form:
   * recorded with the run, and given to its tools and its check, never to the model. Where `data`
   * is the thread's and never changes, each dispatch gives its own.
   */
  readonly runData?: E;
  /** Where the agent works, from the workspace's directory. */
  readonly cwd?: string;
  /** The commit, branch or tag the run's worktree is put at. A later run goes on at the last. */
  readonly ref?: string;
  /**
   * What the host knows of the moment (the file open, what is selected), for the agent to read
   * with this message alone: facts, not rules, and recorded with the run. It never makes the
   * thread begin a new session.
   */
  readonly context?: string;
  /**
   * Begins a new session with the provider, told nothing of the thread's runs before it: for a
   * message that has nothing to do with them.
   */
  readonly freshContext?: boolean;
  /**
   * The most the run, and what it causes, may do, whatever else says: for a host that passes on
   * what somebody else asks for. It lowers the access, approvals and toolkits, and never raises
   * them.
   */
  readonly ceiling?: Events.Ceiling;
  /**
   * Tools for this run, beside its preset's. They run in this process, so only one that is the
   * store's worker takes them; a run another process takes up later fails without them.
   */
  readonly tools?: ReadonlyArray<Tool.Tool>;
  /**
   * A second dispatch with the same key in the project (and thread, when it names one) gets the
   * first one's run instead of a new one, unless that run failed or was cancelled. A blank key is
   * no key.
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
   * over its preset's: `{ delegation: true }`.
   */
  readonly toolkits?: Preset.Toolkits;
  /**
   * A thread to tell once this run has ended, however it does: its next message says what came of
   * it, after `message`. It is a follow (`nest.follows`) made with the run.
   */
  readonly notify?: { readonly thread: string; readonly message?: string | undefined };
}

/**
 * A dispatch. `R` is the schema of the result it asks for, where it asks for one itself, and `A`
 * what the run then comes to.
 */
export interface DispatchOptions<
  D = unknown,
  E = unknown,
  R extends Schemas.Result | undefined = Schemas.Result | undefined,
  A = unknown,
>
  extends PlainDispatchOptions<D, E>, Preset.TimeOptions {
  /**
   * The result the agent must answer with, instead of its preset's: an Effect Schema, a Standard
   * Schema (Zod, Valibot, ArkType) or a JSON Schema. It goes through the `submit_result` tool, or
   * the provider's own structured output.
   */
  readonly result?: R;
  /**
   * Checks the result, in this process, instead of the preset's check. Like `tools`, it is only
   * for the store's worker, and is gone for another process.
   */
  readonly check?: Preset.Check<A, unknown>;
  /**
   * Keeps `cwd` inside the workspace with symbolic links resolved: the run fails where it leads
   * out. For a caller that may not raise access (HTTP without `raiseAccess`).
   */
  readonly restrictCwd?: boolean;
  /**
   * `false` refuses a dispatch whose run would have more than its preset's own access: for a caller
   * that passes on what somebody else asks for (HTTP without `raiseAccess`). Default `true`.
   */
  readonly raiseAccess?: boolean;
  /** Where the run works, instead of the thread's or the preset's. */
  readonly workspace?: Workspace.Choice;
  /**
   * How long the run may work, from its start: past it, it is cancelled, with the reason `timeout`.
   * Time paused for a usage limit does not count. Default: as long as it takes.
   */
  readonly timeout?: Duration.Input;
  /**
   * Tells the agent, once the run has worked for `after`, what `message` says: to hand in what it
   * has. The turn goes on with it, as with a steer. Counted as `timeout` is, and shorter.
   */
  readonly wrapUp?: { readonly after: Duration.Input; readonly message: string };
}

/** The preset and options of a dispatch's arguments: `(preset, options)`, or `(options)`. */
export const argumentsOf = <O extends { readonly message: string }>(
  first: Preset.Any | string | O | undefined,
  second: O | undefined,
): readonly [Preset.Any | string | undefined, O | { readonly message: string }] =>
  first === undefined || typeof first === "string" || Preset.isPreset(first)
    ? [first, second ?? { message: "" }]
    : [undefined, first];

/** What a dispatch wrote: the run, new or the idempotency key's. */
export interface Dispatched {
  readonly run: Store.Run;
  readonly created: boolean;
  /** Reads its result, where the dispatch asked for one of its own. */
  readonly result?: Schemas.Codec;
}

const decodeQuestions = Schema.decodeUnknownOption(Harness.QuestionRequest);
const decodeAttachments = Schema.decodeUnknownEffect(Schema.Array(Harness.Attachment));

/** The most attachments one message carries, each reference to the same one counted. */
const MAX_ATTACHMENTS = 32;

/** The most bytes one message's attachments hold in all, decoded: those given and those kept. */
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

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
  preset: string | undefined,
  given: ReadonlyArray<Harness.Attachment> = [],
): Effect.fn.Return<ReadonlyArray<Harness.Attachment>, InvalidDispatch> {
  const invalid = (issues: string, cause?: unknown) =>
    new InvalidDispatch({
      reason: "invalid_attachments",
      ...(preset === undefined ? {} : { preset }),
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

/** The states of a run that has not ended: it holds its thread's slot. */
export const OPEN_STATES: ReadonlyArray<Events.RunState> = Follows.OPEN;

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
  given: Store.Run,
  cancel: Cancel,
): Effect.fn.Return<boolean, Store.StoreError | Store.ThreadKeyTaken> {
  // As it is now: the cancel of another run in this transaction may have ended it.
  const run = Option.getOrElse(yield* tx.runs.get(given.id), () => given);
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

/**
 * The runs a run caused, and those they caused, whatever their state: its children, the runs
 * its schedules fired and its children's notify deliveries, down its tree.
 */
const descendantsOf = (tx: Store.Tx, run: Store.Run) =>
  Effect.map(tx.runs.list({ rootRun: run.rootRun }), (tree) => {
    const byId = new Map(tree.map((each) => [each.id, each]));
    const below = (each: Store.Run): boolean => {
      let cause = Events.causeOf(each.origin);
      for (let step = 0; cause !== undefined && step <= tree.length; step++) {
        if (cause === run.id) {
          return true;
        }
        const next = byId.get(cause);
        cause = next === undefined ? undefined : Events.causeOf(next.origin);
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
        yield* cancelIn(tx, each, {
          by: SYSTEM,
          reason: "parent_cancelled",
          supersededBy: undefined,
        });
      }
    }
  });

// --- children --------------------------------------------------------------------------------------

/** How a child ended, as its parent is told. */
const outcomeOf = (run: Store.Run, title: string | undefined): Events.ChildOutcome => ({
  run: run.id,
  thread: run.thread,
  ...(title === undefined ? {} : { title }),
  ...(run.preset === undefined ? {} : { preset: run.preset }),
  ...(run.job === undefined ? {} : { job: run.job }),
  state: Events.isSettled(run.state) ? run.state : "interrupted",
  ...(run.text === undefined ? {} : { text: run.text }),
  ...(run.output === undefined ? {} : { output: run.output }),
  ...(run.state === "failed" ? { error: storedErrorMessage(run.error) } : {}),
  ...(run.state === "cancelled" && run.cancelReason !== undefined
    ? { error: `cancelled: ${run.cancelReason}` }
    : {}),
  ...(run.worktree === undefined ? {} : { worktree: run.worktree }),
});

/** What ended runs came to, each by the title of its thread. */
export const outcomesOf = (tx: Store.Reads | Store.Tx, runs: ReadonlyArray<Store.Run>) =>
  Effect.forEach(runs, (run) =>
    Effect.map(tx.threads.get(run.thread), (thread) =>
      outcomeOf(run, Option.getOrUndefined(thread)?.title),
    ),
  );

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

/** The input that resumes a run after its wait: what has ended or asks, and what still runs. */
export const childrenInput = (
  tx: Store.Tx,
  wait: string,
  mode: "all" | "any",
  targets: ReadonlyArray<Store.Run>,
  asking: ReadonlyArray<Events.ChildQuestion> = [],
) =>
  Effect.map(
    outcomesOf(
      tx,
      targets.filter(({ state }) => Events.isSettled(state)),
    ),
    (settled): Extract<Events.TurnInput, { readonly kind: "children" }> => ({
      kind: "children",
      wait,
      mode,
      settled,
      running: targets.flatMap(({ id, state }) => (Events.isSettled(state) ? [] : [id])),
      ...(asking.length === 0 ? {} : { asking }),
    }),
  );

/** The runs of these ids, as the transaction has them. */
export const runsIn = (tx: Store.Tx, ids: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(ids, (id) =>
      // One that cannot be read is as one that is gone: whoever waits for the others is not held up.
      tx.runs.get(id).pipe(Effect.catchIf(Store.isDamaged, () => Effect.succeedNone)),
    ),
    (found) => found.flatMap((run) => (Option.isSome(run) ? [run.value] : [])),
  );

/** Whether a run stands for one on another machine, by its job's name (`Elsewhere`). */
export const isElsewhere = (run: Pick<Store.Run, "job">): boolean =>
  run.job?.includes("@") === true;

// --- what children ask -----------------------------------------------------------------------------

/** The question's `id` an approval of a run on another machine is asked as here. */
export const DECISION = "decision";

/**
 * Whether a request is one the run that started this one may answer: a question. An approval is for
 * a person, one of a run on another machine too, which is asked here as a question.
 */
export const isForParent = (
  run: Store.Run,
  request: Pick<Store.Request, "kind" | "payload">,
): boolean =>
  request.kind === "question" &&
  !(
    isElsewhere(run) &&
    Option.match(decodeQuestions(request.payload), {
      onNone: () => true,
      onSome: ({ questions }) => questions.some(({ id }) => id === DECISION),
    })
  );

/** What a child asks, as its parent is told. */
export const questionOf = (
  child: Store.Run,
  request: Pick<Store.Request, "id" | "payload">,
): Events.ChildQuestion => ({
  run: child.id,
  thread: child.thread,
  request: request.id,
  asked: request.payload,
});

const isResumed = Schema.is(Events.RunResumed);

/** What a run was told of its children when it went on: who ended, by run, and what was asked. */
export const toldOf = (reads: Pick<Store.Reads, "stream">, run: string) =>
  Effect.map(reads.stream(Events.runStream(run)), (events) => {
    const inputs = events.flatMap(({ event }) =>
      isResumed(event) && event.input?.kind === "children" ? [event.input] : [],
    );
    return {
      outcomes: new Set(inputs.flatMap(({ settled }) => settled.map((child) => child.run))),
      questions: new Set(inputs.flatMap(({ asking = [] }) => asking.map(({ request }) => request))),
    };
  });

/** What the targets of a run's wait ask now that it was not told of yet. */
export const askingOf = Effect.fnUntraced(function* (
  tx: Store.Tx,
  run: string,
  targets: ReadonlyArray<Store.Run>,
) {
  const open: Array<Events.ChildQuestion> = [];
  for (const target of targets) {
    if (Events.isSettled(target.state)) {
      continue;
    }
    for (const request of yield* tx.requests.list({ run: target.id, status: "open" })) {
      if (isForParent(target, request)) {
        open.push(questionOf(target, request));
      }
    }
  }
  if (open.length === 0) {
    return open;
  }
  const told = yield* toldOf(tx, run);
  return open.filter(({ request }) => !told.questions.has(request));
});

/**
 * What follows a request a run opens, in the transaction that opened it: where the run that started
 * it may answer, that one is woken to. One that waits for it is resumed; one that does not is told
 * on its thread, as it is of a child's end.
 */
export const onAsked = Effect.fnUntraced(function* (tx: Store.Tx, id: string, request: string) {
  const run = Option.getOrUndefined(yield* tx.runs.get(id));
  const asked = Option.getOrUndefined(yield* tx.requests.get(request));
  if (run?.parentRun === undefined || asked === undefined || !isForParent(run, asked)) {
    return;
  }
  if (run.notify === true) {
    yield* tx.outbox.add({
      kind: "child.notify",
      payload: { child: id, parentRun: run.parentRun, request },
      dedupeKey: `asked:${request}`,
    });
    return;
  }
  for (const waiter of yield* tx.waits.waiters(id)) {
    const waiting = Option.getOrUndefined(yield* tx.runs.get(waiter.run));
    // A job looks at what it waits for itself, and answers nothing.
    if (waiting === undefined || waiting.job !== undefined) {
      continue;
    }
    yield* tx.waits.clear(waiter.run);
    yield* Follows.dropRow(tx, `wake:${waiter.run}`);
    yield* tx.outbox.add({
      kind: "run.resume",
      payload: { run: waiter.run, wait: waiter.wait, reason: "question" },
      dedupeKey: `children:${waiter.run}`,
    });
  }
});

/**
 * What follows a run's end, in the transaction that ended it: its own wait and resume rows go;
 * a cancel cascades to its descendants, and a job's end to the runs it no longer waits for; a run waiting on it whose wait is now met is resumed (an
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
    ...TimeLimits.keysOf(id),
  ]) {
    yield* Follows.dropRow(tx, key);
  }
  yield* tx.waits.clear(id);
  // One that stands for a run on another machine: that one is cancelled too, once it hears of it.
  if (run.state === "cancelled" && isElsewhere(run)) {
    yield* tx.outbox.add({
      kind: "machine.cancel",
      payload: { run: id },
      dedupeKey: `machine:${id}`,
    });
  }
  if (run.state === "cancelled") {
    yield* cascade(tx, id);
  } else if (run.job !== undefined) {
    // What its code had stopped waiting for: nobody is left to take what it comes to.
    for (const child of yield* tx.runs.list({ parentRun: id, states: OPEN_STATES })) {
      yield* cancelIn(tx, child, {
        by: SYSTEM,
        reason: "parent_ended",
        supersededBy: undefined,
      });
    }
  }
  for (const waiter of yield* tx.waits.waiters(id)) {
    const targets = yield* runsIn(tx, waiter.targets);
    if (!isMet(targets, waiter.mode, waiter.failFast)) {
      continue;
    }
    yield* tx.waits.clear(waiter.run);
    yield* Follows.dropRow(tx, `wake:${waiter.run}`);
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

/** A dispatch checked against Nest's presets, providers and toolkits, ready to be written. */
export interface Plan {
  readonly id: string;
  /** What it runs with: its preset (or its job, or the plain one), with the dispatch over it. */
  readonly spec: Presets.Named;
  /** The dispatch, over what its thread's last run had where it goes on as that one did. */
  readonly options: DispatchOptions;
  /** What of it is recorded as it is, beside what `write` reads from `options`. */
  readonly recorded: Pick<
    Store.Run,
    | "access"
    | "asChild"
    | "code"
    | "concurrency"
    | "idleTimeout"
    | "job"
    | "maxPause"
    | "onInterrupted"
    | "preset"
    | "result"
    | "resultRetries"
    | "runData"
    | "skills"
    | "timeout"
    | "tools"
    | "turnTimeout"
    | "wrapUp"
  >;
  readonly inline: Presets.Inline | undefined;
  readonly models: ReadonlyArray<Models.ModelRef>;
  readonly permissions: Harness.Permissions;
  readonly attachments: ReadonlyArray<Harness.Attachment>;
  readonly actor: Events.Actor;
  readonly project: string;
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
const isBudget = Schema.is(Events.Budget);

/** A dispatch's access, as recorded: a level alone is `{ level }`. */
const runAccessOf = (
  preset: string,
  given: DispatchOptions["access"],
): Effect.Effect<Events.RunAccess | undefined, InvalidDispatch> => {
  const access = Events.runAccessOf(given);
  return access === undefined || isRunAccess(access)
    ? Effect.succeed(access)
    : Effect.fail(
        new InvalidDispatch({
          reason: "invalid_access",
          preset,
          issues:
            'access is "none", "read", "workspace" or "full", or { level?, network?, shell?, enforce?, subagents? }.',
        }),
      );
};

/** Saves the model a dispatch runs on when nothing else names one; gives it as it was saved. */
export const setDefaultModel = Effect.fn("Nest.setDefaultModel")(function* (
  rt: Runtime,
  model: Models.ModelSelection,
) {
  const [checked = model] = yield* Presets.checkSaved(rt, [model]);
  yield* rt.store.transaction((tx) => Lineups.set(tx, Lineups.DEFAULT, { models: [checked] }));
  return checked;
});

/** Saves the models a person marked, in order; gives them as they were saved. */
export const setFavorites = Effect.fn("Nest.models.setFavorites")(function* (
  rt: Runtime,
  models: ReadonlyArray<Models.ModelSelection>,
) {
  // Only that each is one: a favourite stays while its provider is away.
  yield* Presets.checkSelections(models);
  return yield* rt.store.transaction((tx) =>
    Effect.andThen(Lineups.setFavorites(tx, models), Lineups.favorites(tx)),
  );
});

/** Saves a list of models by a name; gives it as it was saved. */
export const setModels = Effect.fn("Nest.models.set")(function* (
  rt: Runtime,
  name: string,
  given: ReadonlyArray<Models.ModelSelection>,
) {
  yield* Presets.checkListName(Presets.DEFAULT, name);
  const models = yield* Presets.checkSaved(rt, given);
  yield* rt.store.transaction((tx) => Lineups.set(tx, name, { models }));
  return models;
});

/**
 * What of a dispatch only a run of a model takes, for one of a job: the first it has. A job runs on
 * no provider, so access given to it would hold nothing; one another run caused is held by its
 * ceiling, which the runs it starts are under.
 */
const modelOnly = (options: DispatchOptions, called: boolean): string | undefined =>
  (called && options.access !== undefined ? "access" : undefined) ??
  (called && options.permissions !== undefined ? "permissions" : undefined) ??
  (
    [
      "model",
      "tools",
      "result",
      "check",
      "skills",
      "instructions",
      "context",
      "freshContext",
      "mode",
      "mcpServers",
      "workspace",
      "ref",
      "cwd",
      "wrapUp",
    ] as const
  ).find((name) => options[name] !== undefined);

/** How long the run may work in all, in milliseconds. */
const limitsOf = Effect.fnUntraced(function* (preset: string, options: DispatchOptions) {
  const invalid = (issues: string) =>
    new InvalidDispatch({ reason: "invalid_time", preset, issues });
  const millisOf = (name: string, given: Duration.Input) => {
    const millis = Option.map(Duration.fromInput(given), Duration.toMillis);
    return Option.isSome(millis) && millis.value > 0 && Number.isFinite(millis.value)
      ? Effect.succeed(millis.value)
      : Effect.fail(invalid(`${name} is a duration of more than 0, and not without end.`));
  };
  const { wrapUp } = options;
  const timeout =
    options.timeout === undefined ? undefined : yield* millisOf("timeout", options.timeout);
  if (wrapUp === undefined) {
    return timeout === undefined ? {} : { timeout };
  }
  const after = yield* millisOf("wrapUp.after", wrapUp.after);
  if (typeof wrapUp.message !== "string" || wrapUp.message.trim() === "") {
    return yield* invalid("wrapUp.message is what the agent is told, and says something.");
  }
  if (timeout !== undefined && after >= timeout) {
    return yield* invalid("wrapUp.after is shorter than timeout.");
  }
  return {
    ...(timeout === undefined ? {} : { timeout }),
    wrapUp: { after, message: wrapUp.message },
  };
});

/** Time limits, in milliseconds. */
const timesOf = Effect.fnUntraced(function* (preset: string, options: Preset.TimeOptions) {
  const times: { [K in "turnTimeout" | "idleTimeout" | "maxPause"]?: number } = {};
  for (const name of ["turnTimeout", "idleTimeout", "maxPause"] as const) {
    const given = options[name];
    if (given === undefined) {
      continue;
    }
    const millis = Option.map(Duration.fromInput(given), Duration.toMillis);
    if (Option.isNone(millis) || !(millis.value >= 0 && Number.isFinite(millis.value))) {
      return yield* new InvalidDispatch({
        reason: "invalid_time",
        preset,
        issues: `${name} is a duration of no less than 0, and not without end.`,
      });
    }
    times[name] = millis.value;
  }
  return times;
});

/**
 * What a dispatch that names no preset has of its thread's last run: what it ran with, its model,
 * access, instructions and workspace, but not what was one message's alone (its result, tools,
 * context, data and budget). It is held to no ceiling, but to the access the ceiling left.
 */
const goingOn = (rt: Runtime, last: Store.Run): DispatchOptions => {
  const base = Presets.baseOf(rt, last);
  const held = base === undefined ? undefined : Presets.effective(base, last);
  const off = Object.fromEntries(
    Object.keys({ ...base?.toolkits, ...last.toolkits })
      .filter((name) => last.ceiling?.toolkits.includes(name) === false)
      .map((name) => [name, false]),
  );
  const access: Events.RunAccess | undefined =
    last.ceiling === undefined || held === undefined
      ? last.access
      : {
          level: held.access,
          enforce: held.enforce,
          ...(held.network === undefined ? {} : { network: held.network }),
          ...(held.shell === undefined ? {} : { shell: held.shell }),
          ...(held.subagents === undefined ? {} : { subagents: held.subagents }),
        };
  const toolkits = { ...last.toolkits, ...off };
  return {
    message: "",
    ...definedOf(
      Struct.pick(last, [
        "checkpoints",
        "concurrency",
        "cwd",
        "idleTimeout",
        "instructions",
        "instructionsMode",
        "maxPause",
        "mcpServers",
        "mode",
        "onInterrupted",
        "permissions",
        "reportProblems",
        "restrictCwd",
        "skills",
        "turnTimeout",
        "workspace",
      ]),
    ),
    ...(access === undefined ? {} : { access }),
    ...(Object.keys(toolkits).length === 0 ? {} : { toolkits }),
  };
};

/**
 * What a child that runs as its parent does has of it: what the parent's dispatch gave its session,
 * but for its instructions and its mode, which are for the parent's task.
 */
export const childOf = (rt: Runtime, parent: Store.Run) =>
  Struct.pick(goingOn(rt, parent), [
    "checkpoints",
    "concurrency",
    "idleTimeout",
    "maxPause",
    "mcpServers",
    "reportProblems",
    "skills",
    "toolkits",
    "turnTimeout",
  ]);

/**
 * The code of a run's dispatch that a run Nest starts to go on with its work has too: its tools and
 * toolkits. Kept for a while after the run (`Runtime.kept`), in the process that has it.
 */
export const keptFor = (rt: Runtime, run: Store.Run): Presets.Inline => {
  const inline = rt.inline.get(run.id) ?? rt.kept.get(run.id);
  return inline === undefined ? {} : Struct.pick(inline, ["data", "runData", "toolkits", "tools"]);
};

/**
 * The run a thread's next one is set up as: its last. A copy with none has the run it was copied
 * at, and a thread whose runs were all rolled back the last of those.
 */
export const setUpBy = (reads: Pick<Store.Reads, "runs">, thread: Store.Thread) => {
  const id = thread.lastRun ?? thread.forkedFrom?.run ?? thread.rolledBackRuns?.at(-1);
  return id === undefined
    ? Effect.succeed(undefined)
    : Effect.map(reads.runs.get(id), Option.getOrUndefined);
};

/** The thread a dispatch is on, as far as it is there yet, and the run it goes on as. */
const threadBefore = Effect.fnUntraced(function* (rt: Runtime, options: DispatchOptions) {
  const thread =
    options.thread !== undefined
      ? yield* threadIn(rt.store, options.thread)
      : options.key === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* rt.store.threads.byKey({
              project: options.project ?? rt.config.project,
              key: options.key,
            }),
          );
  const last = thread === undefined ? undefined : yield* setUpBy(rt.store, thread);
  // One another run caused was held to what that one may do. The thread goes on as whoever has it
  // had it work, as far as someone did.
  let own = last;
  while (own?.ceiling !== undefined && own.previousRun !== undefined) {
    own = Option.getOrUndefined(yield* rt.store.runs.get(own.previousRun));
  }
  if (own === undefined || own.ceiling !== undefined || last === undefined) {
    return { thread, last };
  }
  // But where it works: an agent that moved its thread to a worktree moved it for good.
  const moved = last.workspace !== undefined && Steers.isWorktree(last.workspace);
  return { thread, last: moved ? { ...own, workspace: last.workspace } : own };
});

/**
 * A key a caller gave: a blank one names nothing, so it is left out rather than shared by every
 * dispatch (or steer) whose key came out empty, as an `Idempotency-Key` header with no value does.
 */
const keyOf = (key: string | undefined): string | undefined =>
  key === undefined || key.trim() === "" ? undefined : key;

/** The options as given, without those that say `undefined`: one of those is left out. */
const defined = (options: DispatchOptions): DispatchOptions => ({
  ...definedOf({
    ...options,
    idempotencyKey: keyOf(options.idempotencyKey),
    supersede: keyOf(options.supersede),
  }),
  message: options.message,
});

/**
 * A preset without a name as options of the dispatch: what it says is recorded as the dispatch's
 * own, and what of it is code goes beside it.
 */
const inlined = Effect.fnUntraced(function* (
  spec: Presets.Named,
  options: DispatchOptions,
  data: unknown,
) {
  const access = Events.runAccessOf(options.access);
  const over = access === undefined ? spec : Presets.overAccess(spec, access);
  const context = Presets.joined([spec.context(data), options.context]);
  const skills = [...spec.skills, ...(options.skills ?? [])];
  const budget = Budget.lower(spec.budget, options.budget);
  const instructions = Presets.joined([spec.instructions, options.instructions]);
  const workspace =
    options.workspace ??
    (spec.workspace === undefined ? undefined : yield* Presets.workspaceOf(spec, data));
  const plainKits = Object.entries(spec.toolkits).filter(([, kit]) => isJson(kit));
  const merged: DispatchOptions = {
    ...definedOf({
      permissions: spec.permissions,
      ...Struct.pick(spec, [
        "checkpoints",
        "concurrency",
        "idleTimeout",
        "instructionsMode",
        "maxPause",
        "mode",
        "model",
        "onInterrupted",
        "reportProblems",
        "resultRetries",
        "turnTimeout",
      ]),
      ...options,
      access: {
        level: over.access,
        enforce: over.enforce,
        ...(over.network === undefined ? {} : { network: over.network }),
        ...(over.shell === undefined ? {} : { shell: over.shell }),
        ...(over.subagents === undefined ? {} : { subagents: over.subagents }),
      },
      toolkits: { ...Object.fromEntries(plainKits), ...options.toolkits },
      mcpServers: Presets.mergeServers(spec.mcpServers, options.mcpServers),
      skills,
      ...(budget === undefined ? {} : { budget }),
      ...(instructions === "" ? {} : { instructions }),
      ...(context === "" ? {} : { context }),
      ...(workspace === undefined ? {} : { workspace }),
    }),
    message: options.message,
  };
  const kits = Object.entries(spec.toolkits).filter(([, kit]) => !isJson(kit));
  const hasTools = spec.data !== undefined || spec.tools(undefined).length > 0;
  const inline: Presets.Inline = {
    ...(hasTools ? { tools: spec.tools } : {}),
    ...(spec.data === undefined ? {} : { data: spec.data }),
    ...(spec.runData === undefined ? {} : { runData: spec.runData }),
    ...(options.result !== undefined || spec.result === undefined ? {} : { result: spec.result }),
    ...(options.result !== undefined || spec.check === undefined ? {} : { check: spec.check }),
    ...(kits.length === 0 ? {} : { toolkits: Object.fromEntries(kits) }),
  };
  return { options: merged, inline };
});

/** Checks a dispatch: what it runs with, its models and access, attachments, workspace, toolkits. */
export const prepare = Effect.fn("Nest.prepare")(function* (
  rt: Runtime,
  presetOrName: Preset.Any | string | undefined,
  asked: DispatchOptions,
  /** What the run that causes this one may do; `undefined` for a caller's own dispatch. */
  cause?: Events.Ceiling,
  /** For a child that runs as its parent's preset does. */
  asChild = false,
  /** Code the run has beside its options', of the run it goes on from. */
  code: Presets.Inline = {},
): Effect.fn.Return<Plan, DispatchError> {
  const ceiling = cause ?? asked.ceiling;
  if (asked.thread !== undefined && asked.key !== undefined) {
    return yield* new InvalidDispatch({ reason: "thread_and_key" });
  }
  const { thread, last } = yield* threadBefore(rt, asked);
  const before = presetOrName === undefined ? last : undefined;
  const base =
    before === undefined
      ? yield* Presets.resolve(rt, presetOrName)
      : yield* Presets.needBase(rt, before);
  const isInline =
    before === undefined && presetOrName !== undefined && base.name === Presets.DEFAULT;
  const name = base.name;
  const job = base.job !== undefined;
  let options = defined(
    before === undefined || job ? asked : { ...goingOn(rt, before), ...defined(asked) },
  );
  let inline: Presets.Inline = code;
  if (isInline) {
    const json = thread?.data ?? (yield* Presets.dataFor(base, asked.data, false));
    const data = yield* Presets.decodeData(base, thread?.id ?? "", json);
    const made = yield* inlined(base, options, data);
    options = made.options;
    inline = { ...code, ...made.inline };
  }
  const plain = isInline ? yield* Presets.resolve(rt, undefined) : base;
  const tools = options.tools ?? [];
  if (tools.length > 0) {
    const own = inline.tools;
    inline = {
      ...inline,
      tools: own === undefined ? () => tools : (data) => [...own(data), ...tools],
    };
  }
  if (options.result !== undefined) {
    const { result } = options;
    inline = {
      ...inline,
      result: yield* Effect.try({
        try: () => Schemas.resultCodecOf(result, "The dispatch's result"),
        catch: (error) =>
          new InvalidDispatch({
            reason: "invalid_result",
            preset: name,
            issues: error instanceof Error ? error.message : String(error),
          }),
      }),
    };
  }
  if (options.check !== undefined) {
    inline = { ...inline, check: options.check };
  }
  const access = yield* runAccessOf(name, options.access);
  if (asked.raiseAccess === false) {
    // What the thread goes on with, then what the dispatch asks for itself.
    const raised =
      (before === undefined ? undefined : Presets.goesOnRaised(base, before)) ??
      Presets.raisedOver(base, {
        ...asked,
        access: Events.runAccessOf(asked.access),
        workspace: asked.workspace === undefined ? undefined : Workspace.recorded(asked.workspace),
      });
    if (raised !== undefined) {
      return yield* new InvalidDispatch({
        reason: "access_raised",
        preset: name,
        issues: `${raised} This caller may lower a preset's access, not raise it (raiseAccess).`,
      });
    }
  }
  const skills = yield* Presets.skillsOf(rt, name, options.skills ?? []);
  const times = { ...(yield* timesOf(name, options)), ...(yield* limitsOf(name, options)) };
  const concurrency = options.concurrency ?? base.concurrency;
  if (concurrency !== undefined && !rt.config.concurrency.has(concurrency)) {
    const known = [...rt.config.concurrency.keys()];
    return yield* new InvalidDispatch({
      reason: "invalid_concurrency",
      preset: name,
      issues: `there is no group "${concurrency}". Nest's concurrency has ${known.length === 0 ? "none" : known.join(", ")}.`,
    });
  }
  const overlay = {
    ...(options.instructions === undefined || options.instructions.trim() === ""
      ? {}
      : { instructions: options.instructions.trim() }),
    ...(access === undefined ? {} : { access }),
    ...(asChild || (before?.asChild === true && !job) ? { asChild: true } : {}),
    ...(options.onInterrupted === undefined ? {} : { onInterrupted: options.onInterrupted }),
    ...(options.reportProblems === undefined ? {} : { reportProblems: options.reportProblems }),
    ...(options.resultRetries === undefined
      ? {}
      : { resultRetries: Math.max(0, Math.floor(options.resultRetries)) }),
    ...(inline.result === undefined ? {} : { result: { ...inline.result.jsonSchema } }),
    ...(skills.length === 0 ? {} : { skills }),
  };
  const spec = Presets.effective(
    plain,
    { ...overlay, ...(ceiling === undefined ? {} : { ceiling }) },
    inline,
  );
  const refused = job ? modelOnly(options, cause === undefined) : undefined;
  if (refused !== undefined) {
    return yield* new InvalidDispatch({
      reason: "is_a_job",
      preset: name,
      issues: `it takes no ${refused}`,
    });
  }
  if (!job) {
    // What another process changed of the providers is there before one is looked for.
    yield* rt.providers.sync;
  }
  const models = job ? [] : yield* Presets.modelsFor(rt, spec, options.model, before?.models);
  if (options.mode?.trim() === "") {
    return yield* new InvalidDispatch({
      reason: "invalid_mode",
      preset: name,
      issues: "a mode has a name.",
    });
  }
  const servers = Presets.mcpServersProblem(options.mcpServers ?? []);
  if (servers !== undefined) {
    return yield* new InvalidDispatch({
      reason: "invalid_mcp_servers",
      preset: name,
      issues: servers,
    });
  }
  const permissions =
    ceiling?.permissions === "ask" ? "ask" : (options.permissions ?? spec.permissions);
  if (!job) {
    yield* Presets.checkAccess(rt.harnesses, spec, models, permissions);
  }
  if (spec.data === undefined) {
    const problem = Tool.problemOf(spec.tools(undefined));
    if (problem !== undefined) {
      return yield* new InvalidDispatch({ reason: "invalid_tools", preset: name, issues: problem });
    }
  }
  const parts = codeOf(inline, tools);
  if (parts !== undefined && !rt.local.isWorker()) {
    return yield* new InvalidDispatch({ reason: "tools_need_worker", preset: name });
  }
  if ([options.budget, spec.budget].some((each) => each !== undefined && !isBudget(each))) {
    return yield* new InvalidDispatch({
      reason: "invalid_budget",
      preset: name,
      issues: "a budget is { cost?, tokens? }: US dollars and tokens, each more than 0.",
    });
  }
  const attachments = yield* attachmentsOf(rt, name, options.attachments);
  const runData = yield* Presets.runDataFor(spec, options.runData);
  const workspace = options.workspace;
  if (workspace !== undefined && !Workspace.isChoice(workspace)) {
    return yield* new InvalidDispatch({ reason: "invalid_workspace", preset: name });
  }
  const own = workspace === undefined ? [] : Workspace.hostOnly(workspace);
  if (own.length > 0) {
    return yield* new InvalidDispatch({
      reason: "invalid_workspace",
      preset: name,
      issues: `a dispatch takes no ${own.join(", ")} for its worktree: give it to a preset with a name, or to Nest's \`worktrees.defaults\`.`,
    });
  }
  if (workspace !== undefined && typeof workspace === "object" && "worktree" in workspace) {
    const record = yield* rt.store.workspaces.get(workspace.worktree);
    if (Option.isNone(record)) {
      return yield* new InvalidDispatch({
        reason: "invalid_workspace",
        preset: name,
        issues: `there is no worktree ${workspace.worktree}.`,
      });
    }
  }
  const badRef = refProblem(name, options.ref, workspace);
  if (badRef !== undefined) {
    return yield* badRef;
  }
  const notJson = Object.entries(options.toolkits ?? {}).find(([, kit]) => !isJson(kit));
  const badKits =
    notJson === undefined
      ? Presets.toolkitsProblem(rt.toolkits, rt.presets, spec, {
          ...options.toolkits,
          ...inline.toolkits,
        })
      : `toolkit ${notJson[0]}'s options for a dispatch are JSON: a function goes on a preset.`;
  if (badKits !== undefined) {
    return yield* new InvalidDispatch({
      reason: "invalid_toolkits",
      preset: name,
      issues: badKits,
    });
  }
  return {
    id: Events.makeRunId(),
    spec,
    options: { ...options, ...(skills.length === 0 ? {} : { skills }) },
    recorded: {
      ...Struct.omit(overlay, ["instructions", "reportProblems"]),
      ...(name === Presets.DEFAULT ? {} : job ? { job: name } : { preset: name }),
      ...(runData === undefined ? {} : { runData }),
      ...times,
      ...(concurrency === undefined ? {} : { concurrency }),
      ...parts,
    },
    inline: Object.keys(inline).length === 0 ? undefined : inline,
    models,
    permissions,
    attachments,
    actor: options.actor ?? rt.config.actor,
    project: options.project ?? rt.config.project,
    ceiling,
  } satisfies Plan;
});

/** What of a dispatch's code its run cannot do without, by name; `undefined` for none. */
const codeOf = (
  inline: Presets.Inline,
  tools: ReadonlyArray<Tool.Tool>,
): Pick<Store.Run, "code" | "tools"> | undefined => {
  const code = [
    ...(inline.check === undefined ? [] : ["check"]),
    // A preset's own, beside the ones the dispatch gave.
    ...(inline.tools === undefined || tools.length > 0 ? [] : ["tools"]),
    ...Object.keys(inline.toolkits ?? {}),
  ];
  return code.length === 0 && tools.length === 0
    ? undefined
    : {
        ...(tools.length === 0 ? {} : { tools: tools.map(({ name }) => name) }),
        ...(code.length === 0 ? {} : { code }),
      };
};

/** The id of a thread's own worktree: the one it has, else the one it would be given. */
export const worktreeOf = (reads: Pick<Store.Reads, "workspaces">, thread: Store.Thread) =>
  Effect.map(
    reads.workspaces.list({ thread: thread.id }),
    ([own]) => own?.id ?? Workspace.idOf(thread.id),
  );

/** What is wrong with a ref, by itself or for where its run works; none where nothing is. */
export const refProblem = (
  preset: string,
  ref: string | undefined,
  workspace: Workspace.Choice | Events.WorkspaceChoice | undefined,
): InvalidDispatch | undefined => {
  const invalid = (issues: string) =>
    new InvalidDispatch({ reason: "invalid_ref", preset, issues });
  if (ref === undefined) {
    return undefined;
  }
  if (ref === "" || ref.startsWith("-")) {
    return invalid(
      `"${ref}" is not a ref: a ref names a commit, branch or tag, and does not start with "-".`,
    );
  }
  return workspace === undefined || Steers.isWorktree(workspace)
    ? undefined
    : invalid("a ref was given for a run that works in no worktree.");
};

/** Writes a checked dispatch in a transaction: the thread (found or new), and its run, queued. */
export const write = Effect.fnUntraced(function* (
  tx: Store.Tx,
  plan: Plan,
  extra: Extra = {},
): Effect.fn.Return<Dispatched, DispatchError | Store.StoreError | Store.ThreadKeyTaken> {
  const { spec, options, id, actor, project, attachments, models, permissions } = plan;
  const workspace = options.workspace;
  const ref = options.ref;
  const origin = extra.origin ?? { kind: "caller", actor };
  const releases = (state: Events.RunState) =>
    options.idempotency !== "once" &&
    (state === "failed" || state === "cancelled" || state === "interrupted");
  let thread: Store.Thread | undefined;
  if (options.thread !== undefined) {
    thread = yield* threadIn(tx, options.thread);
    if (options.project !== undefined && thread.project !== options.project) {
      return yield* new InvalidDispatch({
        reason: "wrong_project",
        preset: spec.name,
        thread: thread.id,
        issues: `it is in ${thread.project}, not ${options.project}`,
      });
    }
  } else if (options.key !== undefined) {
    thread = Option.getOrUndefined(yield* tx.threads.byKey({ project, key: options.key }));
  }
  // A thread whose files are being put back takes no message until they are.
  if (thread !== undefined && (yield* Steers.isRollingBack(tx, thread.id))) {
    return yield* new ThreadError({ thread: thread.id, reason: "busy" });
  }
  const inProject = thread?.project ?? project;
  if (options.idempotencyKey !== undefined) {
    const [prior] = yield* tx.runs.list({
      project: inProject,
      ...(thread === undefined ? {} : { thread: thread.id }),
      idempotencyKey: options.idempotencyKey,
      order: "desc",
      limit: 1,
    });
    if (prior !== undefined && !releases(prior.state)) {
      return { run: prior, created: false } satisfies Dispatched;
    }
  }
  const data = yield* Presets.dataFor(spec, options.data, thread !== undefined);
  const threadId = thread?.id ?? Events.makeThreadId();
  if (thread === undefined) {
    yield* tx.append(Events.threadStream(threadId), [
      Events.encode({
        type: "thread.created",
        thread: threadId,
        project: inProject,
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
  // A ref is for a worktree: the dispatch's, the thread's, or the preset's own (a function of
  // the data is checked when the run starts).
  const fixed = typeof spec.workspace === "function" ? undefined : (spec.workspace ?? "current");
  const choice = workspace ?? (thread?.workspace === undefined ? fixed : "worktree");
  const badRef = refProblem(spec.name, ref, choice);
  if (badRef !== undefined) {
    return yield* badRef;
  }
  // With no ref of its own, a run goes on at the ref its thread's last run was at.
  const runRef =
    ref ??
    (thread === undefined || (workspace !== undefined && !Steers.isWorktree(workspace))
      ? undefined
      : yield* Steers.lastRefOf(tx, thread));
  const previousRun = thread?.lastRun;
  // A run another led to is under the budget of its tree's root.
  const isRoot = !("rootRun" in origin) || origin.rootRun === undefined;
  const budget = isRoot ? Budget.lower(spec.budget, options.budget) : undefined;
  yield* tx.append(Events.runStream(id), [
    Events.encode({
      type: "run.started",
      run: id,
      thread: threadId,
      project: inProject,
      ...(previousRun === undefined ? {} : { previousRun }),
      origin,
      trace: yield* Tracing.traceFor(tx, origin),
      input: extra.input ?? {
        kind: "message",
        text: options.message,
        ...(attachments.length === 0 ? {} : { attachments }),
      },
      models: models.map(Models.selectionOf),
      permissions,
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(options.supersede === undefined ? {} : { supersede: options.supersede }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.restrictCwd === true ? { restrictCwd: true } : {}),
      ...(workspace === undefined ? {} : { workspace: Workspace.recorded(workspace) }),
      ...(runRef === undefined ? {} : { ref: runRef }),
      ...plan.recorded,
      ...(options.reportProblems === undefined ? {} : { reportProblems: options.reportProblems }),
      ...(options.freshContext === true ? { freshContext: true } : {}),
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
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.mcpServers === undefined || options.mcpServers.length === 0
        ? {}
        : { mcpServers: options.mcpServers }),
      ...(options.checkpoints === undefined ? {} : { checkpoints: options.checkpoints }),
      ...(plan.ceiling === undefined ? {} : { ceiling: plan.ceiling }),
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
            preset: spec.name,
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
 * and all else its dispatch gave, so that it is in the same session. What of that is code is the
 * caller's to give it (`Runtime.inline`), in the process that has it.
 */
export const goOn = Effect.fnUntraced(function* (
  tx: Store.Tx,
  last: Store.Run,
  next: {
    readonly id: string;
    readonly origin: Events.Origin;
    readonly input: Events.TurnInput;
  },
) {
  yield* tx.append(Events.runStream(next.id), [
    Events.encode({
      type: "run.started",
      run: next.id,
      thread: last.thread,
      project: last.project,
      previousRun: last.id,
      origin: next.origin,
      trace: yield* Tracing.traceFor(tx, next.origin),
      input: next.input,
      ...Steers.settingsOf(last),
      ...(last.ref === undefined ? {} : { ref: last.ref }),
      ...(last.limits === undefined ? {} : { limits: last.limits }),
      ...(last.tools === undefined ? {} : { tools: last.tools }),
      ...(last.code === undefined ? {} : { code: last.code }),
    }),
  ]);
});

/**
 * Has the code a dispatch gave its run here before the worker can take the run, and lets go of it
 * when no run was written for it (`wrote`).
 */
export const withCode =
  <A>(rt: Runtime, plan: Plan, wrote: (written: A) => boolean) =>
  <E, R>(written: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      if (plan.inline === undefined || !rt.local.isWorker()) {
        return written;
      }
      rt.inline.set(plan.id, plan.inline);
      return written.pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            if (!wrote(value)) {
              rt.inline.delete(plan.id);
            }
          }),
        ),
        Effect.onError(() => Effect.sync(() => rt.inline.delete(plan.id))),
      );
    });

/** Writes a dispatch: the thread (found or new), and its run, queued. */
export const dispatch = Effect.fn("Nest.dispatch")(function* (
  rt: Runtime,
  presetOrName: Preset.Any | string | undefined,
  options: DispatchOptions,
): Effect.fn.Return<Dispatched, DispatchError> {
  const plan = yield* prepare(rt, presetOrName, options);
  const dispatched = yield* rt.store
    .transaction((tx) => write(tx, plan))
    .pipe(withCode(rt, plan, ({ run }) => run.id === plan.id));
  const result = plan.inline?.result;
  return result === undefined ? dispatched : { ...dispatched, result };
});

/** The kind of the outbox row that asks the worker to compact a thread's context. */
export const COMPACT = "thread.compact";

// --- rollback reservations -----------------------------------------------------------------------

/** A directory with its symbolic links resolved, as far as it exists. */
const realDirectory = (dir: string): string => {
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
  const holds = yield* Steers.rollbackHolds(tx, tx.now);
  if (holds.length === 0) {
    return false;
  }
  if (holds.some((hold) => hold.thread === run.thread)) {
    return true;
  }
  const paths = new Set(holds.flatMap((hold) => (hold.path === undefined ? [] : [hold.path])));
  const spec = Presets.of(rt, run);
  const thread = Option.getOrUndefined(yield* tx.threads.get(run.thread));
  if (paths.size === 0 || spec === undefined || thread === undefined) {
    return false;
  }
  const place = yield* Presets.placeOf(
    spec,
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

/** Waits (10 seconds at most) for a run to settle. */
export const settled = (rt: Runtime, run: string) =>
  rt.store
    .events({ run, types: Events.SETTLE_TYPES })
    .pipe(Stream.runHead, Effect.timeoutOption(Duration.seconds(10)), Effect.ignore);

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
  if (Option.isSome(known) && known.value.job !== undefined) {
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
  if (run.job !== undefined) {
    return yield* new InvalidDispatch({
      reason: "is_a_job",
      preset: run.job,
      thread: run.thread,
      issues: "it has no turn to steer",
    });
  }
  const attachments = yield* attachmentsOf(rt, run.preset, options.attachments);
  const steer = yield* Steers.ask(rt.store, run, {
    input: { kind: "steer", text, ...(attachments.length === 0 ? {} : { attachments }) },
    by: options.actor ?? rt.config.actor,
    idempotencyKey: keyOf(options.idempotencyKey),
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
      preset: Presets.labelOf(run),
      thread: run.thread,
      ...(steer.detail === undefined ? {} : { issues: steer.detail }),
    });
  }
  return { outcome: "uncertain", steer: steer.id };
});

const decodeAnswer = Schema.decodeUnknownEffect(Harness.RequestAnswer);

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

/** A thread, in a transaction or as it is; fails for no such thread, or a deleted one. */
export const threadIn = Effect.fnUntraced(function* (
  reads: Pick<Store.Reads, "threads">,
  thread: string,
) {
  const found = yield* reads.threads.get(thread);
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
export const threadsIn = (rt: Runtime, id: string) =>
  Effect.map(rt.store.threads.list(), (threads) =>
    threads.filter((thread) => thread.workspace?.id === id),
  );

/** Whether a run was sent to a worktree by its id: one still queued has yet to begin there. */
const isSentTo = ({ workspace }: Store.Run, id: string) =>
  typeof workspace === "object" && "worktree" in workspace && workspace.worktree === id;

/** Whether a run that has not ended is of a thread in it (`users`), or was sent to it. */
export const isInUse = (rt: Runtime, id: string, users: ReadonlyArray<Store.Thread>) =>
  Effect.map(rt.store.runs.list({ states: OPEN_STATES }), (open) =>
    open.some((run) => users.some((thread) => thread.id === run.thread) || isSentTo(run, id)),
  );

/**
 * Removes a workspace record and its worktree for good. Refuses while a run sent to it, or of a
 * thread in it, has not ended, and a worktree with uncommitted work, unless `force`.
 */
export const removeWorkspace = Effect.fn("Nest.removeWorkspace")(function* (
  rt: Runtime,
  id: string,
  options: { readonly force?: boolean } = {},
) {
  const record = yield* rt.store.workspaces.get(id);
  if (Option.isNone(record)) {
    return yield* new Workspace.WorkspaceError({ workspace: id, reason: "not_found" });
  }
  const force = options.force === true;
  const users = yield* threadsIn(rt, id);
  const ids = users.map((thread) => thread.id);
  if (!force && (yield* isInUse(rt, id, users))) {
    return yield* new Workspace.WorkspaceError({ workspace: id, reason: "in_use" });
  }
  yield* rt.local.closeThreads(ids);
  yield* rt.worktrees.remove(id, record.value.details, force);
  yield* rt.store.transaction((tx) => tx.workspaces.remove(id));
});

/**
 * Deletes a thread: its key is free again, and its worktree goes when no other thread works in
 * it, or has a run sent to it. Its events stay. Refuses while it has runs that have not ended, unless `force`, which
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
  const shared =
    workspace !== undefined &&
    ((yield* threadsIn(rt, workspace.id)).some((other) => other.id !== thread) ||
      (yield* rt.store.runs.list({ states: OPEN_STATES })).some(
        (run) => run.thread !== thread && isSentTo(run, workspace.id),
      ));
  const drops = shared ? undefined : record;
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
