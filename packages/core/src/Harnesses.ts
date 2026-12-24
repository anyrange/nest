// The harnesses Nest runs on, by the names models use. Each is built the first time something
// needs it (a run on it, a dispatch that checks its access, the catalog), once, in Nest's scope,
// and shared by all of them: a harness nothing asks for costs nothing, and the code of one that
// loads lazily (the built-in ones `nest` gives) is not even loaded.
//
// They may change while Nest runs: one is added, replaced or removed (`set`, `remove`). Whatever
// uses a harness holds it for a scope (`use`): a run for as long as it runs, a session until it
// closes, the catalog while it asks. One that was replaced or removed is given to no one new, and
// stops when the last to hold it lets go. One whose sign-in changed is replaced by itself, built
// anew (`renew`): its processes may hold the old sign-in.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { InvalidOptions, UnknownHarness } from "./Errors.ts";
import * as Harness from "./Harness.ts";

/**
 * The harnesses Nest was given, by name: a definition, or `false` for a built-in one turned off.
 */
export type Given = Readonly<Record<string, Harness.Definition | false>>;

/** A harness as some scope holds it: it does not stop before that scope closes. */
export interface Held {
  readonly harness: Harness.Harness;
  /** Which one it is: another one by the same name has another slot. */
  readonly slot: Slot;
  /** Holds it for another scope too, from within one that holds it. */
  readonly keep: Effect.Effect<void, never, Scope.Scope>;
}

/** One harness by its name, from when it is set to when it is replaced or removed. */
export interface Slot {
  /** Holds it for the caller's scope, built on first use; fails once it has stopped. */
  readonly use: Effect.Effect<Held, UnknownHarness, Scope.Scope>;
  /** Whether it was replaced or removed. */
  readonly retired: () => boolean;
  /** Notes that a session of it was opened for a thread. */
  readonly opened: (thread: string, session: string) => void;
  /**
   * Whether a thread's last session by its name may be gone on with on it. One that took the name
   * over while Nest runs goes on only in those it opened itself: another command, or another
   * account, may lack the other's, or take its ID for one of its own. One that had the name first
   * may have any, from before Nest started too.
   */
  readonly owns: (thread: string, session: string) => boolean;
}

export interface Harnesses {
  /**
   * Their names now, in order: those the host gave, as it gave them, then the built-in ones it
   * did not name. The order a dispatch with no model looks for one in.
   */
  readonly names: () => ReadonlyArray<string>;
  /** The one of that name now. */
  readonly current: (name: string) => Slot | undefined;
  /** Holds the harness of that name, as it is now, for the caller's scope. */
  readonly use: (name: string) => Effect.Effect<Held, UnknownHarness, Scope.Scope>;
  /**
   * Adds a harness after those the host gave, or replaces the one of its name in its place (a
   * built-in one becomes the host's, unless the definition is a `fallback`). Waits for the one it
   * replaced to stop when no one holds it. `goesOn`: it keeps its sessions where that one did, so
   * they are its own too (`Slot.owns`).
   */
  readonly set: (
    name: string,
    definition: Harness.Definition,
    options?: { readonly goesOn?: boolean },
  ) => Effect.Effect<void, InvalidOptions>;
  /** Removes the harness of that name. Waits for it to stop when no one holds it. */
  readonly remove: (name: string) => Effect.Effect<void, UnknownHarness>;
  /**
   * Replaces a harness by the same definition, built anew, in its place: the sessions of the one
   * before are its own too (`Slot.owns`). Gives the one there now; `undefined`, and does nothing,
   * when `slot` was itself replaced or removed.
   */
  readonly renew: (slot: Slot) => Effect.Effect<Slot | undefined>;
  /** Has `names` give those in `order` first; `undefined` for the order they were given in. */
  readonly arrange: (order: ReadonlyArray<string> | undefined) => void;
}

// The definitions the host did not give: `nest`'s built-in ones, which come after its own.
const fallbacks = new WeakSet<Harness.Definition>();

/** Marks a definition as one the host did not give: it comes after those it did. */
export const fallback = (definition: Harness.Definition): Harness.Definition => {
  fallbacks.add(definition);
  return definition;
};

/** Whether a definition is one the host did not give. */
export const isFallback = (definition: Harness.Definition): boolean => fallbacks.has(definition);

/** The definitions, checked, with those turned off (`false`) left out. */
export const check = (
  given: Given | undefined,
): Effect.Effect<ReadonlyMap<string, Harness.Definition>, InvalidOptions> =>
  Effect.gen(function* () {
    const definitions = new Map<string, Harness.Definition>();
    for (const [name, definition] of Object.entries(given ?? {})) {
      if (definition === false) {
        continue;
      }
      if (!Harness.isDefinition(definition)) {
        return yield* new InvalidOptions({ reason: "not_a_harness", name });
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        return yield* new InvalidOptions({ reason: "bad_harness_name", name });
      }
      definitions.set(name, definition);
    }
    return definitions;
  });

