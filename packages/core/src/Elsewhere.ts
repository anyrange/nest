// Child runs on other machines: an agent whose host lets it (`delegation`'s `machines`) hands a task
// to the Nest of a machine this one reaches. Such a child is a run here too, of a job that stands for
// it: it dispatches there, passes on what that run asks a person, and ends as it ends. So whoever
// waits for it, cancels it or is told of it does so as with any child, and a restart of this
// process changes nothing: the run there goes on, and the job finds it again by its own ids.
//
// The job's name is `<preset>@<machine>`, which no preset or job of the host's can have. It is made when it
// is asked for by that name, and is listed nowhere; a client starts none by it (`Presets.resolve`).
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
import * as Budget from "./Budget.ts";
import * as Commands from "./Commands.ts";
import { withCauses } from "./errorText.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Job from "./Job.ts";
import * as Machines from "./Machines.ts";
import * as Models from "./Models.ts";
import type * as Remote from "./Remote.ts";
import type { Runtime } from "./Runtime.ts";
import * as Store from "./Store.ts";
import type * as UsageReport from "./UsageReport.ts";

/** The outbox row that cancels the run on the machine once the one that stands for it was. */
export const CANCEL = "machine.cancel";

/** How long a machine may take to be reached before a run that is to begin there fails. */
const REACH = Duration.minutes(1);
/** How long `capabilities` waits for a machine. */
const LIST = Duration.seconds(8);
/** How often a machine that is not there is tried again. */
const AGAIN = Schedule.min([
  Schedule.exponential(Duration.millis(250)),
  Schedule.spaced(Duration.seconds(5)),
]);

const SEPARATOR = "@";

const nameOf = (preset: string | undefined, machine: string) =>
  `${preset ?? Presets.DEFAULT}${SEPARATOR}${machine}`;

/** The preset there and the machine a job's name is of; `undefined` for a job of this Nest. */
export const partsOf = (
  name: string,
): { readonly preset: string | undefined; readonly machine: string } | undefined => {
  const at = name.indexOf(SEPARATOR);
  if (at === -1) {
    return undefined;
  }
  const preset = name.slice(0, at);
  return {
    preset: preset === Presets.DEFAULT ? undefined : preset,
    machine: name.slice(at + 1),
  };
};

// --- the job -------------------------------------------------------------------------------------

/** What a thread of one keeps: the machine by its id, whatever it is called later. */
const ThreadData = Schema.Struct({
  machine: Schema.String,
  /** The preset its runs there are dispatched with, if any. */
  preset: Schema.optional(Schema.String),
});
type ThreadData = typeof ThreadData.Type;
const decodeThreadData = Schema.decodeUnknownOption(ThreadData);

/** What is chosen of a run for the machine, beside its message. */
const RunData = Schema.Struct({
  title: Schema.optional(Schema.String),
  /** The creation data of the thread there. */
  data: Schema.optional(Schema.Unknown),
  model: Schema.optional(Models.ModelSelection),
  access: Schema.optional(Events.RunAccess),
  /** Whether it works in a worktree of its own there. */
  worktree: Schema.optional(Schema.Boolean),
});
export type RunData = typeof RunData.Type;

/** Whether another try may reach the machine. */
const isAway = (error: unknown): boolean =>
  Machines.isMachineError(error)
    ? error.reason === "unreachable" || error.reason === "setup_failed"
    : Predicate.hasProperty(error, "_tag") &&
      error._tag === "RemoteError" &&
      Predicate.hasProperty(error, "reason") &&
      (error.reason === "unreachable" || error.reason === "machine_unreachable");

/** Again while the machine is not there. */
const whileAway = Schedule.while(AGAIN, ({ input }) => isAway(input));

/** The run there that a run here stands for: dispatched under its id. */
const runThere = Effect.fnUntraced(function* (there: Remote.Remote, id: string) {
  const found = yield* there.runs.list({ idempotencyKey: id, limit: 10 });
  // A Nest that does not know the filter answers with others.
  const own = found.find((run) => run.idempotencyKey === id);
  return own === undefined ? undefined : Option.getOrUndefined(yield* there.runs.handle(own.id));
});

const decodePermission = Schema.decodeUnknownOption(Harness.PermissionRequest);
const decodeQuestions = Schema.decodeUnknownOption(Harness.QuestionRequest);

