// What the plain API's two makers share, `createNest` (`adapter.ts`) over a Nest in this process
// and `connectNest` (`connect.ts`) over one it reaches by HTTP: its error, an Effect's exit as a
// Promise settles, a stream as an async iterator, and the calls the two have in common, from the
// same Effects. It loads nothing of Node, as a client in a browser loads it.
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type {
  Attempt,
  DispatchOptions,
  FailureReason,
  FollowOptions,
  Nest,
  Run,
  ScheduleChanges,
  ScheduleOptions,
} from "./adapter.ts";
import * as Models from "./Models.ts";
import type * as NestCore from "./Nest.ts";
import type { ErrorFacts, JobError } from "./Errors.ts";
import type * as Preset from "./Preset.ts";
import type * as Store from "./Store.ts";

// --- errors ------------------------------------------------------------------------------------

/**
 * What the plain API throws, for misuse only: an unknown preset, options that are not valid, a
 * thread that does not exist. What a run comes to (an answer, a failure, a cancel) is a value of
 * `wait()`, never thrown. `tag` is the kind of error (`UnknownPreset`, `InvalidDispatch`,
 * `InvalidOptions`, `ThreadError`, ...), `reason` its reason where it has one, and `cause` the
 * error itself.
 *
 * Of a `job.delegate` that failed, `run` is the run that did not succeed, where one was started, and
 * `error` its own error as `nest.runs` has it (`_tag`, `message`, `reason`, ...), or that of the
 * dispatch that was refused.
 */
export class NestError extends Error {
  override readonly name = "NestError";
  readonly tag: string;
  readonly reason: string | undefined;
  readonly run: string | undefined;
  readonly error: ErrorFacts | undefined;
  constructor(
    tag: string,
    message: string,
    options: {
      reason?: string | undefined;
      run?: string | undefined;
      error?: ErrorFacts | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.tag = tag;
    this.reason = options.reason;
    this.run = options.run;
    this.error = options.error;
  }
}

/** A field of a value that may have it, as text. */
export const fieldOf = (value: unknown, field: string): string | undefined =>
  Predicate.hasProperty(value, field) ? String(value[field]) : undefined;

/** By its tag alone: the module of the errors loads Node's, which a browser has not. */
const isJobError = (error: unknown): error is JobError => Predicate.isTagged(error, "JobError");

/** An error of the implementation as a `NestError`. */
export const toNestError = (error: unknown): NestError => {
  if (error instanceof NestError) {
    return error;
  }
  const tag = fieldOf(error, "_tag") ?? (error instanceof Error ? error.name : "Error");
  const message = error instanceof Error ? error.message : String(error);
  return new NestError(tag, message, {
    reason: fieldOf(error, "reason"),
    ...(isJobError(error) ? { run: error.run, error: error.error } : {}),
    cause: error,
  });
};

/** The tag of an error of the implementation. */
export const tagOf = (error: unknown): string | undefined => fieldOf(error, "_tag");

/** What a cause has to say: the error it failed with, or else what was thrown. */
// oxlint-disable-next-line quality/no-unknown-returns -- what was thrown may be anything: its callers make it a NestError.
export const thrownBy = (cause: Cause.Cause<unknown>): unknown =>
  Option.getOrElse(Cause.findErrorOption(cause), () => Cause.squash(cause));

export const errorOf = <E>(cause: Cause.Cause<E>): NestError =>
  Cause.hasInterruptsOnly(cause)
    ? new NestError("Interrupted", "Nest was closed while this ran.")
    : toNestError(thrownBy(cause));

/** What an Effect came to, or its error thrown. */
export const settle = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw errorOf(exit.cause);
};

/** Why a run failed, by the tag of its error. */
export const REASONS: Readonly<Record<string, FailureReason>> = {
  ModelsExhausted: "models_exhausted",
  NoResult: "no_result",
  BudgetSpent: "budget",
  JobError: "job",
  HarnessError: "harness",
  InvalidDispatch: "invalid_dispatch",
  UnknownPreset: "invalid_dispatch",
  ThreadError: "thread",
  WorkspaceError: "workspace",
  StoreError: "storage",
};

const hasAttempts = Schema.is(
  Schema.Struct({
    attempts: Schema.Array(
      Schema.Struct({
        model: Models.ModelSelection,
        kind: Schema.String,
        reason: Schema.String,
        until: Schema.optional(Schema.String),
      }),
    ),
  }),
);

