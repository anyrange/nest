// The usage of the plan Codex is signed in with, as Codex shows it: its app-server's
// `account/rateLimits/read`. The ACP adapter offers none, so Nest asks the machine's `codex`
// itself, in the app-server's JSON-RPC (`initialize`, then the read), and stops it. No thread is
// started, so no model turn runs; it starts in a temporary directory. Codex answers from its own
// sign-in, in its own process: Nest never reads a credential, and keeps nothing Codex says
// besides the usage (not its account's id, nor its stderr).
import { tmpdir } from "node:os";

import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { noPlanUsage } from "@nest/core/Harness";
import type { PlanUsage, UsageWindow } from "@nest/core/Harness";

import * as JsonRpc from "./JsonRpc.ts";

// --- what Nest reads of Codex's answer ---------------------------------------------------------

const Window = Schema.Struct({
  usedPercent: Schema.Number,
  windowDurationMins: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Seconds since the epoch. */
  resetsAt: Schema.optional(Schema.NullOr(Schema.Number)),
});

const Snapshot = Schema.Struct({
  limitId: Schema.optional(Schema.NullOr(Schema.String)),
  planType: Schema.optional(Schema.NullOr(Schema.String)),
  primary: Schema.optional(Schema.NullOr(Window)),
  secondary: Schema.optional(Schema.NullOr(Window)),
  individualLimit: Schema.optional(
    Schema.NullOr(Schema.Struct({ remainingPercent: Schema.Number, resetsAt: Schema.Number })),
  ),
});
type Snapshot = typeof Snapshot.Type;

const RateLimitsAnswer = Schema.Struct({
  rateLimits: Schema.NullOr(Snapshot),
  rateLimitsByLimitId: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Snapshot))),
});

const decodeAnswer = Schema.decodeUnknownOption(RateLimitsAnswer);

const HOUR_MINS = 60;
const WEEK_MINS = 7 * 24 * HOUR_MINS;
const MONTH_MINS = 30 * 24 * HOUR_MINS;

const percent = (value: number) => Math.min(100, Math.max(0, value));

const isoOfSeconds = (seconds: number | null | undefined) =>
  Predicate.isNumber(seconds) && Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000).toISOString()
    : undefined;

/**
 * A window's id by how long it is, as Claude Code's are named: `five_hour`, `seven_day`, or
 * `monthly`.
 */
const windowIdOf = (mins: number) =>
  mins >= MONTH_MINS ? "monthly" : mins >= WEEK_MINS ? "seven_day" : "five_hour";

const windowOf = (window: typeof Window.Type, fallbackMins: number): UsageWindow | undefined => {
  if (!Number.isFinite(window.usedPercent)) {
    return undefined;
  }
  const at = isoOfSeconds(window.resetsAt);
  return {
    id: windowIdOf(window.windowDurationMins ?? fallbackMins),
    usedPercent: percent(window.usedPercent),
    ...(at === undefined ? {} : { resetsAt: at }),
  };
};

/**
 * The plan's windows. `primary` and `secondary` are positions: without a duration, a paid plan's
 * are five hours and a week, and Free's and Go's primary is a month.
 */
const windowsOf = (snapshot: Snapshot): ReadonlyArray<UsageWindow> => {
  const monthly = snapshot.planType === "free" || snapshot.planType === "go";
  const windows: Array<UsageWindow> = [];
  const primary = Predicate.isNullish(snapshot.primary)
    ? undefined
    : windowOf(snapshot.primary, monthly ? MONTH_MINS : 5 * HOUR_MINS);
  const secondary = Predicate.isNullish(snapshot.secondary)
    ? undefined
    : windowOf(snapshot.secondary, WEEK_MINS);
  for (const window of [primary, secondary]) {
    if (window !== undefined) {
      windows.push(window);
    }
  }
  const individual = snapshot.individualLimit;
  if (!Predicate.isNullish(individual) && Number.isFinite(individual.remainingPercent)) {
    const at = isoOfSeconds(individual.resetsAt);
    windows.push({
      id: "monthly_credits",
      label: "Monthly credit limit",
      usedPercent: percent(100 - individual.remainingPercent),
      ...(at === undefined ? {} : { resetsAt: at }),
    });
  }
  return windows;
};

/**
 * Codex's answer to `account/rateLimits/read` as a `PlanUsage`: the windows of its main
 * allowance (`codex`), not a model's own, and its plan (`free`, `plus`, `pro`).
 */
export const planUsageOf = (answer: unknown, checkedAt: string): PlanUsage => {
  const decoded = decodeAnswer(answer);
  if (Option.isNone(decoded)) {
    return {
      available: false,
      checkedAt,
      reason: "failed",
      message: "Codex answered account/rateLimits/read with something Nest cannot read.",
    };
  }
  const snapshot = decoded.value.rateLimitsByLimitId?.["codex"] ?? decoded.value.rateLimits;
  if (snapshot === null) {
    return {
      available: false,
      checkedAt,
      reason: "no_plan",
      message: "Codex is not signed in to a ChatGPT plan with usage limits (it uses an API key).",
    };
  }
  return {
    available: true,
    checkedAt,
    ...(Predicate.isNullish(snapshot.planType) ? {} : { plan: snapshot.planType }),
    windows: windowsOf(snapshot),
  };
};

// --- asking Codex ------------------------------------------------------------------------------

/** How Codex is started for it: its app-server, which speaks JSON-RPC over stdio. */
export const PROBE_ARGS = ["app-server"] as const;

export interface ProbeOptions {
  /** The `codex` to run. Undefined: there is none, and so no usage to tell. */
  readonly command: string | undefined;
  /** Put before Nest's arguments. */
  readonly args?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** How long Codex has to start and answer. Default 30 seconds. */
  readonly timeout?: Duration.Input | undefined;
}

const failed = (message: string) => noPlanUsage("failed", message);

/**
 * Starts Codex's app-server, asks it `account/rateLimits/read`, and stops it. Never fails: what
 * goes wrong is an answer with `available: false`.
 */
export const probe = (
  options: ProbeOptions,
): Effect.Effect<PlanUsage, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const command = options.command;
  if (command === undefined) {
    return noPlanUsage(
      "unsupported",
      "Nest reads Codex's plan usage from the codex installed on this machine, and finds none.",
    );
  }
  return Effect.gen(function* () {
    const peer = yield* JsonRpc.connect({
      label: "Codex",
      command,
      args: [...(options.args ?? []), ...PROBE_ARGS],
      env: options.env ?? {},
      cwd: tmpdir(),
      onRequest: (method) =>
        Effect.fail(
          new JsonRpc.RpcError({
            code: JsonRpc.METHOD_NOT_FOUND,
            text: `${method} is not offered`,
          }),
        ),
      onNotification: () => Effect.void,
    });
    yield* peer.request("initialize", { clientInfo: { name: "nest", version: "0" } });
    yield* peer.notify("initialized", undefined);
    const answer = yield* peer.request("account/rateLimits/read", null);
    const now = yield* Clock.currentTimeMillis;
    return planUsageOf(answer, new Date(now).toISOString());
  }).pipe(
    Effect.catchTag("RpcError", (error) =>
      error.code === JsonRpc.METHOD_NOT_FOUND
        ? noPlanUsage("unsupported", "This version of Codex cannot tell its plan's usage.")
        : failed("Codex could not tell its plan's usage."),
    ),
    // It did not start, or ended before it answered.
    Effect.catchTag("HarnessError", () =>
      failed("Codex could not start to read its plan's usage."),
    ),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout ?? "30 seconds",
      orElse: () => failed("Codex did not tell its plan's usage in time."),
    }),
  );
};
