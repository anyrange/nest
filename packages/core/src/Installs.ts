// Putting providers' programs on this machine and keeping them new (`Nest.providers.install`), and
// adding an agent from a registry of them. What installs one is its kind's (`KindDefinition.program`)
// or the registry's (`Registry`), which the host gives; what is there of it is a provider like any.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type * as Catalog from "./Catalog.ts";
import type { ListedAgent, Provider } from "./ProviderRecord.ts";
import * as Providers from "./Providers.ts";
import type * as Store from "./Store.ts";

const MAX_AGE = 60 * 60_000;

/** A version's numbers: `2.1.358` of `v2.1.358-beta (Claude Code)`. */
const numbersOf = (version: string) =>
  (/\d+(?:\.\d+)*/.exec(version)?.[0] ?? "").split(".").map(Number);

/** Whether `latest` is a later version than `now`. */
export const isNewer = (latest: string, now: string): boolean => {
  const [a, b] = [numbersOf(latest), numbersOf(now)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const [left = 0, right = 0] = [a[index], b[index]];
    if (left !== right) {
      return left > right;
    }
  }
  return false;
};

export interface Options {
  readonly providers: Providers.Service;
  readonly kinds: Readonly<Record<string, Providers.KindDefinition>>;
  readonly registry: Providers.Registry | undefined;
  /** Asks a provider anew what it is, once its program changed. */
  readonly check: (id: string) => Effect.Effect<Catalog.Entry | undefined, Providers.Failure>;
  /** Runs when a newest version was read. */
  readonly onRead: () => void;
}

export interface Service {
  /** The agents the registry has. */
  readonly registry: Effect.Effect<ReadonlyArray<ListedAgent>, Providers.ProviderError>;
  /** Adds one of them, downloaded where it has to be, by a name that is free. */
  readonly addFromRegistry: (agent: string) => Effect.Effect<Provider, Providers.Failure>;
  /** Installs a provider's program, or brings it to its newest version. */
  readonly install: (id: string) => Effect.Effect<Provider, Providers.Failure>;
  /** Whether `install` can do anything for it. */
  readonly canInstall: (provider: Provider) => boolean;
  /**
   * The version a provider's program could be brought to, as it was last read; where it was not
   * read for an hour it is read now, and told of.
   */
  readonly update: (
    provider: Provider,
    entry: Catalog.Entry | undefined,
  ) => Effect.Effect<string | undefined>;
  /** What a person can run to install or update it themselves. */
  readonly manual: (provider: Provider) => Effect.Effect<string | undefined>;
  /** Forgets what was downloaded for a provider that was removed. */
  readonly forget: (provider: Provider) => Effect.Effect<void, Store.StoreError>;
}

const fail = (reason: Providers.ProviderError["reason"], provider: string, detail: string) =>
  new Providers.ProviderError({ reason, provider, detail });

/** What the host's code does; what it rejects with is for the person. */
const ask = <A>(id: string, act: () => Promise<A>) =>
  Effect.tryPromise({
    try: act,
    catch: (cause) =>
      new Providers.ProviderError({
        reason: "install_failed",
        provider: id,
        detail: cause instanceof Error ? cause.message : "It could not be installed.",
        cause,
      }),
  });

