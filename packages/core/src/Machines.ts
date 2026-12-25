// The other machines this Nest reaches for its clients (`nest.machines`), so that a client need
// reach this one alone and hold no other's token. A machine is another whole Nest, by the id of its
// environment; the store keeps how it is reached, never a secret. A kind (`url`, or one the host
// gives, as `ssh`) opens the way there when it is first needed, and each process keeps it open.
//
// A request goes one step: a Nest does not pass on what was passed to it. What a caller may do is
// said beside this Nest's own token (`Machine.CALLER_HEADER`), and the Nest there holds it to the
// lesser of the two.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import { Environment, HEADER } from "./Environment.ts";
import * as Machine_ from "./Machine.ts";
import type { Caller, Machine, MachineInput, MachineStatus } from "./Machine.ts";
import * as Providers from "./Providers.ts";
import * as Remote from "./Remote.ts";
import * as Settings from "./Settings.ts";
import * as Tracing from "./Tracing.ts";
import type * as Store from "./Store.ts";

// --- errors ------------------------------------------------------------------------------------

export const MachineReason = Schema.Literals([
  /** There is no machine, or no kind of one, by that name. */
  "not_found",
  "unknown_kind",
  /** Another has the name, or is that machine already; or it is not a name. */
  "taken",
  "bad_name",
  /** What it was given is not what its kind takes. */
  "invalid",
  /** It is this very Nest. */
  "self",
  /** The host has nowhere to keep its token, or the token could not be read. */
  "no_secrets",
  "no_credential",
  /** Its kind could not bring its server up. */
  "setup_failed",
  /** Its kind has nothing to update. */
  "not_updatable",
  /** It does not answer. */
  "unreachable",
  /** It does not take this Nest's token. */
  "unauthorized",
  /** Another Nest answers there. */
  "wrong_environment",
  /** What answers there is no Nest, or one of another version. */
  "incompatible",
]);

