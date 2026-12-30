// A Nest somewhere else, over its HTTP routes (`Http.routes`): the calls of the `Nest` service
// that can cross the wire, each a request, and its event feed, which goes on from its last event
// when the connection drops. The Nest over there does the work: its store, worker, harnesses,
// sign-ins and worktrees are its own, and a client holds nothing but where it is.
//
// A read may be asked again; what changes something is sent once. When its answer is lost, whether
// it was done is not known, and the caller decides (`idempotencyKey` makes a dispatch or a steer
// safe to send again).
//
// It loads nothing of Node, so that a page in a browser, or a phone's app, is a client too.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Base64 from "effect/encoding/Base64";
import * as Sse from "effect/encoding/Sse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Preset from "./Preset.ts";
import { AttachmentMeta } from "./Attachments.ts";
import * as Auth from "./Auth.ts";
import * as Catalog from "./Catalog.ts";
import { Cleaned } from "./Records.ts";
import * as Changes from "./Changes.ts";
import { Cooldown } from "./Cooldowns.ts";
import type * as Commands from "./Commands.ts";
import { Environment, EnvironmentDetails, HEADER, PROTOCOL } from "./Environment.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import { Limits } from "./Limits.ts";
import * as Machine from "./Machine.ts";
import * as Models from "./Models.ts";
import type * as Nest from "./Nest.ts";
import * as ProviderRecord from "./ProviderRecord.ts";
import * as ProvidersPage from "./ProvidersPage.ts";
import type * as Queries from "./Queries.ts";
import { DiffResult } from "./Snapshots.ts";
import * as Schemas from "./Schemas.ts";
import * as Store from "./Store.ts";
import * as UsageReport from "./UsageReport.ts";
import type { Calls } from "./plain.ts";
import { ThreadTimeline } from "./Timeline.ts";
import type * as Workspace from "./Workspace.ts";

// --- errors ------------------------------------------------------------------------------------

/**
 * Why a Nest over HTTP could not be asked, or refused:
 *
 * - `unreachable`: no answer: the machine is off, the network is down, or the connection broke
 *   before the answer came. A request that changes something may have been done.
 * - `unauthorized`: the token is not one it takes, or was revoked.
 * - `wrong_environment`: another Nest answers there than the one named, or than before.
 * - `incompatible`: what answers there is no Nest, or one whose routes this client does not speak.
 * - `history_lost`: its event log ends before the event the feed had come to: the store was put
 *   back to an earlier copy, or made anew. Read what you show again, and follow from there.
 * - `machine_unreachable`: the Nest that reaches the machine for this client answers, and the
 *   machine does not. As with `unreachable`, what changes something may have been done.
 * - `refused`: it answered with an error: `tag` is its kind (`UnknownRun`, `InvalidDispatch`, ...)
 *   and `problem` its reason, as the same call in its own process fails.
 */