/** What a run there asks, as its job asks it here. */
const askOf = (request: Store.Request): Job.Ask | undefined => {
  if (request.kind === "question") {
    const asked = Option.getOrUndefined(decodeQuestions(request.payload));
    return asked === undefined
      ? undefined
      : {
          ...(asked.title === undefined ? {} : { title: asked.title }),
          questions: asked.questions,
        };
  }
  const asked = Option.getOrUndefined(decodePermission(request.payload));
  if (asked === undefined) {
    return undefined;
  }
  const input = asked.input === undefined ? "" : `\n\n${JSON.stringify(asked.input, null, 2)}`;
  return {
    title: asked.title,
    questions: [
      {
        id: Commands.DECISION,
        prompt: `May it do this? ${asked.title}${input}`,
        options: [
          { id: "allow_once", label: "Allow once" },
          ...(asked.allowAlways ? [{ id: "allow_always", label: "Allow for the session" }] : []),
          { id: "reject", label: "Reject" },
        ],
      },
    ],
  };
};

/** The answer given here, as the request there takes it. */
const answerOf = (request: Store.Request, answer: Job.Answer): Harness.RequestAnswer => {
  if (request.kind === "question") {
    return answer.status === "answered"
      ? { answers: answer.answers }
      : { answers: answer.status === "declined" ? answer.answers : {}, cancelled: true };
  }
  const chosen = answer.status === "answered" ? answer.answers[Commands.DECISION] : undefined;
  return {
    outcome: chosen === "allow_once" || chosen === "allow_always" ? chosen : "reject",
  };
};

/** The first line of what an agent said, as a run that waits for it shows how far it is. */
const saidIn = (event: Events.FeedEvent): string | undefined => {
  const { type, text } = event.event;
  return type === "message.completed" && typeof text === "string"
    ? text.trim().split("\n", 1)[0]?.slice(0, 200)
    : undefined;
};

/** What the run there and those it led to used, written with the run here: once. */
const writeUsage = (rt: Runtime, id: string, used: ReadonlyArray<UsageReport.Row>) =>
  rt.store.transaction((tx) =>
    Effect.gen(function* () {
      const run = Option.getOrUndefined(yield* tx.runs.get(id));
      if (run?.state !== "running" || run.usageByModel !== undefined || used.length === 0) {
        return;
      }
      yield* Store.keyNotTaken(
        tx.append(
          Events.runStream(id),
          used.map(({ key, provider, model, cost, runs: _runs, partialCost: _, ...tokens }) => ({
            type: "usage",
            model: { provider: provider ?? key, model: model ?? Models.DEFAULT },
            ...tokens,
            ...(cost === undefined ? {} : { cost: { amount: cost, currency: "USD" } }),
          })),
        ),
      );
    }),
  );

const jobFor = (full: () => Runtime) =>
  Job.make({
    name: "elsewhere",
    data: ThreadData,
    runData: RunData,
    run: (job) =>
      Effect.gen(function* () {
        const rt = full();
        const { machine, preset } = job.data;
        const called = Option.match(yield* rt.machines.read(machine), {
          onNone: () => machine,
          onSome: ({ name }) => name,
        });
        const actor: Events.Actor = { kind: "agent", id: job.run, label: job.name };

        yield* job.step(
          "start",
          Effect.gen(function* () {
            const there = yield* rt.machines.connect(machine).pipe(
              Effect.retry(whileAway),
              Effect.timeoutOrElse({
                duration: REACH,
                // The last of what was wrong with it says more than that it took long.
                orElse: () => rt.machines.connect(machine),
              }),
            );
            const run = Option.getOrUndefined(yield* rt.store.runs.get(job.run));
            const { title, data, model, access, worktree } = job.runData;
            const budget = yield* Budget.left(rt.store, run?.rootRun ?? job.run);
            const begun = yield* there
              .dispatch(preset, {
                // Its thread there is this one's, and its run this run's, however often it is asked.
                key: job.thread,
                idempotencyKey: job.run,
                idempotency: "once",
                message: job.message,
                actor,
                ...(title === undefined ? {} : { title }),
                ...(data === undefined ? {} : { data }),
                ...(model === undefined ? {} : { model }),
                ...(access === undefined ? {} : { access }),
                ...(worktree === true ? { workspace: "worktree" as const } : {}),
                ...(run?.ceiling === undefined ? {} : { ceiling: ceilingOf(run, run.ceiling) }),
                ...(budget === undefined ? {} : { budget }),
              })
              .pipe(
                // Asked for, it is waited for: a cancel meanwhile would not know of the run there.
                Effect.uninterruptible,
                // Its answer may be what was lost: asked again, it is the same run.
                Effect.retry({ while: isAway, schedule: AGAIN, times: 15 }),
              );
            // An older Nest passes over what it does not know, and would give it all its preset has.
            if (
              run?.ceiling !== undefined &&
              (yield* Effect.retry(begun.status, whileAway)).ceiling === undefined
            ) {
              yield* Effect.retry(
                begun.cancel({ actor, reason: "it is not held to its parent's access" }),
                whileAway,
              );
              return yield* Effect.fail(
                new Error(
                  `The Nest on ${called} is too old to hold a run to the access of the one that started it: update it.`,
                ),
              );
            }
            return { run: begun.id, thread: begun.thread };
          }),
        );

        return yield* job.step(
          "follow",
          ({ progress }) => Effect.scoped(follow(rt, job, { machine, called }, progress)),
          // It only looks: this process may stop as often as it likes meanwhile.
          { attempts: Number.POSITIVE_INFINITY },
        );
      }),
  });