/**
 * The harnesses of these definitions, each built when first asked for, in a scope of the
 * caller's made now: a harness built late still closes in the place of `make`, after what was
 * made after it (the worker's runs, which still use its processes as they stop).
 */
export const make = Effect.fnUntraced(function* (
  definitions: ReadonlyMap<string, Harness.Definition>,
) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const services = yield* Effect.context<Harness.Services>();

  interface Entry extends Slot {
    readonly name: string;
    readonly definition: Harness.Definition;
    /** The last session opened for each thread, when another had the name before. */
    readonly sessions: Map<string, string> | undefined;
    /** Takes it out of use: it stops now when no one holds it, else with the last who does. */
    readonly retire: Effect.Effect<void>;
  }
  // The host's own, then the built-in ones it did not name.
  const own = new Map<string, Entry>();
  const builtin = new Map<string, Entry>();
  /** Every name a harness has had here, removed ones too. */
  const named = new Set<string>();
  let arranged: ReadonlyArray<string> = [];
  const names = () => {
    const all = [...own.keys(), ...builtin.keys()];
    return arranged.length === 0
      ? all
      : [...new Set([...arranged.filter((name) => all.includes(name)), ...all])];
  };
  const current = (name: string) => own.get(name) ?? builtin.get(name);
  const unknown = (name: string) => new UnknownHarness({ harness: name, known: names() });

  const slotOf = Effect.fnUntraced(function* (
    name: string,
    definition: Harness.Definition,
    /** The one it goes on from: the same harness, whose sessions it may go on with. */
    before?: Entry,
  ) {
    const slotScope = yield* Scope.fork(scope);
    const sessions =
      before !== undefined
        ? before.sessions
        : named.has(name)
          ? new Map<string, string>()
          : undefined;
    named.add(name);
    const built = yield* Effect.cached(
      // Its own scope inside: `services` holds the caller's scope too.
      Harness.build(definition).pipe(Scope.provide(slotScope), Effect.provideContext(services)),
    );
    let users = 0;
    let retired = false;
    const stopIfUnused = Effect.suspend(() =>
      retired && users === 0 ? Scope.close(slotScope, Exit.void) : Effect.void,
    );
    const keep = Effect.acquireRelease(
      Effect.sync(() => {
        users += 1;
      }),
      () =>
        Effect.suspend(() => {
          users -= 1;
          return stopIfUnused;
        }),
    );
    const entry: Entry = {
      name,
      definition,
      sessions,
      retired: () => retired,
      opened: (thread, session) => {
        sessions?.set(thread, session);
      },
      owns: (thread, session) => sessions === undefined || sessions.get(thread) === session,
      use: Effect.suspend(() =>
        retired && users === 0
          ? Effect.fail(unknown(name))
          : Effect.map(Effect.andThen(keep, built), (harness) => ({ harness, slot: entry, keep })),
      ),
      retire: Effect.suspend(() => {
        retired = true;
        return stopIfUnused;
      }),
    };
    return entry;
  });

  for (const [name, definition] of definitions) {
    (fallbacks.has(definition) ? builtin : own).set(name, yield* slotOf(name, definition));
  }

  const harnesses: Harnesses = {
    names,
    current,
    use: (name) => Effect.suspend(() => current(name)?.use ?? Effect.fail(unknown(name))),
    set: Effect.fnUntraced(function* (
      name: string,
      definition: Harness.Definition,
      { goesOn = false }: { readonly goesOn?: boolean } = {},
    ) {
      if (!Harness.isDefinition(definition)) {
        return yield* new InvalidOptions({ reason: "not_a_harness", name });
      }
      yield* check({ [name]: definition });
      const replaced = current(name);
      const entry = yield* slotOf(name, definition, goesOn ? replaced : undefined);
      const [to, from] = fallbacks.has(definition) ? [builtin, own] : [own, builtin];
      to.set(name, entry);
      from.delete(name);
      if (replaced !== undefined) {
        yield* replaced.retire;
      }
    }, Effect.uninterruptible),
    remove: (name) =>
      Effect.suspend(() => {
        const removed = current(name);
        if (removed === undefined) {
          return Effect.fail(unknown(name));
        }
        own.delete(name);
        builtin.delete(name);
        return removed.retire;
      }).pipe(Effect.uninterruptible),
    renew: Effect.fnUntraced(function* (slot: Slot) {
      const before = [...own.values(), ...builtin.values()].find((entry) => entry === slot);
      if (before === undefined) {
        return undefined;
      }
      const entry = yield* slotOf(before.name, before.definition, before);
      const all = own.get(before.name) === before ? own : builtin;
      // Replaced or removed as the new one was made: that one is there to stay.
      if (all.get(before.name) !== before) {
        yield* entry.retire;
        return undefined;
      }
      all.set(before.name, entry);
      yield* before.retire;
      return entry;
    }, Effect.uninterruptible),
    arrange: (order) => {
      arranged = order ?? [];
    },
  };
  return harnesses;
});