export class RemoteError extends Schema.TaggedError<RemoteError>()("RemoteError", {
  reason: Schema.Literals([
    "unreachable",
    "unauthorized",
    "wrong_environment",
    "incompatible",
    "history_lost",
    "machine_unreachable",
    "refused",
  ]),
  detail: Schema.String,
  tag: Schema.optional(Schema.String),
  problem: Schema.optional(Schema.String),
  /** The status it answered with. */
  status: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A run that did not succeed: `run` is its record, with its state and its error. */
export class RunNotSucceeded extends Schema.TaggedError<RunNotSucceeded>()("RunNotSucceeded", {
  run: Store.Run,
}) {
  override get message(): string {
    const { id, state, error } = this.run;
    const why = messageOf(error);
    return why === undefined ? `Run ${id} ended ${state}.` : `Run ${id} ${state}: ${why}`;
  }
}

/** The message of a run's stored error. */
const messageOf = (error: unknown): string | undefined =>
  Predicate.hasProperty(error, "message") && typeof error.message === "string"
    ? error.message
    : undefined;

// --- the service's shape ------------------------------------------------------------------------

/** Where a Nest is, and how to be let in. */
export interface Options {
  /** Where its routes are: `http://box:3000`, or `https://box.example/nest` where they are mounted. */
  readonly url: string | URL;
  /** A token made with `Nest.tokens`, or the server's own. */
  readonly token?: Redacted.Redacted | undefined;
  /**
   * The id of the environment that must answer (`Remote.environment.id`, kept from before). It is
   * asked for first, without the token, so that a server that took the address is sent none.
   */
  readonly environment?: string | undefined;
  /** Headers for each request beside the token, as a proxy in front of the server may need. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /**
   * Where the app's own routes are, when not at `url`'s origin: given for a machine reached through
   * another Nest, which `machines.connect` does.
   */
  readonly app?: string | URL | undefined;
}

/** What a dispatch to a remote takes: `Nest.dispatch`'s options, but `tools` and `check`, which are code. */
export type DispatchOptions<
  D = unknown,
  E = unknown,
  R extends Schemas.Result | undefined = Schemas.Result | undefined,
> = Omit<Commands.DispatchOptions<D, E, R>, "check" | "raiseAccess" | "restrictCwd" | "tools">;

/** What a remote's `dispatch` gives (a run, once it is queued) and its `run` (what it came to). */
export interface Dispatch<Kind extends "dispatch" | "run"> {
  <A, D, I, E, const R extends Schemas.Result | undefined = undefined>(
    preset: Preset.Preset<A, D, I, E>,
    options: DispatchOptions<I, E, R>,
  ): Given<Kind, Preset.ResultOf<R, A>>;
  <const R extends Schemas.Result | undefined = undefined>(
    preset: string | undefined,
    options: DispatchOptions<unknown, unknown, R>,
  ): Given<Kind, Preset.ResultOf<R, unknown>>;
  <const R extends Schemas.Result | undefined = undefined>(
    options: DispatchOptions<unknown, unknown, R>,
  ): Given<Kind, Preset.ResultOf<R>>;
}
type Given<Kind, A> = Kind extends "run"
  ? Effect.Effect<Queries.RunResult<A>, RemoteError | RunNotSucceeded>
  : Effect.Effect<Run<A>, RemoteError>;

/** What came of a steer, as a run's own `steer` says it. */
export type SteerOutcome =
  | Exclude<Nest.SteerOutcome, { readonly outcome: "queued" }>
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Run };

/** A run of the remote, as `Nest.Run` is one of this process's Nest. */
export interface Run<A = unknown> extends Pick<
  Nest.Run,
  "id" | "job" | "preset" | "project" | "thread"
> {
  readonly steer: (
    text: string,
    options?: Commands.SteerOptions,
  ) => Effect.Effect<SteerOutcome, RemoteError>;
  /** Succeeds when the agent has answered; waits on through a connection that drops. */
  readonly await: Effect.Effect<Queries.RunResult<A>, RemoteError | RunNotSucceeded>;
  readonly cancel: (options?: {
    readonly actor?: Events.Actor;
    readonly reason?: string;
  }) => Effect.Effect<void, RemoteError>;
  readonly interrupt: (options?: {
    readonly actor?: Events.Actor;
    readonly reason?: string;
  }) => Effect.Effect<boolean, RemoteError>;
  readonly status: Effect.Effect<Store.Run, RemoteError>;
  readonly events: (options?: {
    readonly after?: number;
  }) => Stream.Stream<Events.FeedEvent, RemoteError>;
  readonly requests: {
    readonly pending: Effect.Effect<ReadonlyArray<Store.Request>, RemoteError>;
    readonly answer: (
      request: string,
      answer: Harness.RequestAnswer,
      options?: { readonly actor?: Events.Actor },
    ) => Effect.Effect<void, RemoteError>;
  };
}

/** A Nest reached over HTTP. */
export interface Remote extends Calls<RemoteError> {
  readonly machines: Calls<RemoteError>["machines"] & {
    /**
     * A machine that Nest reaches, by its name or id, with this client's own token: it need not be
     * reachable from here.
     */
    readonly connect: (machine: string) => Effect.Effect<Remote, RemoteError>;
    /** The ways it has to reach one, with what each asks for. */
    readonly kinds: Effect.Effect<ReadonlyArray<Machine.KindInfo>, RemoteError>;
  };
  /** Which it is: keep `id`, to give as `Options.environment` the next time. */
  readonly environment: Environment;
  /** The project a dispatch is in when it names none, and the presets' and jobs' names, as it connected. */
  readonly project: string;
  readonly presets: ReadonlyArray<string>;
  /**
   * Sends a message, as a Nest's own `dispatch` does. A preset given by its value is the one of its
   * name there: the result is typed, and decoded with its schema here.
   */
  readonly dispatch: Dispatch<"dispatch">;
  /** `dispatch`, waited for. */
  readonly run: Dispatch<"run">;
  readonly runs: Calls<RemoteError>["runs"] & {
    /** A run to wait for, follow, steer and cancel, by its id; none for no such run. */
    readonly handle: (id: string) => Effect.Effect<Option.Option<Run>, RemoteError>;
  };
  readonly threads: Calls<RemoteError>["threads"] & {
    /** Sends a thread its next message: a dispatch on it. */
    readonly send: <const R extends Schemas.Result | undefined = undefined>(
      id: string,
      options: Omit<DispatchOptions<unknown, unknown, R>, "key" | "project" | "thread">,
    ) => Effect.Effect<Run<Preset.ResultOf<R, unknown>>, RemoteError>;
  };
  /** As a Nest's own, where the server lets its clients set providers up (`manage`). */
  readonly providers: Calls<RemoteError>["providers"] & {
    readonly kinds: Effect.Effect<ReadonlyArray<ProviderRecord.Kind>, RemoteError>;
  };
  /** Its harnesses' names: which it has is changed where it runs. */
  readonly harnesses: { readonly names: Effect.Effect<ReadonlyArray<string>, RemoteError> };
  /**
   * An HTTP client of the same server for the app's own routes beside Nest's: a path is from the
   * server's origin, and the token goes with it.
   */
  readonly http: HttpClient.HttpClient;
}

// --- schemas -----------------------------------------------------------------------------------

const ErrorBody = Schema.Struct({
  error: Schema.String,
  tag: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});

const Described = Schema.Union([EnvironmentDetails, Environment]);

const Accepted = Schema.Struct({
  run: Schema.String,
  thread: Schema.String,
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  project: Schema.String,
});

const SavedModels = Schema.Record(Schema.String, Schema.Array(Models.ModelSelection));

const Steered = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("accepted"), steer: Schema.String }),
  Schema.Struct({
    outcome: Schema.Literal("queued"),
    steer: Schema.String,
    run: Schema.String,
  }),
  Schema.Struct({
    outcome: Schema.Literal("not_taken"),
    steer: Schema.String,
    reason: Schema.String,
  }),
  Schema.Struct({ outcome: Schema.Literal("uncertain"), steer: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("cancelled"), steer: Schema.String }),
]);

const ThreadDetail = Schema.Struct({
  thread: Store.Thread,
  runs: Schema.Array(Store.Run),
  transcript: Schema.Array(
    Schema.Struct({
      run: Schema.String,
      message: Schema.String,
      state: Events.RunState,
      text: Schema.optionalKey(Schema.String),
      output: Schema.optionalKey(Schema.Unknown),
      model: Schema.optionalKey(Models.ModelSelection),
      at: Schema.String,
    }),
  ),
});

const RolledBack = Schema.Struct({
  thread: Store.Thread,
  runs: Schema.Array(Schema.String),
  run: Schema.optionalKey(Schema.String),
  checkpoint: Schema.optionalKey(Schema.String),
});

// --- the connection ----------------------------------------------------------------------------

/** How long the server has to say who it is, or to begin a feed. */
const ANSWER_TIMEOUT = Duration.seconds(20);
/**
 * How long a feed may be silent before its connection is taken for dead and made anew. The server
 * says something every 15 seconds unless it was told otherwise. Also how long it has to say it is
 * there while it is slow to answer a call, whose own upload may fill the line.
 */
const SILENCE = Duration.seconds(60);

/** The pause before it connects again, in milliseconds: it doubles from the first to the last. */
const FIRST_PAUSE = 250;
const LAST_PAUSE = 10_000;

/** Whether no answer came, from the server or from the machine behind it. */
const isLost = (error: RemoteError): boolean =>
  error.reason === "unreachable" || error.reason === "machine_unreachable";

/** Whether asking again may do: the server was not reached, or could not answer just now. */
const isTransient = (error: unknown): boolean =>
  isRemoteError(error) &&
  (isLost(error) || (error.status !== undefined && (error.status >= 500 || error.status === 429)));

const isRemoteError = Schema.is(RemoteError);

/** Tries again while it may do any good; `Reconnects` has the pauses. */
const reconnect = Schedule.while(Schedule.forever, ({ input }) => isTransient(input));

/**
 * `effect` again and again until the server answers it, for one that may be done twice. It has
 * pauses of its own.
 */
