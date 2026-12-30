// Nest's MCP: the one implementation, for both directions. Nest's tools reach a harness whose agent
// runs out of process as an MCP server, the one tool interface they all share (a harness with
// `inProcessTools` calls the tool set directly instead), and Nest itself is an MCP server for
// other agents (`McpServer.ts`). This is the least of MCP that serves tools: stateless, a JSON answer
// to each POST of Streamable HTTP, or a line per message over stdio. The ToolHost listens on the
// loopback interface, and a random bearer token per session is all that tells one session's
// tools from another's. It goes in a header, as t3code's MCP session tokens do, so it is not in
// URLs that agents log.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as ByteSize from "effect/ByteSize";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { answerCall } from "./answerCall.ts";
import type { McpEndpoint, ToolSet } from "./Harness.ts";
import * as Schemas from "./Schemas.ts";
import { specOf } from "./Tool.ts";
import type { Services, Tool } from "./Tool.ts";

export type { Descriptor, Outcome, ToolSet } from "./Harness.ts";

/**
 * Serves tools as a tool set. `provide` gives a call the services its tool needs; a failure or a
 * defect is told to the agent, which can correct its input or try something else.
 */
export const toolSet = (
  tools: ReadonlyArray<Tool>,
  provide: <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.Effect<A, E>,
): ToolSet => {
  const specs = tools.map(specOf);
  const byName = new Map(specs.map((tool) => [tool.name, tool]));
  return {
    list: specs.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: Schemas.objectSchemaOf(tool.input),
      ...Schemas.outputSchemaOf(tool.output),
    })),
    call: (name, input) => {
      const tool = byName.get(name);
      if (tool === undefined) {
        return Effect.succeed({ text: `There is no tool named ${name}.`, isError: true });
      }
      return answerCall(tool, input, (value) => provide(tool.run(value)));
    },
  };
};

/** A tool set whose tools can be replaced while a session has it, or an MCP server serves it. */
export interface DynamicToolSet extends ToolSet {
  /**
   * Serves `tools` from now on. A call in progress goes on with the tool it began with. An agent
   * lists its tools as its session starts and is not told of a change, so swap in tools of the
   * same names and schemas (with what is behind them new), or open a new session.
   */
  readonly swap: (tools: ToolSet) => Effect.Effect<void>;
}

/**
 * A tool set that starts as `initial` and can be swapped for another in place. `list` is read
 * each time: pass the set itself on, as a copy (`{ ...set }`) keeps the list it was made with.
 */
export const dynamicToolSet = (initial: ToolSet): DynamicToolSet => {
  let current = initial;
  return {
    get list() {
      return current.list;
    },
    call: (name, input) => Effect.suspend(() => current.call(name, input)),
    swap: (tools) =>
      Effect.sync(() => {
        current = tools;
      }),
  };
};

/** A key that is a JSON string literal, as the text it is of; any other as it is. */
const unquotedKey = (key: string): string => {
  if (!key.startsWith('"') || !key.endsWith('"')) {
    return key;
  }
  try {
    const read: unknown = JSON.parse(key);
    return typeof read === "string" ? read : key;
  } catch {
    return key;
  }
};

/** JSON whose objects' keys are each unquoted once; keys that would become one stay as sent. */
// oxlint-disable-next-line quality/no-unknown-returns -- the JSON it was given, of any shape, its keys alone changed.
const unquotedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(unquotedKeys);
  }
  if (!Predicate.isObject(value)) {
    return value;
  }
  const entries = Object.entries(value).map(([key, each]) => ({
    key,
    plain: unquotedKey(key),
    value: unquotedKeys(each),
  }));
  const times = new Map<string, number>();
  for (const { plain } of entries) {
    times.set(plain, (times.get(plain) ?? 0) + 1);
  }
  return Object.fromEntries(
    entries.map(({ key, plain, value: each }) => [times.get(plain) === 1 ? plain : key, each]),
  );
};

/** A tool set for an agent that quotes the keys of its input's objects (`Capabilities.quotesKeys`). */
export const unquoted = (tools: ToolSet): ToolSet => ({
  // Read each time, as a dynamic set's changes.
  get list() {
    return tools.list;
  },
  call: (name, input) => tools.call(name, unquotedKeys(input)),
});

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const Message = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
type Message = typeof Message.Type;

const Body = Schema.fromJsonString(Schema.Union([Message, Schema.Array(Message)]));
const decodeBody = Schema.decodeUnknownEffect(Body);

const rpcError = (id: Message["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

/** Answers one message, or nothing when it is a notification or an answer. */
const answer = (tools: ToolSet, message: Message): Effect.Effect<unknown> => {
  const { id, method, params } = message;
  if (method === undefined || id === undefined || id === null) {
    return Effect.succeed(undefined);
  }
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  switch (method) {
    case "initialize": {
      const asked = params?.["protocolVersion"];
      return Effect.succeed(
        result({
          protocolVersion:
            typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked)
              ? asked
              : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "nest", version: "0.0.0" },
        }),
      );
    }
    case "ping":
      return Effect.succeed(result({}));
    case "tools/list":
      return Effect.succeed(result({ tools: tools.list }));
    case "tools/call": {
      const name = params?.["name"];
      if (typeof name !== "string") {
        return Effect.succeed(rpcError(id, -32_602, "tools/call needs the tool's name"));
      }
      return tools.call(name, params?.["arguments"] ?? {}).pipe(
        Effect.map((outcome) =>
          result({
            content: outcome.content ?? [{ type: "text", text: outcome.text }],
            // An object, as MCP has it: any other value is in the text alone.
            ...(Predicate.isObject(outcome.structured)
              ? { structuredContent: outcome.structured }
              : {}),
            isError: outcome.isError,
          }),
        ),
      );
    }
    default:
      return Effect.succeed(rpcError(id, -32_601, `Nest's MCP server has no method ${method}`));
  }
};

