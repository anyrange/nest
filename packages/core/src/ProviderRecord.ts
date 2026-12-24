// A provider as a person set it up: a harness by the name models use, with the account, the
// command and the variables it runs with, and what of its models a picker shows. The schemas alone,
// for a client too; `Providers` keeps them in the store and makes harnesses of them.
import * as Schema from "effect/Schema";

/**
 * A variable of a provider's environment as it is kept: its value, or, for one that is secret, the
 * reference the host's secret store knows it by. The store never has a secret itself.
 */
export const EnvValue = Schema.Union([
  Schema.Struct({ value: Schema.String }),
  Schema.Struct({
    /** `env:NAME` for a variable of Nest's own process, else what `secrets` knows it by. */
    secret: Schema.String,
    /** When it was last given, in epoch milliseconds: another process then reads it again. */
    changedAt: Schema.optional(Schema.Number),
  }),
]);
export type EnvValue = typeof EnvValue.Type;

/** A model a person added: one the harness runs and does not list. */
export const CustomModel = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.optional(Schema.String),
});
export type CustomModel = typeof CustomModel.Type;

/** The agent of a registry a provider was added from, at the version it runs. */
export const From = Schema.Struct({
  agent: Schema.String,
  version: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
});
export type From = typeof From.Type;

/** An agent a registry has, for a person to add. */
export const ListedAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  /** The address of its icon. */
  icon: Schema.optional(Schema.String),
  /** What it is run by, or that it is downloaded; left out where there is none for this machine. */
  by: Schema.optional(Schema.Literals(["npx", "uvx", "download"])),
});
export type ListedAgent = typeof ListedAgent.Type;

/** A color as a page has it: `#rrggbb`. */
export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/** What of a kind's settings a person may give: the rest of a form is every provider's. */
export const Field = Schema.Literals([
  "command",
  "args",
  "home",
  "accountHome",
  "signInMethod",
  "env",
]);
export type Field = typeof Field.Type;

/** The settings of every provider, whatever it is and whoever gave it, that a page may offer. */
export const Common = Schema.Literals(["color", "modelOrder", "switchAt"]);
export type Common = typeof Common.Type;
export const COMMON: ReadonlyArray<Common> = Common.literals;

const settings = {
  /** What a person calls it. Default: its kind's name. */
  label: Schema.optional(Schema.String),
  /** Its accent, `#rrggbb`, to tell it from others by. */
  color: Schema.optional(Color),
  /** The program it runs, by name or path. Default: the one on this machine's `PATH`. */
  command: Schema.optional(Schema.String),
  /** The program's arguments, for a kind that takes them. */
  args: Schema.optional(Schema.Array(Schema.String)),
  /** A home of its own for its program, which keeps its account apart from another's. */
  home: Schema.optional(Schema.String),
  /** A home that keeps this account's sign-in alone: all else is the `home`'s, shared with it. */
  accountHome: Schema.optional(Schema.String),
  /** How it is signed in, by the id of one of the options its kind gives (`Kind.form`). */
  signInMethod: Schema.optional(Schema.String),
  /** Models a picker leaves out, by id. One named outright still runs. */
  hiddenModels: Schema.optional(Schema.Array(Schema.String)),
  /** Its models first to last, by id: those left out come after, as the harness lists them. */
  modelOrder: Schema.optional(Schema.Array(Schema.String)),
  customModels: Schema.optional(Schema.Array(CustomModel)),
  /**
   * With this much of its plan left, in percent, or less, a run tries the other models of its list
   * first. Default: it is used until its limit.
   */
  switchAt: Schema.optional(Percent),
} as const;

/** As the store keeps it. What is left out is the default. */
export const Saved = Schema.Struct({
  /** What it is (`claude`, `acp`). Left out for one the host gave, or a built-in one. */
  kind: Schema.optional(Schema.String),
  /** When it was added, in epoch milliseconds: those added are in that order. */
  addedAt: Schema.optional(Schema.Number),
  from: Schema.optional(From),
  enabled: Schema.optional(Schema.Boolean),
  env: Schema.optional(Schema.Record(Schema.String, EnvValue)),
  ...settings,
});
export type Saved = typeof Saved.Type;

/** A provider, as `Nest.providers.list` tells it. The catalog has whether it is there, and signed in. */
export const Provider = Schema.Struct({
  /** Its name: what a model ref names before the `/`. */
  id: Schema.String,
  /** What it is, where a person may set up how it runs. */
  kind: Schema.optional(Schema.String),
  /** `built-in`, given in the host's `code`, or `added` by a person. */
  source: Schema.Literals(["built-in", "code", "added"]),
  /** The agent of the registry it was added from. */
  from: Schema.optional(From),
  enabled: Schema.Boolean,
  /** The settings of how it runs that may be changed: none for one of the host's code. */
  fields: Schema.Array(Field),
  /** Why it cannot run as it is set up, where Nest could not make it. */
  problem: Schema.optional(Schema.String),
  ...settings,
  label: Schema.String,
  env: Schema.Record(Schema.String, EnvValue),
  hiddenModels: Schema.Array(Schema.String),
  customModels: Schema.Array(CustomModel),
});
export type Provider = typeof Provider.Type;

/** What a form says of one setting of a kind. */
export const FormField = Schema.Struct({
  field: Field,
  label: Schema.String,
  description: Schema.optional(Schema.String),
  /** What stands in it while it is empty: what is used then, or an example. */
  placeholder: Schema.optional(Schema.String),
  /** The values there are, for one that is chosen and not typed. */
  options: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  ),
});
export type FormField = typeof FormField.Type;

/** A kind of provider there may be more of: a program Nest can run, with an account of its own. */
export const Kind = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** The settings it takes. */
  fields: Schema.Array(Field),
  /** Those it does not run without. */
  required: Schema.Array(Field),
  /** The words of each setting, as this kind uses it; one that is not here has none of its own. */
  form: Schema.optional(Schema.Array(FormField)),
});
export type Kind = typeof Kind.Type;

/**
 * A variable as it is given: its value; a secret one (`secret(value)`), which goes to the host's
 * secret store; or a reference to one that is there already.
 */
export const EnvInput = Schema.Union([
  Schema.String,
  Schema.Struct({ secretValue: Schema.String }),
  Schema.Struct({ secret: Schema.String }),
]);
export type EnvInput = typeof EnvInput.Type;

/** A value to be kept in the host's secret store, not Nest's. */
export const secret = (value: string): EnvInput => ({ secretValue: value });

const nullable = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

/** What `update` changes: a setting left out stays, and `null` takes it away. */
export const Changes = Schema.Struct({
  label: nullable(Schema.String),
  color: nullable(Color),
  command: nullable(Schema.String),
  args: nullable(Schema.Array(Schema.String)),
  home: nullable(Schema.String),
  accountHome: nullable(Schema.String),
  signInMethod: nullable(Schema.String),
  /** By name: those left out stay. */
  env: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(EnvInput))),
  hiddenModels: nullable(Schema.Array(Schema.String)),
  modelOrder: nullable(Schema.Array(Schema.String)),
  customModels: nullable(Schema.Array(CustomModel)),
  switchAt: nullable(Percent),
  enabled: Schema.optional(Schema.Boolean),
});
export type Changes = typeof Changes.Type;

/** What `add` takes: what it is, and its settings. */
export const Added = Schema.Struct({ ...Changes.fields, kind: Schema.String });
export type Added = typeof Added.Type;
