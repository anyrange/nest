// The harnesses a person set up (`ProviderRecord`), kept in the store and made real in each process
// on it: added ones, the built-in ones run another way, those switched off, and their order. The
// harnesses the host gives in code stay as it gave them, beneath: what a person set goes over them,
// and taking it away brings them back.
//
// A process looks at the store before it dispatches, runs, lists or signs in (`sync`), so what
// another one changed is there by then; a harness whose connection did not change is left alone.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as Catalog from "./Catalog.ts";
import type { InvalidOptions, UnknownProvider } from "./Errors.ts";
import type * as Harness from "./Harness.ts";
import * as Harnesses from "./Harnesses.ts";
import * as Record_ from "./ProviderRecord.ts";
import type { Added, Changes, Field, Kind, Provider, Saved } from "./ProviderRecord.ts";
import * as Models from "./Models.ts";
import * as Settings from "./Settings.ts";
import type * as Store from "./Store.ts";

const PREFIX = "providers/";
const ORDER = "provider-order";
const CONTEXTS = "context-windows/";
const Order = Schema.Array(Schema.String);

export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", {
  reason: Schema.Literals([
    /** There is no provider, or no kind of one, by that name. */
    "not_found",
    "unknown_kind",
    /** Another has the name, or it is not one. */
    "taken",
    "bad_name",
    /** What it was given does not fit what it is. */
    "invalid",
    /** The host gave Nest nowhere to keep a secret, or it could not be kept. */
    "no_secrets",
    "secret_failed",
    /** Its program could not be installed or updated, or the registry of agents did not answer. */
    "install_failed",
  ]),
  provider: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type Failure = ProviderError | Store.StoreError;

/**
 * The program a kind of provider runs, as it is put on this machine. `command` is what the person
 * gave in place of the usual one. What it rejects with is told to the person.
 */
export interface Program {
  /** The newest version there is; `undefined` where that cannot be told. */
  readonly latest: (command: string | undefined) => Promise<string | undefined>;
  /** Installs it where it is not there, and otherwise brings it to its newest version. */
  readonly install: (command: string | undefined) => Promise<void>;
  /** The line a person can run in a terminal to do the same; `undefined` where there is none. */
  readonly manual?: (command: string | undefined) => Promise<string | undefined>;
}

/** A place that has agents a person may add. What it rejects with is told to the person. */
export interface Registry {
  readonly list: () => Promise<ReadonlyArray<Record_.ListedAgent>>;
  /**
   * How one is run, by the kind `acp`, once it is on this machine as far as it has to be; at its
   * newest version each time. `undefined` when there is none by that id. `inUse` is the commands
   * the providers made from it run now: an older version one of them is on has to stay.
   */
  readonly resolve: (
    id: string,
    inUse?: ReadonlyArray<string>,
  ) => Promise<
    | {
        readonly agent: Record_.ListedAgent;
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly env: Readonly<Record<string, string>>;
      }
    | undefined
  >;
  /** Takes away what `resolve` put on this machine. */
  readonly remove?: (id: string) => Promise<void>;
}

