// Signing an ACP agent in and out: the methods it advertises in `initialize`, ACP's `authenticate`
// and `logout`, and the sign-in pages it asks its client to open (URL elicitation), as t3code's
// ACP registry does (`provider-acp-registry`'s `auth.ts`). A sign-in has a process of its own, so
// the agent must keep what it got where its next process finds it, as every one that outlives a
// restart does. Methods that need a terminal, or variables set by hand, are not offered.
import { tmpdir } from "node:os";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { failed, notInstalled } from "@nest/core/Auth";
import type { Capability, Flow, Method } from "@nest/core/Auth";

import * as JsonRpc from "./JsonRpc.ts";
import { findable } from "./Paths.ts";

const PROTOCOL_VERSION = 1;

/** What Nest reads of `initialize`'s answer here. */
const Initialized = Schema.Struct({
  authMethods: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  agentCapabilities: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        auth: Schema.optional(
          Schema.NullOr(Schema.Struct({ logout: Schema.optional(Schema.Unknown) })),
        ),
        sessionCapabilities: Schema.optional(
          Schema.NullOr(Schema.Struct({ close: Schema.optional(Schema.Unknown) })),
        ),
      }),
    ),
  ),
});
type Initialized = typeof Initialized.Type;

/** A method the agent carries out itself; each is read on its own, as a kind may be new. */
const AgentMethod = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.NullOr(Schema.Literal("agent"))),
});

/** The sign-in page an agent asks for, with `elicitation/create`. */
const UrlElicitation = Schema.Struct({ mode: Schema.Literal("url"), url: Schema.String });
const NewSession = Schema.Struct({ sessionId: Schema.String });

const decodeInitialized = Schema.decodeUnknownOption(Initialized);
const decodeMethod = Schema.decodeUnknownOption(AgentMethod);
const decodeElicitation = Schema.decodeUnknownOption(UrlElicitation);
const decodeSession = Schema.decodeUnknownOption(NewSession);

const methodsOf = (initialized: Initialized): ReadonlyArray<Method> =>
  (initialized.authMethods ?? []).flatMap((given): ReadonlyArray<Method> => {
    const method = Option.getOrUndefined(decodeMethod(given));
    return method === undefined
      ? []
      : [
          {
            id: method.id,
            name: Predicate.isNullish(method.name) || method.name === "" ? method.id : method.name,
            ...(Predicate.isNullish(method.description) ? {} : { description: method.description }),
            type: "agent",
          },
        ];
  });

const canSignOut = (initialized: Initialized) =>
  Predicate.isNotNullish(initialized.agentCapabilities?.auth?.logout);

/** The agent wants to send the person to a page: it goes on once they agreed, or did not. */
const elicited = (flow: Flow, params: unknown): Effect.Effect<unknown> => {
  const asked = Option.getOrUndefined(decodeElicitation(params));
  if (asked === undefined) {
    return Effect.succeed({ action: "decline" });
  }
  const page = { type: "browser", url: asked.url, acceptsCode: false } as const;
  return Effect.gen(function* () {
    const response = yield* flow.ask({ ...page, requiresConsent: true });
    if (response.type !== "browser" || response.action !== "accept") {
      return { action: "decline" };
    }
    // The page stays there to open, until the agent is done with it.
    yield* flow.show({ ...page, requiresConsent: false });
    return { action: "accept" };
  }).pipe(
    // Not a page a client may open.
    Effect.orElseSucceed(() => ({ action: "decline" })),
  );
};

/** How an ACP agent is signed in and out, as far as it says it can be. */
export const make = (
  agent: {
    readonly label: string;
    readonly command: string;
    readonly args?: ReadonlyArray<string> | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
  },
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): Capability => {
  const { label } = agent;

  /** A process of the agent for this alone. Its traffic has sign-in pages: it is never logged. */
  const connect = Effect.fnUntraced(
    function* (flow: Flow | undefined) {
      const peer = yield* JsonRpc.connect({
        label,
        command: agent.command,
        args: agent.args ?? [],
        env: agent.env ?? {},
        cwd: tmpdir(),
        onNotification: () => Effect.void,
        onRequest: (method, params) =>
          method === "elicitation/create" && flow !== undefined
            ? elicited(flow, params)
            : Effect.fail(
                new JsonRpc.RpcError({
                  code: JsonRpc.METHOD_NOT_FOUND,
                  text: `Nest has no ${method} here`,
                }),
              ),
      });
      const initialized = yield* peer
        .request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { elicitation: { url: {} } },
          clientInfo: { name: "nest", version: "0.0.0" },
        })
        .pipe(
          Effect.map((answer) =>
            Option.getOrElse(decodeInitialized(answer), (): Initialized => ({})),
          ),
        );
      return { peer, initialized };
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const couldNotStart = () => failed(`${label} could not start.`);

  return {
    describe: findable(agent.command)
      ? connect(undefined).pipe(
          Effect.map(({ initialized }) => ({
            methods: methodsOf(initialized),
            canSignOut: canSignOut(initialized),
          })),
          Effect.mapError(couldNotStart),
          Effect.scoped,
        )
      : notInstalled(label).describe,
    signIn: Effect.fnUntraced(function* (method, flow) {
      const { peer, initialized } = yield* connect(flow).pipe(Effect.mapError(couldNotStart));
      if (!methodsOf(initialized).some((each) => each.id === method)) {
        return yield* failed(`${label} no longer has this sign-in method.`);
      }
      yield* flow.changing;
      yield* peer
        .request("authenticate", { methodId: method })
        .pipe(Effect.mapError(() => failed(`${label} could not finish the sign-in. Start again.`)));
      yield* flow.verifying;
      // ACP's own test of a sign-in: a session opens.
      const session = yield* peer
        .request("session/new", { cwd: tmpdir(), mcpServers: [] })
        .pipe(
          Effect.mapError(() => failed(`${label} could not open a session after the sign-in.`)),
        );
      const opened = Option.getOrUndefined(decodeSession(session));
      if (
        opened !== undefined &&
        Predicate.isNotNullish(initialized.agentCapabilities?.sessionCapabilities?.close)
      ) {
        yield* peer.request("session/close", opened).pipe(Effect.ignore);
      }
    }),
    signOut: connect(undefined).pipe(
      Effect.mapError(couldNotStart),
      Effect.flatMap(({ peer }) =>
        peer
          .request("logout", {})
          .pipe(Effect.mapError(() => failed(`${label} could not sign out.`))),
      ),
      Effect.asVoid,
      Effect.scoped,
    ),
  };
};
