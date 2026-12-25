// Follows and signals as any process asks for them (`nest.follows`, `nest.signal`), and what the
// worker does for a follow that was met: a run on its thread that says what came. The rules are in
// `Follows`, which the transactions that end runs share.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { FollowError, SignalError } from "./Errors.ts";
import { withCauses } from "./errorText.ts";
import * as Budget from "./Budget.ts";
import * as Events from "./Events.ts";
import * as Firing from "./Firing.ts";
import * as Follows from "./Follows.ts";
import * as History from "./History.ts";
import * as Job from "./Job.ts";
import type { Runtime } from "./Runtime.ts";
import * as Store from "./Store.ts";

// --- signals -------------------------------------------------------------------------------------

/** How long a signal is kept for who waits for it later. */
const KEPT = 7 * 24 * 60 * 60 * 1000;

const MAX_NAME = 256;
/** The most a signal carries, as JSON, in characters. */
export const MAX_PAYLOAD = 64 * 1024;

export interface SignalOptions {
  /** What it carries: JSON. */
  readonly payload?: unknown;
  /** The project whose jobs and threads hear it. Default: Nest's. */
  readonly project?: string | undefined;
  /**
   * The sender's name for this one, such as a webhook delivery's id: sent again with it, it is the
   * same signal, and nobody hears it twice.
   */
  readonly id?: string | undefined;
}

/**
 * Says that something happened outside Nest, from any process: the jobs of the project that wait
 * for a signal of this name go on, and the follows that do hear it. It is kept a week, for a job
 * that comes to wait for it later.
 */
export const signal = Effect.fn("Nest.signal")(function* (
  rt: Runtime,
  name: string,
  options: SignalOptions = {},
): Effect.fn.Return<Store.Signal, SignalError | Store.StoreError> {
  const { payload, project = rt.config.project, id = Events.makeId("sig") } = options;
  const problem =
    name === "" || name.length > MAX_NAME
      ? `its name has 1 to ${MAX_NAME} characters.`
      : id === "" || id.length > MAX_NAME
        ? `its id has 1 to ${MAX_NAME} characters.`
        : Job.jsonProblem(payload, "its payload");
  if (problem !== undefined) {
    return yield* new SignalError({ issues: problem });
  }
  const size = payload === undefined ? 0 : (JSON.stringify(payload)?.length ?? 0);
  if (size > MAX_PAYLOAD) {
    return yield* new SignalError({
      issues: `its payload has ${size} characters of JSON, and ${MAX_PAYLOAD} at most fit: send where the rest is.`,
    });
  }
  const sent = yield* rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const known = yield* tx.signals.byId({ project, id });
      if (Option.isSome(known)) {
        return known.value;
      }
      yield* tx.signals.prune(new Date(tx.now - KEPT).toISOString());
      const sent = yield* tx.signals.add({
        id,
        project,
        name,
        ...(payload === undefined ? {} : { payload }),
        at: new Date(tx.now).toISOString(),
      });
      yield* Follows.hear(tx, sent);
      // A job that waits for it holds nothing: the worker takes it up again.
      for (const run of yield* tx.runs.list({ project, states: ["waiting"] })) {
        if (run.waiting?.signals?.includes(name) === true) {
          yield* tx.outbox.add({
            kind: "run.resume",
            payload: { run: run.id, wait: run.waiting.wait, reason: "signal" },
            dedupeKey: `children:${run.id}`,
          });
        }
      }
      return sent;
    }),
  );
  // No event says it came: the worker here looks now, and another's at its next pass.
  rt.local.wake();
  return sent;
});

// --- follows -------------------------------------------------------------------------------------

/** The options both shapes take alike: no Effect type here. */
export interface PlainCreateOptions {
  /** Runs, to end: with success or not. */
  readonly runs?: ReadonlyArray<string> | undefined;
  /** Threads, to have nothing left to do: no run of theirs, nor one a run of theirs caused. */
  readonly threads?: ReadonlyArray<string> | undefined;
  /** Signals of the thread's project, by name, sent from now on. */
  readonly signals?: ReadonlyArray<string> | undefined;
  /** `all` (the default) waits for each of them, `any` for the first. */
  readonly mode?: "all" | "any" | undefined;
  /** The thread that is told, by a message of its own, once it is free. */
  readonly thread: string;
  /** What the message says before what came: what to do then. */
  readonly message?: string | undefined;
  readonly actor?: Events.Actor | undefined;
}

/** What `nest.follows.create` takes: what is waited for, and the thread that is told. */
export interface CreateOptions extends PlainCreateOptions {
  /** How long it waits at most: the thread is then told what has come so far. */
  readonly timeout?: Duration.Input | undefined;
}

