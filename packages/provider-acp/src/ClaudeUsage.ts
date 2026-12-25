// The usage of the plan Claude Code is signed in with, as its `/usage` shows it: Claude Code's
// `get_usage` control request. The ACP adapter offers it only as the Markdown of a `/usage`
// prompt, so Nest asks the machine's `claude` itself, in the stream-JSON control protocol the
// Claude Agent SDK speaks to it (`initialize`, then `get_usage`), and stops it. No prompt is sent,
// so no model turn runs; it starts with no tools, no settings file (no hooks, plugins or allow
// rules of the machine or of a checkout), no MCP server and no transcript, in a temporary
// directory. Claude Code answers from its own sign-in, in its own process: Nest never reads a
// credential, and keeps nothing Claude Code says besides the usage (not its `initialize` answer,
// which names the account, nor its stderr).
import { tmpdir } from "node:os";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { noPlanUsage } from "@nest/core/Harness";
import type { ExtraUsage, HarnessError, PlanUsage, UsageWindow } from "@nest/core/Harness";
import * as JsonLines from "@nest/core/JsonLines";

// --- what Nest reads of Claude Code's answer ---------------------------------------------------

const Window = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const ModelWindow = Schema.Struct({
  display_name: Schema.String,
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const ExtraUsageAnswer = Schema.Struct({
  is_enabled: Schema.Boolean,
  monthly_limit: Schema.optional(Schema.NullOr(Schema.Number)),
  used_credits: Schema.optional(Schema.NullOr(Schema.Number)),
  utilization: Schema.optional(Schema.NullOr(Schema.Number)),
});

/** The spend budget, which Claude Code sends beside `extra_usage` and the SDK does not type yet. */
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Number,
  currency: Schema.String,
  exponent: Schema.Number,
});
const Spend = Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney });

/** Each part is read on its own, so that one Nest cannot read leaves the rest. */
const RateLimits = Schema.Struct({
  five_hour: Schema.optional(Schema.Unknown),
  seven_day: Schema.optional(Schema.Unknown),
  seven_day_opus: Schema.optional(Schema.Unknown),
  seven_day_sonnet: Schema.optional(Schema.Unknown),
  seven_day_oauth_apps: Schema.optional(Schema.Unknown),
  model_scoped: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(Schema.Unknown),
  spend: Schema.optional(Schema.Unknown),
});
type RateLimits = typeof RateLimits.Type;

const UsageAnswer = Schema.Struct({
  subscription_type: Schema.optional(Schema.NullOr(Schema.String)),
  rate_limits_available: Schema.Boolean,
  rate_limits: Schema.NullOr(RateLimits),
});

const decodeAnswer = Schema.decodeUnknownOption(UsageAnswer);
const decodeWindow = Schema.decodeUnknownOption(Window);
const decodeModelWindows = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeModelWindow = Schema.decodeUnknownOption(ModelWindow);
const decodeExtraUsage = Schema.decodeUnknownOption(ExtraUsageAnswer);
const decodeSpend = Schema.decodeUnknownOption(Spend);

/** The plan-wide windows, in the order they are told. A window without a share is left out. */
const WINDOWS = [
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_oauth_apps",
] as const;

const percent = (value: number) => Math.min(100, Math.max(0, value));

