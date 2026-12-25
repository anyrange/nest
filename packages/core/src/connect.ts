// `connectNest`: the plain API over a Nest somewhere else (`Remote.ts`), as `adapter.ts` is over
// one in this process: every method runs one Effect as a Promise. It loads nothing of Node.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type {
  DispatchOptions,
  MachineKindInfo,
  Nest,
  ResultOf,
  ResultSchema,
  Run,
  SendOptions,
  Settled,
  ProviderKind,
} from "./adapter.ts";
import type * as Preset from "./Preset.ts";
import type { Environment } from "./Environment.ts";
import {
  attemptsOf,
  dispatchCalls,
  fieldOf,
  iterate,
  NestError,
  plainCalls,
  REASONS,
  sendWith,
  tagOf,
  thrownBy,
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

/** What a dispatch to a remote takes: what `nest.dispatch` does, but `tools` and `check`, which are code. */
export type RemoteDispatchOptions<
  I = unknown,
  E = unknown,
  R extends ResultSchema | undefined = ResultSchema | undefined,
> = Omit<DispatchOptions<I, E, R>, "check" | "tools">;

/** What a remote's `dispatch` gives (a run, once it is queued) and its `run` (what it came to). */
interface RemoteDispatch<Kind extends "dispatch" | "run"> {
  <A, D, I, E, const R extends ResultSchema | undefined = undefined>(
    preset: Preset.Preset<A, D, I, E>,
    options: RemoteDispatchOptions<I, E, R>,
  ): Promise<Given<Kind, ResultOf<R, A>>>;
  <const R extends ResultSchema | undefined = undefined>(
    preset: string | undefined,
    options: RemoteDispatchOptions<unknown, unknown, R>,
  ): Promise<Given<Kind, ResultOf<R, unknown>>>;
  <const R extends ResultSchema | undefined = undefined>(
    options: RemoteDispatchOptions<unknown, unknown, R>,
  ): Promise<Given<Kind, ResultOf<R>>>;
}
type Given<Kind, A> = Kind extends "run" ? Settled<A> : Run<A>;

/**
 * A Nest somewhere else, with the calls of a `Nest`. What it lacks belongs to where that Nest runs:
 * its providers are given there, and its tokens made there. An error of its own is
 * a `NestError` with the same `tag` and `reason`; one of the way there has the tag `RemoteError`,
 * and the reason `unreachable`, `machine_unreachable`, `unauthorized`, `wrong_environment`,
 * `incompatible` or `history_lost`.
 *
 * What changes something is sent once. `unreachable` leaves open whether it was done: an
 * `idempotencyKey` makes a dispatch or a steer safe to send again.
 */
export interface RemoteNest extends Omit<
  Nest,
  | "dispatch"
  | "environment"
  | "fetch"
  | "harnesses"
  | "machines"
  | "presets"
  | "providers"
  | "run"
  | "threads"
  | "tokens"
  | typeof Symbol.asyncDispose
> {
  /** Which Nest it is: keep `id`, to give as `connectNest({ environment })` the next time. */
  readonly environment: Environment;
  /** The names of its presets and jobs, as it connected. */
  readonly presets: ReadonlyArray<string>;
  /**
   * Sends a message, as a Nest's own `dispatch` does. A preset given by its value is the one of its
   * name there: the result is typed, and checked against its schema here.
   */
  readonly dispatch: RemoteDispatch<"dispatch">;
  /** `dispatch`, waited for: what the run came to. */
  readonly run: RemoteDispatch<"run">;
  readonly threads: Omit<Nest["threads"], "send"> & {
    /** Sends a thread its next message: a dispatch on it. `output` is typed where `result` says of what. */
    send<const R extends ResultSchema | undefined = undefined>(
      id: string,
      options: Omit<SendOptions<R>, "check" | "tools">,
    ): Promise<Run<ResultOf<R, unknown>>>;
  };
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
          reason: error.problem,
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
  const whose = { run: run.id, thread: run.thread };
  if (run.state === "cancelled") {
    return {
      ...whose,
      status: "cancelled",
      by: run.cancelledBy,
      reason: run.cancelReason,
      supersededBy: run.supersededBy,
    };
  }
  if (run.state !== "failed") {
    return { ...whose, status: "interrupted" };
  }
  const { error } = run;
  const tag = tagOf(error) ?? "HarnessError";
  const message = fieldOf(error, "message") ?? "The run failed.";
  return {
    ...whose,
    status: "failed",
    reason: REASONS[tag] ?? "harness",
    message,
    attempts: attemptsOf(error),
    error: new NestError(tag, message, { reason: fieldOf(error, "reason"), cause: error }),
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
    throw Cause.hasInterruptsOnly(exit.cause) ? closedError() : plainError(thrownBy(exit.cause));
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
    ...(of.preset === undefined ? {} : { preset: of.preset }),
    ...(of.job === undefined ? {} : { job: of.job }),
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
    first: Preset.Any | string | undefined | DispatchOptions,
    second?: DispatchOptions,
  ): Promise<Run> => {
    const [preset, { signal, check, ...rest }] = Remote.argumentsOf<DispatchOptions>(first, second);
    signal?.throwIfAborted();
    if (check !== undefined) {
      throw plainError(Remote.notSent("check"));
    }
    const started = await run(
      preset === undefined || typeof preset === "string"
        ? service.dispatch(preset, rest)
        : service.dispatch(preset, rest),
    );
    const plain = plainRun<unknown>(started);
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

  const base = Remote.directoryOf(url);
  const app = options.app === undefined ? new URL("/", base) : Remote.directoryOf(options.app);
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
    presets: service.presets,
    ...dispatchCalls(dispatch),
    runs: {
      ...shared.runs,
      handle: async (id) => {
        const read = await run(service.runs.handle(id));
        return Option.isSome(read) ? plainRun(read.value) : undefined;
      },
    },
    threads: { ...shared.threads, send: sendWith(dispatch) },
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
