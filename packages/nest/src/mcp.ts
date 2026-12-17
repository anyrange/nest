// `nest/mcp`: Nest as an MCP server, so another agent can list agents, start threads, wait for
// runs, answer permission requests, cancel runs and read threads. Both shapes from one module:
// `handler` and `serveStdio` take a plain Nest; `route`, `routes`, `stdio` and `tools` are the
// Effect ones, on the `Nest` service.
import * as Redacted from "effect/Redacted";

import { internalsOf, runOn } from "@nest/core/adapter";
import type { Nest } from "@nest/core/adapter";
import * as McpServer from "./McpServer.ts";

export {
  AgentInfo,
  LEGACY_TOKEN_VARIABLE,
  MCP,
  route,
  routes,
  RunStatus,
  stdio,
  TOKEN,
  toolSet,
} from "./McpServer.ts";

/**
 * Nest's MCP tools over Streamable HTTP, as a Web handler to mount at `/mcp` in any server. It
 * answers only requests with `Authorization: Bearer <token>`, compared in constant time, whose
 * `Host` is a loopback name or one of `allowedHosts`, and that carry no browser `Origin` but
 * one of `allowedOrigins`: the checks `nest.fetch` makes (`http` in `createNest`'s options).
 */
export const handler = (
  nest: Nest,
  options: {
    readonly token: string;
    readonly allowedHosts?: ReadonlyArray<string> | "all";
    readonly allowedOrigins?: ReadonlyArray<string>;
    /** Whether start_thread and schedule_run may raise an agent's access. Default `false`. */
    readonly raiseAccess?: boolean;
  },
): ((request: Request) => Promise<Response>) => {
  if (options.token === "") {
    throw new TypeError("Nest's MCP handler needs a token.");
  }
  return internalsOf(nest).handler(
    McpServer.route(Redacted.make(options.token), {
      allowedHosts: options.allowedHosts,
      allowedOrigins: options.allowedOrigins,
      raiseAccess: options.raiseAccess,
    }),
  );
};

/** Serves Nest's MCP tools over this process's stdio until stdin ends, as `nest mcp` does. */
export const serveStdio = (nest: Nest): Promise<void> => runOn(nest, McpServer.stdio);