/** Each model's try, of the error of a run, or of that error as it is stored. */
export const attemptsOf = (error: unknown): ReadonlyArray<Attempt> =>
  hasAttempts(error)
    ? error.attempts.map(({ model, kind, reason, until }) => ({
        model,
        kind,
        message: reason,
        ...(until === undefined ? {} : { until }),
      }))
    : [];

// --- promises and iterators --------------------------------------------------------------------

/** `promise`, or the signal's reason once it is aborted. */
export const abortable = <A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> => {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

/** A stream as an async iterator that `signal` stops. */
export async function* iterate<A, E, R>(
  context: Context.Context<R>,
  stream: Stream.Stream<A, E, R>,
  signal: AbortSignal | undefined,
): AsyncGenerator<A> {
  signal?.throwIfAborted();
  const iterator = Stream.toAsyncIterableWith(Stream.mapError(stream, toNestError), context)[
    Symbol.asyncIterator
  ]();
  try {
    while (true) {
      const next = await abortable(iterator.next(), signal);
      if (next.done === true) {
        return;
      }
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}

// --- the calls ---------------------------------------------------------------------------------

/** `T` with every Effect and Stream in it failing with `E`: what a Nest elsewhere can do. */
export type Failing<T, E> =
  T extends Effect.Effect<infer A, infer _E, infer R>
    ? Effect.Effect<A, E, R>
    : T extends Stream.Stream<infer A, infer _E, infer R>
      ? Stream.Stream<A, E, R>
      : T extends (...args: infer Args) => infer Result
        ? (...args: Args) => Failing<Result, E>
        : T extends object
          ? { readonly [K in keyof T]: Failing<T[K], E> }
          : T;

/** A dispatch, with a preset (or its name) or without, whatever its result's type. */
export type AnyDispatch = (
  first: Preset.Any | string | undefined | DispatchOptions,
  second?: DispatchOptions,
) => Promise<Run>;

/* oxlint-disable typescript/no-unsafe-type-assertion -- one implementation of the overloads: the
   type of a result is of the schema that decodes it. */

/** `dispatch` and `run` over their one implementation. */
export const dispatchCalls = (dispatch: AnyDispatch): Pick<Nest, "dispatch" | "run"> => ({
  dispatch: dispatch as Nest["dispatch"],
  run: (async (
    first: Preset.Any | string | undefined | DispatchOptions,
    second?: DispatchOptions,
  ) => {
    const started = await dispatch(first, second);
    return started.wait();
  }) as Nest["run"],
});

/** `threads.send` over a dispatch. */
export const sendWith = (dispatch: AnyDispatch): Nest["threads"]["send"] =>
  ((thread: string, options: DispatchOptions) =>
    dispatch({ ...options, thread })) as Nest["threads"]["send"];

/* oxlint-enable typescript/no-unsafe-type-assertion */

/** The calls that are the same wherever the Nest is. */
type SharedKey =
  | "role"
  | "runs"
  | "schedules"
  | "threads"
  | "steers"
  | "requests"
  | "attachments"
  | "events"
  | "eventsHead"
  | "readEvents"
  | "export"
  | "workspaces"
  | "planUsage"
  | "catalog"
  | "defaultModel"
  | "models"
  | "cooldowns"
  | "usage"
  | "changes"
  | "signal"
  | "follows"
  | "auth";

type Service = NestCore.Nest["Service"];

/** The Effects those calls run: a Nest's own, or a remote's. */
export type Calls<E = unknown> = Failing<
  Pick<Service, Exclude<SharedKey, "follows" | "runs" | "schedules" | "threads">>,
  E
> & {
  /** All but `handle` and `send`, which give a run of their maker's. */
  readonly runs: Failing<Omit<Service["runs"], "handle">, E>;
  readonly threads: Failing<Omit<Service["threads"], "send">, E>;
  /** All but `kinds`, which a Nest in this process has at hand. */
  readonly providers: Failing<Omit<Service["providers"], "kinds">, E>;
  /** All but `kinds`, for the same reason, and `connect`, which gives another of its maker's. */
  readonly machines: Failing<Omit<Service["machines"], "kinds" | "connect" | "send">, E>;
  readonly follows: Failing<Omit<Service["follows"], "create">, E> & {
    readonly create: (options: FollowOptions) => Effect.Effect<Store.Follow, E>;
  };
  readonly schedules: Failing<Omit<Service["schedules"], "create" | "update">, E> & {
    readonly create: (options: ScheduleOptions) => Effect.Effect<Store.Schedule, E>;
    readonly update: (
      id: string,
      changes: ScheduleChanges,
      options?: { readonly raiseAccess?: boolean | undefined },
    ) => Effect.Effect<Store.Schedule, E>;
  };
};

/** The plain calls over their Effects: `run` and `stream` are the maker's. */
export const plainCalls = (
  service: Calls,
  run: <A>(effect: Effect.Effect<A, unknown>) => Promise<A>,
  stream: <A>(
    events: Stream.Stream<A, unknown>,
    signal: AbortSignal | undefined,
  ) => AsyncGenerator<A>,
): Pick<Nest, Exclude<SharedKey, "runs" | "threads">> & {
  readonly runs: Omit<Nest["runs"], "handle">;
  readonly threads: Omit<Nest["threads"], "send">;
  readonly providers: Omit<Nest["providers"], "kinds">;
  readonly machines: Omit<Nest["machines"], "kinds" | "connect">;
} => ({
  role: () => run(service.role),
  runs: {
    read: async (id) => Option.getOrUndefined(await run(service.runs.read(id))),
    events: (id, eventsOptions = {}) => run(service.runs.events(id, eventsOptions)),
    follow: (id, followOptions = {}) => {
      const { signal, ...rest } = followOptions;
      return stream(service.runs.follow(id, rest), signal);
    },
    list: (listOptions = {}) => run(service.runs.list(listOptions)),
    children: (id) => run(service.runs.children(id)),
    diff: (id, diffOptions = {}) => run(service.runs.diff(id, diffOptions)),
  },
  schedules: {
    create: (scheduleOptions) => run(service.schedules.create(scheduleOptions)),
    list: (listOptions = {}) => run(service.schedules.list(listOptions)),
    read: async (id) => Option.getOrUndefined(await run(service.schedules.read(id))),
    update: (id, changes, updateOptions = {}) =>
      run(service.schedules.update(id, changes, updateOptions)),
    pause: (id) => run(service.schedules.pause(id)),
    resume: (id) => run(service.schedules.resume(id)),
    trigger: (id, triggerOptions = {}) => run(service.schedules.trigger(id, triggerOptions)),
    history: (id, historyOptions = {}) => run(service.schedules.history(id, historyOptions)),
    remove: (id) => run(service.schedules.remove(id)),
  },
  threads: {
    list: (listOptions = {}) => run(service.threads.list(listOptions)),
    read: async (id) => Option.getOrUndefined(await run(service.threads.read(id))),
    timeline: (id, timelineOptions = {}) => run(service.threads.timeline(id, timelineOptions)),
    fork: (id, forkOptions = {}) => run(service.threads.fork(id, forkOptions)),
    compact: (id, compactOptions = {}) => run(service.threads.compact(id, compactOptions)),
    rollback: (id, rollbackOptions = {}) => run(service.threads.rollback(id, rollbackOptions)),
    diff: (id, diffOptions = {}) => run(service.threads.diff(id, diffOptions)),
    rename: (id, title, renameOptions = {}) =>
      run(service.threads.rename(id, title, renameOptions)),
    archive: (id, archiveOptions = {}) => run(service.threads.archive(id, archiveOptions)),
    unarchive: (id, archiveOptions = {}) => run(service.threads.unarchive(id, archiveOptions)),
    remove: (id, removeOptions = {}) => run(service.threads.remove(id, removeOptions)),
  },
  steers: {
    read: async (id) => Option.getOrUndefined(await run(service.steers.read(id))),
    list: (filter = {}) => run(service.steers.list(filter)),
  },
  requests: {
    list: (filter = {}) => run(service.requests.list(filter)),
    answer: (request, answer, answerOptions = {}) =>
      run(service.requests.answer(request, answer, answerOptions)),
  },
  attachments: {
    put: (input) => run(service.attachments.put(input)),
    get: async (id) => Option.getOrUndefined(await run(service.attachments.get(id))),
    meta: async (id) => Option.getOrUndefined(await run(service.attachments.meta(id))),
    list: () => run(service.attachments.list()),
    remove: (id) => run(service.attachments.remove(id)),
  },
  events: (eventsOptions = {}) => {
    const { signal, ...filter } = eventsOptions;
    return stream(service.events(filter), signal);
  },
  eventsHead: () => run(service.eventsHead),
  readEvents: (readOptions = {}) => run(service.readEvents(readOptions)),
  export: (target) => run(service.export(target)),
  workspaces: {
    list: (filter = {}) => run(service.workspaces.list(filter)),
    remove: (id, removeOptions = {}) => run(service.workspaces.remove(id, removeOptions)),
    clean: (rules) => run(service.workspaces.clean(rules)),
    diff: (id, diffOptions = {}) => run(service.workspaces.diff(id, diffOptions)),
  },
  planUsage: (provider) => run(service.planUsage(provider)),
  catalog: (catalogOptions = {}) => run(service.catalog(catalogOptions)),
  defaultModel: {
    get: async () => Option.getOrUndefined(await run(service.defaultModel.get)),
    set: (model) => run(service.defaultModel.set(model)),
    clear: () => run(service.defaultModel.clear),
  },
  models: {
    list: () => run(service.models.list),
    get: async (name) => Option.getOrUndefined(await run(service.models.get(name))),
    set: (name, models) => run(service.models.set(name, models)),
    remove: (name) => run(service.models.remove(name)),
    favorites: () => run(service.models.favorites),
    setFavorites: (models) => run(service.models.setFavorites(models)),
  },
  cooldowns: {
    list: () => run(service.cooldowns.list),
    clear: (target) => run(service.cooldowns.clear(target)),
  },
  usage: {
    limits: (limitsOptions = {}) => run(service.usage.limits(limitsOptions)),
    totals: (totalsOptions = {}) => run(service.usage.totals(totalsOptions)),
    prices: () => run(service.usage.prices),
    setPrice: (model, price) => run(service.usage.setPrice(model, price)),
    clearPrice: (model) => run(service.usage.clearPrice(model)),
  },
  changes: (changesOptions = {}) => stream(service.changes, changesOptions.signal),
  signal: (name, signalOptions = {}) => run(service.signal(name, signalOptions)),
  follows: {
    create: (followOptions) => run(service.follows.create(followOptions)),
    list: (listOptions = {}) => run(service.follows.list(listOptions)),
    read: async (id) => Option.getOrUndefined(await run(service.follows.read(id))),
    cancel: (id, cancelOptions = {}) => run(service.follows.cancel(id, cancelOptions)),
  },
  providers: {
    list: () => run(service.providers.list),
    add: (id, settings) => run(service.providers.add(id, settings)),
    update: (id, changes) => run(service.providers.update(id, changes)),
    remove: (id) => run(service.providers.remove(id)),
    enable: (id) => run(service.providers.enable(id)),
    disable: (id) => run(service.providers.disable(id)),
    reorder: (ids) => run(service.providers.reorder(ids)),
    check: async (id) => Option.getOrUndefined(await run(service.providers.check(id))),
    install: (id) => run(service.providers.install(id)),
    registry: () => run(service.providers.registry),
    addFromRegistry: (agent) => run(service.providers.addFromRegistry(agent)),
    page: () => run(service.providers.page),
    save: (change) => run(service.providers.save(change)),
  },
  machines: {
    list: () => run(service.machines.list),
    read: async (machine) => Option.getOrUndefined(await run(service.machines.read(machine))),
    add: (name, input, addOptions = {}) => run(service.machines.add(name, input, addOptions)),
    remove: (machine) => run(service.machines.remove(machine)),
    status: (machine) => run(service.machines.status(machine)),
    update: (machine, updateOptions = {}) => run(service.machines.update(machine, updateOptions)),
  },
  auth: {
    state: (provider) => run(service.auth.state(provider)),
    watch: (provider, watchOptions = {}) =>
      stream(service.auth.watch(provider), watchOptions.signal),
    signIn: (provider, signInOptions = {}) => run(service.auth.signIn(provider, signInOptions)),
    respond: (provider, answer) => run(service.auth.respond(provider, answer)),
    cancel: (provider, cancelOptions = {}) => run(service.auth.cancel(provider, cancelOptions)),
    signOut: (provider) => run(service.auth.signOut(provider)),
  },
});
