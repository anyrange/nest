// What `nest` adds to the bare core: the built-in harnesses, there without being listed. Each is a
// definition whose code is imported the first time Nest builds it (a run on it, a dispatch that
// checks its access, the catalog), so importing `nest` loads no harness, and a host that never
// uses Pi never loads Pi. The options' `harnesses` add one, change a built-in one, or turn one off
// (`false`); the ones given come first in the order a dispatch with no model looks in.
import { homedir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

import type { Nest as PlainNest, NestOptions } from "@nest/core";
import { createNest as createBare } from "@nest/core/adapter";
import type { InvalidOptions, WorkerUnavailable } from "@nest/core/Errors";
import * as Harness from "@nest/core/Harness";
import * as Harnesses from "@nest/core/Harnesses";
import * as Nest from "@nest/core/Nest";
import type * as Providers from "@nest/core/Providers";
import type * as Store from "@nest/core/Store";

/** A path a person typed: `~` is their home. */
const fromHome = (path: string): string =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;

/** The variable an adapter reads the program to run from, when a person named one. */
const programOf = (variable: string, command: string | undefined): Record<string, string> =>
  command === undefined ? {} : { [variable]: fromHome(command) };

/** A definition that imports its harness's code when it is first built. */
const lazy = (load: () => Promise<Harness.Definition>): Harness.Definition =>
  Harness.define(Effect.flatMap(Effect.promise(load), Harness.build));

/**
 * The built-in harnesses, by the names models use, in the order a dispatch with no model looks
 * for an available one: Claude Code, Codex, Pi. Each with its defaults, as `claude()`, `codex()`
 * and `pi()` make them.
 */
export const builtins = (): Readonly<Record<string, Harness.Definition>> => ({
  claude: lazy(async () => (await import("@nest/provider-acp")).claude()),
  codex: lazy(async () => (await import("@nest/provider-acp")).codex()),
  pi: lazy(async () => (await import("@nest/provider-pi")).pi()),
});

/** The harnesses given, then the built-in ones they do not name. */
export const withBuiltins = (given: Harnesses.Given | undefined): Harnesses.Given => {
  const all: Record<string, Harness.Definition | false> = { ...given };
  for (const [name, definition] of Object.entries(builtins())) {
    if (!(name in all)) {
      // After the host's own, those it adds later too (`nest.harnesses.set`).
      all[name] = Harnesses.fallback(definition);
    }
  }
  return all;
};

/**
 * The kinds of harness a person may add more of (`nest.providers`): what `claude()`, `codex()`,
 * `pi()` and `acp()` make of a command, a home and variables. For Claude Code and Codex the command
 * is the program itself, which their adapters then run.
 */
export const providerKinds: Readonly<Record<string, Providers.KindDefinition>> = {
  claude: {
    label: "Claude Code",
    fields: ["command", "home", "env"],
    make: ({ command, home, env }) =>
      lazy(async () =>
        (await import("@nest/provider-acp")).claude({
          homeDir: home,
          env: { ...env, ...programOf("CLAUDE_CODE_EXECUTABLE", command) },
        }),
      ),
  },
  codex: {
    label: "Codex",
    fields: ["command", "home", "env"],
    make: ({ command, home, env }) =>
      lazy(async () =>
        (await import("@nest/provider-acp")).codex({
          homeDir: home,
          env: { ...env, ...programOf("CODEX_PATH", command) },
        }),
      ),
  },
  pi: {
    label: "Pi",
    fields: ["command", "args", "home", "env"],
    make: ({ command, args, home, env }) =>
      lazy(async () =>
        (await import("@nest/provider-pi")).pi({
          args,
          env,
          command: command === undefined ? undefined : fromHome(command),
          agentDir: home === undefined ? undefined : fromHome(home),
        }),
      ),
  },
  acp: {
    label: "ACP agent",
    fields: ["command", "args", "env"],
    required: ["command"],
    make: ({ command = "", args, env }) =>
      lazy(async () =>
        (await import("@nest/provider-acp")).acp({ command: fromHome(command), args, env }),
      ),
  },
};

/** The options with the built-in harnesses, and the kinds there may be more of. */
export const withDefaults = <
  O extends {
    readonly harnesses?: Harnesses.Given | undefined;
    readonly providerKinds?: Readonly<Record<string, Providers.KindDefinition>> | undefined;
  },
>(
  options: O,
): O & {
  readonly harnesses: Harnesses.Given;
  readonly providerKinds: Readonly<Record<string, Providers.KindDefinition>>;
} => ({
  ...options,
  harnesses: withBuiltins(options.harnesses),
  providerKinds: { ...providerKinds, ...options.providerKinds },
});

/**
 * Starts Nest. With no options it has the built-in harnesses (Claude Code, Codex, Pi), runs
 * dispatches that name no agent on its own agent and no model on the saved default
 * (`nest.defaultModel`) or else the first available harness's, and keeps its store in memory. See `NestOptions` for what each option changes.
 */
export const createNest = (options: NestOptions = {}): Promise<PlainNest> =>
  createBare(withDefaults(options));

/**
 * Nest as a layer, with the built-in harnesses: `Nest.layer` of the bare core with Claude Code,
 * Codex and Pi there unless `harnesses` turns them off. It needs the platform's services and an
 * HTTP client, which `NodeServices` and `FetchHttpClient` give.
 */
export const layer = (
  options: Nest.Options = {},
): Layer.Layer<Nest.Nest, InvalidOptions | WorkerUnavailable | Store.StoreError, Nest.Services> =>
  Nest.layer(withDefaults(options));
