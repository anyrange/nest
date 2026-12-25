// What Nest's harnesses are and can run, without a model turn: for each, whether it is installed
// and signed in, why it cannot run otherwise, its models with their settings (what a product
// draws a model picker from), its capabilities, and the access it holds. Each harness says what it
// can of itself (`Harness.discover`), and the catalog keeps the answer for a while and asks again
// when told to.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import type { UnknownProvider } from "./Errors.ts";
import * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Models from "./Models.ts";

/** One harness as the catalog has it. */
export const Entry = Schema.Struct({
  /** Its name in Nest: what a model selection names as its `provider`. */
  name: Schema.String,
  /** What it is: `Claude Code`, `Codex`, `Pi`, or the command. */
  label: Schema.String,
  /** What kind of provider it is (`claude`), where a person may set up how it runs (`providers`). */
  kind: Schema.optional(Schema.String),
  /** Whether it can run now: installed, not known to be signed out, and it answered. */
  available: Schema.Boolean,
  /** Why it cannot run, when it cannot. */
  unavailable: Schema.optional(
    Schema.Struct({ reason: Harness.Unavailable, message: Schema.String }),
  ),
  installed: Schema.Boolean,
  version: Schema.optional(Schema.String),
  auth: Harness.Auth,
  /** The account it is signed in with, where it says. Nest gives it to its host alone. */
  account: Schema.optional(Harness.Account),
  models: Schema.Array(Harness.ModelInfo),
  /** The model a ref without one (`claude`) runs, where the harness says. */
  defaultModel: Schema.optional(Schema.String),
  /** How its models were read. */
  source: Harness.ModelsSource,
  /**
   * What it can do (`Harness.Capabilities`). `resume`, `steer` and `attachments` are what its
   * sessions do; left out where only an open session can say.
   */
  capabilities: Schema.Struct({
    structuredOutput: Schema.Boolean,
    nativeSkills: Schema.Boolean,
    inProcessTools: Schema.Boolean,
    /** Whether an agent's `subagents` is carried out (`Harness.Capabilities`). */
    subagents: Schema.Boolean,
    resume: Schema.optional(Schema.Boolean),
    steer: Schema.optional(Schema.Boolean),
    attachments: Schema.optional(Schema.Boolean),
  }),
  /** Every access, whether it holds it and by what. */
  access: Schema.Array(Access.Row),
  /** When it was asked, as an ISO 8601 time. */
  checkedAt: Schema.String,
});
export type Entry = typeof Entry.Type;

export interface ListOptions {
  /** Ask every harness again, rather than answer from what was asked in the last 5 minutes. */
  readonly refresh?: boolean | undefined;
}

export class Catalog extends Context.Service<
  Catalog,
  {
    /** Every harness, in Nest's order (see `Harnesses.names`). Never fails. */
    readonly list: (options?: ListOptions) => Effect.Effect<ReadonlyArray<Entry>>;
    /** One harness by its name; `undefined` for a name Nest does not have. */
    readonly get: (name: string, options?: ListOptions) => Effect.Effect<Entry | undefined>;
  }
>()("nest/Catalog") {}

export interface Options {
  /** How long a harness has to answer. Default 30 seconds. */
  readonly timeout?: Duration.Input | undefined;
  /** Runs each time a harness was asked. */
  readonly onRead?: (() => void) | undefined;
}

/** How long an answer is kept before a harness is asked again. */
const MAX_AGE = Duration.minutes(5);
const DEFAULT_TIMEOUT = Duration.seconds(30);

/** What a harness without `discover` is taken as: there, signed in as far as is known. */
const UNKNOWN: Harness.Discovery = {
  installed: true,
  auth: "unknown",
  models: [],
  source: "none",
};

/** A harness's entry from what it said of itself, at `checkedAt`. */
export const entryOf = (
  name: string,
  harness: Harness.Harness,
  discovery: Harness.Discovery,
  checkedAt: string,
): Entry => {
  const unavailable =
    discovery.unavailable ??
    (!discovery.installed
      ? { reason: "not_installed" as const, message: `${harness.label} is not installed.` }
      : discovery.auth === "signed_out"
        ? { reason: "signed_out" as const, message: `${harness.label} is not signed in.` }
        : undefined);
  return {
    name,
    label: harness.label,
    available: unavailable === undefined,
    ...(unavailable === undefined ? {} : { unavailable }),
    installed: discovery.installed,
    ...(discovery.version === undefined ? {} : { version: discovery.version }),
    auth: discovery.auth,
    ...(discovery.account === undefined ? {} : { account: discovery.account }),
    models: discovery.models,
    ...(discovery.defaultModel === undefined ? {} : { defaultModel: discovery.defaultModel }),
    source: discovery.source,
    capabilities: {
      structuredOutput: harness.capabilities.structuredOutput,
      nativeSkills: harness.capabilities.nativeSkills,
      inProcessTools: harness.capabilities.inProcessTools,
      subagents: harness.capabilities.subagents === true,
      ...(harness.capabilities.resume === undefined ? {} : { resume: harness.capabilities.resume }),
      ...(harness.capabilities.steer === undefined ? {} : { steer: harness.capabilities.steer }),
      ...(harness.capabilities.attachments === undefined
        ? {}
        : { attachments: harness.capabilities.attachments }),
    },
    access: Access.rows(harness.access ?? Access.promptsOnly),
    checkedAt,
  };
};

