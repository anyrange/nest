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

/** The value of a model's setting: a choice's `id`, on or off, or a number. */
export const OptionValue = Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]);
export type OptionValue = typeof OptionValue.Type;

/**
 * A model's settings, as a dispatch gives them beside `model`: the ones the catalog lists for it.
 * The common ones have a name of their own, and `extra` has any other by the `id` the catalog
 * gives it.
 */
export interface Options {
  readonly effort?: Effort | undefined;
  /** The mode its session works in, as its harness names its modes (`plan`). */
  readonly mode?: string | undefined;
  /** Faster answers from the same model, where its harness sells them. */
  readonly fastMode?: boolean | undefined;
  /** The provider's service tier, as it names it (`flex`, `priority`). */
  readonly serviceTier?: string | undefined;
  /** Whether the model thinks before it answers, where that is on or off. */
  readonly thinking?: boolean | undefined;
  readonly extra?: Readonly<Record<string, OptionValue>> | undefined;
}

/** `Options`, as a request or a log has them. */
export const OptionsSchema = Schema.Struct({
  effort: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  fastMode: Schema.optional(Schema.Boolean),
  serviceTier: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.Boolean),
  extra: Schema.optional(Schema.Record(Schema.String, OptionValue)),
});

/**
 * The settings of `options` that have an `id` of their own, by it, as a session is given them:
 * all but the effort, which goes with the model, and the mode, which is the session's.
 */
export const settingsOf = (
  options: Options | undefined,
): Readonly<Record<string, OptionValue>> | undefined => {
  if (options === undefined) {
    return undefined;
  }
  const settings = {
    ...options.extra,
    ...(options.fastMode === undefined ? {} : { fastMode: options.fastMode }),
    ...(options.serviceTier === undefined ? {} : { serviceTier: options.serviceTier }),
    ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
  };
  return Object.keys(settings).length === 0 ? undefined : settings;
};

/** An entry as a run's log keeps it. */
export const EntrySchema = Schema.Union([
  Schema.String,
  Schema.Struct({ model: Schema.String, effort: Schema.optional(Schema.String) }),
]);

/** A failover list, tried in order, or the name of one that is saved (`Nest.models`). */
export type List = ReadonlyArray<Entry> | string;

/** `List`, as a request or a schedule has it. */
export const ListSchema = Schema.Union([
  Schema.String.check(Schema.isMinLength(1)),
  Schema.Array(EntrySchema),
]);

export interface ModelRef {
  /** `harness/model`: what failover, cooling and the logs name it by. */
  readonly ref: string;
  readonly harness: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** An entry's `harness/model`, without its effort. */
export const refOf = (entry: Entry): string => (typeof entry === "string" ? entry : entry.model);

/** The harness a ref names: what is before its `/`, or all of it. */
export const harnessOf = (ref: string): string => ref.split("/", 1)[0] ?? ref;

export const parse = (entry: Entry): Effect.Effect<ModelRef, InvalidModel> => {
  const ref = refOf(entry);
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

/** What a limit of the whole account cools: every model of the harness signed in with it. */
export const accountRef = (harness: string): string => `${harness}/*`;

/**
 * Whether a plan's window is the whole account's (`five_hour`, `seven_day`, `monthly`), rather
 * than a model's own week (`seven_day_opus`).
 */
export const isAccountWindow = (window: string): boolean =>
  !window.startsWith("seven_day_") || window === "seven_day_oauth_apps";

/** Whether a plan's window counts what a model uses: every one of the account's, and its own. */
export const windowCovers = (window: string, model: string | undefined): boolean =>
  isAccountWindow(window) ||
  (model !== undefined && covers(words(model), words(window.slice("seven_day_".length))));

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
  /** Until when a model that hit its usage limit is passed over, as an ISO 8601 time. */
  until: Schema.optional(Schema.String),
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

/** The longest a model cools, whatever its reset time, or `cooldownMillis`, says. */
export const MAX_COOLDOWN_MILLIS = 7 * 24 * 60 * 60_000;

/**
 * Until when a model that hit its usage limit at `now` cools: its reset time where the harness
 * reported one in the future, else `cooldownMillis`; at most `MAX_COOLDOWN_MILLIS` away.
 */
export const coolUntil = (
  now: number,
  resetsAt: number | undefined,
  cooldownMillis: number,
): number => {
  const reset = resetsAt === undefined ? Number.NaN : resetsAt * 1000;
  return Math.min(
    Number.isFinite(reset) && reset > now ? reset : now + cooldownMillis,
    now + MAX_COOLDOWN_MILLIS,
  );
};
