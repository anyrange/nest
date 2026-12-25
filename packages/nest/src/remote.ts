// `nest/remote`: a Nest on another machine, over its HTTP routes, with the calls of one in this
// process. Both shapes from one module: `connectNest` gives Promises, and `Remote.connect` the
// Effects it runs. It loads `effect` and nothing of Node, so a page in a browser can be the client.
//
// ```ts
// import { connectNest } from "nest/remote";
//
// const box = await connectNest({ url: "http://box:3000", token });
// const settled = await box.run({
//   message: "Review the change.",
//   model: { provider: "claude", model: "claude-sonnet-5-5" },
// });
// ```
export {
  connectNest,
  type ConnectOptions,
  type RemoteDispatchOptions,
  type RemoteNest,
} from "@nest/core/connect";
export { NestError } from "@nest/core/plain";
export { Environment, EnvironmentDetails, PROTOCOL } from "@nest/core/Environment";
export * as Remote from "@nest/core/Remote";