export const untilReached = <A>(effect: Effect.Effect<A, RemoteError>) =>
  Effect.retry(
    effect,
    Schedule.while(
      Schedule.jittered(
        Schedule.min([Schedule.exponential(FIRST_PAUSE), Schedule.spaced(LAST_PAUSE)]),
      ),
      ({ input }) => isTransient(input),
    ),
  );

/**
 * The pauses of everything of one remote that waits to connect again. The answer to any other of
 * its calls, or an event of any feed, says that the server is back, and ends them all: a feed does
 * not sit out its own ten seconds beside calls that work. The requests a feed connects with say
 * nothing to the others, or two feeds the server cannot serve would keep each other awake.
 */
const makeReconnects = Effect.map(Latch.make(false), (waiting) => {
  let answers = 0;
  /** An answer came. */
  const answered = Effect.suspend(() => {
    answers += 1;
    return waiting.release;
  });
  return {
    answered,
    /** One caller's tries: `pause` before each, which is none before the first. */
    tries: () => {
      let failed = 0;
      let openedAt: number | undefined;
      const pause = Effect.gen(function* () {
        // A connection that lasted was a good one, though it had no event to give.
        const now = yield* Clock.currentTimeMillis;
        if (openedAt !== undefined && now - openedAt >= LAST_PAUSE) {
          failed = 1;
        }
        openedAt = undefined;
        const tried = failed;
        failed += 1;
        if (tried === 0) {
          return;
        }
        const seen = answers;
        const jitter = 0.8 + 0.4 * (yield* Random.next);
        const whole = Math.min(LAST_PAUSE, FIRST_PAUSE * 2 ** (tried - 1)) * jitter;
        // Never less than the first pause, so that calls that work beside a feed the server cannot
        // serve do not have it try at each.
        yield* Effect.sleep(Math.min(whole, FIRST_PAUSE));
        if (answers === seen && whole > FIRST_PAUSE) {
          yield* Effect.raceFirst(waiting.await, Effect.sleep(whole - FIRST_PAUSE));
        }
      });
      return {
        pause,
        /** The server took it. That it serves it is known by its first event, or by its lasting. */
        opened: Effect.map(Clock.currentTimeMillis, (now) => {
          openedAt = now;
        }),
        /** It works: the next drop is a first one again. */
        connected: Effect.suspend(() => {
          failed = 1;
          return answered;
        }),
      };
    },
  };
});

/** A dispatch that cannot be sent. */
const refused = (problem: string, detail: string) =>
  new RemoteError({ reason: "refused", tag: "InvalidDispatch", problem, detail });

const unreachable = (url: URL, cause?: unknown) =>
  new RemoteError({
    reason: "unreachable",
    detail: `Nest at ${url.origin} did not answer, or its connection broke.`,
    ...(cause === undefined ? {} : { cause }),
  });

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Query = Readonly<
  Record<string, string | number | boolean | ReadonlyArray<string> | undefined>
>;
interface Sent {
  readonly query?: Query | undefined;
  readonly body?: unknown;
}

const segment = encodeURIComponent;
const schedule = (id: string, action = "") => `schedules/${segment(id)}${action}`;
const thread = (id: string, action = "") => `threads/${segment(id)}${action}`;
const provider = (id: string, action = "") => `providers/${segment(id)}${action}`;
const auth = (name: string, action = "") => `auth/${segment(name)}${action}`;
const attachment = (id: string, action = "") => `attachments/${segment(id)}${action}`;

/** The requests of a remote, each answered or failed with a `RemoteError`. */
const requestsTo = (
  http: HttpClient.HttpClient,
  base: URL,
  headers: Readonly<Record<string, string>>,
  answered: Effect.Effect<unknown>,
  /** Fails once the server is not there to answer: a call may take long, so none has a limit. */
  gone: Effect.Effect<never, RemoteError>,
  /** Whether another Nest passes them on to a machine it reaches. */
  through = false,
) => {
  const send = (method: Method, path: string, sent: Sent = {}) =>
    http
      .execute(
        HttpClientRequest.make(method)(new URL(path, base)).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.setUrlParams(sent.query ?? {}),
          // JSON even where there is nothing to say: a server that hands a request on may give it a
          // body, and one of no type is refused.
          method === "GET"
            ? (request) => request
            : HttpClientRequest.bodyJsonUnsafe(sent.body ?? {}),
        ),
      )
      .pipe(
        Effect.mapError((cause) => unreachable(base, cause)),
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.as(answered, response)
            : Effect.flatMap(errorOf(response), Effect.fail),
        ),
      );

  const errorOf = (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
      Effect.option,
      Effect.map((body) => {
        const { status } = response;
        const said = Option.getOrUndefined(body);
        const detail =
          said?.error ?? `${base.origin} answered with status ${status}, and not as Nest does.`;
        if (status === 0 || (status >= 300 && status < 400)) {
          return new RemoteError({
            reason: "refused",
            detail: `${base.origin} redirects to another address: give the one Nest is at.`,
            status,
          });
        }
        // Nest names its own errors: with no name, what stands before it says it is not there.
        const reason =
          status === 401
            ? "unauthorized"
            : status === 421
              ? "wrong_environment"
              : through && said?.tag === "MachineError" && said.reason === "unreachable"
                ? "machine_unreachable"
                : said?.tag === undefined && (status === 502 || status === 503 || status === 504)
                  ? "unreachable"
                  : "refused";
        return reason !== "refused"
          ? new RemoteError({ reason, detail, status })
          : new RemoteError({
              reason,
              detail,
              status,
              ...(said?.tag === undefined ? {} : { tag: said.tag }),
              ...(said?.reason === undefined ? {} : { problem: said.reason }),
            });
      }),
    );

  const decoded = <A>(
    schema: Schema.ConstraintDecoder<A>,
    response: Effect.Effect<HttpClientResponse.HttpClientResponse, RemoteError>,
  ): Effect.Effect<A, RemoteError> =>
    response.pipe(
      Effect.flatMap((answer) =>
        // As text first: `json` fails alike for a body that broke off and for one that is no JSON.
        Effect.mapError(answer.text, (cause) => unreachable(base, cause)),
      ),
      Effect.flatMap((body) =>
        Effect.mapError(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body), misread),
      ),
    );

  const misread = (cause: unknown) =>
    new RemoteError({
      reason: "incompatible",
      detail: `What ${base.origin} answered is not what this client reads: is it a Nest, of a version near this one?`,
      cause,
    });

  return {
    send,
    /** Asks, and decodes what comes. */
    ask: <A>(schema: Schema.ConstraintDecoder<A>, method: Method, path: string, sent?: Sent) =>
      Effect.raceFirst(decoded(schema, send(method, path, sent)), gone),
    /** Asks for something to be done that has nothing to say. */
    tell: (method: Method, path: string, sent?: Sent) =>
      Effect.raceFirst(Effect.asVoid(send(method, path, sent)), gone),
  };
};