export const make = Effect.fnUntraced(function* (options: Options) {
  const { providers, kinds, registry, check, onRead } = options;
  const scope = yield* Effect.scope;
  // One at a time: two package managers at once spoil each other's work.
  const lock = yield* Semaphore.make(1);
  /** The newest versions, by what they are of; `undefined` for one that could not be read. */
  const read = new Map<string, { readonly at: number; readonly version: string | undefined }>();

  const programOf = ({ kind }: Provider) => (kind === undefined ? undefined : kinds[kind]?.program);

  const resolve = Effect.fnUntraced(function* (id: string, agent: string) {
    const inUse = (yield* providers.list).flatMap(({ from, command }) =>
      from?.agent === agent && command !== undefined ? [command] : [],
    );
    const found =
      registry === undefined ? undefined : yield* ask(id, () => registry.resolve(agent, inUse));
    if (found === undefined) {
      return yield* fail("not_found", id, `The registry has no agent ${agent}.`);
    }
    const {
      agent: { version, icon },
      command,
      args,
      env,
    } = found;
    return {
      name: found.agent.name,
      settings: { command, args, env },
      from: {
        agent,
        ...(version === undefined ? {} : { version }),
        ...(icon === undefined ? {} : { icon }),
      },
    };
  });

  const find = Effect.fnUntraced(function* (id: string) {
    const all = yield* providers.list;
    const provider = all.find((each) => each.id === id);
    return provider === undefined
      ? yield* fail("not_found", id, `There is no provider ${id}.`)
      : { all, provider };
  });

  const addFromRegistry: Service["addFromRegistry"] = Effect.fn("Nest.providers.addFromRegistry")(
    function* (agent) {
      const { name, settings, from } = yield* resolve(agent, agent);
      const taken = new Set((yield* providers.list).map(({ id }) => id));
      // `antigravity-acp` is there as `antigravity`: how it is spoken to is no part of its name.
      const short = agent.replace(/-acp$/, "");
      let id = short;
      for (let count = 2; taken.has(id); count += 1) {
        id = `${short}-${count}`;
      }
      return yield* providers.add(id, { kind: "acp", label: name, ...settings }, from);
    },
  );

  const install: Service["install"] = Effect.fn("Nest.providers.install")(function* (id) {
    const { all, provider } = yield* find(id);
    if (provider.from !== undefined) {
      const { settings, from } = yield* resolve(id, provider.from.agent);
      // Its variables may be the person's own by now: they stay.
      const env = Object.fromEntries(
        Object.entries(settings.env).filter(([name]) => !(name in provider.env)),
      );
      return yield* providers.update(id, { ...settings, env }, from);
    }
    const program = programOf(provider);
    if (program === undefined) {
      return yield* fail("invalid", id, `Nest cannot install what ${provider.label} runs.`);
    }
    yield* ask(id, () => program.install(provider.command));
    read.clear();
    // Every account of it runs the same program.
    yield* Effect.forEach(
      all.filter(
        ({ kind, command, enabled }) =>
          kind === provider.kind && command === provider.command && enabled,
      ),
      (each) => check(each.id),
      { concurrency: "unbounded", discard: true },
    );
    return (yield* find(id)).provider;
  }, lock.withPermits(1));

  /** The newest version of what `key` names, as last read; read again where that is long ago. */
  const latest = (key: string, ask_: () => Promise<string | undefined>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const last = read.get(key);
      if (last === undefined || now - last.at > MAX_AGE) {
        read.set(key, { at: now, version: last?.version });
        yield* Effect.tryPromise(ask_).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.tap((version) =>
            Effect.sync(() => {
              read.set(key, { at: now, version });
              if (version !== last?.version) {
                onRead();
              }
            }),
          ),
          Effect.forkIn(scope),
        );
      }
      return last?.version;
    });

  const service: Service = {
    registry: registry === undefined ? Effect.succeed([]) : ask("registry", () => registry.list()),
    addFromRegistry: (agent) => lock.withPermits(1)(addFromRegistry(agent)),
    install,
    canInstall: (provider) =>
      provider.from === undefined ? programOf(provider) !== undefined : registry !== undefined,
    update: Effect.fnUntraced(function* (provider, entry) {
      const { from, command } = provider;
      if (from !== undefined) {
        const version =
          registry === undefined
            ? undefined
            : yield* latest(
                `registry/${from.agent}`,
                async () => (await registry.list()).find(({ id }) => id === from.agent)?.version,
              );
        return version === undefined || version === from.version ? undefined : version;
      }
      const program = programOf(provider);
      const now = entry?.version;
      if (program === undefined || now === undefined) {
        return undefined;
      }
      const version = yield* latest(`${provider.kind}/${command ?? ""}`, () =>
        program.latest(command),
      );
      return version !== undefined && isNewer(version, now) ? version : undefined;
    }),
    manual: (provider) =>
      Effect.tryPromise(
        async () =>
          await (provider.from === undefined
            ? programOf(provider)?.manual?.(provider.command)
            : undefined),
      ).pipe(Effect.orElseSucceed(() => undefined)),
    forget: Effect.fnUntraced(function* ({ from }) {
      const left = yield* providers.list;
      if (from !== undefined && !left.some((each) => each.from?.agent === from.agent)) {
        yield* Effect.ignore(Effect.tryPromise(async () => registry?.remove?.(from.agent)));
      }
    }),
  };
  return service;
});
