// Lists of models saved by name, each tried in order: `default`, which a dispatch that names no
// model runs on, and any a host has a use for (`router`, `reviewer`). A dispatch, an agent or Nest's
// options name one where they would give the list itself. The one saved default model
// (`Nest.defaultModel`) is the first of the list `default`.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Models from "./Models.ts";
import * as Settings from "./Settings.ts";
import type * as Store from "./Store.ts";

const PREFIX = "models/";

/** The list a dispatch that names no model runs on. */
export const DEFAULT = "default";

export const isName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);

/** A list as it is kept. `options` are the settings, beside the effort, that go with each model. */
export const Lineup = Schema.Struct({
  models: Schema.Array(Models.EntrySchema),
  options: Schema.optional(Models.OptionsSchema),
});
export type Lineup = typeof Lineup.Type;

/** The model a dispatch runs on when nothing else names one, as someone saved it. */
export const DefaultModel = Schema.Struct({
  /** `harness/model`, or a harness's name for its own default. */
  model: Schema.String,
  options: Schema.optional(Models.OptionsSchema),
});
export type DefaultModel = typeof DefaultModel.Type;

type Reads = Pick<Store.Reads, "settings">;
type Writes = Pick<Store.Tx, "settings">;

export const get = (reads: Reads, name: string) => Settings.get(reads, PREFIX + name, Lineup);

/** A list's models as they are shown: each with the effort it would run at, where one is set. */
const entriesOf = ({ models, options }: Lineup): ReadonlyArray<Models.Entry> => {
  const effort = options?.effort;
  return effort === undefined
    ? models
    : models.map((entry) =>
        typeof entry === "string" ? { model: entry, effort } : { effort, ...entry },
      );
};

/** The models of one saved list. */
export const read = (reads: Reads, name: string) =>
  Effect.map(get(reads, name), Option.map(entriesOf));

/** The models of every saved list, by its name. */
export const all = (
  reads: Reads,
): Effect.Effect<Readonly<Record<string, ReadonlyArray<Models.Entry>>>, Store.StoreError> =>
  Effect.map(Settings.all(reads, PREFIX, Lineup), (lists) =>
    Object.fromEntries([...lists].map(([name, lineup]) => [name, entriesOf(lineup)])),
  );

export const set = (tx: Writes, name: string, lineup: Lineup) =>
  tx.settings.set(PREFIX + name, lineup);

export const clear = (tx: Writes, name: string) => tx.settings.clear(PREFIX + name);

/** The first model of the list `default`, with its settings. */
export const defaultModel = (reads: Reads) =>
  Effect.map(
    get(reads, DEFAULT),
    Option.flatMap(({ models: [first], options }): Option.Option<DefaultModel> => {
      if (first === undefined) {
        return Option.none();
      }
      const effort = typeof first === "string" ? undefined : first.effort;
      const all = effort === undefined ? options : { ...options, effort };
      return Option.some({
        model: typeof first === "string" ? first : first.model,
        ...(all === undefined ? {} : { options: all }),
      });
    }),
  );

const FAVORITES = "favorites";
const Refs = Schema.Array(Schema.String);

/** The models a person marked, as `harness/model`, in the order they did. */
export const favorites = (reads: Reads): Effect.Effect<ReadonlyArray<string>, Store.StoreError> =>
  Effect.map(
    Settings.get(reads, FAVORITES, Refs),
    Option.getOrElse((): ReadonlyArray<string> => []),
  );

export const setFavorites = (tx: Writes, refs: ReadonlyArray<string>) =>
  tx.settings.set(FAVORITES, [...new Set(refs)]);