/** The largest MCP message Nest reads over HTTP. */
export const MAX_BODY = ByteSize.mebibytes(4);

const isTooLarge = (error: unknown) =>
  HttpServerError.isHttpServerError(error) &&
  error.reason._tag === "RequestParseError" &&
  error.reason.reason === "BodyTooLarge";

/**
 * Answers the HTTP request in context as MCP's Streamable HTTP transport, statelessly: a JSON
 * answer to each POST, and no streams (a GET is told so with 405, as the spec allows). A body
 * past `MAX_BODY` is a 413.
 */
export const respond: (
  tools: ToolSet,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest
> = Effect.fnUntraced(function* (tools: ToolSet) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "POST") {
    return HttpServerResponse.empty({ status: 405 });
  }
  const text = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
    Effect.result,
  );
  if (text._tag === "Failure" && isTooLarge(text.failure)) {
    return HttpServerResponse.jsonUnsafe(rpcError(null, -32_600, "The message is too large."), {
      status: 413,
    });
  }
  const body =
    text._tag === "Failure" ? Option.none() : yield* Effect.option(decodeBody(text.success));
  if (Option.isNone(body)) {
    return HttpServerResponse.jsonUnsafe(rpcError(null, -32_700, "Parse error"), {
      status: 400,
    });
  }
  const answers = yield* answerAll(tools, body.value);
  if (answers === undefined) {
    return HttpServerResponse.empty({ status: 202 });
  }
  return HttpServerResponse.jsonUnsafe(answers);
});

const isBatch = (body: Message | ReadonlyArray<Message>): body is ReadonlyArray<Message> =>
  Array.isArray(body);

/** The answers to a message or a batch, or `undefined` when nothing needs one. */
const answerAll = Effect.fnUntraced(function* (
  tools: ToolSet,
  body: Message | ReadonlyArray<Message>,
) {
  const batch = isBatch(body);
  const messages: ReadonlyArray<Message> = isBatch(body) ? body : [body];
  const answers = (yield* Effect.forEach(messages, (message) => answer(tools, message), {
    concurrency: "unbounded",
  })).filter((answered) => answered !== undefined);
  if (answers.length === 0) {
    return undefined;
  }
  return batch ? answers : answers[0];
});

/**
 * Serves `tools` as MCP over stdio, a JSON-RPC message per line, until stdin ends. Messages are
 * answered as they come, so a long call does not hold up the others.
 */
export const serveStdio: (tools: ToolSet) => Effect.Effect<void, never, Stdio.Stdio> = Effect.fn(
  "ToolHost.serveStdio",
)(function* (tools: ToolSet) {
  const stdio = yield* Stdio.Stdio;
  const out = yield* Queue.unbounded<string, Cause.Done>();
  const writer = yield* Stream.fromQueue(out).pipe(
    Stream.run(stdio.stdout({ endOnDone: false })),
    Effect.ignore,
    Effect.forkChild,
  );
  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.mapEffect(
      (line) =>
        decodeBody(line).pipe(
          Effect.flatMap((body) => answerAll(tools, body)),
          Effect.catch(() => Effect.succeed(rpcError(null, -32_700, "Parse error"))),
          Effect.flatMap((answered) =>
            answered === undefined
              ? Effect.void
              : Queue.offer(out, `${JSON.stringify(answered)}\n`).pipe(Effect.asVoid),
          ),
        ),
      { concurrency: "unbounded", unordered: true },
    ),
    Stream.runDrain,
    Effect.ignore,
  );
  yield* Queue.end(out);
  yield* Fiber.join(writer);
});

export class ToolHost extends Context.Service<
  ToolHost,
  {
    /** Serves `tools` at an address of their own until the scope closes. */
    readonly mount: (tools: ToolSet) => Effect.Effect<McpEndpoint, never, Scope.Scope>;
  }
>()("nest/ToolHost") {}

/** The token of `Authorization: Bearer <token>`; empty for none. */
export const bearerOf = (request: HttpServerRequest.HttpServerRequest): string =>
  /^Bearer\s+(\S+)\s*$/i.exec(request.headers["authorization"] ?? "")?.[1] ?? "";

/** A token is looked up by its digest, so no comparison runs on the secret itself. */
const digestOf = (token: string) => createHash("sha256").update(token).digest("hex");

const make = Effect.gen(function* () {
  const mounts = new Map<string, ToolSet>();
  const server = yield* NodeHttpServer.make(() => createServer(), { port: 0, host: "127.0.0.1" });
  const address = server.address;
  const port = "port" in address ? address.port : 0;

  const handle = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = bearerOf(request);
    const tools =
      request.url.split("?", 1)[0] !== "/mcp" || token === ""
        ? undefined
        : mounts.get(digestOf(token));
    if (tools === undefined) {
      return HttpServerResponse.jsonUnsafe(rpcError(null, -32_001, "No such tools"), {
        status: 404,
      });
    }
    return yield* respond(tools);
  });

  // An agent's calls are spans of its run, beneath its turn: not of a request of its harness.
  yield* server
    .serve(handle)
    .pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true));

  return ToolHost.of({
    mount: (tools) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const token = randomBytes(24).toString("base64url");
          mounts.set(digestOf(token), tools);
          return token;
        }),
        (token) => Effect.sync(() => mounts.delete(digestOf(token))),
      ).pipe(
        Effect.map((token) => ({
          name: "nest",
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { authorization: `Bearer ${token}` },
        })),
      ),
  });
});

/** Listens on a loopback port of the system's choosing until the layer's scope closes. */
export const layer = Layer.effect(ToolHost, Effect.orDie(make));
