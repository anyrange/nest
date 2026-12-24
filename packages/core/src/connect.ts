// `connectNest`: the plain API over a Nest somewhere else (`Remote.ts`), as `adapter.ts` is over
// one in this process: every method runs one Effect as a Promise. With `adapter.ts` and `bin.ts`
// it is the only place that runs Effects. It loads nothing of Node.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type {
  DispatchOptions,
  MachineKindInfo,
  Nest,
  Run,
  Settled,
  ProviderKind,
} from "./adapter.ts";
import type * as Agent from "./Agent.ts";
import type { Environment } from "./Environment.ts";
import {
  attemptsOf,
  iterate,
  NestError,
  plainCalls,
  REASONS,
  tagOf,
  toNestError,
} from "./plain.ts";
import * as Machine from "./Machine.ts";
import * as Remote from "./Remote.ts";
import type * as Store from "./Store.ts";

/** Where a Nest is, and how to be let in. */
export interface ConnectOptions {
  /** Where its routes are: `http://box:3000`, or `https://box.example/nest` where they are mounted. */
  readonly url: string | URL;
  /** A token made with its `nest.tokens`, or its own `http.token`. */
  readonly token?: string;
  /**
   * The id of the environment that must answer (`remote.environment.id`, kept from before). It is
   * asked for first, without the token, so that a server that took the address is sent none.
   */
  readonly environment?: string;
  /** Headers for each request beside the token, as a proxy in front of the server may need. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Where the app's own routes are, when not at `url`'s origin: given for a machine reached through
   * another Nest, which `machines.connect` does.
   */
  readonly app?: string | URL;
  /** The `fetch` to use. Default: the platform's. */
  readonly fetch?: typeof globalThis.fetch;
}

/** What a dispatch to a remote takes: what `nest.dispatch` does, but tools, which are code. */
export type RemoteDispatchOptions<I = unknown, E = unknown> = Omit<DispatchOptions<I, E>, "tools">;

/**
 * A Nest somewhere else, with the calls of a `Nest`. What it lacks belongs to where that Nest runs:
 * its harnesses are given there, and its tokens made there. An error of its own is
 * a `NestError` with the same `tag` and `reason`; one of the way there has the tag `RemoteError`,
 * and the reason `unreachable`, `machine_unreachable`, `unauthorized`, `wrong_environment`,
 * `incompatible` or `history_lost`.
 *
 * What changes something is sent once. `unreachable` leaves open whether it was done: an
 * `idempotencyKey` makes a dispatch or a steer safe to send again.
 */
export interface RemoteNest extends Omit<
  Nest,
  | "agents"
  | "dispatch"
  | "environment"
  | "fetch"
  | "harnesses"
  | "machines"
  | "providers"
  | "tokens"
  | typeof Symbol.asyncDispose
