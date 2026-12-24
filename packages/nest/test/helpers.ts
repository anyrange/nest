import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as Access from "@nest/core/Access";
import { runTurn } from "@nest/core/Harness";
import type { Input, Session, SessionEvent, SessionOptions, ToolSet } from "@nest/core/Harness";
import type * as Events from "@nest/core/Events";
import * as Storage from "@nest/core/Storage";
import * as Store from "@nest/core/Store";
import * as ToolHost from "@nest/core/ToolHost";
import type { Nest } from "@nest/core/Nest";
import type * as Project from "../src/project/index.ts";
import { sqlite } from "@nest/core/storage/sqlite";
import { projectLayer as testingProjectLayer } from "../src/testing.ts";

export const FIXTURES = fileURLToPath(new URL("fixtures/", import.meta.url));
export const PROJECT = fileURLToPath(new URL("fixtures/project/", import.meta.url));
export const FAKE_ACP = `${FIXTURES}fake-acp-agent.ts`;
export const FAKE_PI = `${FIXTURES}fake-pi.ts`;

/** An access, with the network's default: `access("workspace", "ask")`. */
export const access = (
  level: Access.Level,
  permissions: Access.Permissions = "auto",
  network?: boolean,
): Access.Settings => Access.settings({ level, permissions, network });

export const sessionOptions = (overrides: Partial<SessionOptions> = {}): SessionOptions => ({
  cwd: process.cwd(),
  model: undefined,
  instructions: "Be brief.",
  tools: { list: [], call: () => Effect.die("no tools") },
  mountMcp: Effect.succeed(undefined),
  output: undefined,
  resume: undefined,
  access: access("read"),
  effort: undefined,
  skills: [],
  permit: () => Effect.succeed({ outcome: "allow_once" }),
  ...overrides,
});

/** `tools` served over MCP by the `ToolHost` in context, as Nest gives them to a session. */
export const mcpTools = (tools: ToolSet) =>
  Effect.map(ToolHost.ToolHost, (host) => ({ tools, mountMcp: host.mount(tools) }));

const inputOf = (input: string | Input): Input =>
  typeof input === "string" ? { text: input, attachments: [] } : input;

/** A turn's reply. */
export const reply = (session: Session, input: string | Input) =>
  runTurn(session.prompt(inputOf(input)));

/** A turn's reply and its events, in order. */
export const turnOf = Effect.fnUntraced(function* (session: Session, input: string | Input) {
  const events: Array<SessionEvent> = [];
  const answer = yield* runTurn(session.prompt(inputOf(input)), (event) =>
    Effect.sync(() => events.push(event)),
  );
  return { reply: answer, events };
});

/** Events without their random IDs, to compare in order. */
export const shapeOf = (events: ReadonlyArray<SessionEvent>) =>
  events.map((event) => {
    const { type } = event;
    switch (event.type) {
      case "turn.started":
        return type;
      case "turn.completed":
        return `${type} ${event.reply.text}`;
      case "message.delta":
      case "reasoning.delta":
      case "message.completed":
      case "reasoning.completed":
        return `${type} ${event.text}`;
      case "tool.started":
      case "tool.completed":
        return `${type} ${event.item} ${event.kind} ${event.title}`;
      case "permission.requested":
        return `${type} ${event.request.kind} ${event.request.title}`;
      case "permission.resolved":
        return `${type} ${event.decision.outcome}`;
      default:
        return type;
    }
  });

/** Sets an environment variable of this process for the test's scope. */
export const withEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = process.env[name];
      process.env[name] = value;
      return before;
    }),
    (before) =>
      Effect.sync(() => {
        if (before === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = before;
        }
      }),
  );

/**
 * Serves `app` with the `Nest` in context, in the test's scope, as a function from a web request
 * to its response.
 */