const isoOf = (value: string | null | undefined): string | undefined => {
  if (Predicate.isNullish(value) || value === "") {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

const share = (used: number | null | undefined, limit: number | null | undefined) =>
  typeof used === "number" && typeof limit === "number" && used >= 0 && limit > 0
    ? percent((used / limit) * 100)
    : undefined;

/** A model's weekly window by its display name: `Fable` is `seven_day_fable`. */
const modelWindowId = (name: string) =>
  `seven_day_${name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "")}`;

const window = (id: string, utilization: number, resetsAt: string | null | undefined) => {
  const at = isoOf(resetsAt);
  return { id, usedPercent: percent(utilization), ...(at === undefined ? {} : { resetsAt: at }) };
};

const extraUsageOf = (limits: RateLimits): ExtraUsage | undefined => {
  const spend = decodeSpend(limits.spend);
  if (Option.isSome(spend)) {
    const { enabled, used, limit } = spend.value;
    const money = (amount: typeof used) => ({
      amount: amount.amount_minor / 10 ** amount.exponent,
      currency: amount.currency,
    });
    const comparable = used.currency === limit.currency && used.exponent === limit.exponent;
    const usedPercent = comparable ? share(used.amount_minor, limit.amount_minor) : undefined;
    return {
      enabled,
      ...(usedPercent === undefined ? {} : { usedPercent }),
      used: money(used),
      limit: money(limit),
    };
  }
  const extra = decodeExtraUsage(limits.extra_usage);
  if (Option.isNone(extra)) {
    return undefined;
  }
  const { is_enabled, utilization, used_credits, monthly_limit } = extra.value;
  const usedPercent =
    typeof utilization === "number" ? percent(utilization) : share(used_credits, monthly_limit);
  return { enabled: is_enabled, ...(usedPercent === undefined ? {} : { usedPercent }) };
};

/**
 * Claude Code's answer to `get_usage` as a `PlanUsage`: its windows (shares from 0 to 100), its
 * models' own weekly windows (`model_scoped`), and its extra usage or spend.
 */
export const planUsageOf = (answer: unknown, checkedAt: string): PlanUsage => {
  const decoded = decodeAnswer(answer);
  if (Option.isNone(decoded)) {
    return {
      available: false,
      checkedAt,
      reason: "failed",
      message: "Claude Code answered get_usage with something Nest cannot read.",
    };
  }
  const { rate_limits_available, rate_limits, subscription_type } = decoded.value;
  if (!rate_limits_available) {
    return {
      available: false,
      checkedAt,
      reason: "no_plan",
      message:
        "Claude Code is not signed in to a plan with usage limits (it uses an API key, Bedrock or Vertex).",
    };
  }
  if (rate_limits === null) {
    return {
      available: false,
      checkedAt,
      reason: "failed",
      message: "Claude Code could not read its plan's usage.",
    };
  }
  const windows = new Map<string, UsageWindow>();
  for (const id of WINDOWS) {
    const found = decodeWindow(rate_limits[id]);
    if (Option.isSome(found) && found.value.utilization !== null) {
      windows.set(id, window(id, found.value.utilization, found.value.resets_at));
    }
  }
  const scoped = decodeModelWindows(rate_limits.model_scoped).pipe(
    Option.getOrElse((): ReadonlyArray<unknown> => []),
  );
  for (const entry of scoped) {
    const found = decodeModelWindow(entry);
    if (Option.isSome(found) && found.value.utilization !== null) {
      const id = modelWindowId(found.value.display_name);
      windows.set(id, {
        ...window(id, found.value.utilization, found.value.resets_at),
        label: found.value.display_name,
      });
    }
  }
  const extraUsage = extraUsageOf(rate_limits);
  return {
    available: true,
    checkedAt,
    ...(Predicate.isNullish(subscription_type) ? {} : { plan: subscription_type }),
    windows: [...windows.values()],
    ...(extraUsage === undefined ? {} : { extraUsage }),
  };
};

// --- asking Claude Code ------------------------------------------------------------------------

/** A control request's answer, as Claude Code writes it on stdout. */
const ControlResponse = Schema.Struct({
  type: Schema.Literal("control_response"),
  response: Schema.Struct({
    request_id: Schema.String,
    subtype: Schema.String,
    response: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.String),
  }),
});
const decodeControlResponse = Schema.decodeUnknownOption(ControlResponse);

export type Answer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

/**
 * How Claude Code is started for it: stream-JSON in and out, with nothing it would load or keep.
 * An empty `--tools` leaves it no tool; an empty `--setting-sources` no settings file.
 */
export const PROBE_ARGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--tools=",
  "--setting-sources=",
  "--strict-mcp-config",
  "--no-session-persistence",
] as const;