/** The `undefined` a Nest gives for something it does not have, from the server's `404`. */
const orNone =
  (tag: string) =>
  <A>(effect: Effect.Effect<A, RemoteError>): Effect.Effect<Option.Option<A>, RemoteError> =>
    effect.pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (error) => error.status === 404 && error.tag === tag,
        () => Effect.succeed(Option.none<A>()),
      ),
    );

const list = (values: ReadonlyArray<string> | undefined) => values?.join(",");
/** None of a filter's words is nothing, where a query without them is everything. */
const isEmpty = (values: ReadonlyArray<string> | undefined): boolean => values?.length === 0;

/** A duration as JSON has it: milliseconds, or its words. */
const span = (input: Duration.Input | undefined): number | string | undefined =>
  input === undefined || typeof input === "number" || typeof input === "string"
    ? input
    : Duration.toMillis(Duration.fromInputUnsafe(input));

/** How far back a date can be, in milliseconds. */
const FURTHEST = 8.64e15;

/** `usage.totals`' `since` as a query has it: further back than any date is all there is. */
const sinceQuery = (since: Duration.Input | string | undefined): string | undefined => {
  if (since === undefined || typeof since === "string") {
    return since;
  }
  const millis = Duration.toMillis(Duration.fromInputUnsafe(since));
  return millis > FURTHEST ? undefined : `${millis} millis`;
};

/** What of a worktree's options is the server's to say: code, a credential, its directories. */
const HOST_ONLY = [
  "auth",
  "copy",
  "directory",
  "mirrors",
  "mirrorTimeout",
  "setup",
  "teardown",
] as const;

/** The refusal of code that a dispatch cannot take along. */
export const notSent = (option: "check" | "tools") =>
  refused(
    "tools_need_worker",
    `${option} is code of this process, and the run is on another machine: give it to a preset there.`,
  );

/** The preset and options of a dispatch's arguments: `(preset, options)`, or `(options)`. */
export const argumentsOf = <O extends { readonly message: string }>(
  first: Preset.Any | string | O | undefined,
  second: O | undefined,
): readonly [Preset.Any | string | undefined, O] =>
  first === undefined || typeof first === "string" || Preset.isPreset(first)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no message is refused there, as an empty one is.
      [first, second ?? ({ message: "" } as O)]
    : [undefined, first];

/** A dispatch as the body that asks for it; one that holds what cannot be sent is refused here. */
const dispatchBody = (
  options: DispatchOptions,
  result: Schemas.Codec | undefined,
): Effect.Effect<object, RemoteError> => {
  for (const code of ["check", "tools"] as const) {
    if (Predicate.hasProperty(options, code) && options[code] !== undefined) {
      return Effect.fail(notSent(code));
    }
  }
  const { workspace } = options;
  const own = HOST_ONLY.filter(
    (key) => Predicate.hasProperty(workspace, key) && workspace[key] !== undefined,
  );
  if (own.length > 0) {
    return Effect.fail(
      refused(
        "invalid_workspace",
        `A worktree's ${own.join(", ")} cannot be given from another machine: give it to a preset there.`,
      ),
    );
  }
  return Effect.succeed({
    ...options,
    ...(result === undefined ? {} : { result: { ...result.jsonSchema } }),
    turnTimeout: span(options.turnTimeout),
    idleTimeout: span(options.idleTimeout),
    maxPause: span(options.maxPause),
    timeout: span(options.timeout),
    ...(options.wrapUp === undefined
      ? {}
      : { wrapUp: { ...options.wrapUp, after: span(options.wrapUp.after) } }),
  });
};

/** What a settled run came to, as `Nest.Run.await` gives it. */
const resultOf = (
  run: Store.Run,
  codec: Schemas.Codec | undefined,
): Effect.Effect<Queries.RunResult, RunNotSucceeded> => {
  if (run.state !== "succeeded") {
    return Effect.fail(new RunNotSucceeded({ run }));
  }
  const text = run.text ?? "";
  const result = {
    run: run.id,
    thread: run.thread,
    output: run.output ?? text,
    text,
    ...(run.model === undefined ? {} : { model: run.model }),
    ...(run.usage === undefined ? {} : { usage: run.usage }),
    ...(run.worktree === undefined ? {} : { worktree: run.worktree }),
  };
  return codec !== undefined
    ? codec.decode(run.output).pipe(
        Effect.map(({ value }) => ({ ...result, output: value })),
        Effect.mapError((issues) => {
          const message = `The result of run ${run.id} does not match its schema here: ${issues}`;
          const error = { _tag: "NoResult", reason: "invalid_stored", message };
          return new RunNotSucceeded({ run: { ...run, state: "failed", error } });
        }),
      )
    : Effect.succeed(result);
};

/** An address as a directory: paths are resolved from it, so it ends in a slash. */
export const directoryOf = (given: string | URL): URL => {
  const url = new URL(given);
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/*$/, "/");
  return url;
};

const baseOf = (given: string | URL): Effect.Effect<URL, RemoteError> =>
  Effect.try({
    try: () => {
      const url = directoryOf(given);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new TypeError("not http");
      }
      return url;
    },
    catch: (cause) =>
      new RemoteError({
        reason: "unreachable",
        detail: `"${String(given)}" is not a URL to reach Nest at: give http://host:port, or https.`,
        cause,
      }),
  });

/** Where a trace's headers would be one more thing for a preflight to refuse. */
const IN_BROWSER = "document" in globalThis || "WorkerGlobalScope" in globalThis;

/** The caller's own headers, with nothing that lets this client in. */
const bareHeadersOf = ({ headers = {} }: Options): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"),
  );

const headersOf = (options: Options): Record<string, string> => ({
  ...options.headers,
  ...(options.token === undefined
    ? {}
    : { authorization: `Bearer ${Redacted.value(options.token)}` }),
});

/**
 * Connects to a Nest that serves its routes (`Http.routes`, `nest serve`, `nest.fetch`): looks
 * that it is one, the one meant, and that it lets this client in. There is nothing to close: a
 * feed holds its connection while it is read.
 */