/** A machine that cannot be reached, or be kept as asked. */
export class MachineError extends Schema.TaggedError<MachineError>()("MachineError", {
  reason: MachineReason,
  machine: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const fail = (
  reason: MachineError["reason"],
  machine: string,
  detail: string,
  cause?: unknown,
): MachineError =>
  new MachineError({ reason, machine, detail, ...(cause === undefined ? {} : { cause }) });

/**
 * What a kind throws to say why it could not reach a machine: `message` is told to the person, so
 * it holds no secret.
 */
export class MachineProblem extends Error {
  override readonly name = "MachineProblem";
  readonly reason: "setup_failed" | "unreachable" | "unauthorized" | "invalid";
  constructor(
    reason: "setup_failed" | "unreachable" | "unauthorized" | "invalid",
    message: string,
    options: { readonly cause?: unknown } = {},
  ) {
    super(message, options);
    this.reason = reason;
  }
}

// --- kinds -------------------------------------------------------------------------------------

/** The way to a machine's Nest, once it is open. */
export interface MachineLink {
  /** Where its routes are now, from this machine. */
  readonly url: string;
  /** The token its Nest takes, where the kind knows it. */
  readonly token?: string | undefined;
  /** Settles when the way is gone, and it has to be opened anew. */
  readonly closed?: Promise<unknown> | undefined;
  readonly close?: (() => Promise<void> | void) | undefined;
}

/** What a kind is asked with. */
export interface MachineRequest {
  readonly name: string;
  readonly settings: Readonly<Record<string, string>>;
  /** Says what it is at, for the person who waits. */
  readonly progress: (message: string) => void;
  /** Aborted when nobody waits for it any more. */
  readonly signal: AbortSignal;
}

/** One of the things a kind asks for. */
export interface MachineField {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
}

/** A way to reach machines. What it throws is a `MachineProblem`; any other error is `setup_failed`. */
export interface MachineKind {
  readonly label: string;
  readonly fields: ReadonlyArray<MachineField>;
  /** What is wrong with the settings, or nothing. */
  readonly check?: (settings: Readonly<Record<string, string>>) => string | undefined;
  /** Opens the way there, bringing its server up first where that is the kind's to do. */
  readonly open: (request: MachineRequest) => Promise<MachineLink>;
  /**
   * Brings the server there to the version this one ships. `force` does it though runs are at work
   * there, which are then taken up again as their agents say (`onInterrupted`).
   */
  readonly update?: (request: MachineRequest & { readonly force: boolean }) => Promise<void>;
}

/** A Nest that is at an address: on a private network, behind TLS, or a tunnel of your own. */
const url: MachineKind = {
  label: "Address",
  fields: [
    {
      name: "url",
      label: "URL",
      description: "Where its routes are, from this machine.",
      placeholder: "https://box.example/nest",
      required: true,
    },
  ],
  check: ({ url: given = "" }) => {
    try {
      const { protocol, username, password } = new URL(given);
      return protocol !== "http:" && protocol !== "https:"
        ? "The URL must begin with http:// or https://."
        : username !== "" || password !== ""
          ? "The URL must not hold a credential: give the token apart."
          : undefined;
    } catch {
      return `"${given}" is not a URL.`;
    }
  },
  open: async ({ settings }) => ({ url: settings["url"] ?? "" }),
};

/**
 * What the kind `ssh` asks for: here, as `nest` has it built in and loads its code when it is first
 * used. `nest/remote/ssh` makes it.
 */
export const SSH_FORM: Pick<MachineKind, "label" | "fields" | "check"> = {
  label: "SSH",
  fields: [
    {
      name: "host",
      label: "Host",
      description: "What you give to ssh: a name of your SSH config, or a user and an address.",
      placeholder: "me@box.example",
      required: true,
    },
    {
      name: "directory",
      label: "Folder",
      description: "Where its server works, there. The home folder when left out.",
      placeholder: "~/code/app",
    },
  ],
  check: ({ host = "" }) =>
    // One that began with `-` would be an option of ssh's.
    /^(?:ssh:\/\/)?[A-Za-z0-9_][A-Za-z0-9._@:[\]%-]*$/.test(host)
      ? undefined
      : `"${host}" is not an SSH host: give what you give to ssh, such as box or me@box.example.`,
};

// --- the service -------------------------------------------------------------------------------

/** A machine as the store has it. */
const Saved = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  settings: Schema.Record(Schema.String, Schema.String),
  /** What the host's secrets know its token by, or `env:NAME`. */
  token: Schema.optionalKey(Schema.String),
  addedAt: Schema.String,
});
type Saved = typeof Saved.Type;

const PREFIX = "machines/";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** What an environment's id begins with: a name is told from one. */
const ID = "env_";

export type Failure = MachineError | Store.StoreError;

/** What of a machine's server a request is for, and the rest of its path, with its query. */
export interface Target {
  /** `nest`: from where Nest's routes are; `app`: from the server's origin. */
  readonly of: "nest" | "app";
  readonly path: string;
}

export interface AddOptions {
  /** Told what it is at: bringing a machine up may take minutes. */
  readonly onProgress?: ((message: string) => void) | undefined;
}

export interface Service {
  /** The ways there are to reach one. */
  readonly kinds: ReadonlyArray<Machine_.KindInfo>;
  /** Those kept, by name. */
  readonly list: Effect.Effect<ReadonlyArray<Machine>, Store.StoreError>;
  /** One by its name or id. */
  readonly read: (machine: string) => Effect.Effect<Option.Option<Machine>, Store.StoreError>;
  /** Reaches it, and keeps it once its Nest has answered. */
  readonly add: (
    name: string,
    input: MachineInput,
    options?: AddOptions,
  ) => Effect.Effect<Machine, Failure>;
  /** Forgets it. What runs there goes on. */
  readonly remove: (machine: string) => Effect.Effect<void, Failure>;
  /** Asks it now whether it is there. */
  readonly status: (machine: string) => Effect.Effect<MachineStatus, Failure>;
  /** Brings its server to the version this one ships, where its kind can. */
  readonly update: (
    machine: string,
    options?: AddOptions & { readonly force?: boolean | undefined },
  ) => Effect.Effect<void, Failure>;
  /** Its Nest, with the calls of a `Nest`: a dropped way there is opened anew under it. */
  readonly connect: (machine: string) => Effect.Effect<Remote.Remote, Failure | Remote.RemoteError>;
}

