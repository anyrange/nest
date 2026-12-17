// Nest as an MCP server, so that another agent can drive it the way T3 Code's `/mcp` lets an
// agent launch, message, wait on and interrupt threads: the client tools of Nest's toolkits
// (orchestration and schedules, and a host's own), which the core defines and checks for a
// client caller. This module is only their transport: Streamable HTTP at `/mcp` by `nest serve`
// (behind the token Nest's other routes take), and stdio by `nest mcp`. The protocol is ToolHost's: the same
// small MCP Nest serves its tools to harnesses with.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as Stdio from "effect/Stdio";
import * as HttpRouter from "effect/http/HttpRouter";

import type * as Events from "@nest/core/Events";
import * as Http from "@nest/core/Http";
import { Nest } from "@nest/core/Nest";
import * as ToolHost from "@nest/core/ToolHost";

export { AgentInfo, RunStatus } from "@nest/core/Toolkits";

/** Who an MCP client acts as. */
export const MCP: Events.Actor = { kind: "agent", id: "mcp" };

/** Nest's MCP tools as a tool set, for either transport: the client tools of its toolkits. */
export const toolSet = (
  nest: Nest["Service"],
  options: { readonly raiseAccess?: boolean } = {},
): ToolHost.ToolSet => nest.tools({ actor: MCP, ...options });

/**
 * `/mcp`, behind the same checks as Nest's other routes (`Http.guard`): only requests with
 * `Authorization: Bearer <token>` (unless `token` is `false`), from no browser origin the host
 * did not allow, to a host it answers for.
 */
export const route = (
  token: Redacted.Redacted | false,
  options: Omit<Http.Options, "token"> = {},
) =>
  HttpRouter.add(
    "*",
    "/mcp",
    Effect.flatMap(Nest, (nest) =>
      ToolHost.respond(toolSet(nest, { raiseAccess: options.raiseAccess === true })),
    ),
  ).pipe(Layer.provide(Http.guard({ ...options, token })));

/** The variable an old `nest serve` read its token from; `NEST_TOKEN` is read first. */
export const LEGACY_TOKEN_VARIABLE = "NEST_MCP_TOKEN";

/**
 * The token `nest serve` reads, for `/mcp` and Nest's other routes alike: `NEST_TOKEN`, else
 * `NEST_MCP_TOKEN` (its old name).
 */
export const TOKEN = Config.Redacted("NEST_TOKEN").pipe(
  Config.orElse(() => Config.Redacted(LEGACY_TOKEN_VARIABLE)),
);

/**
 * `/mcp` when a token is configured (by default `NEST_TOKEN`), and nothing otherwise: the
 * endpoint is off unless it has a token.
 */
export const routes = (
  token: Config.Config<Redacted.Redacted> = TOKEN,
  options: Omit<Http.Options, "token"> = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const configured = yield* Config.option(token);
      return Option.isSome(configured) && String(Redacted.value(configured.value)) !== ""
        ? route(configured.value, options)
        : Layer.empty;
    }),
  );

/** Serves Nest's MCP tools over stdio until stdin ends: `nest mcp`. */
export const stdio: Effect.Effect<void, never, Nest | Stdio.Stdio> = Effect.gen(function* () {
  yield* ToolHost.serveStdio(toolSet(yield* Nest));
});
