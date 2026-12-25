// Schedules: a message dispatched to an agent at a time (`at`), every so long (`every`) or by a
// cron expression on a time zone's clock (`cron`), on a thread that is there, one of the
// schedule's own, or a new one each time. What a caller does with one is here: making, changing,
// pausing, resuming, triggering, reading and removing it, each checked in the transaction that
// writes it, from any process. What the worker does with a due one is in `Firing.ts`; when it is
// due, in `Recurrence.ts`; what follows from how it went, in `Executions.ts`.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type * as Access from "./Access.ts";
import * as Agents from "./Agents.ts";
import * as Commands from "./Commands.ts";
import { InvalidDispatch, ScheduleError } from "./Errors.ts";
import * as Events from "./Events.ts";
import * as Executions from "./Executions.ts";
import type * as Models from "./Models.ts";
import * as Recurrence from "./Recurrence.ts";
import * as Queries from "./Queries.ts";
import type { Runtime } from "./Runtime.ts";
import * as Store from "./Store.ts";
import * as Workspace from "./Workspace.ts";

export { nextAfter } from "./Recurrence.ts";

type Time = Date | string | number;

/** The options both shapes take alike: no Effect type here. */
export interface PlainSettings {
  /** What a person calls it, and the title of the threads it starts. Not unique. */
  readonly name?: string | undefined;
  /**
   * - `current`: the thread given by `thread`, whose conversation each run goes on with.
   * - `persistent`: a thread of the schedule's own (or the one with `key`), which each run goes
   *   on with.
   * - `fresh` (the default): a new thread each time.
   *
   * Left out, `thread` means `current` and `key` means `persistent`.
   */
  readonly context?: Store.ScheduleContext | undefined;
  /** The thread it continues, by id; or `key`, the thread of that key; or neither. */
  readonly thread?: string | undefined;
  readonly key?: string | undefined;
  readonly message?: string | undefined;
  /** Fires once, then: a `Date`, an ISO time, or epoch milliseconds. */
  readonly at?: Time | undefined;
  /**
   * Fires at the times a cron expression names (`minute hour day month weekday`), on the clock
   * of `timezone`. A time the clock skips going forward comes as much later as it skipped; one
   * that comes twice going back fires once, unless the expression runs through every hour.
   */
  readonly cron?: string | undefined;
  /** The IANA time zone of `cron`, such as `Asia/Almaty`. Default: this process's, recorded. */
  readonly timezone?: string | undefined;
  /** It does not fire after this time. */
  readonly until?: Time | undefined;
  /** It fires this many times at most. Times skipped, and triggers by hand, are not counted. */
  readonly maxExecutions?: number | undefined;
  /**
   * What it does with a time that comes while an execution of it has not ended: nothing
   * (`skip`), run it after (`queue`), or run it (`allow`, the default; runs on one thread still
   * wait for each other).
   */
  readonly overlap?: Store.Overlap | undefined;
  /**
   * What it does with the times that passed while no worker ran: nothing (`skip`), one execution
   * for all of them (`once`, the default), or one for each, the latest 100 (`catch-up`).
   */
  readonly misfire?: Store.Misfire | undefined;
  /** Stops it once this many executions in a row failed. Default: never. */
  readonly suspendAfter?: number | undefined;
  /** Starts a run on `thread` that says how an execution ended: `on` every end, by default. */
  readonly notify?:
    | { readonly thread: string; readonly on?: Store.NotifyOn | undefined }
    | undefined;
  /** What the harness's own tools may do in its runs, instead of the agent's. */
  readonly access?: Access.Level | Events.RunAccess | undefined;
  /** How its runs' permission requests are answered, instead of the agent's choice. */
  readonly permissions?: Access.Permissions | undefined;
  /** The model its runs are on, with `options`; or `models`, a failover list. As a dispatch's. */
  readonly model?: string | undefined;
  readonly options?: Models.Options | undefined;
  readonly models?: Models.List | undefined;
  /** Instructions for its runs, after the agent's own. */
  readonly instructions?: string | undefined;
  readonly ref?: string | undefined;
}

