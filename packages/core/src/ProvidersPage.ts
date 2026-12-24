// A settings page of providers, whole: every provider with how it is, its account, what is left of
// its plan, its models and its sign-in, beside the lists of models and the favourites; and the
// changes such a page makes, as data, so that a host has one read and one write to pass on. All of
// it is there apart as well (`Nest.providers`, `catalog`, `usage.limits`, `auth`, `models`).
import * as Schema from "effect/Schema";

import * as Auth from "./Auth.ts";
import type * as Catalog from "./Catalog.ts";
import { Cooldown } from "./Cooldowns.ts";
import * as Harness from "./Harness.ts";
import type * as Limits from "./Limits.ts";
import type * as Models from "./Models.ts";
import * as ProviderRecord from "./ProviderRecord.ts";

/** One of a plan's windows, as a meter of it is drawn. */
export const Window = Schema.Struct({
  id: Schema.String,
  /** `Session`, `Weekly`, `Weekly, Opus`. */
  label: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(Schema.String),
  /** How long it is, where its id says. */
  lengthMs: Schema.optional(Schema.Number),
});
export type Window = typeof Window.Type;

/** A model, as a picker has it. */
export const Model = Schema.Struct({
  /** Its ref: `harness/model`. */
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  /** A person left it out of the pickers. */
  hidden: Schema.Boolean,
  /** A person added it: its harness does not list it. */
  custom: Schema.Boolean,
  contextWindow: Schema.optional(Schema.Number),
  /** How hard it can think, from the least to the most; none where it cannot be told. */
  efforts: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  defaultEffort: Schema.optional(Schema.String),
});
export type Model = typeof Model.Type;

/**
 * How a provider is: `ready`, `signed_out`, `not_installed`, `off` (a person switched it off), or
 * `failed`, which has its reason in `message`.
 */
export const Status = Schema.Literals(["ready", "signed_out", "not_installed", "failed", "off"]);
export type Status = typeof Status.Type;

export const Provider = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.optional(Schema.String),
  source: ProviderRecord.Provider.fields.source,
  enabled: Schema.Boolean,
  status: Status,
  message: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  account: Schema.optional(Harness.Account),
  /** What is left of its plan, as it was last read. */
  limits: Schema.Array(Window),
  models: Schema.Array(Model),
  /** Its sign-in; left out for one that is off. */
  signIn: Schema.optional(Auth.State),
  /** The settings of how it runs that may be changed. */
  fields: Schema.Array(ProviderRecord.Field),
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  home: Schema.optional(Schema.String),
  env: Schema.Record(Schema.String, ProviderRecord.EnvValue),
  switchAt: Schema.optional(Schema.Number),
});
export type Provider = typeof Provider.Type;

/** A model of a list, with the effort it runs at, where one is set. */
export const Pick = Schema.Struct({
  model: Schema.String,
  effort: Schema.optional(Schema.String),
});
export type Pick = typeof Pick.Type;

export const Lineup = Schema.Struct({ name: Schema.String, models: Schema.Array(Pick) });
export type Lineup = typeof Lineup.Type;

export const Page = Schema.Struct({
  providers: Schema.Array(Provider),
  /** What there may be more of. */
  kinds: Schema.Array(ProviderRecord.Kind),
  lineups: Schema.Array(Lineup),
  favorites: Schema.Array(Schema.String),
  /** What is passed over after a limit, and until when. */
  cooldowns: Schema.Array(Cooldown),
});
export type Page = typeof Page.Type;

const id = Schema.String;

/** What a page does, one at a time. */
export const Change = Schema.Union([
  Schema.Struct({ type: Schema.Literal("add"), id, settings: ProviderRecord.Added }),
  Schema.Struct({ type: Schema.Literal("update"), id, changes: ProviderRecord.Changes }),
  Schema.Struct({ type: Schema.Literal("remove"), id }),
  Schema.Struct({ type: Schema.Literal("order"), ids: Schema.Array(Schema.String) }),
  /** Starts it anew and asks it what it is; without an `id`, asks every one. */
  Schema.Struct({ type: Schema.Literal("check"), id: Schema.optional(Schema.String) }),
  /** With no models, the list is removed. */
  Schema.Struct({
    type: Schema.Literal("lineup"),
    name: Schema.String,
    models: Schema.Array(Pick),
  }),
  Schema.Struct({ type: Schema.Literal("favorites"), models: Schema.Array(Schema.String) }),
  /** Ends a cooldown: that model, or every one of the provider, is tried again now. */
  Schema.Struct({ type: Schema.Literal("retry"), ref: Schema.String }),
  Schema.Struct({ ...Auth.SignInOptions.fields, type: Schema.Literal("sign-in"), id }),
  Schema.Struct({ ...Auth.Answer.fields, type: Schema.Literal("answer"), id }),
  Schema.Struct({ type: Schema.Literal("cancel"), id }),
  Schema.Struct({ type: Schema.Literal("sign-out"), id }),
]);
export type Change = typeof Change.Type;

