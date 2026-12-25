// What an agent's process wrote to stderr, as a failure may carry it (`HarnessError.detail`): its
// end alone, as `failureDetail` keeps it, without what looks like a credential.
import * as Effect from "effect/Effect";

import { failureDetail, HarnessError, MAX_DETAIL } from "./Harness.ts";
import { redact } from "./Redact.ts";

/** The most of stderr read for a failure: its end, before it is cleaned and cut again. */
const READ = MAX_DETAIL * 4;

/**
 * A terminal's sequences: OSC (a title, a link), which `failureDetail` leaves the text of, and
 * colours, which could stand within a credential and keep its pattern from matching.
 */
// oxlint-disable-next-line no-control-regex -- escape sequences are what it removes.
const ESCAPES = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|\u001B\[[0-?]*[ -/]*[@-~]/g;

/**
 * Stderr as a failure keeps it: no control codes or credentials, and its last `MAX_DETAIL`
 * characters. `undefined` for nothing left.
 */
const sanitize = (text: string): string | undefined => {
  return failureDetail(redact(text.slice(-READ).replaceAll(ESCAPES, "")));
};

/**
 * A failure of a process that ended, or did not start, with the end of its stderr (`stderr`, read
 * now), where it does not have it already. Any other failure is as it was.
 */
const diagnose =
  (stderr: Effect.Effect<string>) =>
  (error: HarnessError): Effect.Effect<HarnessError> => {
    if (
      (error.reason !== "exited" && error.reason !== "start_failed") ||
      error.detail !== undefined
    ) {
      return Effect.succeed(error);
    }
    return Effect.map(stderr, (tail) => {
      const detail = error.detail ?? sanitize(tail);
      return new HarnessError({
        kind: error.kind,
        harness: error.harness,
        reason: error.reason,
        ...(error.operation === undefined ? {} : { operation: error.operation }),
        ...(error.cause === undefined ? {} : { cause: error.cause }),
        ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
        ...(detail === undefined ? {} : { detail }),
      });
    });
  };

/** An effect whose failures, of a process that ended or did not start, are `diagnose`d. */
export const diagnosed =
  (stderr: Effect.Effect<string>) =>
  <A, R>(effect: Effect.Effect<A, HarnessError, R>): Effect.Effect<A, HarnessError, R> =>
    Effect.catch(effect, (error) => Effect.flatMap(diagnose(stderr)(error), Effect.fail));