/** What the routes need besides. */
export interface Internal extends Service {
  /**
   * Passes a request on. `caller` is whose it is; without one it goes with no token, to ask which
   * Nest answers. `gone` succeeds when the machine is forgotten, or the way to it closed.
   */
  readonly send: (
    machine: string,
    target: Target,
    request: HttpClientRequest.HttpClientRequest,
    caller: Caller | undefined,
  ) => Effect.Effect<
    {
      readonly response: HttpClientResponse.HttpClientResponse;
      readonly gone: Effect.Effect<void>;
    },
    Failure
  >;
}

export interface Options {
  readonly store: Store.Store["Service"];
  readonly secrets: Providers.PlainSecrets | Providers.Secrets | undefined;
  readonly kinds: Readonly<Record<string, MachineKind>> | undefined;
  /** This Nest's own environment. */
  readonly identity: Effect.Effect<string, Store.StoreError>;
}

/** The way to a machine as it is held open. */
interface Live {
  readonly base: URL;
  readonly token: string | undefined;
  /** Which Nest answered. */
  readonly id: string;
}

interface Held {
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<Live, Failure>;
  readonly gone: Deferred.Deferred<void>;
}

/** How long a machine may take to begin its answer before it is asked whether it is there. */
const QUIET = Duration.seconds(20);
/** How long it then has to say so. */
const ANSWER = Duration.seconds(20);
/** How often an answer that goes on looks whether its machine was forgotten. */
const FORGOTTEN_CHECK = Duration.seconds(2);
/** After a failure, how long the next tries wait: it doubles from the first to the last. */
const FIRST_PAUSE = 500;
const LAST_PAUSE = 30_000;

/** The statuses `MachineError` is answered with; a client asks again after a `5xx`. */
export const STATUS: Readonly<Record<MachineError["reason"], number>> = {
  not_found: 404,
  unknown_kind: 400,
  taken: 409,
  bad_name: 400,
  invalid: 400,
  self: 400,
  no_secrets: 501,
  not_updatable: 501,
  no_credential: 424,
  setup_failed: 502,
  unreachable: 502,
  // Not 401 or 421: those would be said of this Nest.
  unauthorized: 424,
  wrong_environment: 424,
  incompatible: 424,
};

/** Headers that are of one connection, or of this Nest's own caller: they are not passed on. */
const OWN_HEADERS = new Set([
  "authorization",
  "connection",
  "cookie",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "origin",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  HEADER,
  Machine_.CALLER_HEADER,
]);
const isOwn = (name: string) =>
  OWN_HEADERS.has(name) ||
  name.startsWith("access-control-") ||
  name.startsWith("x-forwarded-") ||
  name.startsWith("sec-");

/** The headers of a request or an answer that go on with it. */
export const passedOn = (headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !isOwn(name.toLowerCase())));

/** Where a request goes: never out of what it names, whatever its path says. */
const resolve = (base: URL, target: Target): URL | undefined => {
  const from = target.of === "nest" ? base : new URL("/", base);
  const found = new URL(`./${target.path.replace(/^\/+/, "")}`, from);
  found.hash = "";
  return found.origin === from.origin && found.pathname.startsWith(from.pathname)
    ? found
    : undefined;
};

const PASSED = /^\/machines\/([^/]+)\/(nest|app)\/(.*)$/s;
/** The machine and target of a path (with its query) that `Machine.pathsOf` made. */
export const targetOf = (
  path: string,
): { readonly machine: string; readonly target: Target } | undefined => {
  const at = path.indexOf("/machines/");
  const found = at === -1 ? null : PASSED.exec(path.slice(at));
  if (found === null) {
    return undefined;
  }
  const [, machine = "", of, rest = ""] = found;
  try {
    return {
      machine: decodeURIComponent(machine),
      target: { of: of === "app" ? "app" : "nest", path: rest },
    };
  } catch {
    return undefined;
  }
};