/** Which thread a schedule's runs are on, when it fires, and what each is dispatched with. */
export interface Settings extends PlainSettings {
  /** Fires every so long: milliseconds, or a duration such as `"1 hour"`. At least a second. */
  readonly every?: Duration.Input | undefined;
  /**
   * How many more runs an execution gets while its run fails, the first after `delay` (a minute
   * by default), and twice as long before each next one.
   */
  readonly retry?:
    | { readonly max: number; readonly delay?: Duration.Input | undefined }
    | undefined;
  /** Where its runs work, instead of the thread's or the agent's; and a worktree's ref. */
  readonly workspace?: Workspace.Choice | undefined;
  /**
   * How long each run may take in all, from when it starts to work (its time in the queue does
   * not count). One that takes longer is stopped, and failed. It is its turns' limit too.
   */
  readonly timeout?: Duration.Input | undefined;
}

export interface CreateOptions extends Settings {
  /** The agent, by name. Default: Nest's own (`default`). */
  readonly agent?: string | undefined;
  /** The project, for a schedule with no thread. Default: Nest's. */
  readonly project?: string | undefined;
  readonly message: string;
  readonly actor?: Events.Actor | undefined;
  /** `false` refuses one whose runs would do more than the agent's own access. Default `true`. */
  readonly raiseAccess?: boolean | undefined;
}

/** A duration as JSON or a command line has it: milliseconds, or its words (`"1 hour"`). */
type Words = number | string;

type Plain<T> = {
  readonly [K in keyof T]: K extends "every" | "timeout"
    ? Words | Extract<T[K], null | undefined>
    : K extends "retry"
      ? | { readonly max: number; readonly delay?: Words | undefined }
        | Extract<T[K], null | undefined>
      : T[K];
};

/** Options whose durations were given as JSON or typed: `fieldsOf` reads them, and refuses others. */
export const fromPlain: {
  (options: Plain<CreateOptions>): CreateOptions;
  (changes: Plain<Changes>): Changes;
} = (given_: unknown) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a duration's words are any string until `Duration.fromInput` reads them, and the schedule fails as invalid where it cannot.
  given_ as CreateOptions & Changes;

/**
 * What `update` changes: a setting left out stays, and `null` takes it away. One of `at`, `every`
 * and `cron` replaces when it fires; one of `context`, `thread` and `key`, the thread it is on.
 */
export type Changes = { readonly [K in keyof Settings]?: Settings[K] | null };

/** Checked in the transaction that writes a schedule, with the schedule as it will be. */
export type Guard<E> = (
  tx: Store.Tx,
  schedule: Store.Schedule,
  before: Store.Schedule | undefined,
) => Effect.Effect<void, E | Store.StoreError>;

/** For a schedule an agent makes inside a run: what its runs may do, and what it hangs on. */
export interface Maker<E> {
  readonly check?: Guard<E>;
  /** The most its runs may do. */
  readonly ceiling: Events.Ceiling;
  /** The most the run that tells its `notify` thread may do. Default: `ceiling`. */
  readonly notifyCeiling?: Events.Ceiling;
  /**
   * One that belongs to the run that made it: it fires in that run's tree, against its limits,
   * and ends when that run, or one above it, is cancelled.
   */
  readonly owner?: {
    readonly run: string;
    readonly tree: Events.Tree;
    /** The run's toolkits, for runs of the same agent. */
    readonly toolkits?: Store.Run["toolkits"];
  };
  /** One that stands on its own: who made it, and in which run. */
  readonly madeBy?: { readonly agent: string; readonly run: string };
}

/** Who changes a schedule, as far as it limits what they may. */
export interface Caller<E> {
  readonly check?: Guard<E> | undefined;
  /** Refuses a change that leaves it with more access than its agent's own. */
  readonly raiseAccess?: boolean | undefined;
  /** For an agent: the most its runs may do from now on, at most what they might before. */
  readonly ceiling?: Events.Ceiling | undefined;
  /** For an agent that changes whom it notifies: the most the run that tells it may do. */
  readonly notifyCeiling?: Events.Ceiling | undefined;
  readonly actor?: Events.Actor | undefined;
}

/** Which schedules `list` lists, oldest first. */
export interface ListOptions {
  readonly project?: string | undefined;
  readonly thread?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly name?: string | undefined;
}

const MIN_EVERY = 1000;
/** The longest a run may be given: what a timer holds. */
const MAX_TIMEOUT = 24 * 24 * 60 * 60 * 1000;
const MAX_RETRIES = 10;
const RETRY_DELAY = 60_000;
/** The most executions a schedule has waiting; a time that comes with as many is skipped. */
export const MAX_QUEUED = 100;

const invalid = (issues: string, schedule?: string) =>
  new ScheduleError({
    reason: "invalid",
    issues,
    ...(schedule === undefined ? {} : { schedule }),
  });