/** `create`'s options as the plain API and HTTP give them: a timeout of milliseconds or words. */
export const fromPlain = <
  O extends Omit<CreateOptions, "timeout"> & { readonly timeout?: number | string | undefined },
>({
  timeout,
  ...options
}: O) => ({
  ...options,
  timeout:
    typeof timeout === "string"
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- words are any string until `Duration.fromInput` reads them, and `create` refuses the zero they become where it cannot.
        Option.getOrElse(Duration.fromInput(timeout as Duration.Input), () => Duration.zero)
      : timeout,
});

/** Makes a follow, from any process; one whose targets are over already is met at once. */
export const create = Effect.fn("Follows.create")(function* (rt: Runtime, options: CreateOptions) {
  const { timeout, actor, ...rest } = options;
  const wait =
    timeout === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(timeout));
  if (wait !== undefined && !(Number.isFinite(wait) && wait > 0)) {
    return yield* new FollowError({
      reason: "invalid",
      issues: "its timeout is no length of time.",
    });
  }
  const follow = yield* rt.store.transaction((tx) =>
    Follows.make(tx, {
      ...rest,
      until: wait === undefined ? undefined : tx.now + wait,
      createdBy: actor ?? rt.config.actor,
    }),
  );
  // Met already, or with a time to keep.
  rt.local.wake();
  return follow;
});

/** Ends a follow that has not told its thread yet. */
export const cancel = Effect.fn("Follows.cancel")(function* (
  rt: Runtime,
  id: string,
  options: { readonly reason?: string | undefined } = {},
) {
  return yield* rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const found = Option.getOrUndefined(yield* tx.follows.get(id));
      if (found === undefined) {
        return yield* new FollowError({ reason: "not_found", follow: id });
      }
      yield* Follows.end(tx, found, "cancelled", options.reason);
      return Option.getOrElse(yield* tx.follows.get(id), () => found);
    }),
  );
});

// --- the worker's --------------------------------------------------------------------------------

const decodePayload = Schema.decodeUnknownOption(Follows.Payload);

/** The most of a run's answer, or of a signal's payload, a thread is told, in characters. */
const MAX_QUOTED = 4000;

