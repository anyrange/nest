// A Nest's telemetry to look at while the console is built: a store in memory with two weeks of
// made-up runs, sent as an exporter would, and one more now and then. It serves the API, and the
// built page as `nest serve` does, under the same policy.
//
//   node scripts/dev-server.ts [--port 3000] [--empty] [--quiet]
//
// Its tokens are `read`, `use` and `ingest`, by what they may.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpStaticServer from "effect/http/HttpStaticServer";

import { serve } from "@nest/core/Http";
import { open } from "@nest/observability";

import { everything, runNow } from "./telemetry.ts";
import type { Body } from "./telemetry.ts";

const { values: flags } = parseArgs({
  options: {
    port: { type: "string", default: "3000" },
    /** Nothing was sent yet. */
    empty: { type: "boolean", default: false },
    /** Nothing more is sent. */
    quiet: { type: "boolean", default: false },
  },
});
const port = Number(flags.port);

/** What the built page is served under: it asks no other host for anything. */
const POLICY = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:";

const TOKENS = ["read", "use", "ingest"] as const;

/** Lets a request through by its token, as `nest serve` does by one of `nest tokens`. */
const guarded = (
  allowed: (request: HttpServerRequest.HttpServerRequest) => ReadonlyArray<string>,
) =>
  HttpRouter.middleware((handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = TOKENS.find((each) => request.headers["authorization"] === `Bearer ${each}`);
      if (token === undefined) {
        return HttpServerResponse.jsonUnsafe({ error: "Unauthorized" }, { status: 401 });
      }
      return allowed(request).includes(token)
        ? yield* handler
        : HttpServerResponse.jsonUnsafe(
            { error: `This token may ${token === "read" ? "only read" : "only send telemetry"}.` },
            { status: 403 },
          );
    }),
  ).layer;

const page = Layer.mergeAll(
  HttpStaticServer.layer({
    root: fileURLToPath(new URL("../dist", import.meta.url)),
    prefix: "/console",
  }),
  // The page's own files are beside it: without the slash they would be looked for above.
  HttpRouter.add("GET", "/", HttpServerResponse.redirect("/console/")),
).pipe(
  Layer.provide(
    HttpRouter.middleware((handler) =>
      Effect.map(handler, HttpServerResponse.setHeader("content-security-policy", POLICY)),
    ).layer,
  ),
);

const send = ({ signal, body }: Body) =>
  Effect.flatMap(HttpClient.HttpClient, (http) =>
    HttpClientRequest.post(`http://127.0.0.1:${port}/otlp/v1/${signal}`).pipe(
      HttpClientRequest.bearerToken("ingest"),
      HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
      Effect.flatMap((response) =>
        response.status === 200
          ? response.text
          : Effect.fail(new Error(`${signal} was answered with ${response.status}`)),
      ),
      // It takes no more than can wait to be written.
      Effect.retry({ schedule: Schedule.spaced("300 millis"), times: 50 }),
    ),
  );

const sending = Effect.gen(function* () {
  if (!flags.empty) {
    yield* Effect.forEach(everything(yield* Clock.currentTimeMillis), send);
    yield* Effect.log("Sent two weeks of telemetry.");
  }
  if (!flags.quiet) {
    let index = 100_000;
    yield* Effect.gen(function* () {
      yield* Effect.forEach(runNow(index++, yield* Clock.currentTimeMillis), send);
    }).pipe(Effect.repeat(Schedule.spaced("4 seconds")));
  }
}).pipe(Effect.withTracerEnabled(false), Effect.provide(FetchHttpClient.layer));

const main = Layer.unwrap(
  Effect.gen(function* () {
    const telemetry = yield* open({ captureContent: "full" });
    const api = telemetry.routes.pipe(
      Layer.provide(guarded(({ method }) => (method === "GET" ? ["read", "use"] : ["use"]))),
    );
    const otlp = telemetry.ingestRoutes.pipe(Layer.provide(guarded(() => ["ingest", "use"])));
    return Layer.provideMerge(
      Layer.effectDiscard(Effect.forkScoped(sending)),
      serve(Layer.mergeAll(api, otlp, page), { port }),
    );
  }),
);

console.log(`http://127.0.0.1:${port}/console/#token=read`);
NodeRuntime.runMain(Layer.launch(main).pipe(Effect.provide(NodeServices.layer)));