const millisOf = (input: Duration.Input): number | undefined =>
  Option.getOrUndefined(Option.map(Duration.fromInput(input), Duration.toMillis));

const timeOf = (at: Time): number =>
  Predicate.isDate(at) ? at.getTime() : typeof at === "number" ? at : Date.parse(at);

const isCount = (value: number) => Number.isSafeInteger(value) && value >= 1;

export const timingOf = (schedule: Store.Schedule): Recurrence.Timing => schedule;

/** A thread a schedule may run on: one of its agent's, neither archived nor deleted. */
const usable = (thread: Store.Thread | undefined, agent: string): string | undefined =>
  thread === undefined
    ? "it does not exist."
    : thread.deletedAt !== undefined
      ? `thread ${thread.id} was deleted.`
      : thread.archived
        ? `thread ${thread.id} is archived.`
        : thread.agent !== agent
          ? `thread ${thread.id} is ${thread.agent}'s, not ${agent}'s.`
          : undefined;

/** A schedule's fields that its settings are written to. */
type Fields = { -readonly [K in keyof Store.Schedule]?: Store.Schedule[K] | undefined };

/** Each field that is there, for a type where one that is not has no key. */
const present = <T extends object>(fields: T): { [K in keyof T]: Exclude<T[K], undefined> } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the entries that are undefined are taken out right here, which `fromEntries` cannot say.
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };

const given = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

/**
 * The fields settings change, each read and checked by itself: a key that is there and
 * `undefined` is taken away. What they come to together is `checkWhole`'s.
 */