/** How a provider runs, as its kind makes a harness of it: the secrets are read. */
export interface Connection {
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly home?: string | undefined;
  readonly accountHome?: string | undefined;
  readonly signInMethod?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** A kind of provider, by its name in `Nest.Options.providerKinds`. */
export interface KindDefinition {
  readonly label: string;
  /** The settings it takes. */
  readonly fields: ReadonlyArray<Field>;
  /** Those it does not run without. */
  readonly required?: ReadonlyArray<Field>;
  /**
   * The words a form has for its settings (a label, a placeholder), and the options of its
   * `signInMethod`: another value than one of those is refused.
   */
  readonly form?: ReadonlyArray<Record_.FormField>;
  /**
   * What is wrong with these settings, told to the person, before they are kept: `undefined` when
   * nothing is. It is not given the variables, some of which are secret.
   */
  readonly check?: (settings: Omit<Connection, "env">) => Promise<string | undefined>;
  readonly make: (connection: Connection) => Harness.Definition;
  /** Its program, where Nest may install and update it. */
  readonly program?: Program;
}

/**
 * Where the host keeps secrets: the system's keychain, a secret manager, an encrypted file. Nest
 * keeps the reference alone. `env:NAME` is always a variable of Nest's own process.
 */
export interface Secrets {
  readonly get: (reference: string) => Effect.Effect<string | undefined, unknown>;
  /** Left out, a person can give a reference and not a value. */
  readonly set?: (reference: string, value: string) => Effect.Effect<void, unknown>;
  readonly remove?: (reference: string) => Effect.Effect<void, unknown>;
}

/** `Secrets` without Effect, for the plain API: what it throws or rejects with is a failure. */
export interface PlainSecrets {
  /** The secret of a reference; `undefined` when there is none. `env:NAME` never gets here. */
  readonly get: (reference: string) => Promise<string | undefined> | string | undefined;
  /** Keeps one. Left out, a provider's secret may be given as a reference alone. */
  readonly set?: (reference: string, value: string) => Promise<void> | void;
  /** Forgets one no provider names any more. */
  readonly remove?: (reference: string) => Promise<void> | void;
}

/** What a secret store answers, as an Effect, whichever shape it is of. */
const answerOf = <A>(ask: () => Effect.Effect<A, unknown> | Promise<A> | A) =>
  Effect.flatten(
    Effect.tryPromise(async () => {
      const answer = ask();
      return Effect.isEffect(answer) ? answer : Effect.succeed(await answer);
    }),
  );

/** A host's secret store in one shape: its own methods, called on it. */
export const secretsOf = (given: PlainSecrets | Secrets): Secrets => ({
  get: (reference) => answerOf(() => given.get(reference)),
  ...(given.set === undefined
    ? {}
    : { set: (reference, value) => answerOf(() => given.set?.(reference, value)) }),
  ...(given.remove === undefined
    ? {}
    : { remove: (reference) => answerOf(() => given.remove?.(reference)) }),
});

/** The secret of a reference: a variable of this process (`env:NAME`), or the host's. */
export const readSecret = (
  secrets: Secrets | undefined,
  reference: string,
): Effect.Effect<string | undefined> =>
  reference.startsWith("env:")
    ? Effect.sync(() => process.env[reference.slice("env:".length)])
    : (secrets?.get(reference) ?? Effect.succeed(undefined)).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning(`Nest: the secret ${reference} could not be read`, cause),
            undefined,
          ),
        ),
      );

export interface Service {
  /** The kinds there may be more of. */
  readonly kinds: ReadonlyArray<Kind>;
  /** Every provider, in order, those switched off too. */
  readonly list: Effect.Effect<ReadonlyArray<Provider>, Store.StoreError>;
  readonly add: (
    id: string,
    settings: Added,
    from?: Record_.From,
  ) => Effect.Effect<Provider, ProviderError | Store.StoreError>;
  readonly update: (
    id: string,
    changes: Changes,
    from?: Record_.From,
  ) => Effect.Effect<Provider, ProviderError | Store.StoreError>;
  /** Removes an added one; one of the host's, or a built-in one, is as it was given again. */
  readonly remove: (id: string) => Effect.Effect<void, ProviderError | Store.StoreError>;
  /** The order they are listed and looked through in: those left out come after. */
  readonly reorder: (ids: ReadonlyArray<string>) => Effect.Effect<void, Store.StoreError>;
  /** Reads its secrets again and starts it anew, for its next run. */
  readonly restart: (id: string) => Effect.Effect<void, ProviderError | Store.StoreError>;

  /** Makes the harnesses of this process what the store says. */
  readonly sync: Effect.Effect<void, Store.StoreError>;
  /** `Harnesses.set` and `remove`, by the host's code: what a person set stays over it. */
  readonly setBase: (
    name: string,
    definition: Harness.Definition,
  ) => Effect.Effect<void, InvalidOptions | Store.StoreError>;
  readonly removeBase: (name: string) => Effect.Effect<void, UnknownProvider | Store.StoreError>;
  /** What a person set, over what a harness says of itself. */
  readonly overlay: (entry: Catalog.Entry) => Catalog.Entry;
  readonly labelOf: (id: string) => string | undefined;
  /** Notes the context window a run on a model had, for the catalog. */
  readonly noteContext: (model: Models.ModelRef, size: number) => Effect.Effect<void>;
}

