// A service that is not a Nest, and has its own telemetry: it asks the Nest over HTTP, and the run
// it starts is in its trace, as OpenTelemetry's `traceparent` header says.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";

const resource = { serviceName: "shop" };

/** Dispatches a run as part of a request of the shop's, and says which trace it is in. */
export const checkout = (nest: string, token: string, collector: string): Promise<string> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(`${nest}/runs`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJsonUnsafe({ message: "Is this order fraud?", project: "shop" }),
      client.execute,
    );
    if (response.status >= 300) {
      return yield* Effect.fail(new Error(`${response.status}: ${yield* response.text}`));
    }
    yield* response.text;
    yield* Effect.log("The order is being looked at.");
    return (yield* Effect.currentSpan).traceId;
  }).pipe(
    Effect.withSpan("POST /checkout", { kind: "server" }),
    Effect.provide(
      Layer.mergeAll(
        OtlpTracer.layer({ url: `${collector}/v1/traces`, resource }),
        OtlpLogger.layer({ url: `${collector}/v1/logs`, resource, mergeWithExisting: false }),
      ).pipe(
        Layer.provide(OtlpSerialization.layerProtobuf),
        Layer.provideMerge(FetchHttpClient.layer),
      ),
    ),
    Effect.runPromise,
  );