const fieldsOf = Effect.fnUntraced(function* (
  agent: string,
  id: string,
  changes: Changes,
  before: Store.Schedule | undefined,
): Effect.fn.Return<Fields, ScheduleError | InvalidDispatch> {
  const fields: Fields = {};
  const clear = <K extends keyof Changes & keyof Fields>(...names: ReadonlyArray<K>) => {
    for (const name of names) {
      if (changes[name] === null) {
        fields[name] = undefined;
      }
    }
  };
  clear(
    "name",
    "until",
    "maxExecutions",
    "overlap",
    "misfire",
    "retry",
    "suspendAfter",
    "notify",
    "access",
    "permissions",
    "model",
    "options",
    "models",
    "instructions",
    "workspace",
    "ref",
    "timeout",
  );
  if (given(changes.name)) {
    const name = changes.name.trim();
    if (name === "" || name.length > 200) {
      return yield* invalid("its name is 1 to 200 characters.", id);
    }
    fields.name = name;
  }
  if (changes.message === null || (given(changes.message) && changes.message.trim() === "")) {
    return yield* invalid("its message is empty.", id);
  }
  if (given(changes.message)) {
    fields.message = changes.message;
  }

  // When it fires: one of the three, replacing the one it had.
  const timings = [changes.at, changes.every, changes.cron].filter(given);
  if (timings.length > 1 || (timings.length === 0 && before === undefined)) {
    return yield* invalid("give it `at` (once), `every` or `cron` (repeating), one of them.", id);
  }
  if (timings.length === 1) {
    fields.runAt = undefined;
    fields.every = undefined;
    fields.cron = undefined;
  } else if (changes.at === null || changes.every === null || changes.cron === null) {
    return yield* invalid("a schedule has a time: give it another one, or remove it.", id);
  }
  if (given(changes.every)) {
    const every = millisOf(changes.every);
    if (every === undefined || !Number.isFinite(every) || !(every >= MIN_EVERY)) {
      return yield* invalid("`every` is a duration of at least a second.", id);
    }
    fields.every = every;
  }
  if (given(changes.at)) {
    const at = timeOf(changes.at);
    if (!Number.isFinite(at)) {
      return yield* invalid("`at` is a Date, an ISO time or epoch milliseconds.", id);
    }
    fields.runAt = at;
  }
  const cron = given(changes.cron)
    ? changes.cron.trim()
    : timings.length === 0
      ? before?.cron
      : undefined;
  if (cron === undefined) {
    if (given(changes.timezone)) {
      return yield* invalid("`timezone` goes with `cron`.", id);
    }
    if (before?.timezone !== undefined) {
      fields.timezone = undefined;
    }
  } else {
    const timezone =
      changes.timezone === null
        ? Recurrence.localZone()
        : (changes.timezone ?? before?.timezone ?? Recurrence.localZone());
    const problem = Recurrence.problemOf(cron, timezone);
    if (problem !== undefined) {
      return yield* invalid(problem, id);
    }
    fields.cron = cron;
    fields.timezone = timezone;
  }
  if (given(changes.until)) {
    const until = timeOf(changes.until);
    if (!Number.isFinite(until)) {
      return yield* invalid("`until` is a Date, an ISO time or epoch milliseconds.", id);
    }
    fields.until = until;
  }
  for (const name of ["maxExecutions", "suspendAfter"] as const) {
    const count = changes[name];
    if (given(count)) {
      if (!isCount(count)) {
        return yield* invalid(`\`${name}\` is a whole number, at least 1.`, id);
      }
      fields[name] = count;
    }
  }
  if (given(changes.overlap)) {
    fields.overlap = changes.overlap;
  }
  if (given(changes.misfire)) {
    fields.misfire = changes.misfire;
  }
  if (given(changes.retry)) {
    const { max } = changes.retry;
    const delay = changes.retry.delay === undefined ? RETRY_DELAY : millisOf(changes.retry.delay);
    if (!Number.isSafeInteger(max) || max < 0 || max > MAX_RETRIES) {
      return yield* invalid(`\`retry.max\` is a whole number from 0 to ${MAX_RETRIES}.`, id);
    }
    if (delay === undefined || !Number.isFinite(delay) || delay < 0) {
      return yield* invalid("`retry.delay` is a duration.", id);
    }
    fields.retry = max === 0 ? undefined : { max, delay };
  }
  if (given(changes.timeout)) {
    const timeout = millisOf(changes.timeout);
    if (timeout === undefined || !(timeout > 0) || timeout > MAX_TIMEOUT) {
      return yield* invalid("`timeout` is a duration, of 24 days at most.", id);
    }
    fields.timeout = timeout;
  }
  if (given(changes.notify)) {
    fields.notify = { thread: changes.notify.thread, on: changes.notify.on ?? "always" };
  }

  // The thread it is on: what is given, replacing what it had.
  if (
    before === undefined ||
    [changes.context, changes.thread, changes.key].some((each) => each !== undefined)
  ) {
    const thread = changes.thread ?? undefined;
    const key = changes.key ?? undefined;
    if (thread !== undefined && key !== undefined) {
      return yield* invalid("name its thread by id or by key, not both.", id);
    }
    const context =
      changes.context ??
      (thread !== undefined ? "current" : key !== undefined ? "persistent" : "fresh");
    if ((context === "current") !== (thread !== undefined)) {
      return yield* invalid(
        context === "current"
          ? "`context: current` goes on with a thread: name it by `thread`."
          : `a \`thread\` is for \`context: current\`, not ${context}.`,
        id,
      );
    }
    if (context !== "persistent" && key !== undefined) {
      return yield* invalid(`a \`key\` is for \`context: persistent\`, not ${context}.`, id);
    }
    fields.context = context;
    fields.thread = thread;
    fields.threadKey = context === "persistent" ? (key ?? `schedule:${id}`) : undefined;
  }

  // What its runs are dispatched with: read now, so that what can never run is refused at once,
  // and checked against the catalog as each run is dispatched.
  if (given(changes.access)) {
    fields.access = Events.runAccessOf(changes.access);
  }
  if (given(changes.permissions)) {
    fields.permissions = changes.permissions;
  }
  if (given(changes.model)) {
    yield* Agents.parseModels(agent, [changes.model]);
    fields.model = changes.model;
    if (before?.models !== undefined && changes.models === undefined) {
      fields.models = undefined;
    }
  }
  if (given(changes.models)) {
    if (typeof changes.models === "string") {
      yield* Agents.checkListName(agent, changes.models);
      fields.models = changes.models;
    } else {
      yield* Agents.parseModels(agent, changes.models);
      fields.models = changes.models.map((entry) =>
        typeof entry === "string" ? entry : present({ model: entry.model, effort: entry.effort }),
      );
    }
    if (before !== undefined) {
      fields.model = given(changes.model) ? changes.model : undefined;
      fields.options = undefined;
    }
  }
  if (given(changes.options)) {
    fields.options = present({ ...changes.options });
  }
  if (given(changes.instructions)) {
    fields.instructions = changes.instructions;
  }
  if (given(changes.workspace)) {
    if (!Workspace.isChoice(changes.workspace)) {
      return yield* new InvalidDispatch({ reason: "invalid_workspace", agent });
    }
    fields.workspace = Workspace.recorded(changes.workspace);
  }
  if (given(changes.ref)) {
    if (changes.ref === "" || changes.ref.startsWith("-")) {
      return yield* new InvalidDispatch({
        reason: "invalid_ref",
        agent,
        issues: `"${changes.ref}" is not a ref: a ref names a commit, branch or tag, and does not start with "-".`,
      });
    }
    fields.ref = changes.ref;
  }
  return fields;
});

