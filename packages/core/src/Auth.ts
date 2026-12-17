// Signing a harness in and out: what a client is shown while someone does it (the state, the
// methods, what is asked of them), what it answers, and what a harness gives to take part
// (`Harness.auth`). The credentials are the harness's own: its program gets them, keeps them and
// says whether it has them. Nest passes a code or a key on once, and keeps, logs and reports none.
// `SignIns.ts` runs the flows.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

// --- what a client sees ------------------------------------------------------------------------

/**
 * A way to sign in, as the harness offers it. `agent`: in a browser, or however the harness's
 * program does it; `credentials`: with something typed in, such as an API key.
 */
export const Method = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  type: Schema.Literals(["agent", "credentials"]),
});
export type Method = typeof Method.Type;

const MAX_URL = 16_384;

/**
 * A sign-in page's address: `http` or `https` only, as a client opens what a harness says, and a
 * `javascript:` address would run in the client.
 */
export const SignInUrl = Schema.String.check(
  Schema.isMaxLength(MAX_URL),
  Schema.isPattern(/^https?:\/\/[^\s]+$/i),
);

/** Something to type in: an API key's field is `secret`. */
export const Field = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  secret: Schema.Boolean,
});
export type Field = typeof Field.Type;

const browserFields = {
  type: Schema.Literal("browser"),
  /** The page to open. */
  url: SignInUrl,
  /**
   * Whether the harness waits for leave to send the person there: answer `{ type: "browser",
   * action }`, then open it. The interaction that follows an `accept` has the page without it.
   */
  requiresConsent: Schema.Boolean,
  /** Whether the page ends with a code to bring back: answer `{ type: "code", code }`. */
  acceptsCode: Schema.Boolean,
};
const deviceCodeFields = {
  type: Schema.Literal("deviceCode"),
  /** The page to open, on any device, and the code to type there. Nothing is to be answered. */
  url: SignInUrl,
  userCode: Schema.String,
};
const credentialsFields = {
  type: Schema.Literal("credentials"),
  /** What to type in: answer `{ type: "credentials", values }`, each by its field's name. */
  fields: Schema.Array(Field),
};

/** What a harness asks of the person, without the id Nest gives it. */
export const Ask = Schema.Union([
  Schema.Struct(browserFields),
  Schema.Struct(deviceCodeFields),
  Schema.Struct(credentialsFields),
]);
export type Ask = typeof Ask.Type;

const id = Schema.String;

/** What the person signing in is to do now. `id` is this one's own: an answer names it. */
export const Interaction = Schema.Union([
  Schema.Struct({ ...browserFields, id }),
  Schema.Struct({ ...deviceCodeFields, id }),
  Schema.Struct({ ...credentialsFields, id }),
]);
export type Interaction = typeof Interaction.Type;

/** An answer to an interaction. Nest hands it to the harness's program and keeps nothing of it. */
export const Response = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    action: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("code"),
    code: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    values: Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(MAX_URL))),
  }),
]);
export type Response = typeof Response.Type;

/** What `auth.respond` takes: the answer, with the flow and the interaction it is for. */
export const Answer = Schema.Struct({
  flow: Schema.String,
  interaction: Schema.String,
  response: Response,
});
export type Answer = typeof Answer.Type;

/**
 * Where the browser of the person signing in is. `remote` (the default): anywhere; the sign-in
 * is finished with a code. `local`: on the machine Nest runs on, so that the harness's program
 * can take the page's answer itself, on a port of `localhost`.
 */
export const Browser = Schema.Literals(["remote", "local"]);
export type Browser = typeof Browser.Type;

/** What `auth.signIn` takes. */
export const SignInOptions = Schema.Struct({
  /** A method by its id, of the state's `methods`. Default: the first. */
  method: Schema.optional(Schema.String),
  browser: Schema.optional(Browser),
});
export type SignInOptions = typeof SignInOptions.Type;

/**
 * Where a harness's sign-in is. `idle`: nothing was started, or it was signed out. `starting`: the
 * harness's program starts. `waiting`: for the person (`interaction`). `verifying`: the program
 * checks what it got. `signing_out`. Then `succeeded`, `failed` (`message` says why) or
 * `cancelled`, until the next one starts.
 */
export const Phase = Schema.Literals([
  "idle",
  "starting",
  "waiting",
  "verifying",
  "signing_out",
  "succeeded",
  "failed",
  "cancelled",
]);
export type Phase = typeof Phase.Type;

