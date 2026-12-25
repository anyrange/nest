// The sign-ins and sign-outs of this process's harnesses (`Nest.auth`): for each harness one at a
// time, its state as a client draws it, its time limit, and its end. What a harness does for one
// is its `auth` (`Auth.Capability`); this is all that is the same for every harness.
//
// A flow's state is this process's alone and is not in the store: the harness's program that it is
// the state of ends with the process, and it has an address that signs in whoever opens it.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Auth from "./Auth.ts";
import { UnknownProvider } from "./Errors.ts";
import type * as Harnesses from "./Harnesses.ts";

export interface SignIns {
  /** A harness's sign-in as it is now. Never fails for one that has none: it has no methods. */
  readonly state: (harness: string) => Effect.Effect<Auth.State, UnknownProvider>;
  /**
   * The state now, then each new one, for as long as Nest has a harness of the name: one that
   * replaces it goes on in the same stream.
   */
  readonly watch: (harness: string) => Stream.Stream<Auth.State, UnknownProvider>;
  /**
   * Starts a sign-in and gives its state at once (`starting`); `watch` or `state` says the rest.
   * Asked again as it was while it is under way, it is the same one.
   */
  readonly signIn: (
    harness: string,
    options?: Auth.SignInOptions,
  ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
  /** Answers what the sign-in under way asks. */
  readonly respond: (
    harness: string,
    answer: Auth.Answer,
  ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
  /**
   * Stops the sign-in under way, with the harness's program, and waits until it has; with `flow`,
   * only that one. Nothing happens when there is none.
   */
  readonly cancel: (
    harness: string,
    options?: { readonly flow?: string | undefined },
  ) => Effect.Effect<Auth.State, UnknownProvider>;
  /** Signs the harness out, stopping a sign-in under way first, and waits until it has. */
  readonly signOut: (
    harness: string,
  ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
  /** Stops the flows of the harnesses since replaced or removed. */
  readonly closeRetired: Effect.Effect<void>;
}

export interface Options {
  /** How long a sign-in may take in all. Default 10 minutes. */
  readonly timeout?: Duration.Input | undefined;
  /** Runs after a harness, by its name, was started anew: what is left of the one before goes. */
  readonly onRenewed?: ((harness: string) => Effect.Effect<void>) | undefined;
  /** Runs each time a harness's sign-in goes on. */
  readonly onState?: (() => void) | undefined;
}

const DEFAULT_TIMEOUT = Duration.minutes(10);
const DESCRIBE_TIMEOUT = "30 seconds";
const SIGN_OUT_TIMEOUT = "1 minute";

const NONE: Auth.Description = { methods: [], canSignOut: false };

/** A sign-in or a sign-out under way. */
interface Flow {
  readonly id: string;
  readonly kind: "sign_in" | "sign_out";
  readonly method: string | undefined;
  readonly browser: Auth.Browser;
  /** Told to stop, with what to tell the person. */
  readonly stop: Deferred.Deferred<string>;
  /** How it ended, once its program is gone and its state is told. */
  readonly done: Deferred.Deferred<void, Auth.AuthError>;
  /** Whether the harness's sign-in may have changed. */
  changed: boolean;
  /** Whether it was told to stop: it takes no answer any more, and no one joins it. */
  stopping: boolean;
  /** How many interactions it had, for their ids. */
  asked: number;
  /** The interaction that waits for an answer. */
  pending:
    | {
        readonly interaction: Auth.Interaction;
        readonly answer: Deferred.Deferred<Auth.Response>;
      }
    | undefined;
}

/** What is kept for a harness's name. */
interface Entry {
  readonly name: string;
  slot: Harnesses.Slot;
  /** What its harness said it can do, once it did. */
  described: Auth.Description | undefined;
  /** Why it could not say, when it was last asked. */
  problem: string | undefined;
  /** Its harness is asked once at a time. */
  readonly asking: Semaphore.Semaphore;
  active: Flow | undefined;
  /** What the state has beside what the harness can do. */
  now: Omit<Auth.State, "harness" | "methods" | "canSignOut">;
  /** The state as told; `undefined` once the harness was removed. */
  readonly told: SubscriptionRef.SubscriptionRef<Auth.State | undefined>;
}

const IDLE: Entry["now"] = { phase: "idle" };

// What it fails on may hold a code or a key: the error is dropped, not passed on.
const decodeAnswer = Schema.decodeUnknownOption(Auth.Answer);
const isAuthError = Schema.is(Auth.AuthError);
const decodeAsk = Schema.decodeUnknownOption(Auth.Ask);

const inProgress = () =>
  new Auth.AuthError({
    reason: "in_progress",
    detail: "Another sign-in or sign-out is under way. Finish or cancel it first.",
  });

const REPLACED = "The harness was replaced or removed.";
/** Its harness stopped meanwhile. */
const gone = () => Auth.failed(REPLACED);

const invalid = (detail: string) => new Auth.AuthError({ reason: "invalid_response", detail });

/** An answer as the interaction takes it, trimmed, or why it does not. */
const checked = (
  interaction: Auth.Interaction,
  response: Auth.Response,
): Auth.Response | Auth.AuthError => {
  if (interaction.type === "credentials" && response.type === "credentials") {
    const values: Record<string, string> = {};
    for (const field of interaction.fields) {
      const value = Object.hasOwn(response.values, field.name)
        ? response.values[field.name]?.trim()
        : undefined;
      if (value === undefined || value === "") {
        return invalid(`Enter: ${field.label}.`);
      }
      values[field.name] = value;
    }
    return { type: "credentials", values };
  }
  if (interaction.type === "browser" && interaction.acceptsCode && response.type === "code") {
    const code = response.code.trim();
    return code === "" || /\s/.test(code)
      ? invalid("Paste the code the sign-in page shows, all of it.")
      : { type: "code", code };
  }
  if (
    interaction.type === "browser" &&
    interaction.requiresConsent &&
    response.type === "browser"
  ) {
    return response;
  }
  return invalid("The sign-in does not ask for an answer of this type.");
};

const unsupported = (name: string, what: string) =>
  new Auth.AuthError({
    reason: "unsupported",
    detail: `Nest cannot sign ${name} ${what}: do it with the harness's own program.`,
  });

/** The harness's `auth`, while the scope holds the harness. */
const capabilityOf = (slot: Harnesses.Slot) =>
  Effect.map(slot.use, ({ harness }) => ({ label: harness.label, auth: harness.auth }));

/** The sign-ins of these harnesses, in the caller's scope, which stops those under way. */
export const make = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  options: Options = {},
) {
  const scope = yield* Effect.scope;
  const timeout = Duration.fromInputUnsafe(options.timeout ?? DEFAULT_TIMEOUT);
  const entries = new Map<string, Entry>();

  const stateOf = (entry: Entry): Auth.State => ({
    harness: entry.name,
    ...(entry.described ?? NONE),
    ...(entry.problem === undefined ? {} : { message: entry.problem }),
    ...entry.now,
  });
  /** Tells who watches of a new state. One told already, or of a harness since removed, is none. */
  const tell = (entry: Entry) =>
    Effect.gen(function* () {
      const now = stateOf(entry);
      const before = yield* SubscriptionRef.get(entry.told);
      if (entries.get(entry.name) === entry && !Equal.equals(before, now)) {
        options.onState?.();
        yield* SubscriptionRef.set(entry.told, now);
      }
    });

  /** The harness of the name there now, with nothing known of it and no flow. */
  const adopt = (entry: Entry, slot: Harnesses.Slot) => {
    entry.slot = slot;
    entry.described = undefined;
    entry.problem = undefined;
    entry.now = IDLE;
  };

  const entryOf = (name: string): Effect.Effect<Entry, UnknownProvider> =>
    Effect.gen(function* () {
      const told = yield* SubscriptionRef.make<Auth.State | undefined>(undefined);
      const asking = yield* Semaphore.make(1);
      return yield* Effect.suspend(() => {
        const slot = harnesses.current(name);
        if (slot === undefined) {
          return Effect.fail(new UnknownProvider({ provider: name, known: harnesses.names() }));
        }
        let entry = entries.get(name);
        if (entry === undefined) {
          entry = {
            name,
            slot,
            described: undefined,
            problem: undefined,
            asking,
            active: undefined,
            now: IDLE,
            told,
          };
          entries.set(name, entry);
        } else if (entry.slot !== slot && entry.active === undefined) {
          adopt(entry, slot);
        }
        return Effect.succeed(entry);
      });
    });

  /**
   * What the harness can do, asked once. One that cannot say has no methods for now, and why is
   * the state's message.
   */
  const describe = (entry: Entry): Effect.Effect<Auth.Description, Auth.AuthError> =>
    Effect.suspend(() => {
      if (entry.described !== undefined) {
        return Effect.succeed(entry.described);
      }
      const slot = entry.slot;
      return capabilityOf(slot).pipe(
        Effect.mapError(gone),
        Effect.flatMap(({ label, auth }) =>
          auth === undefined
            ? Effect.succeed(NONE)
            : auth.describe.pipe(
                Effect.timeoutOrElse({
                  duration: DESCRIBE_TIMEOUT,
                  orElse: () =>
                    Effect.fail(Auth.failed(`${label} did not say in time how it signs in.`)),
                }),
              ),
        ),
        Effect.scoped,
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (entry.slot !== slot) {
              return Effect.void;
            }
            if (Exit.isSuccess(exit)) {
              entry.described = exit.value;
            }
            const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
            entry.problem = Option.isSome(error) ? error.value.message : undefined;
            return tell(entry);
          }),
        ),
      );
    }).pipe(entry.asking.withPermits(1));

  const state = Effect.fn("SignIns.state")(function* (name: string) {
    const entry = yield* entryOf(name);
    yield* Effect.ignore(describe(entry));
    return stateOf(entry);
  });

  /** Ends a flow: its program is gone. The harness is started anew where its sign-in may differ. */
  const finish = Effect.fnUntraced(function* (
    entry: Entry,
    flow: Flow,
    exit: Exit.Exit<string | undefined, Auth.AuthError>,
  ) {
    // Interrupted, and not told to stop: Nest is closing, and its harnesses with it.
    const closing = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
    if (flow.changed && !closing) {
      const renewed = yield* harnesses.renew(entry.slot);
      if (renewed !== undefined) {
        // The same harness: what it can do, and how the flow ended, are still so.
        entry.slot = renewed;
        yield* options.onRenewed?.(entry.name) ?? Effect.void;
      }
    }
    const failure =
      Exit.isFailure(exit) && !closing
        ? Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
            Auth.failed(
              flow.kind === "sign_in"
                ? "The sign-in failed. Start again."
                : "The sign-out failed. Try again.",
            ),
          )
        : undefined;
    const stopped = Exit.isSuccess(exit) ? exit.value : closing ? "Nest was closed." : undefined;
    const ended = { flow: flow.id, ...(flow.method === undefined ? {} : { method: flow.method }) };
    yield* Effect.sync(() => {
      entry.now =
        failure !== undefined
          ? { ...ended, phase: "failed", message: failure.message }
          : stopped !== undefined
            ? { ...ended, phase: "cancelled", message: stopped }
            : flow.kind === "sign_in"
              ? { ...ended, phase: "succeeded" }
              : IDLE;
      entry.active = undefined;
    });
    yield* tell(entry);
    const problem =
      failure ??
      (stopped !== undefined && flow.kind === "sign_out" ? Auth.failed(stopped) : undefined);
    yield* problem === undefined
      ? Deferred.succeed(flow.done, undefined)
      : Deferred.fail(flow.done, problem);
  });

  /**
   * Starts a flow as the harness's only one, in Nest's scope: whoever asked for it may go. `body`
   * runs until it ends, or is told to stop.
   */
  const begin = Effect.fnUntraced(function* (
    entry: Entry,
    made: Pick<Flow, "kind" | "method" | "browser">,
    now: Entry["now"],
    body: (flow: Flow) => Effect.Effect<void, Auth.AuthError>,
  ) {
    const flow: Flow = {
      ...made,
      id: `auth_${crypto.randomUUID()}`,
      stop: yield* Deferred.make<string>(),
      done: yield* Deferred.make<void, Auth.AuthError>(),
      changed: false,
      stopping: false,
      asked: 0,
      pending: undefined,
    };
    yield* Effect.suspend(() => {
      // In one step: no other flow begins, and no change of the harnesses misses this one.
      if (entry.active !== undefined) {
        return Effect.fail(inProgress());
      }
      if (harnesses.current(entry.name) !== entry.slot) {
        return Effect.fail(gone());
      }
      entry.active = flow;
      entry.now =
        made.kind === "sign_in"
          ? { flow: flow.id, ...(made.method === undefined ? {} : { method: made.method }), ...now }
          : now;
      return Effect.void;
    });
    yield* tell(entry);
    yield* body(flow).pipe(
      Effect.as(undefined),
      // The race waits for the body it interrupts, and so for the program its scope stops.
      Effect.raceFirst(Deferred.await(flow.stop)),
      Effect.interruptible,
      Effect.exit,
      Effect.flatMap((exit) => finish(entry, flow, exit)),
      Effect.forkIn(scope, { uninterruptible: true }),
    );
    return flow;
  }, Effect.uninterruptible);

  /** Tells the flow under way to stop, and waits until it has. */
  const stop = (entry: Entry, why: string) =>
    Effect.suspend(() => {
      const flow = entry.active;
      if (flow === undefined) {
        return Effect.void;
      }
      flow.stopping = true;
      return Effect.andThen(
        Deferred.succeed(flow.stop, why),
        Effect.ignore(Deferred.await(flow.done)),
      );
    });

  /** The flow as the harness sees it. */
  const handleOf = (entry: Entry, flow: Flow): Auth.Flow => {
    const { expiresAt } = entry.now;
    const base = {
      flow: flow.id,
      ...(flow.method === undefined ? {} : { method: flow.method }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
    const put = (
      ask: Auth.Ask,
      message: string | undefined,
      answer: Deferred.Deferred<Auth.Response> | undefined,
    ) =>
      Effect.suspend(() => {
        // It ended meanwhile, and whoever carried it out goes on regardless.
        if (entry.active !== flow) {
          return Effect.fail(Auth.failed("The sign-in is over."));
        }
        // A harness's program says where to send the person: nowhere but to a web page.
        if (Option.isNone(decodeAsk(ask))) {
          return Effect.fail(Auth.failed("The harness asked for something Nest cannot show."));
        }
        const interaction: Auth.Interaction = { ...ask, id: String(++flow.asked) };
        flow.pending = answer === undefined ? undefined : { interaction, answer };
        entry.now = {
          ...base,
          phase: "waiting",
          interaction,
          ...(message === undefined ? {} : { message }),
        };
        return tell(entry);
      });
    const verifying = Effect.suspend(() => {
      if (entry.active !== flow) {
        return Effect.void;
      }
      flow.pending = undefined;
      entry.now = { ...base, phase: "verifying" };
      return tell(entry);
    });
    return {
      browser: flow.browser,
      changing: Effect.sync(() => {
        flow.changed = true;
      }),
      show: (ask, message) => put(ask, message, undefined),
      ask: Effect.fnUntraced(function* (ask, message) {
        const answer = yield* Deferred.make<Auth.Response>();
        yield* put(ask, message, answer);
        return yield* Deferred.await(answer);
      }),
      verifying,
    };
  };

  const signIn = Effect.fn("SignIns.signIn")(function* (
    name: string,
    signInOptions: Auth.SignInOptions = {},
  ) {
    const entry = yield* entryOf(name);
    const browser = signInOptions.browser ?? "remote";
    /** The sign-in under way, when it is the one asked for; another is in the way. */
    const under = Effect.gen(function* () {
      // One that was cancelled is over once its program is.
      while (entry.active?.stopping === true) {
        yield* Effect.ignore(Deferred.await(entry.active.done));
      }
      const flow = entry.active;
      if (flow === undefined) {
        return undefined;
      }
      return flow.kind === "sign_in" &&
        flow.browser === browser &&
        (signInOptions.method === undefined || signInOptions.method === flow.method)
        ? stateOf(entry)
        : yield* inProgress();
    });
    const already = yield* under;
    if (already !== undefined) {
      return already;
    }
    const { methods } = yield* describe(entry);
    if (methods.length === 0) {
      return yield* unsupported(name, "in");
    }
    const method = signInOptions.method ?? methods[0]?.id;
    if (method === undefined || !methods.some((each) => each.id === method)) {
      return yield* new Auth.AuthError({
        reason: "unknown_method",
        detail: `${name} has no such sign-in method. It has: ${methods.map((each) => each.id).join(", ")}.`,
      });
    }
    // Another call may have begun one while the harness said its methods.
    const meanwhile = yield* under;
    if (meanwhile !== undefined) {
      return meanwhile;
    }
    const now = yield* Clock.currentTimeMillis;
    yield* begin(
      entry,
      { kind: "sign_in", method, browser },
      {
        phase: "starting",
        expiresAt: new Date(now + Duration.toMillis(timeout)).toISOString(),
      },
      (flow) =>
        capabilityOf(entry.slot).pipe(
          Effect.mapError(gone),
          Effect.flatMap(({ auth }) =>
            auth === undefined
              ? Effect.fail(unsupported(name, "in"))
              : auth.signIn(method, handleOf(entry, flow)),
          ),
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => Effect.fail(Auth.failed("The sign-in took too long. Start again.")),
          }),
        ),
    );
    return stateOf(entry);
  });

  const respond = Effect.fn("SignIns.respond")(function* (name: string, given: Auth.Answer) {
    const entry = yield* entryOf(name);
    const answer = decodeAnswer(given);
    if (Option.isNone(answer)) {
      return yield* invalid("The answer is not one a sign-in takes.");
    }
    const { flow: id, interaction, response } = answer.value;
    yield* Effect.suspend(() => {
      const flow = entry.active;
      const pending = flow?.pending;
      if (
        flow === undefined ||
        flow.stopping ||
        flow.id !== id ||
        pending?.interaction.id !== interaction
      ) {
        return Effect.fail(
          new Auth.AuthError({
            reason: "not_waiting",
            detail: "The sign-in does not wait for this answer any more.",
          }),
        );
      }
      const taken = checked(pending.interaction, response);
      if (isAuthError(taken)) {
        return Effect.fail(taken);
      }
      // In one step: a second answer finds nothing waiting.
      flow.pending = undefined;
      const { interaction: _shown, message: _message, ...rest } = entry.now;
      entry.now = { ...rest, phase: "verifying" };
      return Effect.andThen(tell(entry), Deferred.succeed(pending.answer, taken));
    }).pipe(Effect.uninterruptible);
    return stateOf(entry);
  });

  const cancel = Effect.fn("SignIns.cancel")(function* (
    name: string,
    cancelOptions: { readonly flow?: string | undefined } = {},
  ) {
    const entry = yield* entryOf(name);
    const flow = entry.active;
    if (
      flow?.kind === "sign_in" &&
      (cancelOptions.flow === undefined || cancelOptions.flow === flow.id)
    ) {
      yield* stop(entry, "The sign-in was cancelled.");
    }
    return stateOf(entry);
  });

  const signOut = Effect.fn("SignIns.signOut")(function* (name: string) {
    const entry = yield* entryOf(name);
    if (entry.active?.kind === "sign_out") {
      return yield* inProgress();
    }
    const { canSignOut } = yield* describe(entry);
    if (!canSignOut) {
      return yield* unsupported(name, "out");
    }
    yield* cancel(name);
    const flow = yield* begin(
      entry,
      { kind: "sign_out", method: undefined, browser: "remote" },
      { phase: "signing_out" },
      (flow) =>
        capabilityOf(entry.slot).pipe(
          Effect.mapError(gone),
          Effect.flatMap(({ label, auth }) => {
            flow.changed = true;
            return auth === undefined
              ? Effect.fail(unsupported(name, "out"))
              : auth.signOut.pipe(
                  Effect.timeoutOrElse({
                    duration: SIGN_OUT_TIMEOUT,
                    orElse: () => Effect.fail(Auth.failed(`${label} did not sign out in time.`)),
                  }),
                );
          }),
          Effect.scoped,
        ),
    );
    yield* Deferred.await(flow.done);
    return stateOf(entry);
  });

  const signIns: SignIns = {
    state,
    watch: (name) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const entry = yield* entryOf(name);
          yield* Effect.ignore(describe(entry));
          if ((yield* SubscriptionRef.get(entry.told)) === undefined) {
            yield* tell(entry);
          }
          return SubscriptionRef.changes(entry.told).pipe(
            Stream.takeWhile((each) => each !== undefined),
          );
        }),
      ),
    signIn,
    respond,
    cancel,
    signOut,
    closeRetired: Effect.suspend(() =>
      Effect.forEach(
        [...entries.values()].filter((entry) => harnesses.current(entry.name) !== entry.slot),
        Effect.fnUntraced(function* (entry) {
          yield* stop(entry, REPLACED);
          const slot = harnesses.current(entry.name);
          if (slot === undefined) {
            entries.delete(entry.name);
            yield* SubscriptionRef.set(entry.told, undefined);
            return;
          }
          if (entry.slot !== slot) {
            adopt(entry, slot);
          }
          // Who watches is told what the new one can do, without `set` waiting for it to say.
          yield* tell(entry);
          yield* Effect.ignore(describe(entry)).pipe(Effect.forkIn(scope));
        }),
        { discard: true, concurrency: "unbounded" },
      ),
    ).pipe(Effect.uninterruptible),
  };
  return signIns;
});