/** A schedule's settings that do not go together, as they are in all. */
const checkWhole = (schedule: Store.Schedule) => {
  if (schedule.model !== undefined && schedule.models !== undefined) {
    return new InvalidDispatch({ reason: "model_and_models", agent: schedule.agent });
  }
  if (schedule.options !== undefined && schedule.models !== undefined) {
    return new InvalidDispatch({
      reason: "invalid_model_options",
      agent: schedule.agent,
      issues: "options go with model; in a list of models, give each entry its effort.",
    });
  }
  if (
    schedule.ref !== undefined &&
    schedule.workspace !== undefined &&
    !Commands.isWorktree(schedule.workspace)
  ) {
    return new InvalidDispatch({
      reason: "invalid_ref",
      agent: schedule.agent,
      issues: "a ref was given for a run that works in no worktree.",
    });
  }
  if (schedule.misfire === "catch-up" && schedule.overlap === "skip") {
    return invalid(
      "`misfire: catch-up` runs the times it missed one after another, which `overlap: skip` would skip: use `queue`.",
      schedule.id,
    );
  }
  return undefined;
};

/**
 * Why a schedule's runs would do more than its agent says they may, or work where a caller who
 * may not raise it cannot send them; `undefined` when neither.
 */
export const raisedBy = (agent: Agents.Named, schedule: Store.Schedule): string | undefined => {
  const raised = Agents.raisedBy(agent, schedule);
  if (raised !== undefined) {
    return raised;
  }
  const workspace = schedule.workspace;
  if (
    workspace === undefined ||
    workspace === "worktree" ||
    (typeof workspace === "object" && "kind" in workspace && workspace.repository === undefined) ||
    (workspace === "current" && (agent.workspace ?? "current") === "current")
  ) {
    return undefined;
  }
  return `workspace ${JSON.stringify(workspace)} is another than ${agent.name}'s own; a worktree of Nest's repository is all that may be asked for.`;
};

const checkRaise = (agent: Agents.Named, schedule: Store.Schedule) => {
  const raised = raisedBy(agent, schedule);
  return raised === undefined
    ? Effect.void
    : Effect.fail(
        new InvalidDispatch({
          reason: "access_raised",
          agent: agent.name,
          issues: `${raised} This caller may lower an agent's access, not raise it (raiseAccess).`,
        }),
      );
};

/** A new thread each time has no one to give it the data its agent makes a thread with. */
const checkData = (agent: Agents.Named, schedule: Store.Schedule) =>
  schedule.context === "fresh"
    ? Effect.asVoid(Agents.dataFor(agent, undefined, false))
    : Effect.void;

/** Checks the thread told of a schedule's ends: in its project, and one a message can go on. */
const checkNotify = Effect.fnUntraced(function* (
  rt: Runtime,
  tx: Store.Tx,
  schedule: Store.Schedule,
) {
  const id = schedule.notify?.thread;
  if (id === undefined) {
    return;
  }
  const thread = Option.getOrUndefined(yield* tx.threads.get(id));
  const problem =
    thread === undefined
      ? `there is no thread ${id} to notify.`
      : thread.deletedAt !== undefined || thread.archived
        ? `thread ${id}, which it notifies, is archived or deleted.`
        : thread.project !== schedule.project
          ? `thread ${id}, which it notifies, is in project ${thread.project}, not ${schedule.project}.`
          : rt.agents.get(thread.agent)?.result !== undefined
            ? `thread ${id} cannot be notified: ${thread.agent} answers with a result, not a message.`
            : undefined;
  if (problem !== undefined) {
    return yield* new ScheduleError({ reason: "thread", schedule: schedule.id, issues: problem });
  }
});

/** The project of the thread a schedule is on, checked: one its agent can run on. */
const checkThread = Effect.fnUntraced(function* (
  tx: Store.Tx,
  schedule: Pick<Store.Schedule, "id" | "thread" | "agent">,
  project: string | undefined,
) {
  if (schedule.thread === undefined) {
    return undefined;
  }
  const thread = Option.getOrUndefined(yield* tx.threads.get(schedule.thread));
  const problem =
    usable(thread, schedule.agent) ??
    (project !== undefined && thread?.project !== project
      ? `thread ${schedule.thread} is not in project ${project}.`
      : undefined);
  if (problem !== undefined || thread === undefined) {
    return yield* new ScheduleError({ reason: "thread", issues: problem });
  }
  return thread.project;
});

