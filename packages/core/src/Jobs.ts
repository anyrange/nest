// Runs jobs in the worker (`Job.ts` has what one is). A job's code runs from its top each time its
// run is taken: at first, after a wait, after its worker stopped. Its steps are events of the run,
// read as it starts: a step that ended is given what it came to, and a run, a question or a
// sleep that began is waited for, not begun again. While a step works, the run holds its place as
// any run does. Once all that is left is to wait, the run is suspended in one transaction
// (`run.waiting`, its lease given up), its code is let go of where it is, and nothing of it is left
// in memory: a child's end, an answer or the time takes it up again.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type * as Preset from "./Preset.ts";
import * as Metrics from "./Metrics.ts";
import * as Presets from "./Presets.ts";
import * as Attempt from "./Attempt.ts";
import * as Commands from "./Commands.ts";
import { withCauses } from "./errorText.ts";
import {
  ErrorFacts,
  InvalidDispatch,
  JobError,
  RunCancelled,
  RunInterrupted,
  storedErrorMessage,
  storeError,
  ThreadError,
} from "./Errors.ts";
import type { RunError } from "./Errors.ts";
import * as Budget from "./Budget.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as History from "./History.ts";
import * as Job from "./Job.ts";
import type { Runtime } from "./Runtime.ts";
import * as Schemas from "./Schemas.ts";
import * as Store from "./Store.ts";
import * as Tracing from "./Tracing.ts";

/**
 * How often a step's work is begun at most, its process stopping in it each time, before it fails:
 * a step that takes its process down with it is not done again for ever.
 */
export const MAX_ATTEMPTS = 5;

/** How long the code has, once nothing of it works, to begin another step before it is let go of. */
const SETTLE = Duration.millis(5);

/** How often a job that waits for a signal, and works on something else, looks whether it came. */
const SIGNAL_POLL = Duration.seconds(1);

// --- the journal ---------------------------------------------------------------------------------

type StepError = (typeof Events.StepFailed.Type)["error"];

/** What a step came to: its value as JSON, or its error. */
type End =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: StepError };

/** A step as its events tell it. */
interface Entry {
  readonly kind: Events.StepKind;
  /** How many times it began. */
  readonly starts: number;
  readonly run?: string | undefined;
  readonly request?: string | undefined;
  readonly signal?: string | undefined;
  readonly after?: number | undefined;
  readonly until?: number | undefined;
  /** When it last began, in epoch milliseconds. */
  readonly at?: number | undefined;
  readonly end?: End | undefined;
}

const decodeStarted = Schema.decodeUnknownOption(Events.StepStarted);
const decodeCompleted = Schema.decodeUnknownOption(Events.StepCompleted);
const decodeFailed = Schema.decodeUnknownOption(Events.StepFailed);

/** The steps of a run so far, by name. */
const journalOf = (events: ReadonlyArray<Events.Stored>): Map<string, Entry> => {
  const journal = new Map<string, Entry>();
  const ended = (step: string, end: End) => {
    const entry = journal.get(step);
    if (entry !== undefined) {
      journal.set(step, { ...entry, end });
    }
  };
  for (const { event, at } of events) {
    switch (event.type) {
      case "step.started": {
        const started = Option.getOrUndefined(decodeStarted(event));
        if (started !== undefined) {
          const { step, kind, run, request, signal, after, until } = started;
          journal.set(step, {
            kind,
            starts: (journal.get(step)?.starts ?? 0) + 1,
            run,
            request,
            signal,
            after,
            until: until === undefined ? undefined : Date.parse(until),
            at: Date.parse(at),
          });
        }
        break;
      }
      case "step.completed": {
        const completed = Option.getOrUndefined(decodeCompleted(event));
        if (completed !== undefined) {
          ended(completed.step, { ok: true, value: completed.value });
        }
        break;
      }
      case "step.failed": {
        const failed = Option.getOrUndefined(decodeFailed(event));
        if (failed !== undefined) {
          ended(failed.step, { ok: false, error: failed.error });
        }
        break;
      }
      default:
        break;
    }
  }
  return journal;
};

const endEvent = (step: string, end: End): Events.Fields =>
  end.ok
    ? Events.encode({
        type: "step.completed",
        step,
        ...(end.value === undefined ? {} : { value: end.value }),
      })
    : Events.encode({ type: "step.failed", step, error: end.error });

/** A step's end as the code is given it; `cause` is what was thrown, where this process saw it. */
const endOf = (step: string, end: End, cause?: unknown): Effect.Effect<unknown, JobError> =>
  end.ok
    ? Effect.succeed(end.value)
    : Effect.fail(
        new JobError({
          reason: end.error.reason,
          step,
          detail: end.error.message,
          ...childFacts(end.error),
          ...(cause === undefined ? {} : { cause }),
        }),
      );