export const connect: (
  options: Options,
) => Effect.Effect<Remote, RemoteError, HttpClient.HttpClient> = Effect.fn("Nest.connect")(
  function* (options: Options) {
    const init = Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit));
    const given = yield* HttpClient.HttpClient;
    const http = HttpClient.transformResponse(given, (response) =>
      response.pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, !IN_BROWSER),
        // Followed, a redirect would take the headers to another address, and may make a `GET` of
        // a call that changes something.
        Effect.provideService(FetchHttpClient.RequestInit, { ...init, redirect: "manual" }),
      ),
    );
    const base = yield* baseOf(options.url);
    const headers = headersOf(options);
    const reconnects = yield* makeReconnects;
    /** What finds out who answers, and opens feeds. */
    const app = options.app === undefined ? new URL("/", base) : yield* baseOf(options.app);
    const through = options.app !== undefined;
    const connecting = requestsTo(http, base, headers, Effect.void, Effect.never, through);
    const bare = bareHeadersOf(options);
    /** Who answers, asked without the token. */
    const answering = requestsTo(http, base, bare, Effect.void, Effect.never, through).ask(
      Environment,
      "GET",
      "environment",
    );

    const unlessLate = <A>(effect: Effect.Effect<A, RemoteError>) =>
      Effect.timeoutOrElse(effect, {
        duration: ANSWER_TIMEOUT,
        orElse: () => Effect.fail(unreachable(base)),
      });

    /** Fails unless who answers is `wanted`, and speaks this client's version. */
    const check = (found: Environment, wanted: string | undefined) =>
      wanted !== undefined && found.id !== wanted
        ? Effect.fail(
            new RemoteError({
              reason: "wrong_environment",
              detail: `Another Nest answers at ${base.origin}: ${found.id}, not ${wanted}.`,
            }),
          )
        : found.protocol === PROTOCOL
          ? Effect.void
          : Effect.fail(
              new RemoteError({
                reason: "incompatible",
                detail: `Nest at ${base.origin} speaks version ${found.protocol} of its routes, and this client version ${PROTOCOL}: update the older one.`,
              }),
            );

    /** Who answers now, once it is known to be `wanted`. */
    const describe = (wanted: string | undefined) =>
      unlessLate(
        Effect.gen(function* () {
          if (wanted !== undefined && Object.keys(headers).length > Object.keys(bare).length) {
            yield* check(yield* answering, wanted);
          }
          const found = yield* connecting.ask(Described, "GET", "environment");
          yield* check(found, wanted);
          // Without a token a server tells no more than which it is.
          return "project" in found
            ? found
            : yield* new RemoteError({
                reason: "unauthorized",
                detail: `Nest at ${base.origin} needs a token: make one there with nest.tokens.`,
              });
        }),
      );

    const connected = yield* describe(options.environment);
    const environment: Environment = { id: connected.id, protocol: connected.protocol };
    const gone = Effect.sleep(ANSWER_TIMEOUT).pipe(
      Effect.andThen(answering),
      Effect.timeoutOrElse({
        duration: Duration.sum(ANSWER_TIMEOUT, SILENCE),
        orElse: () => Effect.fail(unreachable(base)),
      }),
      // Whoever it is that answers, the call may still.
      Effect.catchIf(
        (error) => !isLost(error),
        () => Effect.void,
      ),
      Effect.forever,
    );
    // Each names the Nest it is for, so that another one that has come to the address refuses it.
    const { ask, tell, send } = requestsTo(
      http,
      base,
      { ...headers, [HEADER]: environment.id },
      reconnects.answered,
      gone,
      through,
    );

    const readAs =
      <A>(schema: Schema.ConstraintDecoder<A>) =>
      (data: string) =>
        Effect.mapError(
          Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(data),
          (cause) =>
            new RemoteError({
              reason: "incompatible",
              detail: `Nest at ${base.origin} sent an event this client cannot read.`,
              cause,
            }),
        );
    const readEvent = readAs(Events.FeedEvent);

    /** Setting providers up and signing them in: routes that are there only where it says so. */
    const managed = <A>(effect: Effect.Effect<A, RemoteError>) =>
      Effect.mapError(effect, (error) =>
        error.status === 404 && error.tag === undefined
          ? new RemoteError({
              reason: "refused",
              status: 404,
              detail: `Nest at ${base.origin} does not let a client set up its providers and machines: it is for the server to allow (http.manage).`,
            })
          : error,
      );

    /**
     * What the server sends for as long as it is read: `open` asks for it, each time it is connected
     * anew until the server refuses, and `read` decodes an event. `first` goes before what comes.
     */
    const following = <A>(
      open: Effect.Effect<
        {
          readonly response: HttpClientResponse.HttpClientResponse;
          readonly first?: ReadonlyArray<A>;
        },
        RemoteError
      >,
      read: (data: string) => Effect.Effect<A, RemoteError>,
    ): Stream.Stream<A, RemoteError> =>
      Stream.suspend(() => {
        const { pause, opened, connected: works } = reconnects.tries();
        return Stream.unwrap(
          Effect.gen(function* () {
            yield* pause;
            const { response, first = [] } = yield* open;
            yield* opened;
            const told = response.stream.pipe(
              Stream.mapError((cause) => unreachable(base, cause)),
              Stream.timeoutOrElse({
                duration: SILENCE,
                orElse: () => Stream.fail(unreachable(base)),
              }),
              Stream.decodeText,
              Stream.pipeThroughChannel(Sse.decode<RemoteError, unknown>()),
              Stream.mapEffect((event) =>
                event.event === "error"
                  ? Effect.fail(unreachable(base, new Error(event.data)))
                  : read(event.data),
              ),
              Stream.mapError((error) => (isRemoteError(error) ? error : unreachable(base, error))),
              Stream.onFirst(() => works),
            );
            return Stream.concat(Stream.fromIterable(first), told);
          }),
        ).pipe(
          // The server never ends one: it stopped, or something between did.
          Stream.concat(Stream.fail(unreachable(base))),
          Stream.retry(reconnect),
        );
      });

    /**
     * The events that match, from `after`: each connection goes on from the last event the one
     * before it gave. A dropped one is made again until the server refuses it.
     */
    const feed = (filter: Queries.EventsFilter): Stream.Stream<Events.FeedEvent, RemoteError> =>
      Stream.suspend(() => {
        if (isEmpty(filter.types)) {
          return Stream.never;
        }
        let cursor = filter.after ?? 0;
        const open = Effect.gen(function* () {
          const { head } = yield* describe(environment.id);
          if (cursor === "now") {
            cursor = head;
          } else if (cursor > head) {
            return yield* new RemoteError({
              reason: "history_lost",
              detail: `The events of Nest at ${base.origin} end at ${head}, before ${cursor}, where this feed was: its store was replaced.`,
            });
          }
          const query = {
            after: cursor,
            project: filter.project,
            thread: filter.thread,
            run: filter.run,
            types: list(filter.types),
            live: filter.live === false ? false : undefined,
          };
          return { response: yield* unlessLate(connecting.send("GET", "events", { query })) };
        });
        return Stream.tap(following(open, readEvent), (event) =>
          Effect.sync(() => {
            if (!Events.isLive(event)) {
              cursor = event.gseq;
            }
          }),
        );
      });

    /** The changes as they come; and after a break every kind, since any may have changed in it. */
    const changes = Stream.suspend(() => {
      let before = false;
      return following<Changes.Change>(
        Effect.gen(function* () {
          yield* describe(environment.id);
          const response = yield* unlessLate(connecting.send("GET", "changes"));
          const first = before ? Changes.Kind.literals.map((kind) => ({ kind })) : [];
          before = true;
          return { response, first };
        }),
        readAs(Changes.Change),
      );
    });

    /** A sign-in's states: the one now, then each new one, until the provider is gone. */
    const watchAuth = (name: string) =>
      Stream.suspend(() => {
        let seen = false;
        return following(
          Effect.gen(function* () {
            yield* describe(environment.id);
            return {
              response: yield* unlessLate(managed(connecting.send("GET", auth(name, "/watch")))),
            };
          }),
          readAs(Auth.State),
        ).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              seen = true;
            }),
          ),
          Stream.catchIf(
            (error) => seen && error.tag === "UnknownProvider",
            () => Stream.empty,
          ),
        );
      });

    /** Asks for something to read until there is an answer. */
    const untilRead = <A>(effect: Effect.Effect<A, RemoteError>) =>
      Effect.suspend(() =>
        Effect.retry(Effect.andThen(reconnects.tries().pause, unlessLate(effect)), reconnect),
      );

    const record = (id: string) => ask(Store.Run, "GET", `runs/${segment(id)}/record`);
    const runEvents = (
      id: string,
      page: { readonly after?: number; readonly limit?: number } = {},
    ) =>
      ask(Schema.Array(Events.Stored), "GET", `runs/${segment(id)}/events`, { query: { ...page } });

    const follow = (id: string, given: { readonly after?: number } = {}) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const after = given.after ?? 0;
          if (Events.isSettled((yield* untilRead(record(id))).state)) {
            return Stream.fromIterable(
              (yield* untilRead(runEvents(id))).filter(({ gseq }) => gseq > after),
            );
          }
          return Stream.takeUntil(feed({ run: id, after }), Events.endsRun);
        }),
      );

    /** The run once it has settled, however often the connection drops meanwhile. */
    const settled = (id: string) =>
      Effect.gen(function* () {
        const read = untilRead(record(id));
        const now = yield* read;
        if (Events.isSettled(now.state)) {
          return now;
        }
        yield* Stream.runHead(feed({ run: id, types: Events.SETTLE_TYPES, live: false }));
        return yield* read;
      });

    const answer: Remote["requests"]["answer"] = (request, given, by = {}) =>
      tell("POST", `requests/${segment(request)}`, { body: { ...given, ...by } });

    const pending = (filter: Query = {}) =>
      ask(Schema.Array(Store.Request), "GET", "requests", { query: filter });

    const handleOf = (
      of: Pick<Run, "id" | "job" | "preset" | "project" | "thread">,
      codec?: Schemas.Codec,
    ): Run => {
      const at = `runs/${segment(of.id)}`;
      return {
        id: of.id,
        ...(of.preset === undefined ? {} : { preset: of.preset }),
        ...(of.job === undefined ? {} : { job: of.job }),
        project: of.project,
        thread: of.thread,
        steer: (text, steer = {}) =>
          Effect.map(
            ask(Steered, "POST", `${at}/steer`, { body: { ...steer, message: text } }),
            (outcome): SteerOutcome =>
              outcome.outcome === "queued"
                ? // The thread's next message: the same preset's, in the same project.
                  { ...outcome, run: handleOf({ ...of, id: outcome.run }) }
                : outcome,
          ),
        await: Effect.flatMap(settled(of.id), (run) => resultOf(run, codec)),
        cancel: (by = {}) => tell("POST", `${at}/cancel`, { body: by }),
        interrupt: (by = {}) =>
          Effect.map(
            ask(Schema.Struct({ interrupted: Schema.Boolean }), "POST", `${at}/interrupt`, {
              body: by,
            }),
            ({ interrupted }) => interrupted,
          ),
        status: record(of.id),
        events: (events) => follow(of.id, events),
        requests: { pending: pending({ run: of.id }), answer },
      };
    };

    const dispatch = (
      first: Preset.Any | string | undefined | DispatchOptions,
      second?: DispatchOptions,
    ): Effect.Effect<Run, RemoteError> =>
      Effect.gen(function* () {
        const [preset, given] = argumentsOf(first, second);
        const name = typeof preset === "string" ? preset : preset?.name;
        if (preset !== undefined && name === undefined) {
          return yield* refused(
            "invalid_preset",
            "A preset without a name is for a dispatch in this process: give its options themselves.",
          );
        }
        const { result } = given;
        const own =
          result === undefined
            ? undefined
            : yield* Effect.try({
                try: () => Schemas.resultCodecOf(result, "The dispatch's result"),
                catch: (error) =>
                  refused("invalid_result", error instanceof Error ? error.message : String(error)),
              });
        const body = yield* dispatchBody(given, own);
        const accepted = yield* ask(Accepted, "POST", "runs", {
          body: name === undefined ? body : { ...body, preset: name },
        });
        return handleOf(
          { ...accepted, id: accepted.run },
          own ??
            (preset === undefined || typeof preset === "string"
              ? undefined
              : Preset.specOf(preset).result),
        );
      });

    const diff = (path: string, query: Workspace.DiffOptions = {}) =>
      ask(DiffResult, "GET", `${path}/diff`, { query: { ...query } });
    const meta = (id: string) =>
      orNone("AttachmentError")(ask(AttachmentMeta, "GET", attachment(id, "/meta")));

    const updateProvider = (id: string, given: ProviderRecord.Changes) =>
      managed(ask(ProviderRecord.Provider, "PATCH", provider(id), { body: given }));

    const remote: Remote = {
      environment,
      project: connected.project,
      presets: connected.presets,
      role: Effect.map(describe(environment.id), ({ role }) => role),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads: a result's type is of the schema that decodes it.
      dispatch: dispatch as Remote["dispatch"],
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads.
      run: ((first: Preset.Any | string | undefined | DispatchOptions, second?: DispatchOptions) =>
        Effect.flatMap(dispatch(first, second), (started) => started.await)) as Remote["run"],
      runs: {
        handle: (id) =>
          Effect.map(
            orNone("UnknownRun")(record(id)),
            Option.map((run) => handleOf(run)),
          ),
        read: (id) => orNone("UnknownRun")(record(id)),
        events: (id, page) =>
          Effect.map(
            orNone("UnknownRun")(runEvents(id, page)),
            Option.getOrElse(() => []),
          ),
        follow,
        list: ({ states, ...filter } = {}) =>
          ask(Schema.Array(Store.Run), "GET", "runs", {
            query: { ...filter, states: list(states) },
          }),
        // Children are read oldest first, and runs newest first.
        children: (id) =>
          Effect.map(
            ask(Schema.Array(Store.Run), "GET", "runs", { query: { parentRun: id } }),
            (runs) => runs.toReversed(),
          ),
        diff: (id, given) => diff(`runs/${segment(id)}`, given),
      },
      schedules: {
        create: (given) => ask(Store.Schedule, "POST", "schedules", { body: given }),
        list: (filter = {}) =>
          ask(Schema.Array(Store.Schedule), "GET", "schedules", { query: { ...filter } }),
        read: (id) => orNone("ScheduleError")(ask(Store.Schedule, "GET", schedule(id))),
        update: (id, changes, by = {}) =>
          ask(Store.Schedule, "PATCH", schedule(id), { body: { ...changes, ...by } }),
        pause: (id) => ask(Store.Schedule, "POST", schedule(id, "/pause")),
        resume: (id) => ask(Store.Schedule, "POST", schedule(id, "/resume")),
        trigger: (id, by = {}) =>
          ask(Store.ScheduleExecution, "POST", schedule(id, "/trigger"), { body: by }),
        history: (id, page = {}) =>
          ask(Schema.Array(Store.ScheduleExecution), "GET", schedule(id, "/history"), {
            query: { ...page },
          }),
        remove: (id) => tell("DELETE", schedule(id)),
      },
      threads: {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads.
        send: ((id: string, given: DispatchOptions) =>
          dispatch({ ...given, thread: id })) as Remote["threads"]["send"],
        list: (filter = {}) =>
          ask(Schema.Array(Store.Thread), "GET", "threads", { query: { ...filter } }),
        read: (id) => orNone("ThreadError")(ask(ThreadDetail, "GET", thread(id))),
        timeline: (id, page = {}) =>
          ask(ThreadTimeline, "GET", thread(id, "/timeline"), { query: { ...page } }),
        fork: (id, given = {}) => ask(Store.Thread, "POST", thread(id, "/fork"), { body: given }),
        compact: (id, given = {}) =>
          ask(Harness.CompactionResult, "POST", thread(id, "/compact"), { body: given }),
        rollback: (id, given = {}) =>
          ask(RolledBack, "POST", thread(id, "/rollback"), { body: given }),
        diff: (id, given) => diff(thread(id), given),
        rename: (id, title, by = {}) => tell("PATCH", thread(id), { body: { title, ...by } }),
        archive: (id, by = {}) => tell("PATCH", thread(id), { body: { archived: true, ...by } }),
        unarchive: (id, by = {}) => tell("PATCH", thread(id), { body: { archived: false, ...by } }),
        remove: (id, { force, ...by } = {}) =>
          tell("DELETE", thread(id), { query: { force }, body: by }),
      },
      steers: {
        read: (id) => orNone("UnknownSteer")(ask(Store.Steer, "GET", `steers/${segment(id)}`)),
        list: ({ statuses, ...filter } = {}) =>
          isEmpty(statuses)
            ? Effect.succeed([])
            : ask(Schema.Array(Store.Steer), "GET", "steers", {
                query: { ...filter, statuses: list(statuses) },
              }),
      },
      requests: { list: (filter = {}) => pending({ ...filter }), answer },
      attachments: {
        put: ({ bytes, encoding, ...about }) =>
          ask(AttachmentMeta, "POST", "attachments", {
            body: {
              ...about,
              ...(typeof bytes === "string" ? { bytes, encoding } : { data: Base64.encode(bytes) }),
            },
          }),
        get: (id) =>
          Effect.flatMap(meta(id), (found) =>
            Option.isNone(found)
              ? Effect.succeed(Option.none())
              : orNone("AttachmentError")(
                  send("GET", attachment(id)).pipe(
                    Effect.flatMap((response) =>
                      Effect.mapError(response.arrayBuffer, (cause) => unreachable(base, cause)),
                    ),
                    Effect.map((bytes) => ({ meta: found.value, bytes: new Uint8Array(bytes) })),
                    Effect.raceFirst(gone),
                  ),
                ),
          ),
        meta,
        list: () => ask(Schema.Array(AttachmentMeta), "GET", "attachments"),
        remove: (id) =>
          Effect.map(orNone("AttachmentError")(tell("DELETE", attachment(id))), Option.isSome),
      },
      events: (filter = {}) => feed(filter),
      eventsHead: Effect.map(
        ask(Schema.Struct({ gseq: Schema.Int }), "GET", "events/head"),
        ({ gseq }) => gseq,
      ),
      readEvents: ({ types, ...filter } = {}) =>
        isEmpty(types)
          ? Effect.succeed([])
          : ask(Schema.Array(Events.Stored), "GET", "events/stored", {
              query: { ...filter, types: list(types) },
            }),
      export: (target) =>
        "run" in target
          ? runEvents(target.run)
          : ask(Schema.Array(Events.Stored), "GET", thread(target.thread, "/events")),
      workspaces: {
        list: (filter = {}) =>
          ask(Schema.Array(Store.WorkspaceRecord), "GET", "workspaces", { query: { ...filter } }),
        remove: (id, { force } = {}) =>
          tell("DELETE", `workspaces/${segment(id)}`, { query: { force } }),
        clean: ({ idle, archived, merged } = {}) =>
          ask(Cleaned, "POST", "workspaces/clean", {
            body: { idle: span(idle), archived, merged },
          }),
        diff: (id, given) => diff(`workspaces/${segment(id)}`, given),
      },
      planUsage: (name) => ask(Harness.PlanUsage, "GET", `plan-usage/${segment(name)}`),
      catalog: ({ refresh } = {}) =>
        ask(Schema.Array(Catalog.Entry), "GET", "catalog", { query: { refresh } }),
      defaultModel: {
        get: orNone("NoDefaultModel")(ask(Models.ModelSelection, "GET", "default-model")),
        set: (model) => ask(Models.ModelSelection, "PUT", "default-model", { body: model }),
        clear: tell("DELETE", "default-model"),
      },
      models: {
        list: ask(SavedModels, "GET", "models"),
        get: (name) =>
          orNone("NoModels")(
            ask(Schema.Array(Models.ModelSelection), "GET", `models/${segment(name)}`),
          ),
        set: (name, models) =>
          ask(Schema.Array(Models.ModelSelection), "PUT", `models/${segment(name)}`, {
            body: { models },
          }),
        remove: (name) => tell("DELETE", `models/${segment(name)}`),
        favorites: ask(Schema.Array(Models.ModelSelection), "GET", "favorite-models"),
        setFavorites: (models) =>
          ask(Schema.Array(Models.ModelSelection), "PUT", "favorite-models", { body: { models } }),
      },
      cooldowns: {
        list: ask(Schema.Array(Cooldown), "GET", "cooldowns"),
        clear: (target) =>
          Effect.map(
            ask(Schema.Struct({ cleared: Schema.Int }), "DELETE", "cooldowns", {
              query: { ...target },
            }),
            ({ cleared }) => cleared,
          ),
      },
      usage: {
        // In process it never fails: what cannot be asked here is the server itself.
        limits: ({ refresh } = {}) =>
          ask(Schema.Array(Limits), "GET", "limits", { query: { refresh } }),
        totals: ({ since, ...rest } = {}) =>
          ask(UsageReport.Totals, "GET", "usage", {
            query: {
              ...rest,
              since: sinceQuery(since),
            },
          }),
        prices: ask(
          Schema.Array(
            Schema.Struct({
              provider: Schema.String,
              model: Schema.String,
              ...UsageReport.Price.fields,
            }),
          ),
          "GET",
          "prices",
        ),
        setPrice: (model, price) => tell("PUT", "prices", { body: { model, price } }),
        clearPrice: ({ provider: name, model }) =>
          tell("DELETE", "prices", { query: { provider: name, model } }),
      },
      changes,
      signal: (name, given = {}) =>
        ask(Store.Signal, "POST", "signals", { body: { ...given, name } }),
      follows: {
        create: (given) => ask(Store.Follow, "POST", "follows", { body: given }),
        list: ({ states, ...filter } = {}) =>
          isEmpty(states)
            ? Effect.succeed([])
            : ask(Schema.Array(Store.Follow), "GET", "follows", {
                query: { ...filter, states: list(states) },
              }),
        read: (id) => orNone("FollowError")(ask(Store.Follow, "GET", `follows/${segment(id)}`)),
        cancel: (id, why = {}) =>
          ask(Store.Follow, "DELETE", `follows/${segment(id)}`, { body: why }),
      },
      providers: {
        kinds: managed(ask(Schema.Array(ProviderRecord.Kind), "GET", "provider-kinds")),
        list: managed(ask(Schema.Array(ProviderRecord.Provider), "GET", "providers")),
        add: (id, settings) =>
          managed(ask(ProviderRecord.Provider, "POST", "providers", { body: { ...settings, id } })),
        update: updateProvider,
        remove: (id) => managed(tell("DELETE", provider(id))),
        enable: (id) => updateProvider(id, { enabled: true }),
        disable: (id) => updateProvider(id, { enabled: false }),
        reorder: (providers) => managed(tell("PUT", "provider-order", { body: { providers } })),
        check: (id) =>
          Effect.map(
            managed(
              ask(
                Schema.Struct({ entry: Schema.NullOr(Catalog.Entry) }),
                "POST",
                provider(id, "/check"),
              ),
            ),
            ({ entry }) => Option.fromNullOr(entry),
          ),
        install: (id) => managed(ask(ProviderRecord.Provider, "POST", provider(id, "/install"))),
        registry: managed(
          ask(Schema.Array(ProviderRecord.ListedAgent), "GET", "provider-registry"),
        ),
        addFromRegistry: (agent) =>
          managed(ask(ProviderRecord.Provider, "POST", `provider-registry/${segment(agent)}`)),
        page: managed(ask(ProvidersPage.Page, "GET", "providers-page")),
        save: (change) =>
          managed(ask(ProvidersPage.Page, "POST", "providers-page", { body: change })),
      },
      auth: {
        state: (name) => managed(ask(Auth.State, "GET", auth(name))),
        watch: watchAuth,
        signIn: (name, given = {}) =>
          managed(ask(Auth.State, "POST", auth(name, "/sign-in"), { body: given })),
        respond: (name, given) =>
          managed(ask(Auth.State, "POST", auth(name, "/respond"), { body: given })),
        cancel: (name, given = {}) =>
          managed(ask(Auth.State, "POST", auth(name, "/cancel"), { body: given })),
        signOut: (name) => managed(ask(Auth.State, "POST", auth(name, "/sign-out"))),
      },
      harnesses: { names: ask(Schema.Array(Schema.String), "GET", "harnesses") },
      machines: {
        kinds: managed(ask(Schema.Array(Machine.KindInfo), "GET", "machine-kinds")),
        list: ask(Schema.Array(Machine.Machine), "GET", "machines"),
        read: (id) =>
          orNone("MachineError")(ask(Machine.Machine, "GET", `machines/${segment(id)}`)),
        add: (name, input) =>
          managed(ask(Machine.Machine, "POST", "machines", { body: { ...input, name } })),
        remove: (id) => managed(tell("DELETE", `machines/${segment(id)}`)),
        status: (id) => ask(Machine.MachineStatus, "GET", `machines/${segment(id)}/status`),
        update: (id, { force } = {}) =>
          managed(tell("POST", `machines/${segment(id)}/update`, { body: { force } })),
        connect: (id) =>
          Effect.gen(function* () {
            const { id: found } = yield* ask(Machine.Machine, "GET", `machines/${segment(id)}`);
            const paths = Machine.pathsOf(found);
            return yield* connect({
              ...options,
              url: new URL(paths.nest, base),
              app: new URL(paths.app, base),
              environment: found,
            });
          }).pipe(Effect.provideService(HttpClient.HttpClient, given)),
      },
      http: HttpClient.mapRequest(http, (request) =>
        request.pipe(
          HttpClientRequest.prependUrl(app.href.replace(/\/$/, "")),
          HttpClientRequest.setHeaders({ ...headers, ...request.headers }),
        ),
      ),
    };
    return remote;
  },
);