export const serveApp = (
  app: Layer.Layer<never, unknown, HttpRouter.HttpRouter | HttpRouter.Request<"Requires", Nest>>,
) =>
  Effect.gen(function* () {
    const nest = yield* Effect.context<Nest>();
    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(app.pipe(Layer.provideMerge(Layer.succeedContext(nest)))),
      ),
      (web) => Effect.promise(() => web.dispose()),
    );
    return (request: Request) => Effect.promise(() => web.handler(request, nest));
  });

/** A response's JSON body, for a test to read as it expects. */
export const readJson = (response: Response) =>
  // oxlint-disable-next-line typescript/no-explicit-any -- a test asserts on the body it expects; its shape is the assertion.
  Effect.promise((): Promise<any> => response.json());

/**
 * Nest for the project in `root`, with its store in memory, or in the SQLite file `database`
 * (from `root`): give two layers one `database` to play a worker and a client.
 */
export const projectLayer = (options: {
  readonly root: string;
  readonly config?: Project.Config;
  readonly database?: string;
}) =>
  testingProjectLayer(options.root, {
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.database === undefined
      ? {}
      : { storage: sqlite(resolve(options.root, options.database)) }),
  });

/** A first prompt without the line Nest puts before it, on the turn's time limit. */
export const withoutTimeLimit = (prompt: string): string =>
  prompt.replace(/^You have [^\n]* the turn is stopped at [^\n]*\n\n/, "");

/** A JSON-RPC answer, from its JSON line, for a test to assert on its `result`. */
export const rpcAnswer = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, result: Schema.Any })),
);

/**
 * A storage over `inner` that a test can make fail, hang or lie: each transaction's `tx` goes
 * through `patch`, each read outside one through `reads`, each feed through `events`, as the test
 * sets them at the time. `store` is the store underneath, once a Nest opened it; `transactions`
 * counts the transactions begun.
 */
export interface Faulty {
  readonly storage: Storage.Storage;
  patch: (tx: Store.Tx) => Store.Tx;
  reads: (reads: Store.Reads) => Store.Reads;
  events: (
    stream: Stream.Stream<Events.Stored, Store.StoreError>,
  ) => Stream.Stream<Events.Stored, Store.StoreError>;
  store: Store.Store["Service"] | undefined;
  transactions: number;
}

export const faulty = (inner: Storage.Storage): Faulty => {
  const backend = Storage.backendOf(inner);
  if (backend === undefined) {
    throw new Error("Not a storage.");
  }
  const wrapped = Layer.effect(
    Store.Store,
    Effect.map(Store.Store, (store) => {
      faults.store = store;
      const reads = () => faults.reads(store);
      return Store.Store.of({
        get threads() {
          return reads().threads;
        },
        get runs() {
          return reads().runs;
        },
        get waits() {
          return reads().waits;
        },
        get requests() {
          return reads().requests;
        },
        get steers() {
          return reads().steers;
        },
        get outbox() {
          return reads().outbox;
        },
        get schedules() {
          return reads().schedules;
        },
        get follows() {
          return reads().follows;
        },
        get signals() {
          return reads().signals;
        },
        get workspaces() {
          return reads().workspaces;
        },
        get cooldowns() {
          return reads().cooldowns;
        },
        get settings() {
          return reads().settings;
        },
        get worker() {
          return reads().worker;
        },
        stream: (stream, options) => reads().stream(stream, options),
        page: (query) => reads().page(query),
        get head() {
          return reads().head;
        },
        transaction: (f) =>
          Effect.suspend(() => {
            faults.transactions += 1;
            return store.transaction((tx) => f(faults.patch(tx)));
          }),
        events: (filter) => Stream.suspend(() => faults.events(store.events(filter))),
        rebuild: store.rebuild,
      });
    }),
  ).pipe(Layer.provide(backend));
  // The layer reads `faults` once it is built, by when it is set.
  const faults: Faulty = {
    storage: Storage.make(inner.kind, inner.shared, wrapped),
    patch: (tx) => tx,
    reads: (reads) => reads,
    events: (stream) => stream,
    store: undefined,
    transactions: 0,
  };
  return faults;
};
