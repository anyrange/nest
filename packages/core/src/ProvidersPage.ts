// A settings page of providers, whole: every provider with how it is, its account, its
// models and its sign-in, beside the lists of models and the favourites; and the
// changes such a page makes, as data, so that a host has one read and one write to pass on. All of
// it is there apart as well (`Nest.providers`, `catalog`, `auth`, `models`).
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import * as Auth from "./Auth.ts";
import * as Catalog from "./Catalog.ts";
import { Cooldown } from "./Cooldowns.ts";
import * as Harness from "./Harness.ts";
import type * as Models from "./Models.ts";
import * as ProviderRecord from "./ProviderRecord.ts";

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
 * How a provider is: `ready`, `signed_out`, `not_installed`, `off` (a person switched it off),
 * `checking` (it has not answered yet what it is), or `failed`, which has its reason in `message`.
 */
export const Status = Schema.Literals([
  "ready",
  "signed_out",
  "not_installed",
  "failed",
  "off",
  "checking",
]);
export type Status = typeof Status.Type;

export const Provider = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.optional(Schema.String),
  source: ProviderRecord.Provider.fields.source,
  /** The agent of the registry it was added from, with its icon. */
  from: Schema.optional(ProviderRecord.From),
  enabled: Schema.Boolean,
  status: Status,
  message: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  /** Whether its program can be installed, or updated, from the page (`install`). */
  canInstall: Schema.Boolean,
  /** The newer version its program can be brought to. */
  update: Schema.optional(Schema.String),
  /**
   * What a person can run in a terminal in place of `install`, where it is not installed or there is
   * an `update`.
   */
  installCommand: Schema.optional(Schema.String),
  account: Schema.optional(Harness.Account),
  models: Schema.Array(Model),
  /** The id of the one it runs on when none is named. */
  defaultModel: Schema.optional(Schema.String),
  /** Its sign-in; left out for one that is off. */
  signIn: Schema.optional(Auth.State),
  /** The settings of how it runs that may be changed. */
  fields: Schema.Array(ProviderRecord.Field),
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  home: Schema.optional(Schema.String),
  accountHome: Schema.optional(Schema.String),
  signInMethod: Schema.optional(Schema.String),
  env: Schema.Record(Schema.String, ProviderRecord.EnvValue),
  /** Its accent, `#rrggbb`. */
  color: Schema.optional(Schema.String),
  /** The order a person put its models in, by the names it has for them: `models` is in it. */
  modelOrder: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The models a person left out and those they added, as they are saved: `models` has none of them
   * while the provider has not said what it is. An older Nest does not say.
   */
  hiddenModels: Schema.optional(Schema.Array(Schema.String)),
  customModels: Schema.optional(Schema.Array(ProviderRecord.CustomModel)),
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

/** Those this Nest knows: one on another machine, older or newer, may keep others. */
const Takes = Schema.Array(Schema.String).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderRecord.Common),
    SchemaTransformation.transform({
      decode: (names): ReadonlyArray<ProviderRecord.Common> =>
        names.filter(Schema.is(ProviderRecord.Common)),
      encode: (names) => names,
    }),
  ),
);

export const Page = Schema.Struct({
  providers: Schema.Array(Provider),
  /** What there may be more of. */
  kinds: Schema.Array(ProviderRecord.Kind),
  lineups: Schema.Array(Lineup),
  favorites: Schema.Array(Schema.String),
  /** What is passed over after a limit, and until when. */
  cooldowns: Schema.Array(Cooldown),
  /** The settings of every provider this Nest keeps, beside those in a provider's `fields`. */
  takes: Schema.optional(Takes),
  /**
   * When all of them were last asked what they are, as an ISO 8601 time: none has said it longer
   * ago. Left out while one has not said it yet, and when none is on.
   */
  checkedAt: Schema.optional(Schema.String),
});
export type Page = typeof Page.Type;

const id = Schema.String;

