// How a tool answers a call, whichever kind of tool it is: an agent's own (`ToolHost`) or a
// toolkit's (`Toolkit`).
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { withCauses } from "./errorText.ts";
import type { Outcome } from "./Harness.ts";
import * as Metrics from "./Metrics.ts";
import type * as Schemas from "./Schemas.ts";
import { outcomeOf } from "./Tool.ts";
import * as Tracing from "./Tracing.ts";

/**
 * Answers one call of `tool`: its input decoded, `run`, its output checked. A failure or a defect
 * is told to the agent, which can correct its input or try something else: the message, and its
 * causes, which say what the command it ran printed. The agent asked for it; it is not a client
 * of Nest's HTTP routes.
 */
export const answerCall = (
  tool: {
    readonly name: string;
    readonly input: Schemas.Codec;
    readonly output: Schemas.Codec | undefined;
    /** How long a call may take, in milliseconds. */
    readonly timeout?: number | undefined;
  },
  input: unknown,
  run: (input: unknown) => Effect.Effect<unknown, unknown>,
): Effect.Effect<Outcome> =>
  tool.input.decode(input).pipe(
    Effect.mapError((issues) => `The input does not match the tool's schema:\n${issues}`),
    Effect.flatMap(({ value }) => {
      const answered = run(value).pipe(Effect.mapError((error) => withCauses(error)));
      const { timeout } = tool;
      return timeout === undefined
        ? answered
        : Effect.timeoutOrElse(answered, {
            duration: timeout,
            orElse: () =>
              Effect.fail(
                `${tool.name} was stopped: it took longer than its timeout (${timeout / 1000} seconds).`,
              ),
          });
    }),
    Effect.flatMap((value) => outcomeOf(tool.name, value, tool.output)),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      const failure = Cause.findErrorOption(cause);
      return Effect.succeed<Outcome>({
        text: Option.isSome(failure)
          ? failure.value
          : `${tool.name} failed: ${withCauses(Cause.squash(cause))}`,
        isError: true,
      });
    }),
    Metrics.tool(tool.name),
    Tracing.toolSpan(tool.name, input),
  );