/**
 * A harness's sign-in, as a client draws it. It is of the flow, not of the account: whether the
 * harness is signed in is the catalog's `auth`. It has the page and the code of a sign-in under
 * way, so show it only to who may sign the harness in.
 */
export const State = Schema.Struct({
  harness: Schema.String,
  phase: Phase,
  /** The ways to sign in; none where Nest cannot sign this harness in. */
  methods: Schema.Array(Method),
  /** Whether Nest can sign it out. */
  canSignOut: Schema.Boolean,
  /** The sign-in this is about, while there is one and after it ended. */
  flow: Schema.optional(Schema.String),
  /** The method it is by. */
  method: Schema.optional(Schema.String),
  /** What the person is to do, while `waiting`. */
  interaction: Schema.optional(Interaction),
  /** When the sign-in under way is given up, as an ISO 8601 time. */
  expiresAt: Schema.optional(Schema.String),
  /** What to tell the person: why it failed, or why an answer was not taken. */
  message: Schema.optional(Schema.String),
});
export type State = typeof State.Type;

// --- errors ------------------------------------------------------------------------------------

/**
 * Why a harness could not be signed in or out.
 *
 * - `unsupported`: Nest cannot do it for this harness.
 * - `not_installed`: the harness's program is not on this machine.
 * - `unknown_method`: it has no such sign-in method.
 * - `in_progress`: another sign-in, or a sign-out, is under way.
 * - `not_waiting`: the answer is for a sign-in or an interaction that is over.
 * - `invalid_response`: the answer is not one the interaction takes. It can be given again.
 * - `failed`: the harness's program could not do it.
 */
export const AuthErrorReason = Schema.Literals([
  "unsupported",
  "not_installed",
  "unknown_method",
  "in_progress",
  "not_waiting",
  "invalid_response",
  "failed",
]);
export type AuthErrorReason = typeof AuthErrorReason.Type;

/**
 * A sign-in or sign-out that went wrong. `detail` is shown to the person, so it is in Nest's
 * words: never a code, a key, an address, nor what the program said, which may hold one. For
 * the same reason there is no `cause`.
 */
export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  reason: AuthErrorReason,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** An `AuthError` of the harness's program, with what to tell the person. */
export const failed = (detail: string): AuthError => new AuthError({ reason: "failed", detail });

// --- what a harness gives ----------------------------------------------------------------------

/** What a harness can do for a sign-in. */
export interface Description {
  /** The first is the one a sign-in that names none is by. */
  readonly methods: ReadonlyArray<Method>;
  readonly canSignOut: boolean;
}

/** A sign-in under way, as the harness that carries it out reports it. */
export interface Flow {
  readonly browser: Browser;
  /**
   * Says that from here on the harness's sign-in may have changed, however the flow ends: before
   * its program starts to sign in. Nest then starts the harness anew, and asks the catalog's
   * question again.
   */
  readonly changing: Effect.Effect<void>;
  /** Shows what to do, where nothing is to be answered. `message` says more. */
  readonly show: (ask: Ask, message?: string) => Effect.Effect<void, AuthError>;
  /**
   * Shows what to do and waits for the answer: of the type the interaction takes, a code without
   * spaces, or a value for every field. Nothing is shown from then until the next one.
   */
  readonly ask: (ask: Ask, message?: string) => Effect.Effect<Response, AuthError>;
  /** Nothing is asked any more: the program checks what it got. */
  readonly verifying: Effect.Effect<void>;
}

/**
 * How a harness is signed in and out (`Harness.auth`). It runs the harness's own program and
 * keeps no state: Nest has one flow at a time, its time limit, and who answers what.
 */
export interface Capability {
  /** The ways to sign in, asked once for each harness; fails where the program cannot say. */
  readonly describe: Effect.Effect<Description, AuthError>;
  /**
   * Signs in by one of the methods, and succeeds once the harness's program says it is signed in.
   * Cancelled, replaced or too late, it is interrupted, and its scope stops the program.
   */
  readonly signIn: (method: string, flow: Flow) => Effect.Effect<void, AuthError, Scope.Scope>;
  readonly signOut: Effect.Effect<void, AuthError>;
}

/** The `auth` of a harness whose program is not on this machine. */
export const notInstalled = (label: string): Capability => {
  const error = Effect.fail(
    new AuthError({
      reason: "not_installed",
      detail: `${label} is not installed on the machine Nest runs on. Install it, then sign in.`,
    }),
  );
  return { describe: error, signIn: () => error, signOut: error };
};