const decodeFacts = Schema.decodeUnknownOption(ErrorFacts);

/** What a failed step keeps of the run it started, as its `JobError` has it. */
const childFacts = ({ run, error }: StepError): Pick<JobError, "run" | "error"> => {
  const facts = Option.getOrUndefined(decodeFacts(error));
  return {
    ...(run === undefined ? {} : { run }),
    ...(facts === undefined ? {} : { error: facts }),
  };
};

const failed = (message: string, reason: StepError["reason"] = "failed"): End => ({
  ok: false,
  error: { reason, message },
});

// --- waits ---------------------------------------------------------------------------------------

/** A step that waits, for the first of what it names, and the code that waits for it. */
interface Wait {
  readonly step: string;
  readonly run?: string | undefined;
  readonly request?: string | undefined;
  /** The first signal of a name in the run's project, after this `seq`. */
  readonly signal?:
    | { readonly project: string; readonly name: string; readonly after: number }
    | undefined;
  /** Epoch milliseconds. */
  readonly until?: number | undefined;
  /** When it began, likewise. */
  readonly at: number;
  readonly ended: Deferred.Deferred<unknown, JobError>;
}

const STEP_SPAN = "nest.job.step";

/** The kind of step that waits so. */
const kindOf = ({ run, request, signal }: Wait): Events.StepKind =>
  run !== undefined
    ? "delegate"
    : request !== undefined
      ? "ask"
      : signal !== undefined
        ? "wait"
        : "sleep";

const decodeAnswer = Schema.decodeUnknownOption(Harness.QuestionAnswer);

/** What a run the job started came to, as its step keeps it. */
const ChildValue = Schema.Struct({
  run: Schema.String,
  thread: Schema.String,
  text: Schema.String,
  output: Schema.optional(Schema.Unknown),
  worktree: Schema.optional(Events.WorktreeReport),
});
const decodeChild = Schema.decodeUnknownOption(ChildValue);

/** The error of a run that did not succeed, as the store keeps one. */
// oxlint-disable-next-line quality/no-unknown-returns -- the encoded error, JSON, as `run.failed` has it.
const childError = (child: Store.Run): unknown =>
  child.state === "failed"
    ? child.error
    : storeError(
        child.state === "cancelled"
          ? new RunCancelled({
              run: child.id,
              ...(child.cancelledBy === undefined ? {} : { by: child.cancelledBy }),
              ...(child.cancelReason === undefined ? {} : { reason: child.cancelReason }),
              ...(child.supersededBy === undefined ? {} : { supersededBy: child.supersededBy }),
            })
          : new RunInterrupted({ run: child.id }),
      );

const childEnd = (child: Store.Run): End => {
  if (child.state !== "succeeded") {
    const why =
      child.state === "failed"
        ? storedErrorMessage(child.error)
        : `it was ${child.state}${child.cancelReason === undefined ? "" : ` (${child.cancelReason})`}.`;
    return {
      ok: false,
      error: {
        reason: "failed",
        message: `run ${child.id} of ${Presets.labelOf(child)}: ${why}`,
        run: child.id,
        error: childError(child),
      },
    };
  }
  return {
    ok: true,
    value: {
      run: child.id,
      thread: child.thread,
      text: child.text ?? "",
      ...(child.output === undefined ? {} : { output: child.output }),
      ...(child.worktree === undefined ? {} : { worktree: child.worktree }),
    } satisfies typeof ChildValue.Type,
  };
};

const answerEnd = (request: Store.Request): End => {
  const given = Option.getOrUndefined(decodeAnswer(request.response));
  const answer: Job.Answer = {
    status: given === undefined || given.cancelled === true ? "declined" : "answered",
    answers: given?.answers ?? {},
    ...(request.resolvedBy === undefined ? {} : { by: request.resolvedBy }),
  };
  return { ok: true, value: answer };
};

/** What a wait came to, as the transaction has it, with what is written of it; none while it waits. */
const lookAt = Effect.fnUntraced(function* (tx: Store.Tx, wait: Wait) {
  const done = (end: End, ...before: ReadonlyArray<Events.Fields>) => ({
    wait,
    end,
    events: [...before, endEvent(wait.step, end)],
  });
  if (wait.run !== undefined) {
    const child = Option.getOrUndefined(yield* tx.runs.get(wait.run));
    if (child === undefined) {
      return done(failed(`there is no run ${wait.run}.`));
    }
    return Events.isSettled(child.state) ? done(childEnd(child)) : undefined;
  }
  const due = wait.until !== undefined && wait.until <= tx.now;
  if (wait.request !== undefined) {
    const request = Option.getOrUndefined(yield* tx.requests.get(wait.request));
    if (request === undefined || request.status !== "open") {
      return done(
        request === undefined ? failed(`there is no request ${wait.request}.`) : answerEnd(request),
      );
    }
    return due
      ? done(
          { ok: true, value: { status: "timed_out" } satisfies Job.Answer },
          Events.encode({ type: "request.cancelled", request: request.id, reason: "timeout" }),
        )
      : undefined;
  }
  if (wait.signal !== undefined) {
    const [came] = yield* tx.signals.list({ ...wait.signal, limit: 1 });
    if (came !== undefined) {
      const { id, seq, at, payload } = came;
      return done({
        ok: true,
        value: { status: "received", id, at, seq, ...(payload === undefined ? {} : { payload }) },
      });
    }
    return due ? done({ ok: true, value: { status: "timed_out" } }) : undefined;
  }
  return due ? done({ ok: true, value: undefined }) : undefined;
});

