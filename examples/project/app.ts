import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as Nest from "nest/effect";

import triage from "./presets/triage/preset.ts";
import { github } from "./channels/github.ts";

const Report = Schema.Struct({ report: Schema.String.check(Schema.isMinLength(1)) });

const dispatch = Effect.gen(function* () {
  // The path names the thread by a key of the caller's: the same key goes on with its thread.
  const { key = "" } = yield* HttpRouter.params;
  const { report } = yield* HttpServerRequest.schemaBodyJson(Report);
  return yield* Nest.dispatch(triage, { key, message: report });
});

const routes = Layer.mergeAll(
  // Waits for the answer: the response is the typed result.
  HttpRouter.add(
    "POST",
    "/triage/:key",
    Nest.Http.respond(Effect.flatMap(dispatch, Nest.Http.awaitRun)),
  ),
  // Answers at once with the run's and thread's ids; `GET /runs/:id` has the result.
  HttpRouter.add(
    "POST",
    "/triage/:key/async",
    Nest.Http.respond(Effect.map(dispatch, Nest.Http.accepted)),
  ),
);

// The GitHub channel is mounted only with a secret, so the example runs without one.
export default process.env["GITHUB_WEBHOOK_SECRET"] ? Layer.mergeAll(routes, github) : routes;