/** What a page does, one at a time. */
export const Change = Schema.Union([
  Schema.Struct({ type: Schema.Literal("add"), id, settings: ProviderRecord.Added }),
  /** Adds an agent the registry has, by its id there (`Nest.providers.registry`). */
  Schema.Struct({ type: Schema.Literal("add-from-registry"), agent: Schema.String }),
  /** Installs its program, or brings it to its newest version. */
  Schema.Struct({ type: Schema.Literal("install"), id }),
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

export interface Install {
  /** The newer version there is. */
  readonly update: string | undefined;
  /** The line that installs or updates it, where there is something to do. */
  readonly command: string | undefined;
}

export interface Parts {
  readonly providers: ReadonlyArray<ProviderRecord.Provider>;
  readonly kinds: ReadonlyArray<ProviderRecord.Kind>;
  readonly catalog: ReadonlyArray<Catalog.Entry>;
  /** The providers that have not answered yet what they are. */
  readonly asking: ReadonlySet<string>;
  readonly signIns: ReadonlyArray<Auth.State>;
  /** The plans that were read with their usage, by the provider. */
  readonly plans: ReadonlyMap<string, string>;
  /** The providers whose program can be installed, with what there is to do about it. */
  readonly installs: ReadonlyMap<string, Install>;
  readonly lineups: Readonly<Record<string, ReadonlyArray<Models.Entry>>>;
  readonly favorites: ReadonlyArray<string>;
  readonly cooldowns: ReadonlyArray<Cooldown>;
}

const statusOf = (
  provider: ProviderRecord.Provider,
  entry: Catalog.Entry | undefined,
  asking: boolean,
): { readonly status: Status; readonly message?: string } => {
  if (!provider.enabled) {
    return { status: "off" };
  }
  if (provider.problem !== undefined) {
    return { status: "failed", message: provider.problem };
  }
  if (asking) {
    return { status: "checking" };
  }
  if (entry === undefined) {
    return { status: "failed", message: "It could not be asked what it is." };
  }
  return entry.unavailable === undefined
    ? { status: "ready" }
    : { status: entry.unavailable.reason, message: entry.unavailable.message };
};

/** When the one asked longest ago was: ISO times of one zone are in order as text. */
const checkedAtOf = ({ asking, catalog }: Parts): string | undefined =>
  asking.size > 0 ? undefined : catalog.map(({ checkedAt }) => checkedAt).toSorted()[0];

/** Who a provider is signed in as, with the plan its usage tells where the account does not. */
const accountOf = (parts: Parts, entry: Catalog.Entry | undefined): Harness.Account | undefined => {
  const plan = parts.plans.get(entry?.name ?? "");
  return entry === undefined ||
    entry.auth === "signed_out" ||
    plan === undefined ||
    entry.account?.plan !== undefined
    ? entry?.account
    : { ...entry.account, plan };
};

/** The page of what Nest has of each: one that is off has what was set up, and no more. */
export const pageOf = (parts: Parts): Page => ({
  takes: ProviderRecord.COMMON,
  ...(checkedAtOf(parts) === undefined ? {} : { checkedAt: checkedAtOf(parts) }),
  providers: parts.providers.map((provider): Provider => {
    const { id: name, label, problem: _, ...rest } = provider;
    const entry = parts.catalog.find((each) => each.name === name);
    const { update, command: installCommand } = parts.installs.get(name) ?? {};
    const account = accountOf(parts, entry);
    const signIn = parts.signIns.find((each) => each.harness === name);
    return {
      ...rest,
      id: name,
      // One the host's code gave has its name from its harness.
      name: label === name ? (entry?.label ?? label) : label,
      ...statusOf(provider, entry, parts.asking.has(name)),
      ...(entry?.version === undefined ? {} : { version: entry.version }),
      canInstall: parts.installs.has(name),
      ...(update === undefined ? {} : { update }),
      ...(installCommand === undefined ? {} : { installCommand }),
      ...(account === undefined ? {} : { account }),
      models: (entry?.models ?? []).map((model) => modelOf(name, model)),
      ...(entry?.defaultModel === undefined ? {} : { defaultModel: Catalog.defaultRef(entry) }),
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