const quoted = (text: string) =>
  text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}\n[cut: there is more]` : text;

/** Does a `follow.expire` row. */
export const expire = (rt: Runtime, item: Store.OutboxItem) =>
  Option.match(decodePayload(item.payload), {
    onNone: () => Effect.void,
    onSome: ({ follow }) =>
      rt.store.transaction((tx) =>
        Effect.andThen(Store.holdsWorker(tx, rt.local.owner), Follows.expire(tx, follow)),
      ),
  });

/** What came of what a follow waited for, in words. */
const wordsOf = Effect.fnUntraced(function* (reads: Store.Reads | Store.Tx, follow: Store.Follow) {
  const came: Array<string> = [];
  const waits: Array<string> = [];
  for (const id of follow.runs) {
    const run = Option.getOrUndefined(yield* reads.runs.get(id));
    if (run === undefined) {
      came.push(`- run ${id} is gone`);
    } else if (Events.isSettled(run.state)) {
      came.push(quoted(History.outcomeLine(Commands.outcomeOf(run))));
    } else {
      waits.push(`run ${id} of ${run.agent} (${run.state})`);
    }
  }
  for (const id of follow.threads) {
    const thread = Option.getOrUndefined(yield* reads.threads.get(id));
    const last =
      thread?.lastRun === undefined
        ? undefined
        : Option.getOrUndefined(yield* reads.runs.get(thread.lastRun));
    const name = `thread ${id}${thread === undefined ? "" : ` "${thread.title}"`}`;
    if (thread === undefined || thread.deletedAt !== undefined) {
      came.push(`- ${name} is gone`);
    } else if (last === undefined) {
      came.push(`- ${name} has had no run`);
    } else if (Events.isSettled(last.state)) {
      came.push(
        `- ${name}, its last run:\n  ${quoted(History.outcomeLine(Commands.outcomeOf(last)))}`,
      );
    } else {
      waits.push(name);
    }
  }
  for (const name of follow.signals) {
    const heard = follow.heard.find((each) => each.name === name);
    if (heard === undefined) {
      waits.push(`signal ${name}`);
    } else {
      came.push(
        `- signal ${name}, at ${heard.at}${heard.payload === undefined ? "" : `: ${quoted(JSON.stringify(heard.payload) ?? "")}`}`,
      );
    }
  }
  return [
    ...(follow.message === undefined ? [] : [follow.message, ""]),
    follow.timedOut === true
      ? `The time to wait for this is up (follow ${follow.id}).`
      : `What this thread was to be told of has come (follow ${follow.id}).`,
    ...came,
    ...(waits.length === 0 ? [] : [`Not yet: ${waits.join(", ")}`]),
  ].join("\n");
});

/**
 * Does a `follow.tell` row: one run on the follow's thread for all that was met while the thread
 * was busy, by follows of the same maker. It runs on what the thread ran on last. For a follow a
 * run made, it is in that run's tree, counts against its limits, and may do no more than that run
 * could. `busy` while the thread has a run that has not ended.
 */
export const tell = (rt: Runtime, item: Store.OutboxItem) =>
  Effect.gen(function* () {
    const id = Option.getOrUndefined(decodePayload(item.payload))?.follow;
    const follow =
      id === undefined ? undefined : Option.getOrUndefined(yield* rt.store.follows.get(id));
    if (follow === undefined || follow.state !== "met") {
      return "done" as const;
    }
    const drop = (why: string) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(`Nest: follow ${follow.id} did not tell ${follow.thread}: ${why}`);
        yield* rt.store.transaction((tx) => Follows.end(tx, follow, "dropped", why));
        return "done" as const;
      });
    const thread = Option.getOrUndefined(yield* rt.store.threads.get(follow.thread));
    if (thread === undefined) {
      return yield* drop("the thread is gone.");
    }
    // The transaction that reads what came writes it: nothing here is checked twice.
    const { ceiling, ownerRun, tree } = follow;
    const owner =
      ownerRun === undefined
        ? undefined
        : Option.getOrUndefined(yield* rt.store.runs.get(ownerRun));
    const last =
      thread.lastRun === undefined
        ? undefined
        : Option.getOrUndefined(yield* rt.store.runs.get(thread.lastRun));
    const plan = yield* Effect.result(
      Commands.prepare(
        rt,
        thread.agent,
        {
          thread: thread.id,
          message: "",
          actor: Commands.SYSTEM,
          ...(last === undefined || last.models.length === 0 ? {} : { models: last.models }),
          ...(ceiling === undefined
            ? {}
            : Delegation.causedOptions(rt, thread.agent, ceiling, owner ?? { agent: "" })),
        },
        ceiling,
      ),
    );
    if (plan._tag === "Failure") {
      return yield* Firing.isPermanent(plan.failure)
        ? drop(withCauses(plan.failure))
        : Effect.fail(plan.failure);
    }
    const prepared: Commands.Plan =
      last?.modelOptions === undefined
        ? plan.success
        : { ...plan.success, modelOptions: last.modelOptions };
    return yield* Store.keyNotTaken(
      rt.store.transaction((tx) =>
        Effect.gen(function* () {
          yield* Store.holdsWorker(tx, rt.local.owner);
          if (
            (yield* tx.runs.list({ thread: thread.id, states: Commands.OPEN_STATES, limit: 1 }))
              .length > 0
          ) {
            return "busy" as const;
          }
          const met = (yield* tx.follows.list({ thread: thread.id, states: ["met"] })).filter(
            (each) => each.ownerRun === ownerRun,
          );
          const [first] = met;
          if (first === undefined) {
            return "done" as const;
          }
          if (tree !== undefined) {
            const why = yield* Budget.full(tx, tree.rootRun, tree.limits);
            if (why !== undefined) {
              yield* Effect.logWarning(`Nest: ${met.length} follow(s) of ${thread.id}: ${why}`);
              yield* Effect.forEach(met, (each) => Follows.end(tx, each, "dropped", why));
              return "done" as const;
            }
          }
          const text = (yield* Effect.forEach(met, (each) => wordsOf(tx, each))).join("\n\n");
          const { run } = yield* Commands.write(tx, prepared, {
            origin: {
              kind: "follow",
              follow: first.id,
              ...(ownerRun === undefined ? {} : { ownerRun }),
              ...(tree === undefined ? {} : { rootRun: tree.rootRun, depth: tree.depth }),
            },
            ...(tree === undefined ? {} : { limits: tree.limits }),
            input: { kind: "system", reason: "follow", text },
          });
          for (const each of met) {
            yield* tx.follows.put({ ...each, state: "told", run: run.id });
            const row = yield* tx.outbox.byKey(`${Follows.TELL}:${each.id}`);
            if (each.id !== follow.id && Option.isSome(row)) {
              yield* tx.outbox.remove(row.value.id);
            }
          }
          return "done" as const;
        }),
      ),
    );
  });