> {
  /** Which Nest it is: keep `id`, to give as `connectNest({ environment })` the next time. */
  readonly environment: Environment;
  /** Its agents' names, as it connected. */
  readonly agents: ReadonlyArray<string>;
  /**
   * Sends an agent a message, by its name or its value. With the value of an agent the remote has
   * too, the result is typed, and checked against its schema here.
   */
  dispatch<A, D, I, E>(
    agent: Agent.Agent<A, D, I, E>,
    options: RemoteDispatchOptions<I, E>,
  ): Promise<Run<A>>;
  dispatch(agent: string, options: RemoteDispatchOptions): Promise<Run>;
  dispatch(options: RemoteDispatchOptions): Promise<Run>;
  readonly harnesses: {
    /** Their names, in order. */
    names(): Promise<ReadonlyArray<string>>;
  };
  /**
   * The machines that Nest reaches: `connect` gives one with this client's own token, though it
   * is not reachable from here. Adding and removing one is for a server that allows it
   * (`http.manage`).
   */
  readonly machines: Omit<Nest["machines"], "kinds"> & {
    /** The ways it has to reach one, with what each asks for. */
    kinds(): Promise<ReadonlyArray<MachineKindInfo>>;
  };
  /** As a Nest's own, where the server lets its clients set providers up (`http.manage`). */
  readonly providers: Omit<Nest["providers"], "kinds"> & {
    /** The kinds there may be more of, with the settings each takes. */
    kinds(): Promise<ReadonlyArray<ProviderKind>>;
  };
  /**
   * Calls the app's own routes beside Nest's on the same server, with the same token. A path that
   * begins with `/` is from the server's origin, any other from `url`. Another origin is refused:
   * the token is this server's.
   */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Ends what this client waits for and reads. The Nest over there goes on. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const isRemoteError = Schema.is(Remote.RemoteError);
const isNotSucceeded = Schema.is(Remote.RunNotSucceeded);

/** A remote's error as the same call of a `Nest` in its own process throws it. */
const plainError = (error: unknown): NestError =>
  isRemoteError(error) && error.reason === "refused"
    ? error.tag === undefined
      ? new NestError("RemoteError", error.message, { reason: "refused", cause: error })
      : new NestError(error.tag, error.message, {
          ...(error.problem === undefined ? {} : { reason: error.problem }),
          cause: error,
        })
    : toNestError(error);

const closedError = () => new NestError("Interrupted", "The connection was closed while this ran.");

/** A machine that was asked for, or the error that there is none. */
export const found = async <A>(machine: string, read: Promise<A | undefined>): Promise<A> => {
  const it = await read;
  if (it === undefined) {
    throw new NestError("MachineError", `There is no machine ${machine}.`, { reason: "not_found" });
  }
  return it;
};

/** What a run that did not succeed came to, from its record. */
const settledOf = (run: Store.Run): Settled<never> => {
  if (run.state === "cancelled") {
    return {
      status: "cancelled",
      by: run.cancelledBy,
      reason: run.cancelReason,
      supersededBy: run.supersededBy,
    };
  }
  if (run.state !== "failed") {
    return { status: "interrupted" };
  }
  const { error } = run;
  const tag = tagOf(error) ?? "HarnessError";
  const message =
    Predicate.hasProperty(error, "message") && typeof error.message === "string"
      ? error.message
      : "The run failed.";
  const reason =
    Predicate.hasProperty(error, "reason") && typeof error.reason === "string"
      ? { reason: error.reason }
      : {};
  return {
    status: "failed",
    reason: REASONS[tag] ?? "harness",
    message,
    attempts: attemptsOf(error),
    error: new NestError(tag, message, { ...reason, cause: error }),
  };
};

/**
 * Connects to a Nest that serves its HTTP routes, and gives it with the calls of a `Nest`. Throws a
 * `NestError` with the tag `RemoteError` when it cannot be reached, is not the one meant, or does
 * not let this client in.
 */
export const connectNest = async (options: ConnectOptions): Promise<RemoteNest> => {
  const closed = new AbortController();
  const given = options.fetch;
  const context = await Effect.runPromise(
    Effect.scoped(
      Layer.build(
        given === undefined
          ? FetchHttpClient.layer
          : Layer.provide(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, given)),
      ),
    ),
  );
  const run = async <A>(effect: Effect.Effect<A, unknown>, signal?: AbortSignal): Promise<A> => {
    const exit = await Effect.runPromiseExit(effect, { signal: endOf(signal) });
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    signal?.throwIfAborted();
    throw Cause.hasInterruptsOnly(exit.cause)
      ? closedError()
      : plainError(
          Option.getOrElse(Cause.findErrorOption(exit.cause), () => Cause.squash(exit.cause)),
        );
  };
  /** What ends a wait or a feed: the caller's signal, or `close`. */
  const endOf = (signal: AbortSignal | undefined): AbortSignal =>
    signal === undefined ? closed.signal : AbortSignal.any([closed.signal, signal]);
  const stream = <A>(events: Stream.Stream<A, unknown>, signal: AbortSignal | undefined) =>
    iterate(context, Stream.mapError(events, plainError), endOf(signal));

  const { token, url, environment, headers } = options;
  const service = await run(
    Remote.connect({
      url,
      environment,
      headers,
      app: options.app,
      token: token === undefined ? undefined : Redacted.make(token),
    }).pipe(Effect.provideContext(context)),
  );

  const plainRun = <A>(of: Remote.Run<A>): Run<A> => ({
    id: of.id,
    agent: of.agent,
    project: of.project,
    thread: of.thread,
    wait: (waitOptions = {}) =>
      run(
        of.await.pipe(
          Effect.map((result): Settled<A> => ({ status: "succeeded", ...result })),
          Effect.catchIf(isNotSucceeded, (ended) =>
            Effect.succeed<Settled<A>>(settledOf(ended.run)),
          ),
        ),
        waitOptions.signal,
      ),
    events: ({ signal, ...rest } = {}) => stream(of.events(rest), signal),
    steer: async (text, steerOptions) => {
      const outcome = await run(of.steer(text, steerOptions));
      return outcome.outcome === "queued" ? { ...outcome, run: plainRun(outcome.run) } : outcome;
    },
    cancel: (cancelOptions) => run(of.cancel(cancelOptions)),
    interrupt: (interruptOptions) => run(of.interrupt(interruptOptions)),
    status: () => run(of.status),
    requests: {
      pending: () => run(of.requests.pending),
      answer: (request, answer, by) => run(of.requests.answer(request, answer, by)),
    },
  });

  const dispatch = async (
    first: Agent.Any | string | RemoteDispatchOptions,
    second?: RemoteDispatchOptions,
  ): Promise<Run> => {
    const [agent, { signal, ...rest }]: readonly [
      Agent.Any | string | undefined,
      RemoteDispatchOptions,
    ] =
      typeof first === "string" || !("message" in first)
        ? [first, second ?? { message: "" }]
        : [undefined, first];
    signal?.throwIfAborted();
    const started = await run(
      agent === undefined
        ? service.dispatch(rest)
        : typeof agent === "string"
          ? service.dispatch(agent, rest)
          : service.dispatch(agent, rest),
    );
    const plain = plainRun(started);
    if (signal !== undefined) {
      // Sent until it is known to have come: the caller has nothing left to ask it by.
      const onAbort = () => void run(Remote.untilReached(started.cancel())).catch(() => {});
      signal.addEventListener("abort", onAbort, { once: true });
      const done = () => signal.removeEventListener("abort", onAbort);
      void plain.wait().then(done, done);
      if (signal.aborted) {
        onAbort();
      }
    }
    return plain;
  };

  const base = new URL(url);
  base.pathname = base.pathname.replace(/\/*$/, "/");
  const app = options.app === undefined ? new URL("/", base) : new URL(options.app);
  const close = async () => closed.abort(closedError());

  const shared = plainCalls(service, run, stream);

  return {
    ...shared,
    providers: { ...shared.providers, kinds: () => run(service.providers.kinds) },
    machines: {
      ...shared.machines,
      kinds: () => run(service.machines.kinds),
      connect: async (machine) => {
        const { id } = await found(machine, shared.machines.read(machine));
        const paths = Machine.pathsOf(id);
        return connectNest({
          ...options,
          url: new URL(paths.nest, base),
          app: new URL(paths.app, base),
          environment: id,
        });
      },
    },
    environment: service.environment,
    project: service.project,
    agents: service.agents,
    dispatch: dispatch as RemoteNest["dispatch"],
    run: async (id) => {
      const found = await run(service.run(id));
      return Option.isSome(found) ? plainRun(found.value) : undefined;
    },
    harnesses: { names: () => run(service.harnesses.names) },
    fetch: async (path, init = {}) => {
      const target = path.startsWith("/") ? new URL(`.${path}`, app) : new URL(path, base);
      const inside = [app, base].some(
        ({ origin, pathname }) => target.origin === origin && target.pathname.startsWith(pathname),
      );
      if (!inside) {
        throw new TypeError(`${path} is not on ${base.origin}, whose token this is.`);
      }
      const sent = new Headers(headers);
      if (token !== undefined) {
        sent.set("authorization", `Bearer ${token}`);
      }
      for (const [name, value] of new Headers(init.headers)) {
        sent.set(name, value);
      }
      return (given ?? globalThis.fetch)(target, {
        // A redirect is the caller's to follow: it may lead where the token should not go.
        redirect: "manual",
        ...init,
        headers: sent,
        signal: endOf(init.signal ?? undefined),
      });
    },
    close,
    [Symbol.asyncDispose]: close,
  };
};
