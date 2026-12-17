// A model is `harness/model`: the harness's name in the config, then the model as that harness
// names it, such as `claude/claude-sonnet-5-5` or `pi/openai-codex/gpt-5.5`. A harness's name alone runs
// its own default model. An agent has an ordered list of them, and failover walks it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { HarnessError } from "./Harness.ts";
import { FailureKind } from "./Harness.ts";

export class InvalidModel extends Schema.TaggedError<InvalidModel>()("InvalidModel", {
  ref: Schema.String,
}) {
  override get message(): string {
    return `"${this.ref}" is not a model: use harness/model.`;
  }
}

/**
 * How hard the model works, as its harness names the levels: `low`, `medium`, `high`, `xhigh`,
 * `max` on Claude Code; `minimal` to `xhigh` on Codex; Pi's thinking levels.
 */
export type Effort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | (string & {});

/** A model of a list: `harness/model`, or that with an effort. */
export type Entry = string | { readonly model: string; readonly effort?: Effort | undefined };

/**
 * A model's settings, as a dispatch gives them beside `model`: the ones the catalog lists for it
 * (`effort` is the one Nest sets today).
 */
export interface Options {
  readonly effort?: Effort | undefined;
}

/** An entry as a run's log keeps it. */
export const EntrySchema = Schema.Union([
  Schema.String,
  Schema.Struct({ model: Schema.String, effort: Schema.optional(Schema.String) }),
]);

export interface ModelRef {
  /** `harness/model`: what failover, cooling and the logs name it by. */
  readonly ref: string;
  readonly harness: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

export const parse = (entry: Entry): Effect.Effect<ModelRef, InvalidModel> => {
  const ref = typeof entry === "string" ? entry : entry.model;
  const effort = typeof entry === "string" ? undefined : entry.effort;
  const slash = ref.indexOf("/");
  if (ref.trim() === "" || slash === 0) {
    return Effect.fail(new InvalidModel({ ref }));
  }
  return Effect.succeed(
    slash === -1
      ? { ref, harness: ref, model: undefined, effort }
      : { ref, harness: ref.slice(0, slash), model: ref.slice(slash + 1) || undefined, effort },
  );
};

/** The entry a model ref came from, to record it. */
export const entryOf = (model: ModelRef): Entry =>
  model.effort === undefined ? model.ref : { model: model.ref, effort: model.effort };

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/** Whether `have` has every word of `want`, as often: `opus 5` does not cover `opus 5 5`. */
const covers = (have: ReadonlyArray<string>, want: ReadonlyArray<string>) => {
  const left = [...have];
  return want.every((word) => {
    const at = left.indexOf(word);
    if (at === -1) {
      return false;
    }
    left.splice(at, 1);
    return true;
  });
};

/**
 * The one of `items` that `wanted` names, by the names each has: one of its names, whatever the
 * case; else the same words (`opus-5.5` for `Opus 5.5`); else the one item with a name that has
 * every word of it (`sonnet` for `claude-sonnet-5`). `undefined` when none is, or when several
 * are.
 */
export const findNamed = <A>(
  items: ReadonlyArray<A>,
  namesOf: (item: A) => ReadonlyArray<string>,
  wanted: string,
): A | undefined => {
  const lower = wanted.toLowerCase();
  const exact = items.find((item) => namesOf(item).some((name) => name.toLowerCase() === lower));
  if (exact !== undefined) {
    return exact;
  }
  const want = words(wanted);
  if (want.length === 0) {
    return undefined;
  }
  const same = items.filter((item) =>
    namesOf(item).some((name) => words(name).join(" ") === want.join(" ")),
  );
  const found =
    same.length > 0
      ? same
      : items.filter((item) => namesOf(item).some((name) => covers(words(name), want)));
  return found.length === 1 ? found[0] : undefined;
};

export const Attempt = Schema.Struct({
  model: Schema.String,
  /**
   * The failure's kind; `cooling` for a model skipped after a usage limit, `access` for one whose
   * harness cannot hold the run's access, `unknown_harness` for one whose harness Nest does not
   * have (it was removed since the dispatch, or the worker was never given it).
   */
  kind: Schema.Union([FailureKind, Schema.Literals(["cooling", "access", "unknown_harness"])]),
  /** The failure's message, which is built from its fields alone. */
  reason: Schema.String,
  /** The failure itself, with its own cause: for logs, not for a client. */
  cause: Schema.optional(Schema.Defect()),
});
export type Attempt = typeof Attempt.Type;

/** Every model of the list failed; `attempts` says how, in order. */
export class ModelsExhausted extends Schema.TaggedError<ModelsExhausted>()("ModelsExhausted", {
  attempts: Schema.Array(Attempt),
}) {
  override get message(): string {
    return `No model could answer:\n${this.attempts
      .map(({ model, kind, reason }) => `  ${model}: ${kind}: ${reason}`)
      .join("\n")}`;
  }
}

export class Failover extends Context.Service<
  Failover,
  {
    /**
     * Runs `attempt` on the first model of `models` that can answer. A model that fails with a
     * usage limit, a missing login or a provider error gives way to the next; a cancelled turn
     * and every other error are the caller's, and fail as they are.
     */
    readonly run: <M extends ModelRef, A, E, R>(
      models: ReadonlyArray<M>,
      attempt: (model: M) => Effect.Effect<A, E | HarnessError, R>,
      onFailover?: (from: string, to: string, reason: string) => void,
    ) => Effect.Effect<A, E | HarnessError | ModelsExhausted, R>;
    /**
     * When every model of the list is cooling after a usage limit: the time (epoch
     * milliseconds, by `Clock`) the first of them is ready again. `undefined` while one is ready.
     */
    readonly cooling: (models: ReadonlyArray<ModelRef>) => Effect.Effect<number | undefined>;
  }
>()("nest/Models/Failover") {}

/**
 * How long a model that hit its usage limit is skipped for, when the harness gave no reset
 * time.
 */
export const COOLDOWN_MILLIS = 5 * 60_000;

/** The longest a reported reset time is believed: past it, a reset time is taken as wrong. */
export const MAX_COOLDOWN_MILLIS = 7 * 24 * 60 * 60_000;

/**
 * Until when a model that hit its usage limit at `now` cools: its reset time when the harness
 * reported a sane one (in the future, at most `MAX_COOLDOWN_MILLIS` away), else `cooldownMillis`.
 */
export const coolUntil = (
  now: number,
  resetsAt: number | undefined,
  cooldownMillis: number,
): number => {
  const reset = resetsAt === undefined ? Number.NaN : resetsAt * 1000;
  if (!Number.isFinite(reset) || reset <= now) {
    return now + cooldownMillis;
  }
  return Math.min(reset, now + MAX_COOLDOWN_MILLIS);
};
