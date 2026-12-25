// Lists of models saved by name, each tried in order: `default`, which a dispatch that names no
// model runs on, and any a host has a use for (`router`, `reviewer`). A dispatch, a preset or Nest's
// options name one with `{ list }` where they would give the list itself. The one saved default model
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

/** A list as it is kept. */
export const Lineup = Schema.Struct({ models: Schema.Array(Models.ModelSelection) });
export type Lineup = typeof Lineup.Type;

type Selections = ReadonlyArray<Models.ModelSelection>;
type Reads = Pick<Store.Reads, "settings">;
type Writes = Pick<Store.Tx, "settings">;

/** The models of one saved list. */
export const read = (
  reads: Reads,
  name: string,
): Effect.Effect<Option.Option<Selections>, Store.StoreError> =>
  Effect.map(
    Settings.get(reads, PREFIX + name, Lineup),
    Option.map(({ models }) => models),
  );

/** The models of every saved list, by its name. */
export const all = (
  reads: Reads,
): Effect.Effect<Readonly<Record<string, Selections>>, Store.StoreError> =>
  Effect.map(Settings.all(reads, PREFIX, Lineup), (lists) =>
    Object.fromEntries([...lists].map(([name, { models }]) => [name, models])),
  );

export const set = (tx: Writes, name: string, lineup: Lineup) =>
  tx.settings.set(PREFIX + name, lineup);

export const clear = (tx: Writes, name: string) => tx.settings.clear(PREFIX + name);

/** The first model of the list `default`: what a dispatch runs on when nothing else names one. */
export const defaultModel = (reads: Reads) =>
  Effect.map(
    read(reads, DEFAULT),
    Option.flatMap(([first]) => Option.fromUndefinedOr(first)),
  );

const FAVORITES = "favorites";
const Favorites = Schema.Array(Models.ModelSelection);

/** The models a person marked, in the order they did. */
export const favorites = (reads: Reads): Effect.Effect<Selections, Store.StoreError> =>
  Effect.map(
    Settings.get(reads, FAVORITES, Favorites),
    Option.getOrElse((): Selections => []),
  );

export const setFavorites = (tx: Writes, models: Selections) =>
  tx.settings.set(FAVORITES, [
    ...new Map(models.map((model) => [Models.keyOf(model), Models.withoutOptions(model)])).values(),
  ]);