/** What the run there may do: what this one may cause, and start none of its own past the tree's depth. */
const ceilingOf = (run: Store.Run, ceiling: Events.Ceiling): Events.Ceiling => ({
  ...ceiling,
  toolkits:
    run.limits !== undefined && run.depth >= run.limits.maxDepth
      ? ceiling.toolkits.filter((name) => name !== "delegation")
      : ceiling.toolkits,
});

/** The step a request of the run there is asked in. */
const stepOf = (request: string) => `ask ${request}`;

/** Goes along with the run there until it ends, and gives what it answered. */
const follow = Effect.fnUntraced(function* (
  rt: Runtime,
  job: Job.JobContext<typeof ThreadData.Type, RunData>,
  at: { readonly machine: string; readonly called: string },
  progress: (message: string) => Effect.Effect<void>,
) {
  // Each of its calls waits for a machine that is away: what was asked here stays asked meanwhile.
  const there = yield* Effect.retry(rt.machines.connect(at.machine), whileAway);
  const run = yield* Effect.retry(runThere(there, job.run), whileAway);
  if (run === undefined) {
    return yield* Effect.fail(new Error(`${at.called} has no run for this one any more.`));
  }
  yield* progress(`Working on ${at.called}`);

  const scope = yield* Effect.scope;
  /** The requests of the run there that are asked here, by their id there. */
  const asked = new Set<string>();

  /** Asks it here, and passes the answer on. */
  const relay = Effect.fnUntraced(function* (request: Store.Request) {
    const ask = askOf(request);
    if (ask === undefined) {
      return;
    }
    const answer = yield* job.ask(stepOf(request.id), ask);
    const by = answer.status === "timed_out" ? undefined : answer.by;
    yield* (
      run.requests
        .answer(request.id, answerOf(request, answer), by === undefined ? {} : { actor: by })
        // Answered there meanwhile, or over: there is nothing left to answer.
        .pipe(Effect.retry(whileAway), Effect.ignore)
    );
  });

  /** Asks here what is open there, and lets go of what was answered there. */
  const look = Effect.gen(function* () {
    const open = yield* Effect.retry(run.requests.pending, whileAway);
    for (const request of open) {
      if (!asked.has(request.id)) {
        asked.add(request.id);
        yield* Effect.forkIn(Effect.ignore(relay(request)), scope);
      }
    }
    const names = new Set(open.map(({ id }) => stepOf(id)));
    for (const mine of yield* rt.store.requests.list({ run: job.run, status: "open" })) {
      const { payload } = mine;
      const step = Predicate.hasProperty(payload, "id") ? payload.id : undefined;
      if (typeof step === "string" && !names.has(step)) {
        yield* Effect.ignore(
          Commands.answer(
            rt,
            mine.id,
            { answers: {}, cancelled: true },
            { actor: { kind: "system", id: at.machine, label: at.called } },
          ),
        );
      }
    }
  });

  yield* look;
  yield* Effect.forkIn(
    run.events().pipe(
      Stream.runForEach((event) => {
        const said = saidIn(event);
        return said !== undefined && said !== ""
          ? progress(`${at.called}: ${said}`)
          : event.event.type.startsWith("request.")
            ? look
            : Effect.void;
      }),
      Effect.retry(AGAIN),
      Effect.ignore,
    ),
    scope,
  );

  const ended = yield* Effect.result(run.await);
  const used = yield* Effect.retry(there.usage.totals({ rootRun: run.id }), whileAway);
  yield* writeUsage(rt, job.run, used.rows);
  if (ended._tag === "Failure") {
    return yield* Effect.fail(new Error(`On ${at.called}: ${withCauses(ended.failure)}`));
  }
  return ended.success.output;
});

// --- the presets by name -------------------------------------------------------------------------

/** The presets as given, and the job that stands for each of a machine, when it is asked for. */
class Reaching extends Map<string, Presets.Named> {
  readonly #standIn: Preset.Spec;
  readonly #made = new Map<string, Presets.Named>();

  constructor(presets: ReadonlyMap<string, Presets.Named>, standIn: Preset.Spec) {
    super(presets);
    this.#standIn = standIn;
  }

  override get(name: string): Presets.Named | undefined {
    if (partsOf(name) === undefined) {
      return super.get(name);
    }
    const made = this.#made.get(name) ?? {
      ...this.#standIn,
      name,
      instructions: "",
      skills: [],
    };
    this.#made.set(name, made);
    return made;
  }

  override has(name: string): boolean {
    return partsOf(name) !== undefined || super.has(name);
  }
}