/** When a schedule fires next from `now`, or why it never would. */
const nextFrom = (schedule: Store.Schedule, now: number) => {
  if (
    schedule.maxExecutions !== undefined &&
    (schedule.executions ?? 0) >= schedule.maxExecutions
  ) {
    return Effect.fail(
      invalid(
        `it has fired ${schedule.executions ?? 0} times, its limit (maxExecutions ${schedule.maxExecutions}).`,
        schedule.id,
      ),
    );
  }
  const next = Recurrence.first(timingOf(schedule), now);
  if (next === undefined) {
    return Effect.fail(invalid("its time never comes.", schedule.id));
  }
  if (schedule.until !== undefined && next > schedule.until) {
    return Effect.fail(
      invalid(
        `it would not fire before its end (until ${new Date(schedule.until).toISOString()}).`,
        schedule.id,
      ),
    );
  }
  return Effect.succeed(next);
};

/**
 * Writes a schedule, checked: its agent, its thread, when it fires and what its runs are
 * dispatched with; and, for one an agent makes inside a run (`maker`), its `check` in the
 * transaction that writes it.
 */
export const create = Effect.fn("Nest.schedules.create")(function* <E = never>(
  rt: Runtime,
  options: CreateOptions,
  maker?: Maker<E>,
) {
  const agent = yield* Agents.resolve(rt.agents, options.agent);
  const id = Events.makeId("sch");
  const { message: _message, ...fields } = present(
    yield* fieldsOf(agent.name, id, options, undefined),
  );
  const owner = maker?.owner;
  const draft: Store.Schedule = {
    ...fields,
    id,
    project: options.project ?? rt.config.project,
    agent: agent.name,
    message: options.message,
    enabled: true,
    ...(maker === undefined ? {} : { ceiling: maker.ceiling }),
    ...(owner === undefined
      ? {}
      : {
          ownerRun: owner.run,
          tree: owner.tree,
          ...(owner.toolkits === undefined ? {} : { toolkits: owner.toolkits }),
        }),
    ...(maker?.madeBy === undefined ? {} : { madeBy: maker.madeBy }),
    ...(maker === undefined || fields.notify === undefined
      ? {}
      : { notify: { ...fields.notify, ceiling: maker.notifyCeiling ?? maker.ceiling } }),
    createdBy: options.actor ?? rt.config.actor,
    createdAt: "",
  };
  const problem = checkWhole(draft);
  if (problem !== undefined) {
    return yield* problem;
  }
  yield* checkData(agent, draft);
  if (options.raiseAccess === false) {
    yield* checkRaise(agent, draft);
  }
  const created = yield* Store.keyNotTaken(
    rt.store.transaction((tx) =>
      Effect.gen(function* () {
        const project = (yield* checkThread(tx, draft, options.project)) ?? draft.project;
        const schedule: Store.Schedule = {
          ...draft,
          project,
          nextRunAt: yield* nextFrom(draft, tx.now),
          createdAt: new Date(tx.now).toISOString(),
        };
        yield* checkNotify(rt, tx, schedule);
        if (maker?.check !== undefined) {
          yield* maker.check(tx, schedule, undefined);
        }
        yield* tx.schedules.put(schedule);
        return schedule;
      }),
    ),
  );
  rt.local.wake();
  return created;
});

/** The schedules, oldest first. */
export const list = (rt: Runtime, options: ListOptions = {}) =>
  Effect.map(
    rt.store.schedules.list({
      ...(options.project === undefined ? {} : { project: options.project }),
      ...(options.thread === undefined ? {} : { thread: options.thread }),
      ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    }),
    (schedules) =>
      options.name === undefined
        ? schedules
        : schedules.filter((schedule) => schedule.name === options.name),
  );

const notFound = (id: string) => new ScheduleError({ reason: "not_found", schedule: id });

/** A schedule, by its id. */
export const read = (rt: Runtime, id: string) =>
  Effect.flatMap(rt.store.schedules.get(id), (found) =>
    Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail(notFound(id)),
  );

/** How many executions `history` gives when it is not told. */
export const HISTORY = 50;