/** What a wait for a signal came to, as its step keeps it: with where it was among the signals. */
const Received = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("received"),
    id: Schema.String,
    at: Schema.String,
    seq: Schema.Int,
    payload: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({ status: Schema.Literal("timed_out") }),
]);
const decodeReceived = Schema.decodeUnknownOption(Received);

/**
 * Suspends a run until the first of what its steps wait for: `run.waiting`, its children's wait and
 * a row for the time, and its lease given up. An answer finds the run by its request
 * (`Commands.answer`).
 */
const suspend = Effect.fnUntraced(function* (
  tx: Store.Tx,
  run: string,
  owner: string,
  waits: ReadonlyArray<Wait>,
) {
  const wait = Events.makeId("wait");
  const targets = waits.flatMap((each) => (each.run === undefined ? [] : [each.run]));
  const requests = waits.flatMap((each) => (each.request === undefined ? [] : [each.request]));
  const signals = waits.flatMap((each) => (each.signal === undefined ? [] : [each.signal.name]));
  const times = waits.flatMap((each) => (each.until === undefined ? [] : [each.until]));
  const until = times.length === 0 ? undefined : Math.min(...times);
  yield* tx.append(Events.runStream(run), [
    Events.encode({
      type: "run.waiting",
      wait,
      mode: "any",
      targets,
      ...(requests.length === 0 ? {} : { requests }),
      ...(signals.length === 0 ? {} : { signals }),
      ...(until === undefined ? {} : { until: isoOf(until) }),
    }),
  ]);
  if (targets.length > 0) {
    yield* tx.waits.arm({ run, wait, mode: "any", failFast: false, targets });
  }
  if (until !== undefined) {
    yield* tx.outbox.add({
      kind: "run.wake",
      payload: { run, wait },
      runAt: until,
      dedupeKey: `wake:${run}`,
    });
  }
  yield* tx.runs.releaseLease({ run, owner });
});

const isoOf = (millis: number) => new Date(millis).toISOString();

/** When a wait begun at `now` is over; none for what is no time, or is past the last date. */
const untilOf = (now: number, until: Duration.Input | Date): number | undefined => {
  const at = Predicate.isDate(until)
    ? until.getTime()
    : Option.match(Duration.fromInput(until), {
        onNone: () => Number.NaN,
        onSome: (wait) => now + Duration.toMillis(wait),
      });
  return Number.isNaN(new Date(at).getTime()) ? undefined : at;
};

const NO_TIMEOUT = "its timeout is no length of time that can be waited.";

const decodeRequest = Schema.decodeUnknownEffect(Harness.QuestionRequest);

/** What is asked, as its request has it: its `id` is the step's name. */
const requestOf = (step: string, ask: Job.Ask) =>
  decodeRequest({
    id: step,
    ...(ask.title === undefined ? {} : { title: ask.title }),
    questions: ask.questions,
  }).pipe(
    Effect.mapError((error) => error.message),
    Effect.filterOrFail(
      ({ questions }) =>
        questions.length > 0 && new Set(questions.map(({ id }) => id)).size === questions.length,
      () => "it asks one question or more, each with an id of its own.",
    ),
  );

// --- the executor --------------------------------------------------------------------------------

/** What runs jobs in the worker. */
export interface Jobs {
  /** Runs a job's code to its end, or until all that is left of it is to wait. */
  readonly execute: (
    run: Store.Run,
    job: Presets.Named & { readonly job: Job.Body },
    options: Pick<Attempt.ExecuteOptions, "lost">,
  ) => Effect.Effect<Attempt.Outcome, RunError, Scope.Scope>;
  /** Has the jobs at work here that wait for what an event says look again. */
  readonly noticed: (event: Events.Stored) => Effect.Effect<void>;
}

/** What a run runs with, when it is a job. */
export const asJob = (
  named: Presets.Named | undefined,
): (Presets.Named & { readonly job: Job.Body }) | undefined => {
  const job = named?.job;
  return named === undefined || job === undefined ? undefined : { ...named, job };
};

