// JSON-RPC 2.0 over a JsonLines process, both ways: Nest sends requests and notifications, and
// answers the requests the agent sends it (ACP's permission prompts). Modelled on the transport
// of t3code's `packages/effect-acp`, cut to what Nest uses.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { HarnessError } from "@nest/core/Harness";
import * as JsonLines from "@nest/core/JsonLines";

/**
 * A JSON-RPC error object the peer answered with, or that Nest answers with: `text` is the
 * object's own `message` field. It is a cause, never shown to a client by itself.
 */
export class RpcError extends Schema.TaggedError<RpcError>()("RpcError", {
  code: Schema.Number,
  text: Schema.String,
  data: Schema.optional(Schema.Unknown),
}) {
  override get message(): string {
    return `JSON-RPC error ${this.code}: ${this.text}`;
  }
}

const Id = Schema.Union([Schema.Number, Schema.String]);

const Message = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Id)),
  method: Schema.optional(Schema.NullOr(Schema.String)),
  params: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
  /** Read by `failureOf`: whatever it is, the request it answers has to end. */
  error: Schema.optional(Schema.Unknown),
});

const decodeMessage = Schema.decodeUnknownOption(Message);

export const METHOD_NOT_FOUND = -32_601;
const INTERNAL_ERROR = -32_603;

/** What the peer answered as its error, which may lack a field JSON-RPC asks for. */
const failureOf = (error: unknown): RpcError => {
  const { code, message, data } = Predicate.isObject(error)
    ? error
    : { code: undefined, message: undefined, data: undefined };
  return new RpcError({
    code: Predicate.isNumber(code) ? code : INTERNAL_ERROR,
    text: Predicate.isString(message) ? message : JSON.stringify(error),
    data,
  });
};

export interface Peer {
  readonly request: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, RpcError | HarnessError>;
  readonly notify: (method: string, params: unknown) => Effect.Effect<void, HarnessError>;
  readonly closed: Effect.Effect<never, HarnessError>;
  readonly isClosed: Effect.Effect<boolean>;
  readonly stderr: Effect.Effect<string>;
}

export interface Options extends Omit<JsonLines.Options, "onRecord"> {
  /** Answers a request from the peer; each runs in its own fiber. */
  readonly onRequest: (method: string, params: unknown) => Effect.Effect<unknown, RpcError>;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}

export const connect = Effect.fnUntraced(function* (
  options: Options,
): Effect.fn.Return<Peer, HarnessError, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
  const scope = yield* Effect.scope;
  const pending = new Map<string, Deferred.Deferred<unknown, RpcError>>();
  let next = 0;
  // Set once the process is up; requests from the peer cannot arrive before.
  let lines: JsonLines.JsonLines | undefined;

  const answer = (id: number | string, method: string, params: unknown) =>
    options.onRequest(method, params).pipe(
      Effect.map((result) => ({ jsonrpc: "2.0", id, result })),
      Effect.catch((error) =>
        Effect.succeed({
          jsonrpc: "2.0",
          id,
          error: { code: error.code, message: error.text, data: error.data },
        }),
      ),
      Effect.flatMap((response) => lines?.send(response) ?? Effect.void),
      Effect.ignore,
    );

  const onRecord = Effect.fnUntraced(function* (record: unknown) {
    const decoded = decodeMessage(record);
    if (decoded._tag === "None") {
      return;
    }
    const message = decoded.value;
    const id = message.id;
    if (Predicate.isNotNullish(message.method)) {
      if (id === undefined || id === null) {
        yield* options.onNotification(message.method, message.params);
        return;
      }
      yield* Effect.forkIn(answer(id, message.method, message.params), scope);
      return;
    }
    if (id === undefined || id === null) {
      return;
    }
    const waiting = pending.get(String(id));
    if (waiting === undefined) {
      return;
    }
    pending.delete(String(id));
    yield* Predicate.isNotNullish(message.error)
      ? Deferred.fail(waiting, failureOf(message.error))
      : Deferred.succeed(waiting, message.result ?? null);
  });

  const process = yield* JsonLines.spawn({ ...options, onRecord });
  lines = process;

  return {
    request: (method, params) =>
      Effect.gen(function* () {
        const id = ++next;
        const waiting = yield* Deferred.make<unknown, RpcError>();
        pending.set(String(id), waiting);
        return yield* process.send({ jsonrpc: "2.0", id, method, params }).pipe(
          // One that still waits when the process goes, or is stopped, fails with why.
          Effect.andThen(Effect.raceFirst(Deferred.await(waiting), process.closed)),
          Effect.ensuring(Effect.sync(() => pending.delete(String(id)))),
        );
      }).pipe(
        // Each says what was asked: a row of a trace that is only a request says nothing.
        Effect.withSpan(`JsonRpc ${method}`, { attributes: { "rpc.method": method } }),
      ),
    notify: (method, params) => process.send({ jsonrpc: "2.0", method, params }),
    closed: process.closed,
    isClosed: process.isClosed,
    stderr: process.stderr,
  };
});