/** A schedule's executions, the latest first. */
export const history = Effect.fnUntraced(function* (
  rt: Runtime,
  id: string,
  options: { readonly limit?: number | undefined } = {},
) {
  yield* read(rt, id);
  return yield* rt.store.schedules.executions({
    schedule: id,
    order: "desc",
    limit: Queries.countOf(options.limit ?? HISTORY),
  });
});

/** A change of one schedule, in a transaction that reads it and `check`s the caller. */
const change = <A, E, E2 = never>(
  rt: Runtime,
  id: string,
  f: (tx: Store.Tx, schedule: Store.Schedule) => Effect.Effect<A, E>,
  check?: Guard<E2>,
) =>
  rt.store
    .transaction((tx) =>
      Effect.gen(function* () {
        const found = Option.getOrUndefined(yield* tx.schedules.get(id));
        if (found === undefined) {
          return yield* notFound(id);
        }
        if (check !== undefined) {
          yield* check(tx, found, found);
        }
        return yield* f(tx, found);
      }),
    )
    .pipe(
      Store.keyNotTaken,
      Effect.tap(() => Effect.sync(() => rt.local.wake())),
    );

/** Deletes a schedule and its history. A run of it that is under way goes on. */
export const remove = Effect.fn("Nest.schedules.remove")(function* <E = never>(
  rt: Runtime,
  id: string,
  caller: Caller<E> = {},
) {
  yield* change(rt, id, (tx) => tx.schedules.remove(id), caller.check);
});

/**
 * Whether any run in the schedule's cause chain (`ownerRun` up to `rootRun`, including `rootRun`)
 * was cancelled: returns that cancelled run's id, or `undefined`.
 */
export const causeCancelled = (tx: Store.Tx, schedule: Store.Schedule) =>
  Effect.gen(function* () {
    const start = schedule.ownerRun ?? schedule.tree?.rootRun;
    if (start === undefined) {
      return undefined;
    }
    const seen = new Set<string>();
    let current: string | undefined = start;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const found = Option.getOrUndefined(yield* tx.runs.get(current));
      if (found === undefined) {
        break;
      }
      if (found.state === "cancelled") {
        return found.id;
      }
      current = Commands.causeOf(found);
    }
    if (schedule.tree !== undefined && !seen.has(schedule.tree.rootRun)) {
      const root = Option.getOrUndefined(yield* tx.runs.get(schedule.tree.rootRun));
      if (root?.state === "cancelled") {
        return root.id;
      }
    }
    return undefined;
  });

/** Refuses to start a schedule whose run was cancelled, or whose thread cannot take it. */
const checkStart = Effect.fnUntraced(function* (tx: Store.Tx, schedule: Store.Schedule) {
  const cancelledBy = yield* causeCancelled(tx, schedule);
  if (cancelledBy !== undefined) {
    return yield* invalid(`its owning run (${cancelledBy}) was cancelled.`, schedule.id);
  }
  yield* checkThread(tx, schedule, undefined);
});

/**
 * Changes a schedule's settings. What it is now dispatched with is checked as a new schedule's
 * is; a run under way goes on as it was, and an execution that waits runs with the new ones. One
 * that is not enabled stays so until it is resumed.
 */
export const update = Effect.fn("Nest.schedules.update")(function* <E = never>(
  rt: Runtime,
  id: string,
  changes: Changes,
  caller: Caller<E> = {},
) {
  return yield* change(rt, id, (tx, found) =>
    Effect.gen(function* () {
      const agent = yield* Agents.resolve(rt.agents, found.agent);
      const fields = yield* fieldsOf(found.agent, id, changes, found);
      const { nextRunAt, ceiling, ...rest } = found;
      const { notify, ...merged } = present({ ...rest, ...fields });
      const lowered =
        ceiling === undefined || caller.ceiling === undefined
          ? ceiling
          : Agents.meet(ceiling, caller.ceiling);
      const told =
        found.notify?.ceiling === undefined || caller.notifyCeiling === undefined
          ? (found.notify?.ceiling ?? caller.notifyCeiling)
          : Agents.meet(found.notify.ceiling, caller.notifyCeiling);
      const changed: Store.Schedule = {
        ...(merged as Store.Schedule),
        ...(lowered === undefined ? {} : { ceiling: lowered }),
        ...(notify === undefined
          ? {}
          : {
              notify: {
                thread: notify.thread,
                on: notify.on,
                ...((told ?? lowered) === undefined ? {} : { ceiling: told ?? lowered }),
              },
            }),
        revision: (found.revision ?? 0) + 1,
      };
      const problem = checkWhole(changed);
      if (problem !== undefined) {
        return yield* problem;
      }
      if (changed.context !== found.context) {
        yield* checkData(agent, changed);
      }
      if (caller.raiseAccess === false) {
        yield* checkRaise(agent, changed);
      }
      if (changed.thread !== found.thread) {
        yield* checkThread(tx, changed, found.project);
      }
      if (notify !== undefined && notify.thread !== found.notify?.thread) {
        yield* checkNotify(rt, tx, changed);
      }
      const retimed = (["at", "every", "cron", "timezone"] as const).some(
        (name) => changes[name] !== undefined,
      );
      let next = nextRunAt;
      if (found.enabled && (retimed || nextRunAt === undefined)) {
        next = yield* nextFrom(changed, tx.now);
      } else if (found.enabled && (given(changes.until) || given(changes.maxExecutions))) {
        yield* nextFrom(changed, tx.now);
        if (changed.until !== undefined && nextRunAt !== undefined && nextRunAt > changed.until) {
          return yield* invalid("it would not fire before its end: pause it, or remove it.", id);
        }
      }
      const written: Store.Schedule = {
        ...changed,
        ...(next === undefined || !found.enabled ? {} : { nextRunAt: next }),
      };
      if (caller.check !== undefined) {
        yield* caller.check(tx, written, found);
      }
      yield* tx.schedules.put(written);
      return written;
    }),
  );
});