export const make = (
  rt: Omit<Runtime, "local">,
  /** Nest's runtime once it is made: what a job's children are dispatched on. */
  full: () => Runtime,
  owner: string,
): Jobs => {
  const { store } = rt;
  /** The jobs at work here: the runs and requests each waits for, and how it looks again. */
  const live = new Map<
    string,
    { readonly waitsFor: (id: string) => boolean; readonly look: Effect.Effect<void> }
  >();

  const noticed = (stored: Events.Stored) =>
    Effect.suspend(() => {
      const request = stored.event["request"];
      const id = typeof request === "string" ? request : stored.run;
      return id === undefined
        ? Effect.void
        : Effect.forEach(
            [...live.values()].filter((job) => job.waitsFor(id)),
            (job) => job.look,
            { discard: true },
          );
    });

  const execute: Jobs["execute"] = Effect.fnUntraced(function* (run, spec, { lost }) {
    const scope = yield* Effect.scope;
    const fence = Attempt.fenceOf(store, owner, run.id, lost);
    const stream = Events.runStream(run.id);
    const thread = Option.getOrUndefined(yield* store.threads.get(run.thread));
    if (thread === undefined) {
      return yield* new ThreadError({ thread: run.thread, reason: "not_found" });
    }
    const data = yield* Presets.decodeData(spec, thread.id, thread.data);
    const runData = yield* Presets.decodeRunData(spec, run);
    const journal = journalOf(yield* store.stream(stream));

    /** The run's last stored event, which a live one comes after. */
    let after = run.gseq;
    const append = (tx: Store.Tx, events: ReadonlyArray<Events.Fields>) =>
      Effect.map(Store.keyNotTaken(tx.append(stream, events)), (stored) => {
        after = Math.max(after, ...stored.map(({ gseq }) => gseq));
      });
    const write = (events: ReadonlyArray<Events.Fields>) => fence((tx) => append(tx, events));

    yield* write([Events.encode({ type: "job.started" })]);
    const traced = yield* Tracing.within;

    /** The steps of the code since it began: a name is used once. */
    const named = new Set<string>();
    const waits = new Map<string, Wait>();
    /** How many steps are at work: the code is let go of only when none is. */
    let active = 0;
    /** When a step last ended, or a wait was met: the code goes on from there. */
    let stirred = 0;
    const stir = Effect.map(Clock.currentTimeMillis, (now) => {
      stirred = now;
    });
    /** Set once the code was let go of: whatever is left of it does nothing more. */
    let closed = false;
    /** The run was suspended, or Nest itself failed, which is not the code's to catch. */
    const over = Deferred.makeUnsafe<void, Store.StoreError>();
    // A step begins, and the waits are looked at, one at a time: no step begins while the run is
    // being suspended.
    const lock = yield* Semaphore.make(1);

    /** The steps that wait and need not any longer go on; with none, and nothing at work, the run waits. */
    const look: Effect.Effect<void> = Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        if (closed || waits.size === 0) {
          return;
        }
        const waiting = [...waits.values()];
        // Between two steps nothing is at work either: the code has its time from the last one's end.
        const still = (yield* Clock.currentTimeMillis) - stirred >= Duration.toMillis(SETTLE);
        const quiet = active === 0 && still;
        const met = yield* fence((tx) =>
          Effect.gen(function* () {
            const found = [];
            for (const wait of waiting) {
              const end = yield* lookAt(tx, wait);
              if (end !== undefined) {
                found.push(end);
                yield* append(tx, end.events);
              }
            }
            if (found.length === 0 && quiet) {
              yield* Store.keyNotTaken(suspend(tx, run.id, owner, waiting));
            }
            return found;
          }),
        );
        if (met.length === 0 && quiet) {
          closed = true;
          yield* Deferred.succeed(over, undefined);
        }
        for (const { wait, end } of met) {
          waits.delete(wait.step);
          // Its span is of all it waited, which more than one process may have.
          yield* traced(
            Tracing.tell({
              name: STEP_SPAN,
              start: wait.at,
              attributes: {
                "nest.job.step": wait.step,
                "nest.job.step.kind": kindOf(wait),
                ...(wait.run === undefined ? {} : { "nest.delegate.run": wait.run }),
              },
              error: end.ok
                ? undefined
                : new Tracing.Failed({ kind: "step_failed", message: end.error.message }),
            }),
          );
          if (wait.request !== undefined) {
            yield* Metrics.requestSince("question", wait.at);
          }
          yield* Deferred.completeWith(wait.ended, endOf(wait.step, end));
        }
        // The code may have nothing to go on with until the rest is met too.
        if (met.length > 0) {
          yield* stir;
        }
        if (met.length > 0 || (active === 0 && !still)) {
          yield* lookSoon;
        }
      }),
    ).pipe(
      Effect.catch((error) => Deferred.fail(over, error)),
      Effect.asVoid,
    );
    const lookIn = (pause: Duration.Duration) =>
      Effect.asVoid(Effect.forkIn(Effect.andThen(Effect.sleep(pause), look), scope));
    /** Whether a look is on its way already: one is enough for all that began meanwhile. */
    let coming = false;
    const lookSoon: Effect.Effect<void> = Effect.suspend(() => {
      if (coming) {
        return Effect.void;
      }
      coming = true;
      const first = Effect.sync(() => {
        coming = false;
      });
      return Effect.asVoid(
        Effect.forkIn(
          Effect.sleep(SETTLE).pipe(Effect.andThen(first), Effect.andThen(look)),
          scope,
        ),
      );
    });

    /**
     * A step of the code: `work` with what is known of it, while it counts as at work; what `work`
     * gives is then waited for, while it does not.
     */
    const stepOf = <A>(
      step: string,
      kind: Events.StepKind,
      work: (
        entry: Entry | undefined,
      ) => Effect.Effect<Effect.Effect<A, JobError>, JobError | Store.StoreError>,
    ): Effect.Effect<A, JobError> =>
      Effect.acquireUseRelease(
        Semaphore.withPermit(
          lock,
          Effect.sync(() => {
            active += closed ? 0 : 1;
            return !closed;
          }),
        ),
        (began) =>
          Effect.suspend(() => {
            if (!began) {
              return Effect.never;
            }
            const entry = journal.get(step);
            const problem =
              step === ""
                ? "a step has a name."
                : named.has(step)
                  ? "another step of the job has this name: each has its own, with its index in a loop."
                  : undefined;
            if (problem !== undefined) {
              return Effect.fail(new JobError({ reason: "duplicate_step", step, detail: problem }));
            }
            named.add(step);
            return entry !== undefined && entry.kind !== kind
              ? Effect.fail(
                  new JobError({
                    reason: "changed_step",
                    step,
                    detail: `it was ${describe(entry.kind)} when the run came to it before, and is ${describe(kind)} now: give a step that changed another name.`,
                  }),
                )
              : work(entry);
          }),
        (began) =>
          Effect.flatMap(stir, () => {
            active -= began ? 1 : 0;
            return active === 0 && waits.size > 0 ? lookSoon : Effect.void;
          }),
      ).pipe(
        Effect.flatten,
        Effect.catch((error) =>
          error._tag === "JobError"
            ? Effect.fail(error)
            : // Not the step's failure: the run ends with it, whatever the code catches.
              Effect.andThen(Deferred.fail(over, error), Effect.never),
        ),
      );

    /** Waits for a step that began: no longer at work, unless something else of the job is. */
    const waitFor = (
      step: string,
      entry: Pick<Entry, "run" | "request" | "signal" | "after" | "until" | "at">,
    ) =>
      Effect.gen(function* () {
        const at = entry.at ?? (yield* Clock.currentTimeMillis);
        const { run: child, request, until } = entry;
        const signal =
          entry.signal === undefined
            ? undefined
            : { project: run.project, name: entry.signal, after: entry.after ?? 0 };
        const ended = Deferred.makeUnsafe<unknown, JobError>();
        waits.set(step, { step, run: child, request, signal, until, at, ended });
        // It may have ended before anything here waited for it.
        yield* lookSoon;
        if (until !== undefined) {
          // For while something else of the job is at work, which keeps it from being suspended.
          const left = until - (yield* Clock.currentTimeMillis);
          yield* lookIn(Duration.millis(Math.max(0, left)));
        }
        if (signal !== undefined) {
          // A signal is no event of the feed: while something else of the job is at work, which
          // keeps it from being suspended, it is looked for.
          yield* Effect.forkIn(
            Effect.sleep(SIGNAL_POLL).pipe(
              Effect.andThen(look),
              Effect.repeat({ while: () => waits.has(step) && !closed }),
            ),
            scope,
          );
        }
        return Deferred.await(ended).pipe(
          Effect.onInterrupt(() => Effect.sync(() => waits.delete(step))),
        );
      });

    /** Fails a step for good. */
    const failStep = (step: string, error: StepError, started: ReadonlyArray<Events.Fields>) =>
      Effect.andThen(
        write([...started, endEvent(step, { ok: false, error })]),
        Effect.fail(
          new JobError({
            reason: error.reason,
            step,
            detail: error.message,
            ...childFacts(error),
          }),
        ),
      );

    const progress = (step: string, message: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const event: Events.Live = {
          live: true,
          at: isoOf(now),
          project: run.project,
          thread: run.thread,
          run: run.id,
          after,
          event: { type: "step.progress", step, message },
        };
        // What a timeline read meanwhile has: the last of each step.
        rt.unfinished.set(run.id, [...unfinishedBut(step), event]);
        return Effect.asVoid(PubSub.publish(rt.live, event));
      });
    const unfinishedBut = (step: string) =>
      (rt.unfinished.get(run.id) ?? []).filter(({ event }) => event["step"] !== step);

    const step: Job.JobContext["step"] = <A, X>(
      name: string,
      work:
        | Effect.Effect<A, X, Job.Services>
        | ((context: Job.StepContext) => Effect.Effect<A, X, Job.Services>),
      options: Job.StepOptions = {},
    ) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the step's own value, which `jsonProblem` found to be the JSON that is kept of it.
      stepOf<unknown>(name, "step", (entry) =>
        Effect.gen(function* () {
          if (entry?.end !== undefined) {
            return endOf(name, entry.end);
          }
          const starts = entry?.starts ?? 0;
          const most = options.attempts ?? MAX_ATTEMPTS;
          if (starts > 0 && (options.onInterrupted === "report" || starts >= most)) {
            const message =
              options.onInterrupted === "report"
                ? "its process stopped in the middle of it, and it is not to be done again."
                : `its process stopped in the middle of it ${starts} times.`;
            return yield* failStep(name, { reason: "interrupted", message }, []);
          }
          yield* write([Events.encode({ type: "step.started", step: name, kind: "step" })]);
          const context: Job.StepContext = {
            attempt: starts + 1,
            progress: (message) => progress(name, message),
          };
          // Whatever it throws, or stops itself with, is its failure. The run's own stop goes past.
          const exit = yield* Effect.exit(
            Effect.provideContext(
              Effect.suspend(() => (typeof work === "function" ? work(context) : work)),
              rt.services,
            ).pipe(
              Tracing.withSpan(STEP_SPAN, {
                "nest.job.step": name,
                "nest.job.step.kind": "step",
                "nest.job.step.attempt": starts + 1,
              }),
            ),
          );
          rt.unfinished.set(run.id, unfinishedBut(name));
          if (Exit.isFailure(exit)) {
            const cause = Cause.squash(exit.cause);
            const end = failed(withCauses(cause));
            yield* write([endEvent(name, end)]);
            return endOf(name, end, cause);
          }
          const problem = Job.jsonProblem(exit.value);
          if (problem !== undefined) {
            const end = failed(problem, "not_json");
            yield* write([endEvent(name, end)]);
            return endOf(name, end);
          }
          const end: End = { ok: true, value: toJson(exit.value) };
          yield* write([endEvent(name, end)]);
          return endOf(name, end);
        }),
      ) as Effect.Effect<A, JobError>;

    const delegateStep = (
      name: string,
      first: Preset.Any | string | Job.DelegateOptions | undefined,
      second?: Job.DelegateOptions,
    ): Effect.Effect<Job.Delegated, JobError> =>
      stepOf<Job.Delegated>(name, "delegate", (entry) =>
        Effect.gen(function* () {
          const [preset, options] = Commands.argumentsOf<Job.DelegateOptions>(first, second);
          const refused = (message: string, error: unknown) =>
            failStep(name, { reason: "failed", message, error: storeError(error) }, [
              Events.encode({ type: "step.started", step: name, kind: "delegate" }),
            ]);
          const wanted = yield* Effect.result(answerOf(full(), preset, options));
          if (wanted._tag === "Failure") {
            return yield* refused(wanted.failure.message, wanted.failure);
          }
          const read = (value: unknown) => readChild(name, wanted.success, value);
          if (entry?.end !== undefined) {
            return Effect.flatMap(endOf(name, entry.end), read);
          }
          if (entry !== undefined) {
            return Effect.flatMap(yield* waitFor(name, entry), read);
          }
          const started = yield* startChild(name, preset, options).pipe(
            Effect.catchIf(isRefusal, (error) => refused(withCauses(error), error)),
          );
          return Effect.flatMap(yield* waitFor(name, { run: started }), read);
        }),
      );

    /** Starts a step's run, in the transaction that writes the step: once, whatever stops. */
    const startChild = Effect.fnUntraced(function* (
      name: string,
      preset: Preset.Any | string | undefined,
      options: Job.DelegateOptions,
    ) {
      // Whoever started the job with less than its children's presets have holds them to it too.
      const plan = yield* Commands.prepare(
        full(),
        preset,
        {
          ...options,
          project: options.project ?? run.project,
          actor: { kind: "agent", id: run.id, label: spec.name },
        },
        run.ceiling,
      );
      return yield* fence((tx) =>
        Effect.gen(function* () {
          const { limits } = run;
          const over_ =
            limits !== undefined && run.depth >= limits.maxDepth
              ? `the tree of runs the job is in goes ${limits.maxDepth} deep at most (maxDepth).`
              : yield* Budget.full(tx, run.rootRun, limits);
          if (over_ !== undefined) {
            return yield* new InvalidDispatch({
              reason: "invalid_toolkits",
              preset: plan.spec.name,
              issues: over_,
            });
          }
          const { run: dispatched } = yield* Commands.write(tx, plan, {
            origin: {
              kind: "agent",
              parentRun: run.id,
              parentThread: run.thread,
              rootRun: run.rootRun,
              depth: run.depth + 1,
            },
            ...(limits === undefined ? {} : { limits }),
          });
          if (dispatched.thread === run.thread) {
            // Behind the run that waits for it, it would never start.
            return yield* new ThreadError({ thread: run.thread, reason: "busy" });
          }
          yield* append(tx, [
            Events.encode({
              type: "step.started",
              step: name,
              kind: "delegate",
              run: dispatched.id,
            }),
          ]);
          return dispatched.id;
        }),
      );
    });

    const ask = (name: string, asked: Job.Ask): Effect.Effect<Job.Answer, JobError> =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what `lookAt` wrote of an answer, or of none.
      stepOf<unknown>(name, "ask", (entry) =>
        Effect.gen(function* () {
          if (entry?.end !== undefined) {
            return endOf(name, entry.end);
          }
          if (entry !== undefined) {
            return yield* waitFor(name, entry);
          }
          const now = yield* Clock.currentTimeMillis;
          const until = asked.timeout === undefined ? undefined : untilOf(now, asked.timeout);
          const payload = yield* Effect.result(
            asked.timeout !== undefined && until === undefined
              ? Effect.fail(NO_TIMEOUT)
              : requestOf(name, asked),
          );
          if (payload._tag === "Failure") {
            return yield* failStep(name, { reason: "failed", message: payload.failure }, [
              Events.encode({ type: "step.started", step: name, kind: "ask" }),
            ]);
          }
          const request = Events.makeId("req");
          const events = [
            Events.encode({
              type: "step.started",
              step: name,
              kind: "ask",
              request,
              ...(until === undefined ? {} : { until: isoOf(until) }),
            }),
            Events.encode({
              type: "request.opened",
              request,
              kind: "question",
              payload: payload.success,
            }),
          ];
          yield* fence((tx) =>
            Effect.andThen(append(tx, events), Commands.onAsked(tx, run.id, request)),
          );
          return yield* waitFor(name, { request, until });
        }),
      ) as Effect.Effect<Job.Answer, JobError>;

    const sleep = (name: string, until: Duration.Input | Date): Effect.Effect<void, JobError> =>
      Effect.asVoid(
        stepOf<unknown>(name, "sleep", (entry) =>
          Effect.gen(function* () {
            if (entry?.end !== undefined) {
              return endOf(name, entry.end);
            }
            if (entry !== undefined) {
              return yield* waitFor(name, entry);
            }
            const at = untilOf(yield* Clock.currentTimeMillis, until);
            const started = { type: "step.started", step: name, kind: "sleep" } as const;
            if (at === undefined) {
              const message = "it is no time to wait for.";
              return yield* failStep(name, { reason: "failed", message }, [Events.encode(started)]);
            }
            yield* write([Events.encode({ ...started, until: isoOf(at) })]);
            return yield* waitFor(name, { until: at });
          }),
        ),
      );

    /** The `seq` of the last signal of each name the job took: the next wait for it takes a later. */
    const taken = new Map<string, number>();
    const take = (name: string, value: unknown) => {
      const received = Option.getOrUndefined(decodeReceived(value));
      if (received?.status === "received") {
        taken.set(name, Math.max(taken.get(name) ?? 0, received.seq));
      }
      return received;
    };

    const wait = (name: string, asked: Job.Wait): Effect.Effect<Job.Received, JobError> =>
      Effect.flatMap(
        stepOf<unknown>(name, "wait", (entry) =>
          Effect.gen(function* () {
            if (entry?.end !== undefined) {
              return endOf(name, entry.end);
            }
            if (entry !== undefined) {
              return yield* waitFor(name, entry);
            }
            const { signal } = asked;
            const now = yield* Clock.currentTimeMillis;
            const until = asked.timeout === undefined ? undefined : untilOf(now, asked.timeout);
            const started = { type: "step.started", step: name, kind: "wait" } as const;
            if (signal === "" || (asked.timeout !== undefined && until === undefined)) {
              const message = signal === "" ? "a signal has a name." : NO_TIMEOUT;
              return yield* failStep(name, { reason: "failed", message }, [Events.encode(started)]);
            }
            // One that came before the job got here counts, from when its run was dispatched.
            const after = taken.get(signal) ?? (yield* sentBefore(signal));
            yield* write([
              Events.encode({
                ...started,
                signal,
                after,
                ...(until === undefined ? {} : { until: isoOf(until) }),
              }),
            ]);
            return yield* waitFor(name, { signal, after, until });
          }),
        ),
        (value) => {
          const received = take(asked.signal, value);
          if (received === undefined) {
            return Effect.fail(
              new JobError({
                reason: "failed",
                step: name,
                detail: "what was kept of its signal cannot be read.",
              }),
            );
          }
          if (received.status === "timed_out") {
            return Effect.succeed<Job.Received>(received);
          }
          const { seq: _seq, ...rest } = received;
          return Effect.succeed<Job.Received>(rest);
        },
      );

    /** The `seq` of the last signal of a name sent before the run was dispatched. */
    const sentBefore = (name: string) =>
      Effect.map(
        store.signals.list({ project: run.project, name }),
        (sent) => sent.findLast(({ at }) => at < run.createdAt)?.seq ?? 0,
      );

    const context: Job.JobContext = {
      name: spec.name,
      project: run.project,
      thread: run.thread,
      run: run.id,
      data,
      runData,
      message: History.textOf(run.input),
      actor: run.origin.kind === "caller" ? run.origin.actor : undefined,
      step,
      // The result is decoded with the schema of the preset or options given, whose type it is.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads.
      delegate: delegateStep as Job.JobContext["delegate"],
      ask,
      sleep,
      wait,
    };

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        live.set(run.id, {
          waitsFor: (id) => waits.values().some((wait) => wait.run === id || wait.request === id),
          look,
        }),
      ),
      () =>
        Effect.sync(() => {
          closed = true;
          live.delete(run.id);
          rt.unfinished.delete(run.id);
        }),
    );

    const code = Effect.exit(
      Effect.provideContext(
        Effect.suspend(() => spec.job(context)),
        rt.services,
      ),
    );
    const came = yield* Effect.raceFirst(code, Deferred.await(over));
    if (came === undefined) {
      return { kind: "waiting" } satisfies Attempt.Outcome;
    }
    if (Exit.isFailure(came)) {
      const cause = Cause.squash(came.cause);
      return yield* isJobError(cause)
        ? cause
        : new JobError({ reason: "failed", detail: withCauses(cause), cause });
    }
    const problem = Job.jsonProblem(came.value);
    if (problem !== undefined) {
      return yield* new JobError({ reason: "not_json", detail: `what it gave: ${problem}` });
    }
    const output = toJson(came.value);
    return {
      kind: "answered",
      text: typeof output === "string" ? output : (JSON.stringify(output) ?? ""),
      output,
    } satisfies Attempt.Outcome;
  });

  return { execute, noticed };
};

