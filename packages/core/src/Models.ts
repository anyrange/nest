// A model is a selection: the provider that runs it (a name in Nest's `providers`), the model as
// that provider names it, and its settings, such as
// `{ provider: "claude", model: "claude-sonnet-5-6", options: { effort: "high" } }`. A run has an
// ordered list of them, and failover walks it.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { HarnessError } from "./Harness.ts";
import { FailureKind } from "./Harness.ts";

const Name = Schema.String.check(Schema.isMinLength(1));

/** The value of a model's setting: a choice's `id`, on or off, or a number. */
export const OptionValue = Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]);
export type OptionValue = typeof OptionValue.Type;

/** A model's settings by the `id` the catalog gives each: `{ effort: "high", fastMode: true }`. */
export const Options = Schema.Record(Schema.String, OptionValue);
export type Options = typeof Options.Type;

/** What `model` is for the provider's own default, whichever that is when the run starts. */
export const DEFAULT = "default";

/** A model to run on, as every dispatch, record, event and list of the catalog has it. */
export const ModelSelection = Schema.Struct({
  /** The provider, by its name in Nest: `claude`, `codex`, or a name of the host's. */
  provider: Name,
  /** The model as its provider names it, or `default` for the provider's own. */
  model: Name,
  /** Its settings. One left out is the model's own default, as the catalog has it. */
  options: Schema.optional(Options),
});
export type ModelSelection = typeof ModelSelection.Type;

/** What a dispatch, a preset or Nest runs on: a model, a failover list, or a saved list by name. */
export const Choice = Schema.Union([
  ModelSelection,
  Schema.Array(ModelSelection),
  Schema.Struct({ list: Name }),
]);
export type Choice = typeof Choice.Type;

export const isSavedList = (choice: Choice): choice is { readonly list: string } =>
  "list" in choice;

/** The models a choice names itself, in order. */
export const listOf = (
  choice: Exclude<Choice, { readonly list: string }>,
): ReadonlyArray<ModelSelection> => ("provider" in choice ? [choice] : choice);

/** A selection as failover and a session take it. */
export interface ModelRef {
  readonly provider: string;
  /** `undefined` for the provider's own default. */
  readonly model: string | undefined;
  readonly options: Options | undefined;
}

export const refOf = ({ provider, model, options }: ModelSelection): ModelRef => ({
  provider,
  model: model === DEFAULT ? undefined : model,
  options: options === undefined || Object.keys(options).length === 0 ? undefined : options,
});

/** The selection a ref is of, to record it. */
export const selectionOf = ({ provider, model, options }: ModelRef): ModelSelection => ({
  provider,
  model: model ?? DEFAULT,
  ...(options === undefined ? {} : { options }),
});

/** A model without its settings. */
export const withoutOptions = ({ provider, model }: ModelSelection): ModelSelection => ({
  provider,
  model,
});

/** One text for a provider's model: what cooldowns and sums are kept by, and a message names. */
export const keyOf = ({ provider, model }: Pick<ModelRef, "provider" | "model">): string =>
  model === undefined || model === DEFAULT ? provider : `${provider}/${model}`;

/** Whether two selections are of the same model, whatever their settings. */
export const sameModel = (
  a: Pick<ModelRef, "provider" | "model">,
  b: Pick<ModelRef, "provider" | "model">,
): boolean => keyOf(a) === keyOf(b);

const isText = (value: OptionValue | undefined): value is string => typeof value === "string";

/** The effort among a model's settings, which a harness is given with the model. */
export const effortOf = (options: Options | undefined): string | undefined => {
  const effort = options?.["effort"];
  return isText(effort) ? effort : undefined;
};

/** A model's settings but for its effort, as a session is given them; `undefined` for none. */
export const settingsOf = (options: Options | undefined): Options | undefined => {
  if (options === undefined) {
    return undefined;
  }
  const { effort: _effort, ...rest } = options;
  return Object.keys(rest).length === 0 ? undefined : rest;
};

/**
 * What is typed for a model where a person types one (the CLI's `--model`): `provider/model`, or a
 * provider's name alone for its default. `undefined` for anything else. No API takes it.
 */
export const parse = (text: string): ModelSelection | undefined => {
  const slash = text.indexOf("/");
  if (text.trim() === "" || slash === 0 || slash === text.length - 1) {
    return undefined;
  }
  return slash === -1
    ? { provider: text, model: DEFAULT }
    : { provider: text.slice(0, slash), model: text.slice(slash + 1) };
};

/** What a limit of the whole account cools: every model of the provider signed in with it. */
export const accountKey = (provider: string): string => `${provider}/*`;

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
 * case; else the same words (`opus-5.6` for `Opus 5.6`); else the one item with a name that has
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
  model: ModelSelection,
  /**
   * The failure's kind; `cooling` for a model skipped after a usage limit, `access` for one whose
   * provider cannot hold the run's access, `unknown_provider` for one whose provider Nest does not
   * have (it was removed since the dispatch, or the worker was never given it).
   */
  kind: Schema.Union([FailureKind, Schema.Literals(["cooling", "access", "unknown_provider"])]),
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
      .map(({ model, kind, reason }) => `  ${keyOf(model)}: ${kind}: ${reason}`)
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