export interface ProbeOptions {
  /** The `claude` to run. Undefined: there is none, and so no usage to tell. */
  readonly command: string | undefined;
  /** Put before Nest's arguments. */
  readonly args?: ReadonlyArray<string> | undefined;
  /** Added to Nest's own environment, without Nest's own variables. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** How long Claude Code has to start and answer. Default 30 seconds. */
  readonly timeout?: Duration.Input | undefined;
}

const failed = (message: string) => noPlanUsage("failed", message);

/**
 * A control request Nest sends: `initialize`, `get_usage` without its transcript scan, or the two
 * that tell what a model runs at (`apply_flag_settings`, `get_settings`).
 */
export interface ControlRequest {
  readonly subtype: string;
  readonly skip_behaviors?: boolean;
  readonly settings?: { readonly model: string };
}

/**
 * Starts Claude Code with nothing it would load or keep (`PROBE_ARGS`), in the system's temporary
 * directory, and gives `use` a way to send it control requests; stops it when `use` ends. Fails
 * with a `HarnessError` when it does not start or ends before it answers.
 */
export const control = <A, E, R>(
  options: ProbeOptions & { readonly command: string },
  use: (
    ask: (request: ControlRequest) => Effect.Effect<Answer, HarnessError>,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | HarnessError, R | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const pending = new Map<string, Deferred.Deferred<Answer>>();
    const proc = yield* JsonLines.spawn({
      label: "Claude Code",
      command: options.command,
      args: [...(options.args ?? []), ...PROBE_ARGS],
      env: options.env ?? {},
      cwd: tmpdir(),
      onRecord: (record) => {
        const decoded = decodeControlResponse(record);
        if (Option.isNone(decoded)) {
          return Effect.void;
        }
        const { request_id, subtype, response, error } = decoded.value.response;
        const waiting = pending.get(request_id);
        const answer: Answer =
          subtype === "success"
            ? { ok: true, value: response }
            : { ok: false, error: error ?? subtype };
        return waiting === undefined
          ? Effect.void
          : Deferred.succeed(waiting, answer).pipe(Effect.asVoid);
      },
    });
    let next = 0;
    /** Sends a control request and waits for its answer, or for Claude Code to end. */
    const ask = Effect.fnUntraced(function* (request: ControlRequest) {
      const id = `nest_${++next}`;
      const answered = yield* Deferred.make<Answer>();
      pending.set(id, answered);
      yield* proc.send({ type: "control_request", request_id: id, request });
      return yield* Effect.raceFirst(Deferred.await(answered), proc.closed);
    });
    return yield* use(ask);
  }).pipe(Effect.scoped);

/**
 * Starts Claude Code, asks it `get_usage` (without the scan of local transcripts that would add
 * its `behaviors`), and stops it. Never fails: what goes wrong is an answer with
 * `available: false`.
 */
export const probe = (
  options: ProbeOptions,
): Effect.Effect<PlanUsage, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const command = options.command;
  if (command === undefined) {
    return noPlanUsage(
      "unsupported",
      "Nest reads Claude Code's plan usage from the claude installed on this machine, and finds none.",
    );
  }
  return control({ ...options, command }, (ask) =>
    Effect.gen(function* () {
      const initialized = yield* ask({ subtype: "initialize" });
      if (!initialized.ok) {
        return yield* failed("Claude Code could not start to read its plan's usage.");
      }
      const usage = yield* ask({ subtype: "get_usage", skip_behaviors: true });
      if (!usage.ok) {
        return yield* /unsupported|unknown/i.test(usage.error)
          ? noPlanUsage("unsupported", "This version of Claude Code cannot tell its plan's usage.")
          : failed("Claude Code could not tell its plan's usage.");
      }
      const now = yield* Clock.currentTimeMillis;
      return planUsageOf(usage.value, new Date(now).toISOString());
    }),
  ).pipe(
    // It did not start, or ended before it answered.
    Effect.catchTag("HarnessError", () =>
      failed("Claude Code could not start to read its plan's usage."),
    ),
    Effect.timeoutOrElse({
      duration: options.timeout ?? "30 seconds",
      orElse: () => failed("Claude Code did not tell its plan's usage in time."),
    }),
  );
};