const isJobError = Schema.is(JobError);

/** Whether a dispatch was refused for what it asks, which its step then failed with. */
const isRefusal = <E extends { readonly _tag: string }>(
  error: E,
): error is Exclude<E, Store.StoreError> => error._tag !== "StoreError";

const describe = (kind: Events.StepKind): string =>
  ({
    step: "work of its own (`step`)",
    delegate: "a run of its own (`delegate`)",
    ask: "a question (`ask`)",
    sleep: "a wait (`sleep`)",
    wait: "a wait for a signal (`wait`)",
  })[kind];

/** A value `Job.jsonProblem` found nothing wrong with, as the JSON that is kept of it. */
// oxlint-disable-next-line quality/no-unknown-returns -- JSON of any shape, which is the host's own.
const toJson = (value: unknown): unknown =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- what a store gives back of it, with no `undefined` in it.
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);

/** What a run a step starts answers with: its dispatch's own result, else its preset's. */
const answerOf = Effect.fnUntraced(function* (
  rt: Runtime,
  given: Preset.Any | string | undefined,
  options: { readonly message: string; readonly result?: Schemas.Result | undefined },
) {
  const { name, result } = yield* Presets.resolve(rt, given);
  const { result: asked } = options;
  return {
    name,
    result:
      asked === undefined
        ? result
        : yield* Effect.try({
            try: () => Schemas.resultCodecOf(asked, "The result"),
            catch: (error) =>
              new InvalidDispatch({
                reason: "invalid_result",
                issues: error instanceof Error ? error.message : String(error),
              }),
          }),
  };
});

/** What a step's run came to, its result read with its schema. */
const readChild = (
  step: string,
  child: Pick<Presets.Named, "name" | "result">,
  value: unknown,
): Effect.Effect<Job.Delegated, JobError> => {
  const kept = Option.getOrUndefined(decodeChild(value));
  const unread = (detail: string) => new JobError({ reason: "failed", step, detail });
  if (kept === undefined) {
    return Effect.fail(unread("what was kept of its run cannot be read."));
  }
  const { run, thread, text, output, worktree } = kept;
  const rest = { run, thread, text, ...(worktree === undefined ? {} : { worktree }) };
  return child.result === undefined
    ? Effect.succeed({ ...rest, output: text })
    : child.result.decode(output).pipe(
        Effect.mapBoth({
          onSuccess: (decoded) => ({ ...rest, output: decoded.value }),
          onFailure: (issues) =>
            unread(`the result of ${child.name} does not match its schema: ${issues}`),
        }),
      );
};