export interface Options {
  readonly harnesses: Harnesses.Harnesses;
  readonly store: Store.Store["Service"];
  /** The harnesses the host gave, with the built-in ones. */
  readonly given: ReadonlyMap<string, Harness.Definition>;
  readonly kinds: Readonly<Record<string, KindDefinition>>;
  readonly secrets: PlainSecrets | Secrets | undefined;
  /**
   * Runs after a harness was replaced or removed; `connection` when how it connects changed, so
   * that what its account had used up says nothing of the one there now.
   */
  readonly onChanged: (id: string, connection: boolean) => Effect.Effect<void>;
}

/** The settings only some kinds take. */
const FIELDS = Record_.Field.literals;

/** Of a record, the settings its harness is made from, but for its variables. */
const connectionOf = (record: Saved): Omit<Connection, "env"> => {
  const { command, args, home, accountHome, signInMethod } = record;
  return {
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args }),
    ...(home === undefined ? {} : { home }),
    ...(accountHome === undefined ? {} : { accountHome }),
    ...(signInMethod === undefined ? {} : { signInMethod }),
  };
};

/** Models in the order a person gave: those it leaves out after, as they were. */
const arranged = (
  models: ReadonlyArray<Harness.ModelInfo>,
  order: ReadonlyArray<string> = [],
): ReadonlyArray<Harness.ModelInfo> => {
  const places = new Map(order.map((id, place) => [id, place]));
  const placeOf = ({ id }: Harness.ModelInfo) => places.get(id) ?? places.size;
  return places.size === 0 ? models : models.toSorted((a, b) => placeOf(a) - placeOf(b));
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether a person added it, and did not only set something of one that was there. */
const isAdded = (record: Saved | undefined) => record?.kind !== undefined;

/** Where a value typed for a provider's variable is kept in the host's secret store. */
const referenceOf = (id: string, name: string) => `nest/${id}/${name}`;

const fail = (reason: ProviderError["reason"], provider: string, detail: string) =>
  new ProviderError({ reason, provider, detail });

/** Has the host's secret store do something; what it says goes to the cause, not the person. */
const withSecrets = (id: string, effect: Effect.Effect<void, unknown>) =>
  Effect.mapError(
    effect,
    (cause) =>
      new ProviderError({
        reason: "secret_failed",
        provider: id,
        detail: "The secret could not be kept.",
        cause,
      }),
  );

const notFound = (id: string) => fail("not_found", id, `There is no provider ${id}.`);

const isColor = Schema.is(Record_.Color);
const decodeChanges = Schema.decodeUnknownEffect(Record_.Changes);

/** A record without the settings that say nothing. */
const compact = (saved: Saved): Saved => {
  const entries = Object.entries(saved).filter(
    ([key, value]) =>
      value !== undefined &&
      value !== null &&
      !(key === "enabled" && value === true) &&
      !(Array.isArray(value) && value.length === 0) &&
      !(key === "env" && Object.keys(value).length === 0),
  );
  return Object.fromEntries(entries) as Saved;
};

/** What a harness is made from: compared, to leave one that did not change alone. */
interface Wanted {
  /** Whether it is made of what a person set, not as the host gave it. */
  readonly saved: boolean;
  /** Goes up each time it is to be made anew. */
  readonly revision: number;
  readonly connection: string;
  /** Where its sessions are: a home of the account's own (`accountHome`) shares them. */
  readonly home: string;
}

export const make = Effect.fnUntraced(function* (options: Options) {
  const { harnesses, store, kinds, onChanged } = options;
  const secrets = options.secrets === undefined ? undefined : secretsOf(options.secrets);
  const lock = yield* Semaphore.make(1);
  /** What the host's code gave, and how often each was given: every time is a replacement. */
  const base = new Map(options.given);
  const revisions = new Map<string, number>();
  /** What each harness there now was made from. */
  const applied = new Map<string, Wanted>();
  const problems = new Map<string, string>();
  let saved: ReadonlyMap<string, Saved> = new Map();
  let contexts: ReadonlyMap<string, number> = new Map();
  /** What the store said last, as text: nothing is done while it says the same. */
  let seen = "";

  const isBuiltin = (id: string) => {
    const definition = base.get(id);
    return definition !== undefined && Harnesses.isFallback(definition);
  };
  /** What a provider is, where a person may set up how it runs. */
  const kindOf = (id: string, record: Saved | undefined): string | undefined => {
    const kind = !base.has(id) ? record?.kind : isBuiltin(id) ? id : undefined;
    return kind !== undefined && Object.hasOwn(kinds, kind) ? kind : undefined;
  };

  /** What the harness of `id` is to be made from; `undefined` for none. */
  const wantedOf = (id: string, record: Saved | undefined): Wanted | undefined => {
    if (record?.enabled === false) {
      return undefined;
    }
    const revision = revisions.get(id) ?? 0;
    const kind = kindOf(id, record);
    const set = FIELDS.map((field) => record?.[field]);
    const runs = kind !== undefined && (!base.has(id) || set.some((each) => each !== undefined));
    if (!runs && !base.has(id)) {
      return undefined;
    }
    return {
      saved: runs,
      revision,
      connection: runs ? JSON.stringify([kind, ...set]) : "",
      home: JSON.stringify([kind, record?.home]),
    };
  };
  for (const id of base.keys()) {
    const wanted = wantedOf(id, undefined);
    if (wanted !== undefined) {
      applied.set(id, wanted);
    }
  }

  const definitionOf = Effect.fnUntraced(function* (id: string, record: Saved | undefined) {
    const kind = kinds[kindOf(id, record) ?? ""];
    if (record === undefined || kind === undefined || wantedOf(id, record)?.saved !== true) {
      return base.get(id);
    }
    const env: Record<string, string> = {};
    for (const [name, given] of Object.entries(record.env ?? {})) {
      if ("value" in given) {
        env[name] = given.value;
        continue;
      }
      const value = yield* readSecret(secrets, given.secret);
      if (value === undefined) {
        problems.set(
          id,
          given.secret.startsWith("env:")
            ? `${name} is to be ${given.secret.slice("env:".length)}, which is not set where Nest runs.`
            : `The secret of ${name} could not be read: enter it again.`,
        );
        return undefined;
      }
      env[name] = value;
    }
    const definition = kind.make({
      ...connectionOf(record),
      ...(Object.keys(env).length === 0 ? {} : { env }),
    });
    // A built-in one keeps its place after the host's.
    return isBuiltin(id) ? Harnesses.fallback(definition) : definition;
  });

  /** Makes the harness of `id` what it is to be, and tells when anything changed. */
  const apply = Effect.fnUntraced(function* (id: string) {
    const record = saved.get(id);
    const wanted = wantedOf(id, record);
    const before = applied.get(id);
    if (
      before?.saved === wanted?.saved &&
      before?.revision === wanted?.revision &&
      before?.connection === wanted?.connection
    ) {
      return;
    }
    problems.delete(id);
    if (record?.kind !== undefined && !base.has(id) && kindOf(id, record) === undefined) {
      problems.set(id, `This Nest knows no kind of provider named ${record.kind}.`);
    }
    const definition = wanted === undefined ? undefined : yield* definitionOf(id, record);
    if (wanted === undefined) {
      applied.delete(id);
    } else {
      applied.set(id, wanted);
    }
    if (definition !== undefined) {
      yield* (
        harnesses
          // At the same home it finds the sessions it had there.
          .set(id, definition, { goesOn: before !== undefined && before.home === wanted?.home })
          .pipe(Effect.catch((error) => Effect.sync(() => problems.set(id, error.message))))
      );
    } else if (harnesses.current(id) !== undefined) {
      yield* Effect.ignore(harnesses.remove(id));
    }
    yield* onChanged(id, before?.connection !== wanted?.connection);
  });

  const idsIn = (order: ReadonlyArray<string>): ReadonlyArray<string> => {
    const known = [
      ...[...base.keys()].filter((id) => !isBuiltin(id)),
      ...[...base.keys()].filter(isBuiltin),
      ...[...saved.keys()].filter((id) => isAdded(saved.get(id))),
    ];
    return [...new Set([...order.filter((id) => known.includes(id)), ...known])];
  };
  let order: ReadonlyArray<string> = [];

  const applyAll = Effect.gen(function* () {
    for (const id of new Set([...base.keys(), ...saved.keys(), ...applied.keys()])) {
      yield* apply(id);
    }
    harnesses.arrange(saved.size === 0 && order.length === 0 ? undefined : idsIn(order));
  });

  const syncNow = Effect.gen(function* () {
    const rows = yield* Effect.all([
      store.settings.list(PREFIX),
      store.settings.list(ORDER),
      store.settings.list(CONTEXTS),
    ]);
    const text = JSON.stringify(rows);
    if (text === seen) {
      return;
    }
    saved = new Map(
      [...(yield* Settings.all(store, PREFIX, Record_.Saved))].toSorted(
        ([, a], [, b]) => (a.addedAt ?? 0) - (b.addedAt ?? 0),
      ),
    );
    order = Option.getOrElse(yield* Settings.get(store, ORDER, Order), () => []);
    contexts = yield* Settings.all(store, CONTEXTS, Schema.Number);
    yield* applyAll;
    seen = text;
  });
  const sync = Effect.uninterruptible(syncNow).pipe(lock.withPermits(1));

  const providerOf = (id: string): Provider => {
    const record = saved.get(id) ?? {};
    const kind = kindOf(id, record);
    const definition = kind === undefined ? undefined : kinds[kind];
    const problem = problems.get(id);
    return {
      id,
      source: base.has(id) ? (isBuiltin(id) ? "built-in" : "code") : "added",
      enabled: record.enabled !== false,
      fields: definition?.fields ?? [],
      label: record.label ?? definition?.label ?? id,
      env: record.env ?? {},
      hiddenModels: record.hiddenModels ?? [],
      customModels: record.customModels ?? [],
      ...(kind === undefined ? {} : { kind }),
      ...(record.from === undefined ? {} : { from: record.from }),
      ...(problem === undefined ? {} : { problem }),
      ...connectionOf(record),
      ...(record.color === undefined ? {} : { color: record.color }),
      ...(record.modelOrder === undefined ? {} : { modelOrder: record.modelOrder }),
    };
  };

  const known = (id: string) => base.has(id) || isAdded(saved.get(id));

  /** Forgets the values typed for a provider's variables that no variable names any more. */
  const forget = (id: string, before: Saved | undefined, after: Saved | undefined) =>
    Effect.forEach(
      Object.entries(before?.env ?? {}),
      ([name, value]) => {
        const reference = referenceOf(id, name);
        const now = after?.env?.[name];
        return "secret" in value &&
          value.secret === reference &&
          !(now !== undefined && "secret" in now && now.secret === reference)
          ? Effect.ignore(secrets?.remove?.(reference) ?? Effect.void)
          : Effect.void;
      },
      { discard: true },
    );

  /**
   * The settings a record has after `changes`, and what keeps the secrets given among them: for
   * once nothing else can refuse the change.
   */
  const changed = Effect.fnUntraced(function* (id: string, before: Saved, given: Changes) {
    if (typeof given.color === "string" && !isColor(given.color)) {
      return yield* fail("invalid", id, "A color is six hexadecimal digits after a #: #d97757.");
    }
    const changes = yield* decodeChanges(given).pipe(
      // Not what the schema says of it: it quotes what it was given, which may be a secret.
      Effect.mapError(() => fail("invalid", id, "The settings are not ones a provider takes.")),
    );
    const { env, ...rest } = changes;
    const kind = kindOf(id, before);
    const definition = kind === undefined ? undefined : kinds[kind];
    const fields = definition?.fields ?? [];
    for (const field of FIELDS) {
      if (changes[field] !== undefined && changes[field] !== null && !fields.includes(field)) {
        return yield* fail(
          "invalid",
          id,
          kind === undefined
            ? `${id} is set up in the host's code: its ${field} cannot be changed here.`
            : `${definition?.label ?? kind} takes no ${field}.`,
        );
      }
    }
    const ways = definition?.form?.find(({ field }) => field === "signInMethod")?.options;
    const way = changes.signInMethod;
    if (typeof way === "string" && ways?.every((option) => option.id !== way) === true) {
      return yield* fail(
        "invalid",
        id,
        `${definition?.label ?? id} is not signed in by ${way}. Ways: ${ways.map((option) => option.id).join(", ")}.`,
      );
    }
    const settings = connectionOf(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `compact` drops every `null`.
      compact({ ...before, ...rest } as Saved),
    );
    const isChanged = FIELDS.some((field) => field !== "env" && changes[field] !== undefined);
    const wrong = isChanged
      ? yield* Effect.tryPromise({
          try: async () => definition?.check?.(settings),
          catch: () => fail("invalid", id, "The settings could not be checked."),
        })
      : undefined;
    if (wrong !== undefined) {
      return yield* fail("invalid", id, wrong);
    }
    const next: Record<string, Record_.EnvValue> = { ...before.env };
    const typed: Array<Effect.Effect<void, ProviderError>> = [];
    for (const [name, value] of Object.entries(env ?? {})) {
      if (!VARIABLE.test(name)) {
        return yield* fail("invalid", id, `"${name}" is not the name of a variable.`);
      }
      if (value === null) {
        delete next[name];
      } else if (typeof value === "string") {
        next[name] = { value };
      } else if ("secret" in value) {
        next[name] = { secret: value.secret, changedAt: Date.now() };
      } else {
        if (secrets?.set === undefined) {
          return yield* fail(
            "no_secrets",
            id,
            "This app has nowhere to keep a secret: give Nest `secrets` with a `set`, or name a variable of its environment (env:NAME).",
          );
        }
        const reference = referenceOf(id, name);
        typed.push(withSecrets(id, secrets.set(reference, value.secretValue)));
        next[name] = { secret: reference, changedAt: Date.now() };
      }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `compact` drops every `null`.
    const after = compact({ ...before, ...rest, env: next } as Saved);
    for (const field of definition?.required ?? []) {
      if (after[field] === undefined) {
        return yield* fail("invalid", id, `${definition?.label ?? id} needs a ${field}.`);
      }
    }
    return { after, keepSecrets: Effect.all(typed, { discard: true }) };
  });

  /**
   * Writes a record in the place of `before`, which another process may have changed since it was
   * read: then nothing is written, and it answers `false`.
   */
  const replace = (id: string, before: Saved | undefined, after: Saved) =>
    store.transaction((tx) =>
      Effect.gen(function* () {
        const now = yield* Settings.get(tx, PREFIX + id, Record_.Saved);
        if (JSON.stringify(Option.getOrUndefined(now)) !== JSON.stringify(before)) {
          return false;
        }
        yield* Object.keys(after).length === 0
          ? tx.settings.clear(PREFIX + id)
          : tx.settings.set(PREFIX + id, after);
        return true;
      }),
    );

  /** Now, or after the last one when that was this very moment. */
  const addedNow = () =>
    Math.max(Date.now(), ...[...saved.values()].map(({ addedAt = 0 }) => addedAt + 1));

  const add: Service["add"] = Effect.fn("Nest.providers.add")(
    function* (id, { kind, ...given }, from) {
      yield* syncNow;
      if (!NAME.test(id)) {
        return yield* fail(
          "bad_name",
          id,
          `"${id}" is not a name for a provider: use letters, digits, ., _ and -.`,
        );
      }
      if (known(id)) {
        return yield* fail("taken", id, `There is a provider ${id} already.`);
      }
      if (!Object.hasOwn(kinds, kind)) {
        return yield* fail(
          "unknown_kind",
          id,
          `There is no kind of provider ${kind}. Kinds: ${Object.keys(kinds).join(", ") || "none"}.`,
        );
      }
      const first: Saved = { kind, addedAt: addedNow(), ...(from === undefined ? {} : { from }) };
      const { after, keepSecrets } = yield* changed(id, first, given);
      yield* keepSecrets;
      // What is left of one that the host's code no longer gives makes way.
      const left = saved.get(id);
      if (!(yield* replace(id, left, after))) {
        return yield* fail("taken", id, `There is a provider ${id} already.`);
      }
      yield* forget(id, left, after);
      yield* syncNow;
      return providerOf(id);
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const updated = Effect.fnUntraced(function* (
    id: string,
    changes: Changes,
    from: Record_.From | undefined,
  ): Effect.fn.Return<Provider, ProviderError | Store.StoreError> {
    yield* syncNow;
    if (!known(id)) {
      return yield* notFound(id);
    }
    const before = saved.get(id);
    const as = { ...before, ...(from === undefined ? {} : { from }) };
    const { after, keepSecrets } = yield* changed(id, as, changes);
    yield* keepSecrets;
    if (!(yield* replace(id, before, after))) {
      yield* forget(id, after, before);
      return yield* updated(id, changes, from);
    }
    yield* forget(id, before, after);
    yield* syncNow;
    return providerOf(id);
  });
  const update: Service["update"] = Effect.fn("Nest.providers.update")(
    updated,
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const remove: Service["remove"] = Effect.fn("Nest.providers.remove")(
    function* (id) {
      yield* syncNow;
      if (!known(id)) {
        return yield* notFound(id);
      }
      yield* store.transaction((tx) => tx.settings.clear(PREFIX + id));
      yield* forget(id, saved.get(id), undefined);
      yield* syncNow;
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const restart: Service["restart"] = Effect.fn("Nest.providers.restart")(
    function* (id) {
      yield* syncNow;
      if (!known(id)) {
        return yield* notFound(id);
      }
      revisions.set(id, (revisions.get(id) ?? 0) + 1);
      yield* applyAll;
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const service: Service = {
    kinds: Object.entries(kinds).map(([id, { label, fields, required = [], form }]) => ({
      id,
      label,
      fields,
      required,
      ...(form === undefined ? {} : { form }),
    })),
    list: Effect.andThen(
      sync,
      Effect.sync(() => idsIn(order).map(providerOf)),
    ),
    add,
    update,
    remove,
    reorder: (ids) =>
      Effect.andThen(
        store.transaction((tx) => tx.settings.set(ORDER, [...new Set(ids)])),
        sync,
      ),
    restart,
    sync,
    setBase: Effect.fnUntraced(
      function* (name: string, definition: Harness.Definition) {
        yield* Harnesses.check({ [name]: definition });
        base.set(name, definition);
        // Another one, wherever it keeps its sessions.
        const before = applied.get(name);
        if (before !== undefined) {
          applied.set(name, { ...before, home: "" });
        }
        revisions.set(name, (revisions.get(name) ?? 0) + 1);
        yield* applyAll;
      },
      Effect.uninterruptible,
      lock.withPermits(1),
    ),
    removeBase: Effect.fnUntraced(
      function* (name: string) {
        if (!base.has(name)) {
          // One a person added goes from this process until it is changed; an unknown one fails.
          yield* harnesses.remove(name);
          yield* onChanged(name, true);
          return;
        }
        base.delete(name);
        yield* apply(name);
      },
      Effect.uninterruptible,
      lock.withPermits(1),
    ),
    overlay: (entry) => {
      const record = saved.get(entry.name);
      const kind = kindOf(entry.name, record);
      const hidden = new Set(record?.hiddenModels);
      const listed = new Set(entry.models.map(({ id }) => id));
      const custom = (record?.customModels ?? []).filter(({ id }) => !listed.has(id));
      const models = [
        ...entry.models,
        ...custom.map(({ id, label }) => ({ id, label: label ?? id, options: [], custom: true })),
      ].map((model: Harness.ModelInfo) => {
        const contextWindow = model.contextWindow ?? contexts.get(`${entry.name}/${model.id}`);
        return {
          ...model,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(hidden.has(model.id) ? { hidden: true } : {}),
        };
      });
      return {
        ...entry,
        label: record?.label ?? entry.label,
        ...(kind === undefined ? {} : { kind }),
        models: arranged(models, record?.modelOrder),
      };
    },
    labelOf: (id) => saved.get(id)?.label,
    noteContext: (model, size) => {
      const key = Models.keyOf(model);
      return contexts.get(key) === size
        ? Effect.void
        : store
            .transaction((tx) => tx.settings.set(CONTEXTS + key, size))
            .pipe(Effect.andThen(sync), Effect.ignore);
    },
  };
  // As it was left: added ones are there from the start.
  yield* sync;
  return service;
});