/** A host that is never looked up: the client of a machine asks this process, not a network. */
const INSIDE = "http://nest.internal/";

/** What to give a client in this process (`inside`) to reach a machine. */
export const addressOf = (id: string) => {
  const paths = Machine_.pathsOf(id);
  return {
    url: new URL(paths.nest, INSIDE).href,
    app: new URL(paths.app, INSIDE).href,
    environment: id,
  };
};

const REACHED = {
  unreachable: "unreachable",
  unauthorized: "unauthorized",
  wrong_environment: "wrong_environment",
  incompatible: "incompatible",
  history_lost: "incompatible",
  machine_unreachable: "unreachable",
  refused: "incompatible",
} as const satisfies Record<Remote.RemoteError["reason"], MachineError["reason"]>;

/** By what it holds: a kind may be of another bundle, whose class is not this one. */
const problemOf = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.Literal("MachineProblem"),
    reason: Schema.Literals(["setup_failed", "unreachable", "unauthorized", "invalid"]),
    message: Schema.String,
  }),
);

const replaced = (name: string) =>
  fail("wrong_environment", name, `Another Nest answers where ${name} was.`);

/** Has a kind do something: what it throws, as a `MachineError`. */
const asked = <A>(name: string, ask: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: ask,
    catch: (cause) =>
      Option.match(problemOf(cause), {
        onSome: ({ reason, message }) => fail(reason, name, message, cause),
        onNone: () =>
          fail(
            "setup_failed",
            name,
            `${name} could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          ),
      }),
  });

/** Where a machine's token is kept in the host's secret store. */
const tokenOf = (name: string) => `nest/machines/${name}`;

export const make = Effect.fnUntraced(function* (options: Options) {
  const { store, identity } = options;
  const kinds: Readonly<Record<string, MachineKind>> = { url, ...options.kinds };
  const secrets = options.secrets === undefined ? undefined : Providers.secretsOf(options.secrets);
  const scope = yield* Effect.scope;
  const links = new Map<string, Held>();
  const failures = new Map<
    string,
    { readonly error: Failure; readonly until: number; readonly pause: number }
  >();

  // Node's own client, which sets no limit on how long an answer may take. Loaded when a machine
  // is first reached.
  const http = yield* Effect.cached(
    Effect.promise(() => import("@effect/platform-node/NodeHttpClient")).pipe(
      Effect.flatMap(({ layerNodeHttp }) => Layer.buildWithScope(layerNodeHttp, scope)),
      Effect.flatMap((context) => Effect.provideContext(HttpClient.HttpClient, context)),
    ),
  );

  const kindOf = (name: string, kind: string) => {
    const found = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
    return found === undefined
      ? Effect.fail(
          fail(
            "unknown_kind",
            name,
            `There is no kind of machine "${kind}": there is ${Object.keys(kinds).join(", ")}.`,
          ),
        )
      : Effect.succeed(found);
  };

  const all = Effect.map(Settings.all(store, PREFIX, Saved), (found) =>
    [...found.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
  );
  const find = (machine: string) =>
    Effect.map(all, (found) =>
      Option.fromUndefinedOr(found.find(({ id, name }) => id === machine || name === machine)),
    );
  const need = (machine: string) =>
    Effect.flatMap(find(machine), (found) =>
      Option.isNone(found)
        ? Effect.fail(fail("not_found", machine, `There is no machine ${machine}.`))
        : Effect.succeed(found.value),
    );
  const shown = ({ token: _, ...saved }: Saved): Machine => saved;

  /** Opens the way in the current scope, and finds out who answers and that it lets this in. */
  const open = Effect.fnUntraced(function* (
    saved: Pick<Saved, "name" | "kind" | "settings" | "token"> & { readonly id?: string },
    progress: (message: string) => void,
  ) {
    const kind = yield* kindOf(saved.name, saved.kind);
    const request = { name: saved.name, settings: saved.settings, progress };
    const link = yield* Effect.uninterruptibleMask((restore) =>
      restore(asked(saved.name, (signal) => kind.open({ ...request, signal }))).pipe(
        Effect.tap(({ close }) =>
          close === undefined
            ? Effect.void
            : Effect.addFinalizer(() => Effect.ignore(Effect.tryPromise(async () => close()))),
        ),
      ),
    );
    const kept =
      link.token ??
      (saved.token === undefined ? undefined : yield* Providers.readSecret(secrets, saved.token));
    if (saved.token !== undefined && kept === undefined) {
      return yield* fail(
        "no_credential",
        saved.name,
        saved.token.startsWith("env:")
          ? `The token of ${saved.name} is to be ${saved.token.slice("env:".length)}, which is not set where Nest runs.`
          : `The token of ${saved.name} could not be read: add the machine again.`,
      );
    }
    const found = yield* Remote.connect({
      url: link.url,
      ...(kept === undefined ? {} : { token: Redacted.make(kept) }),
      ...(saved.id === undefined ? {} : { environment: saved.id }),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, yield* http),
      Effect.mapError((error) =>
        fail(REACHED[error.reason], saved.name, `${saved.name}: ${error.message}`, error),
      ),
    );
    const base = new URL(link.url);
    base.search = "";
    base.hash = "";
    base.pathname = base.pathname.replace(/\/*$/, "/");
    return { live: { base, token: kept, id: found.environment.id } satisfies Live, link };
  });

  /** Lets go of the way to a machine: the next request opens it anew. */
  const drop = (id: string, held?: Held) =>
    Effect.suspend(() => {
      const now = links.get(id);
      if (now === undefined || (held !== undefined && held.scope !== now.scope)) {
        return Effect.void;
      }
      links.delete(id);
      Deferred.doneUnsafe(now.gone, Exit.void);
      return Scope.close(now.scope, Exit.void);
    });

  const newHeld = Effect.gen(function* () {
    return {
      scope: yield* Scope.fork(scope),
      ready: yield* Deferred.make<Live, Failure>(),
      gone: yield* Deferred.make<void>(),
    } satisfies Held;
  });

  /** Lets go of it when its kind says it is closed. */
  const watch = (id: string, held: Held, link: MachineLink) =>
    link.closed === undefined
      ? Effect.void
      : Effect.promise(async () => {
          await link.closed?.catch(() => {});
        }).pipe(
          Effect.andThen(Effect.forkIn(drop(id, held), scope)),
          Effect.forkIn(held.scope),
          Effect.asVoid,
        );

  /** The way to a machine, opened if it is not: once, for all who ask meanwhile. */
  const live = (
    saved: Saved,
    again = false,
  ): Effect.Effect<Held & { readonly at: Live }, Failure> =>
    Effect.gen(function* () {
      const failed = failures.get(saved.id);
      const now = yield* Clock.currentTimeMillis;
      if (!links.has(saved.id) && !again && failed !== undefined && now < failed.until) {
        return yield* Effect.fail(failed.error);
      }
      const fresh = yield* newHeld;
      const held = links.get(saved.id) ?? fresh;
      if (held === fresh) {
        links.set(saved.id, held);
        yield* open(saved, () => {}).pipe(
          Effect.provideService(Scope.Scope, held.scope),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) {
              failures.delete(saved.id);
              Deferred.doneUnsafe(held.ready, Exit.succeed(exit.value.live));
              return watch(saved.id, held, exit.value.link);
            }
            return Effect.gen(function* () {
              const error = Option.getOrElse(Exit.findErrorOption(exit), () =>
                fail("unreachable", saved.name, `${saved.name} was let go of as it was reached.`),
              );
              const pause = Math.min(LAST_PAUSE, (failed?.pause ?? FIRST_PAUSE / 2) * 2);
              failures.set(saved.id, {
                error,
                pause,
                until: (yield* Clock.currentTimeMillis) + pause,
              });
              Deferred.doneUnsafe(held.ready, Exit.fail(error));
              // Not from within: this fiber is one of the scope's.
              yield* Effect.forkIn(drop(saved.id, held), scope);
            });
          }),
          Effect.ignore,
          Effect.forkIn(held.scope),
        );
      } else {
        yield* Scope.close(fresh.scope, Exit.void);
      }
      return { ...held, at: yield* Deferred.await(held.ready) };
    });

  /** Fails unless the machine's own Nest answers in time, asked without a token. */
  const answers = (name: string, at: Live) =>
    Effect.flatMap(http, (client) =>
      client.execute(HttpClientRequest.get(new URL("environment", at.base))),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Environment)),
      Effect.scoped,
      Effect.timeout(ANSWER),
      Effect.mapError((cause) => fail("unreachable", name, `${name} does not answer.`, cause)),
      Effect.filterOrFail(
        ({ id }) => id === at.id,
        () => replaced(name),
      ),
    );

  const sendOver = Effect.fnUntraced(function* (
    saved: Saved,
    held: Held & { readonly at: Live },
    target: Target,
    request: HttpClientRequest.HttpClientRequest,
    caller: Caller | undefined,
  ) {
    const { at } = held;
    const to = resolve(at.base, target);
    if (to === undefined) {
      return yield* fail("invalid", saved.name, "The path leads out of the machine's routes.");
    }
    const lost = (cause: unknown) =>
      fail(
        "unreachable",
        saved.name,
        `${saved.name} did not answer, or its connection broke.`,
        cause,
      );
    const mine: Record<string, string> =
      caller === undefined
        ? {}
        : {
            [HEADER]: saved.id,
            ...(at.token === undefined ? {} : { authorization: `Bearer ${at.token}` }),
            [Machine_.CALLER_HEADER]: encodeURIComponent(
              JSON.stringify({
                via: yield* identity,
                access: caller.access,
                ...(caller.id === undefined ? {} : { id: caller.id }),
                ...(caller.label === undefined ? {} : { label: caller.label }),
              } satisfies Machine_.Forwarded),
            ),
          };
    const client = yield* http;
    const response = yield* client
      .execute(
        HttpClientRequest.makeWith(
          request.method,
          to.href,
          UrlParams.empty,
          Option.none(),
          Headers.fromInput({ ...passedOn(request.headers), ...mine }),
          request.body,
        ),
      )
      .pipe(
        // With no spans of its own here, the trace the request came with goes on as it is.
        Effect.provideService(HttpClient.TracerPropagationEnabled, yield* Tracing.isOn),
        // It may be long at it. Whether it is there at all is asked beside.
        Effect.raceFirst(
          Effect.sleep(QUIET).pipe(Effect.andThen(answers(saved.name, at)), Effect.forever),
        ),
        Effect.mapError(lost),
      );
    if (
      caller !== undefined &&
      (response.status === 421 || (response.status === 401 && target.of === "nest"))
    ) {
      yield* Effect.forkIn(drop(saved.id, held), scope);
      return yield* response.status === 421
        ? replaced(saved.name)
        : fail(
            "unauthorized",
            saved.name,
            `${saved.name} does not take this Nest's token any more.`,
          );
    }
    // Another process on the store may have been the one to forget it.
    const forgotten = Effect.gen(function* () {
      let known = true;
      while (known) {
        yield* Effect.sleep(FORGOTTEN_CHECK);
        known = yield* find(saved.id).pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => true),
        );
      }
    });
    return { response, gone: Effect.raceFirst(Deferred.await(held.gone), forgotten) };
  });

  const send: Internal["send"] = Effect.fnUntraced(function* (machine, target, request, caller) {
    const saved = yield* need(machine);
    const held = yield* live(saved);
    return yield* sendOver(saved, held, target, request, caller).pipe(
      Effect.catchIf(
        (error) => error._tag === "MachineError" && error.reason === "unreachable",
        (error) =>
          Effect.gen(function* () {
            // Unless it is there after all, the way to it is found anew: what only reads is asked
            // again then, and the rest is for its caller, who knows whether it may be done twice.
            const isThere = yield* Effect.isSuccess(answers(saved.name, held.at));
            if (isThere) {
              return yield* error;
            }
            yield* drop(saved.id, held);
            if (request.method !== "GET" && request.method !== "HEAD") {
              return yield* error;
            }
            return yield* sendOver(saved, yield* live(saved), target, request, caller);
          }),
      ),
    );
  });

  /** The client of a machine in this process: `addressOf` has its URLs. */
  const inside = HttpClient.make((request, asking) => {
    const found = targetOf(`${asking.pathname}${asking.search}`);
    const sent =
      found === undefined
        ? Effect.fail(fail("not_found", asking.pathname, "That is no machine's address."))
        : send(found.machine, found.target, request, { access: "full" });
    return sent.pipe(
      Effect.map(({ response }) => response),
      Effect.catch((error) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              { error: error.message, tag: error._tag, reason: error.reason },
              { status: error._tag === "MachineError" ? STATUS[error.reason] : 500 },
            ),
          ),
        ),
      ),
    );
  });

  const add: Service["add"] = Effect.fnUntraced(function* (name, input, { onProgress } = {}) {
    if (!NAME.test(name) || name.startsWith(ID)) {
      return yield* fail(
        "bad_name",
        name,
        `"${name}" is not a machine's name: letters, digits, ".", "_" and "-", at most 64.`,
      );
    }
    const taken = fail("taken", name, `There is a machine ${name} already.`);
    if (Option.isSome(yield* find(name))) {
      return yield* taken;
    }
    const kindId = input.kind ?? "url";
    const kind = yield* kindOf(name, kindId);
    const settings = Object.fromEntries(
      Object.entries(input.settings)
        .map(([key, value]) => [key, value.trim()] as const)
        .filter(([, value]) => value !== ""),
    );
    const known = new Set(kind.fields.map((field) => field.name));
    const unknown = Object.keys(settings).find((key) => !known.has(key));
    const missing = kind.fields.find(
      (field) => field.required && settings[field.name] === undefined,
    );
    const wrong =
      unknown !== undefined
        ? `${kind.label} takes no ${unknown}.`
        : missing !== undefined
          ? `${kind.label} needs its ${missing.name}.`
          : kind.check?.(settings);
    if (wrong !== undefined) {
      return yield* fail("invalid", name, wrong);
    }
    const { token: given } = input;
    const reference =
      given === undefined
        ? undefined
        : "secret" in given
          ? given.secret
          : // Each its own: one that is refused leaves another's of the name alone.
            `${tokenOf(name)}/${crypto.randomUUID()}`;
    const forget =
      given !== undefined && "secretValue" in given && reference !== undefined
        ? Effect.ignore(secrets?.remove?.(reference) ?? Effect.void)
        : Effect.void;
    if (given !== undefined && "secretValue" in given && reference !== undefined) {
      if (secrets?.set === undefined) {
        return yield* fail(
          "no_secrets",
          name,
          "This app has nowhere to keep a token: give Nest `secrets` with a `set`, or name a variable of its environment (env:NAME).",
        );
      }
      yield* secrets
        .set(reference, given.secretValue)
        .pipe(
          Effect.mapError((cause) =>
            fail("no_secrets", name, "The machine's token could not be kept.", cause),
          ),
        );
    }
    const wanted = {
      name,
      kind: kindId,
      settings,
      ...(reference === undefined ? {} : { token: reference }),
    };
    const held = yield* newHeld;
    return yield* Effect.gen(function* () {
      const { live: at, link } = yield* open(wanted, onProgress ?? (() => {})).pipe(
        Effect.provideService(Scope.Scope, held.scope),
      );
      if (at.id === (yield* identity)) {
        return yield* fail("self", name, "That is this very Nest.");
      }
      const saved: Saved = {
        ...wanted,
        id: at.id,
        addedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      };
      yield* store.transaction((tx) =>
        Effect.gen(function* () {
          const meanwhile = [...(yield* Settings.all(tx, PREFIX, Saved)).values()];
          const same = meanwhile.find(({ id }) => id === saved.id);
          if (same !== undefined) {
            return yield* fail("taken", name, `That machine is ${same.name} already.`);
          }
          if (meanwhile.some((other) => other.name === name)) {
            return yield* taken;
          }
          yield* tx.settings.set(PREFIX + saved.id, saved);
        }),
      );
      Deferred.doneUnsafe(held.ready, Exit.succeed(at));
      failures.delete(saved.id);
      links.set(saved.id, held);
      yield* watch(saved.id, held, link);
      return shown(saved);
    }).pipe(Effect.onError(() => Effect.andThen(Scope.close(held.scope, Exit.void), forget)));
  });

  const remove: Service["remove"] = Effect.fnUntraced(function* (machine) {
    const saved = yield* need(machine);
    yield* store.transaction((tx) => tx.settings.clear(PREFIX + saved.id));
    const kept = tokenOf(saved.name);
    // The name alone is one that an earlier version kept.
    if (saved.token === kept || saved.token?.startsWith(`${kept}/`) === true) {
      yield* Effect.ignore(secrets?.remove?.(saved.token) ?? Effect.void);
    }
    failures.delete(saved.id);
    yield* drop(saved.id);
  });

  const status: Service["status"] = Effect.fnUntraced(function* (machine) {
    const saved = yield* need(machine);
    return yield* live(saved, true).pipe(
      Effect.flatMap((held) =>
        Effect.tapError(answers(saved.name, held.at), () => drop(saved.id, held)),
      ),
      Effect.as<MachineStatus>({ state: "ready" }),
      Effect.catchTag("MachineError", (error) =>
        Effect.succeed<MachineStatus>({ state: error.reason, detail: error.detail }),
      ),
    );
  });

  const update: Service["update"] = Effect.fnUntraced(function* (machine, given = {}) {
    const saved = yield* need(machine);
    const kind = yield* kindOf(saved.name, saved.kind);
    const bring = kind.update;
    if (bring === undefined) {
      return yield* fail(
        "not_updatable",
        saved.name,
        `${saved.name} is updated where it runs: ${kind.label} only reaches it.`,
      );
    }
    yield* asked(saved.name, (signal) =>
      bring({
        name: saved.name,
        settings: saved.settings,
        progress: given.onProgress ?? (() => {}),
        force: given.force === true,
        signal,
      }),
    ).pipe(
      // What failed may have stopped the server there, and brought it up again elsewhere.
      Effect.tapError(() => {
        const held = links.get(saved.id);
        return held === undefined
          ? Effect.void
          : Effect.flatMap(Effect.exit(Deferred.await(held.ready)), (exit) =>
              Exit.isSuccess(exit)
                ? Effect.catch(answers(saved.name, exit.value), () => drop(saved.id, held))
                : Effect.void,
            );
      }),
    );
    failures.delete(saved.id);
    yield* drop(saved.id);
  });

  const service: Internal = {
    kinds: Object.entries(kinds).map(([id, kind]) => ({
      id,
      label: kind.label,
      fields: kind.fields,
      updatable: kind.update !== undefined,
    })),
    list: Effect.map(all, (found) => found.map(shown)),
    read: (machine) => Effect.map(find(machine), Option.map(shown)),
    add,
    remove,
    status,
    update,
    connect: (machine) =>
      Effect.flatMap(need(machine), (saved) =>
        Remote.connect(addressOf(saved.id)).pipe(
          Effect.provideService(HttpClient.HttpClient, inside),
        ),
      ),
    send,
  };
  return service;
});

/** Whether an error is of a machine's. */
export const isMachineError = Schema.is(MachineError);

/** Says whose request it is, from the header a Nest before this one gave it. */
export const forwardedOf = (header: string | undefined): Machine_.Forwarded | undefined => {
  if (header === undefined) {
    return undefined;
  }
  try {
    return Schema.decodeUnknownSync(Schema.fromJsonString(Machine_.Forwarded))(
      decodeURIComponent(header),
    );
  } catch {
    // One that cannot be read lets its caller do the least.
    return { via: "unknown", access: "read" };
  }
};