/** Asks a harness what it is, within `timeout`; never fails. */
const discover = (harness: Harness.Harness, timeout: Duration.Input) =>
  (harness.discover ?? Effect.succeed(UNKNOWN)).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.succeed<Harness.Discovery>({
          ...UNKNOWN,
          unavailable: { reason: "failed", message: `${harness.label} did not answer in time.` },
        }),
    }),
  );

/** The catalog of Nest's harnesses, each built and asked when the catalog is first asked of it. */
export const make = (harnesses: Harnesses.Harnesses, options: Options = {}) => {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  // What each said, by its slot and not its name: one that was replaced is asked again, and what
  // a removed one said goes with it.
  const cached = new WeakMap<
    Harnesses.Slot,
    {
      readonly get: Effect.Effect<Entry, UnknownProvider>;
      readonly invalidate: Effect.Effect<void>;
    }
  >();
  const cachedOf = Effect.fnUntraced(function* (name: string, slot: Harnesses.Slot) {
    const probe = Effect.gen(function* () {
      const { harness } = yield* slot.use;
      const discovery = yield* discover(harness, timeout);
      const now = yield* Clock.currentTimeMillis;
      options.onRead?.();
      return entryOf(name, harness, discovery, new Date(now).toISOString());
    }).pipe(Effect.scoped);
    const known = cached.get(slot);
    if (known !== undefined) {
      return known;
    }
    const [get, invalidate] = yield* Effect.cachedInvalidateWithTTL(probe, MAX_AGE);
    // Another caller may have made it meanwhile.
    const made = cached.get(slot) ?? { get, invalidate };
    cached.set(slot, made);
    return made;
  });

  const one = (name: string, refresh: boolean): Effect.Effect<Entry | undefined> =>
    Effect.suspend(() => {
      const slot = harnesses.current(name);
      if (slot === undefined) {
        return Effect.succeed(undefined);
      }
      return cachedOf(name, slot).pipe(
        Effect.flatMap(({ get, invalidate }) => (refresh ? Effect.andThen(invalidate, get) : get)),
        Effect.orElseSucceed(() => undefined),
        // Replaced or removed while it was asked: the answer is of the one there now.
        Effect.flatMap((entry) =>
          harnesses.current(name) === slot ? Effect.succeed(entry) : one(name, false),
        ),
      );
    });

  return Catalog.of({
    list: (listOptions = {}) =>
      Effect.forEach(harnesses.names(), (name) => one(name, listOptions.refresh === true), {
        concurrency: "unbounded",
      }).pipe(Effect.map((entries) => entries.filter((entry) => entry !== undefined))),
    get: (name, getOptions = {}) => one(name, getOptions.refresh === true),
  });
};

/** The model of an entry by its id or one of its aliases, as they are written. */
export const findModel = (entry: Entry, wanted: string): Harness.ModelInfo | undefined =>
  entry.models.find((model) => model.id === wanted) ??
  entry.models.find((model) => model.aliases?.includes(wanted) === true);

/**
 * The model of an entry that a person means by what they typed (the CLI's `--model`): by its id,
 * label or alias, else by their words (`Models.findNamed`). `undefined` when none is, or when
 * several are.
 */
export const guessModel = (entry: Entry, typed: string): Harness.ModelInfo | undefined =>
  Models.findNamed(
    entry.models,
    (model) => [model.id, model.label, ...(model.aliases ?? [])],
    typed,
  );

/**
 * Whether the catalog can tell what an entry's harness runs: it answered, and listed its
 * models. A harness that lists none takes whatever model it is given.
 */
export const knowsModels = (entry: Entry): boolean => entry.available && entry.models.length > 0;

/** An entry for others than the host: without who it is signed in as. */
export const withoutAccount = ({ account: _account, ...entry }: Entry): Entry => entry;

/** What a provider runs when no model is named: its own default, by its name where it says. */
export const defaultOf = (entry: Entry): Models.ModelSelection => ({
  provider: entry.name,
  model: entry.defaultModel ?? Models.DEFAULT,
});