/**
 * Stops a schedule until it is resumed: it does not fire, nor run what it had waiting; a run
 * under way goes on.
 */
export const pause = Effect.fn("Nest.schedules.pause")(function* <E = never>(
  rt: Runtime,
  id: string,
  caller: Caller<E> = {},
) {
  return yield* change(
    rt,
    id,
    (tx, found) =>
      found.enabled
        ? Executions.stop(tx, found, "paused", undefined, caller.actor ?? rt.config.actor)
        : Effect.succeed(found),
    caller.check,
  );
});

/**
 * Starts a schedule that stopped again, whatever stopped it, with no failures counted. One that
 * repeats fires next as if it were made now; a one-off one at its time, or at once when that has
 * passed.
 */
export const resume = Effect.fn("Nest.schedules.resume")(function* <E = never>(
  rt: Runtime,
  id: string,
  caller: Caller<E> = {},
) {
  return yield* change(rt, id, (tx, found) =>
    Effect.gen(function* () {
      const { stopped: _stopped, nextRunAt: _next, ...rest } = found;
      const resumed: Store.Schedule = { ...rest, enabled: true, consecutiveFailures: 0 };
      if (caller.check !== undefined) {
        yield* caller.check(tx, resumed, found);
      }
      if (found.enabled) {
        return found;
      }
      yield* checkStart(tx, found);
      const next = Math.max(yield* nextFrom(resumed, tx.now), tx.now);
      if (found.until !== undefined && next > found.until) {
        return yield* invalid("its end (until) has passed: give it a later one first.", id);
      }
      const written = { ...resumed, nextRunAt: next };
      yield* tx.schedules.put(written);
      return written;
    }),
  );
});

/**
 * Runs a schedule once now, whether it is enabled or not, beside its own times: an execution the
 * store's worker starts. `overlap` holds for it as for any other.
 */
export const trigger = Effect.fn("Nest.schedules.trigger")(function* <E = never>(
  rt: Runtime,
  id: string,
  caller: Caller<E> = {},
) {
  return yield* change(
    rt,
    id,
    (tx, found) =>
      Effect.gen(function* () {
        yield* checkStart(tx, found);
        const by = caller.actor ?? rt.config.actor;
        const open = yield* Executions.openOf(tx, id);
        const refused =
          found.overlap === "skip" && open.length > 0
            ? ("overlap" as const)
            : open.filter(({ state }) => state === "queued").length >= MAX_QUEUED
              ? ("queue_full" as const)
              : undefined;
        if (refused !== undefined) {
          return yield* Executions.skip(tx, found, {
            scheduledFor: tx.now,
            reason: refused,
            trigger: "manual",
            by,
          });
        }
        const execution: Store.ScheduleExecution = {
          id: Events.makeId("exe"),
          schedule: id,
          project: found.project,
          trigger: "manual",
          scheduledFor: tx.now,
          state: "queued",
          runs: [],
          startAt: tx.now,
          ...(by === undefined ? {} : { by }),
          createdAt: new Date(tx.now).toISOString(),
        };
        yield* tx.schedules.putExecution(execution);
        return execution;
      }),
    caller.check,
  );
});
