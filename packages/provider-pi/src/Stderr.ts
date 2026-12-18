// What Pi's process wrote to stderr, as a failure may carry it (`HarnessError.detail`): its end
// alone, as the core's `failureDetail` keeps it, without what looks like a credential. The same as
// the ACP harness's (`provider-acp/src/Stderr.ts`): the two packages share nothing but the core.
import * as Effect from "effect/Effect";

import { failureDetail, HarnessError, MAX_DETAIL } from "@nest/core/Harness";

/** The most of stderr read for a failure: its end, before it is cleaned and cut again. */
const READ = MAX_DETAIL * 4;

/** OSC sequences (a terminal's title, a link), which the core's cleaning leaves the text of. */
// oxlint-disable-next-line no-control-regex -- escape sequences are what it removes.
const OSC = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/g;

/** What looks like a credential: a known token's shape, or the value of a field named for one. */
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|credential|authorization|cookie)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
    "$1$2[redacted]",
  ],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted]"],
  // A long run of letters and digits mixed (base64, hex) is a key more often than words are.
  [/\b(?=[A-Za-z0-9_+-]*\d)(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{32,}={0,2}/g, "[redacted]"],
];

/**
 * Stderr as a failure keeps it: no control codes or credentials, and its last `MAX_DETAIL`
 * characters. `undefined` for nothing left.
 */
export const sanitize = (text: string): string | undefined => {
  let clean = text.slice(-READ).replaceAll(OSC, "");
  for (const [pattern, replacement] of SECRETS) {
    clean = clean.replaceAll(pattern, replacement);
  }
  return failureDetail(clean);
};

/** The code a process exited with, where the core's message says it (`exited (code 3)`). */
const exitCodeOf = (error: HarnessError): number | undefined => {
  const said = error.cause instanceof Error ? error.cause.message : "";
  const code = /\bexited \(code (-?\d+)\)/.exec(said)?.[1];
  return code === undefined ? undefined : Number(code);
};

/**
 * A failure of a process that ended, or did not start, with its exit code and the end of its
 * stderr (`stderr`, read now), where it does not have them already. Any other failure is as it was.
 */
export const diagnose =
  (stderr: Effect.Effect<string>) =>
  (error: HarnessError): Effect.Effect<HarnessError> => {
    if (
      (error.reason !== "exited" && error.reason !== "start_failed") ||
      (error.exitCode !== undefined && error.detail !== undefined)
    ) {
      return Effect.succeed(error);
    }
    return Effect.map(stderr, (tail) => {
      const exitCode = error.exitCode ?? exitCodeOf(error);
      const detail = error.detail ?? sanitize(tail);
      return new HarnessError({
        kind: error.kind,
        harness: error.harness,
        reason: error.reason,
        ...(error.operation === undefined ? {} : { operation: error.operation }),
        ...(error.cause === undefined ? {} : { cause: error.cause }),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(detail === undefined ? {} : { detail }),
      });
    });
  };

/** An effect whose failures, of a process that ended or did not start, are `diagnose`d. */
export const diagnosed =
  (stderr: Effect.Effect<string>) =>
  <A, R>(effect: Effect.Effect<A, HarnessError, R>): Effect.Effect<A, HarnessError, R> =>
    Effect.catch(effect, (error) => Effect.flatMap(diagnose(stderr)(error), Effect.fail));