export const reaching = (
  presets: ReadonlyMap<string, Presets.Named>,
  full: () => Runtime,
): Map<string, Presets.Named> => new Reaching(presets, Preset.specOf(jobFor(full)));

// --- what the delegation toolkit does there ------------------------------------------------------

/** The machine a run's work is on, by its id; `undefined` for a run of this one. */
export const machineOf = (run: Store.Run, thread: Store.Thread): string | undefined =>
  Commands.isElsewhere(run)
    ? Option.getOrUndefined(decodeThreadData(thread.data))?.machine
    : undefined;

/**
 * What to dispatch for a child on another machine: the job that stands for it, with what is chosen
 * for the run there. The one place a call to another machine for a child begins.
 */
export const plan = Effect.fnUntraced(function* (
  rt: Runtime,
  given: {
    readonly machine: { readonly id: string; readonly name: string };
    readonly preset: string | undefined;
    readonly options: Commands.DispatchOptions;
    readonly chosen: RunData;
    readonly ceiling: Events.Ceiling | undefined;
  },
) {
  const { machine, preset, options } = given;
  const data: ThreadData = { machine: machine.id, ...(preset === undefined ? {} : { preset }) };
  return yield* Commands.prepare(
    rt,
    rt.presets.get(nameOf(preset, machine.name)),
    {
      ...options,
      ...(options.thread === undefined ? { data } : {}),
      runData: given.chosen,
    },
    given.ceiling,
  );
});

/** A machine, reached or not, to list. */
export interface Listed {
  readonly machine: string;
  readonly there?: Remote.Remote | undefined;
  readonly problem?: string | undefined;
}

/** Each of the machines, reached or with why not, within a while. */
export const reachAll = (rt: Runtime, may: (machine: string) => boolean) =>
  Effect.flatMap(rt.machines.list, (all) =>
    Effect.forEach(
      all.filter(({ name }) => may(name)),
      ({ id, name }) =>
        rt.machines.connect(id).pipe(
          Effect.map((there): Listed => ({ machine: name, there })),
          Effect.timeoutOrElse({
            duration: LIST,
            orElse: () => Effect.succeed<Listed>({ machine: name, problem: "it does not answer" }),
          }),
          Effect.catch((error) =>
            Effect.succeed<Listed>({ machine: name, problem: withCauses(error) }),
          ),
        ),
      { concurrency: "unbounded" },
    ),
  );

/** Adds a message to the turn of the run there that `run` stands for. */
export const steer = Effect.fnUntraced(function* (
  rt: Runtime,
  run: Store.Run,
  request: {
    readonly message: string;
    readonly idempotencyKey: string;
    readonly actor: Events.Actor;
  },
) {
  const thread = Option.getOrUndefined(yield* rt.store.threads.get(run.thread));
  const machine = thread === undefined ? undefined : machineOf(run, thread);
  if (machine === undefined) {
    return yield* Effect.fail(`Run ${run.id} is on no machine.`);
  }
  const there = yield* rt.machines.connect(machine);
  const found = yield* runThere(there, run.id);
  if (found === undefined) {
    return { id: request.idempotencyKey, status: "not_taken" as const, reason: "no_turn" };
  }
  const steered = yield* found.steer(request.message, {
    actor: request.actor,
    idempotencyKey: request.idempotencyKey,
    queue: false,
  });
  return {
    id: steered.steer,
    status: steered.outcome === "queued" ? ("uncertain" as const) : steered.outcome,
    ...(steered.outcome === "not_taken" ? { reason: steered.reason } : {}),
  };
});

/**
 * Cancels the run there once the one that stands for it was cancelled, by whichever process: again
 * until the machine has heard it, or is one this Nest reaches no more.
 */
export const cancelThere = Effect.fnUntraced(function* (rt: Runtime, id: string) {
  const run = Option.getOrUndefined(yield* rt.store.runs.get(id));
  const thread =
    run === undefined ? undefined : Option.getOrUndefined(yield* rt.store.threads.get(run.thread));
  const machine = run === undefined || thread === undefined ? undefined : machineOf(run, thread);
  if (run === undefined || machine === undefined) {
    return;
  }
  yield* Effect.gen(function* () {
    const there = yield* rt.machines.connect(machine);
    const found = yield* runThere(there, id);
    yield* (
      found?.cancel({
        actor: run.cancelledBy ?? Commands.SYSTEM,
        ...(run.cancelReason === undefined ? {} : { reason: run.cancelReason }),
      }) ?? Effect.void
    );
  }).pipe(Effect.retry(whileAway));
});
