// Signing Codex in and out through its app-server's `account/login/*` and `account/logout`, as
// t3code does (`CodexCliAuth.ts`). Each flow has an app-server of its own, which takes the
// account and keeps it in Codex's own files; Nest hands it an API key once, and never reads a
// credential. No failure here has Codex's words: they may repeat what they were given.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { failed, notInstalled } from "@nest/core/Auth";
import type { Capability, Flow, Method } from "@nest/core/Auth";

import * as Codex from "./Codex.ts";
import type * as JsonRpc from "./JsonRpc.ts";

const API_KEY = "apiKey";

const METHODS = [
  {
    id: "chatgpt",
    name: "ChatGPT account",
    description: "A ChatGPT plan.",
    type: "agent",
  },
  {
    id: API_KEY,
    name: "API key",
    description: "API usage billed to an OpenAI account.",
    type: "credentials",
  },
] as const satisfies ReadonlyArray<Method>;

/** What Nest reads of the answer to `account/login/start`, for a ChatGPT sign-in. */
const Started = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("chatgpt"),
    loginId: Schema.String,
    authUrl: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("chatgptDeviceCode"),
    loginId: Schema.String,
    verificationUrl: Schema.String,
    userCode: Schema.String,
  }),
]);

/** What Nest reads of `account/login/completed`. */
const Completed = Schema.Struct({
  loginId: Schema.optional(Schema.NullOr(Schema.String)),
  success: Schema.Boolean,
  error: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeStarted = Schema.decodeUnknownOption(Started);
const decodeCompleted = Schema.decodeUnknownOption(Completed);

/** Codex's words when OpenAI refuses a device code to this account, or to this server. */
const NO_DEVICE_CODE =
  /device code login is not enabled|device code request failed with status 40[34]/i;

const loginFailed = (said: string | null | undefined) =>
  failed(
    Predicate.isNotNullish(said) && NO_DEVICE_CODE.test(said)
      ? "ChatGPT refused to sign in with a device code. Turn on device code sign-in for Codex in ChatGPT's security settings, or use an API key."
      : "Codex could not finish the ChatGPT sign-in. Start again.",
  );

/** Fails once Codex is gone. */
const stopped = (peer: JsonRpc.Peer) =>
  peer.closed.pipe(
    Effect.mapError(() => failed("Codex stopped before the sign-in was done. Start again.")),
  );

/** How the machine's `codex` is signed in and out; without one, why it cannot be. */
export const make = (
  program: Codex.Program | undefined,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  /** Why it cannot start as it is set up, looked at before each start. */
  refused: () => ReturnType<typeof failed> | undefined = () => undefined,
): Capability => {
  if (program === undefined) {
    return notInstalled("Codex");
  }

  const connect = (onNotification?: JsonRpc.Options["onNotification"]) =>
    Effect.suspend(() => {
      const issue = refused();
      return issue === undefined
        ? Codex.appServer(program, onNotification).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(() => failed("Codex could not start.")),
          )
        : Effect.fail(issue);
    });

  const confirm = Effect.fnUntraced(function* (peer: JsonRpc.Peer, flow: Flow) {
    yield* flow.verifying;
    const account = yield* Codex.account(peer);
    if (Predicate.isNullish(account?.account)) {
      return yield* failed("Codex does not say that it is signed in. Start again.");
    }
  });

  const withChatGpt = Effect.fnUntraced(function* (flow: Flow) {
    const completions = yield* Queue.unbounded<typeof Completed.Type>();
    const peer = yield* connect((method, params) => {
      const completed = method === "account/login/completed" ? decodeCompleted(params) : undefined;
      return completed === undefined || Option.isNone(completed)
        ? Effect.void
        : Queue.offer(completions, completed.value);
    });
    yield* flow.changing;
    // The page of `chatgpt` answers to a port of this machine, which another one cannot reach.
    const answer = yield* peer
      .request("account/login/start", {
        type: flow.browser === "local" ? "chatgpt" : "chatgptDeviceCode",
      })
      .pipe(
        Effect.mapError((error) =>
          loginFailed(Predicate.isTagged(error, "RpcError") ? error.text : undefined),
        ),
      );
    const started = Option.getOrUndefined(decodeStarted(answer));
    if (started === undefined) {
      return yield* failed("Codex answered with a sign-in Nest cannot read.");
    }
    let pending = true;
    yield* Effect.addFinalizer(() =>
      pending
        ? peer
            .request("account/login/cancel", { loginId: started.loginId })
            .pipe(Effect.timeout("2 seconds"), Effect.ignore)
        : Effect.void,
    );
    yield* flow.show(
      started.type === "chatgpt"
        ? { type: "browser", url: started.authUrl, requiresConsent: false, acceptsCode: false }
        : { type: "deviceCode", url: started.verificationUrl, userCode: started.userCode },
    );
    const ended = Effect.gen(function* () {
      while (true) {
        const completed = yield* Queue.take(completions);
        if (Predicate.isNullish(completed.loginId) || completed.loginId === started.loginId) {
          return completed;
        }
      }
    });
    const completed = yield* Effect.raceFirst(ended, stopped(peer));
    pending = false;
    if (!completed.success) {
      return yield* loginFailed(completed.error);
    }
    yield* confirm(peer, flow);
  });

  const withApiKey = Effect.fnUntraced(function* (flow: Flow) {
    const peer = yield* connect();
    const response = yield* Effect.raceFirst(
      flow.ask({
        type: "credentials",
        fields: [{ name: API_KEY, label: "OpenAI API key", secret: true }],
      }),
      stopped(peer),
    );
    const apiKey = response.type === "credentials" ? response.values[API_KEY] : undefined;
    yield* flow.changing;
    yield* peer
      .request("account/login/start", { type: "apiKey", apiKey })
      .pipe(Effect.mapError(() => failed("Codex did not take the API key.")));
    yield* confirm(peer, flow);
  });

  return {
    describe: Effect.succeed({ methods: METHODS, canSignOut: true }),
    signIn: (method, flow) =>
      method === API_KEY
        ? withApiKey(flow)
        : method === "chatgpt"
          ? withChatGpt(flow)
          : Effect.fail(failed("Codex has no such sign-in method.")),
    signOut: connect().pipe(
      Effect.flatMap((peer) =>
        peer
          .request("account/logout", undefined)
          .pipe(Effect.mapError(() => failed("Codex could not sign out."))),
      ),
      Effect.asVoid,
      Effect.scoped,
    ),
  };
};
