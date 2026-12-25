// `nest/observability/remote`: the telemetry of a Nest somewhere else, over its HTTP routes. Both
// shapes from one module: `connectTelemetry` gives Promises, and `TelemetryRemote.make` the Effects
// it runs. It loads `effect` and nothing of Node, so a page in a browser can be the client.
//
// ```ts
// import { connectTelemetry } from "nest/observability/remote";
//
// const telemetry = connectTelemetry({ url: "http://box:3000", token });
// const { items } = await telemetry.issues({ state: "open" });
// ```
export {
  type CallOptions,
  connectTelemetry,
  type ConnectTelemetryOptions,
  type Telemetry,
} from "@nest/observability/connect";
export { NestError } from "@nest/core/plain";
export * as TelemetryRemote from "@nest/observability/Remote";
export * as TelemetrySchemas from "@nest/observability/Schemas";