const HOUR = 3_600_000;
const WINDOWS: Readonly<Record<string, { readonly label: string; readonly lengthMs?: number }>> = {
  five_hour: { label: "Session", lengthMs: 5 * HOUR },
  seven_day: { label: "Weekly", lengthMs: 7 * 24 * HOUR },
  monthly: { label: "Monthly" },
};
const WEEKLY = "seven_day_";

const words = (name: string) => {
  const text = name.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** A plan's window by a name for a person, and how long it is. */
export const windowOf = (window: Harness.UsageWindow): Window => {
  const { label, ...rest } = window;
  if (window.id.startsWith(WEEKLY)) {
    return {
      ...rest,
      label: `Weekly, ${label ?? words(window.id.slice(WEEKLY.length))}`,
      lengthMs: 7 * 24 * HOUR,
    };
  }
  const known = Object.hasOwn(WINDOWS, window.id) ? WINDOWS[window.id] : undefined;
  return { ...rest, ...known, label: label ?? known?.label ?? words(window.id) };
};

const modelOf = (harness: string, model: Harness.ModelInfo): Model => {
  const levels = model.options.find(
    ({ id: name, role }) => role === "reasoning" || name === "effort",
  );
  return {
    id: `${harness}/${model.id}`,
    name: model.label,
    ...(model.description === undefined ? {} : { description: model.description }),
    hidden: model.hidden === true,
    custom: model.custom === true,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    efforts: (levels?.values ?? []).map(({ id: value, label }) => ({ id: value, label })),
    ...(typeof levels?.default === "string" ? { defaultEffort: levels.default } : {}),
  };
};

const pickOf = (entry: Models.Entry): Pick =>
  typeof entry === "string" ? { model: entry } : entry;

export interface Parts {
  readonly providers: ReadonlyArray<ProviderRecord.Provider>;
  readonly kinds: ReadonlyArray<ProviderRecord.Kind>;
  readonly catalog: ReadonlyArray<Catalog.Entry>;
  readonly limits: ReadonlyArray<Limits.Limits>;
  readonly signIns: ReadonlyArray<Auth.State>;
  readonly lineups: Readonly<Record<string, ReadonlyArray<Models.Entry>>>;
  readonly favorites: ReadonlyArray<string>;
  readonly cooldowns: ReadonlyArray<Cooldown>;
}

const statusOf = (
  provider: ProviderRecord.Provider,
  entry: Catalog.Entry | undefined,
): { readonly status: Status; readonly message?: string } => {
  if (!provider.enabled) {
    return { status: "off" };
  }
  if (provider.problem !== undefined) {
    return { status: "failed", message: provider.problem };
  }
  if (entry === undefined) {
    return { status: "failed", message: "It could not be asked what it is." };
  }
  return entry.unavailable === undefined
    ? { status: "ready" }
    : { status: entry.unavailable.reason, message: entry.unavailable.message };
};

/** The page of what Nest has of each: one that is off has what was set up, and no more. */
export const pageOf = (parts: Parts): Page => ({
  providers: parts.providers.map((provider): Provider => {
    const {
      id: name,
      label,
      problem: _,
      hiddenModels: _hidden,
      customModels: _own,
      ...rest
    } = provider;
    const entry = parts.catalog.find((each) => each.name === name);
    const usage = parts.limits.find((each) => each.harness === name)?.usage;
    const signIn = parts.signIns.find((each) => each.harness === name);
    return {
      ...rest,
      id: name,
      name: label,
      ...statusOf(provider, entry),
      ...(entry?.version === undefined ? {} : { version: entry.version }),
      ...(entry?.account === undefined ? {} : { account: entry.account }),
      limits: usage?.available === true ? usage.windows.map(windowOf) : [],
      models: (entry?.models ?? []).map((model) => modelOf(name, model)),
      ...(signIn === undefined ? {} : { signIn }),
    };
  }),
  kinds: parts.kinds,
  lineups: Object.entries(parts.lineups).map(([name, models]) => ({
    name,
    models: models.map(pickOf),
  })),
  favorites: parts.favorites,
  cooldowns: parts.cooldowns,
});
