// What the Antigravity preset adds to ACP, as t3code runs it (`AntigravityDriver`): Google's own
// `agy acp`, unchanged, in a profile of Nest's own, signed in by Google's own page. Nothing here
// reads a credential or calls Google: `agy` alone does.
//
// The profile's sign-in is apart from the machine's. `agy` keeps the machine's in the keychain,
// which it falls back to from any profile, and its `logout` takes that one away. So Nest starts a
// session only where the profile has a sign-in of its own, and signs out by removing that file.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { Discovery } from "@nest/core/Harness";
import { isNewer } from "@nest/core/Installs";
import * as JsonLines from "@nest/core/JsonLines";

/** The first `agy` that has every model for any ACP client: one before serves some editors only. */
export const OLDEST = "1.5.1";

/** Below the profile, where `agy acp` keeps its own things. */
const DATA = "antigravity-acp";

/**
 * Variables of the machine's that would choose another account or project, or open a browser on it:
 * a session has only those its provider was given.
 */
const REMOVED = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
] as const;

/** How a session is signed in: with a Google account, or with a key the provider was given. */
export type Method = "oauth-personal" | "gemini-api-key" | "agent-platform";

/** The same, by the names a person's choice of one is kept by. */
export type SignInMethod = "google" | "gemini-api-key" | "agent-platform";

const METHODS: Readonly<Record<SignInMethod, Method>> = {
  google: "oauth-personal",
  "gemini-api-key": "gemini-api-key",
  "agent-platform": "agent-platform",
};

export const isSignInMethod = (name: string): name is SignInMethod => Object.hasOwn(METHODS, name);

/** The variable of the provider's own that has the key of each method that runs on one. */
const KEYS = { "gemini-api-key": "GEMINI_API_KEY", "agent-platform": "GOOGLE_API_KEY" } as const;

const keyOf = (method: Method) => (method === "oauth-personal" ? undefined : KEYS[method]);

export interface Profile {
  readonly command: string;
  /** Put before Nest's arguments. */
  readonly args?: ReadonlyArray<string> | undefined;
  readonly label: string;
  readonly directory: string;
  readonly method: Method;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Where a profile is with nothing said: Nest's own, and not `~/.gemini`. */
export const defaultHome = (): string =>
  join(process.env["NEST_HOME"] ?? join(homedir(), ".nest"), "antigravity");

export const profileOf = (options: {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly label: string;
  readonly directory: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Default: by the key among its variables, else a Google account. */
  readonly signInMethod?: SignInMethod | undefined;
}): Profile => {
  const chosen = options.signInMethod === undefined ? undefined : METHODS[options.signInMethod];
  // A key of another method than the chosen one would be what `agy` runs on.
  const left = Object.values(KEYS).filter((name) => chosen !== undefined && name !== keyOf(chosen));
  const given = Object.fromEntries(
    Object.entries(options.env ?? {}).filter(([name]) => !left.some((key) => key === name)),
  );
  return {
    command: options.command,
    args: options.args,
    label: options.label,
    directory: options.directory,
    method:
      chosen ??
      (given["GEMINI_API_KEY"] !== undefined
        ? "gemini-api-key"
        : given["GOOGLE_API_KEY"] !== undefined
          ? "agent-platform"
          : "oauth-personal"),
    env: {
      ...Object.fromEntries(REMOVED.map((name) => [name, undefined])),
      ...given,
      GEMINI_HOME: options.directory,
      // Its sign-in goes in the profile, and not in the keychain. One before 1.5.16 did so where it
      // took itself to be run from another machine; it then opens no browser on this one either.
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      SSH_CONNECTION: process.env["SSH_CONNECTION"] ?? "127.0.0.1 0 127.0.0.1 0",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      BROWSER: "true",
    },
  };
};

/** The arguments that serve ACP from the profile. */
export const argsOf = ({ args = [], directory }: Profile): ReadonlyArray<string> => [
  ...args,
  "acp",
  "--gemini-dir",
  directory,
  // `agy` joins it to the one above.
  "--app-data-dir",
  DATA,
];

/** Makes the profile's folder, which only the machine's user may read, and names its method. */
export const prepare = ({ directory, method }: Profile): void => {
  const data = join(directory, DATA);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(data, "settings.json"), `${JSON.stringify({ auth: { type: method } })}\n`);
};

/** The file `agy` keeps the profile's own Google sign-in in. Nest looks whether it is there. */
export const signInFile = ({ directory }: Pick<Profile, "directory">): string =>
  join(directory, DATA, "antigravity-oauth-token");

/** Whether a session would run on a sign-in, or a key, that is the profile's own. */
export const isSignedIn = (profile: Pick<Profile, "directory" | "env" | "method">): boolean => {
  const key = keyOf(profile.method);
  return key === undefined ? existsSync(signInFile(profile)) : (profile.env[key] ?? "") !== "";
};

/** Why this version cannot be used, where it cannot. */
export const tooOld = (label: string, version: string | undefined): string | undefined =>
  version !== undefined && isNewer(OLDEST, version)
    ? `${label} ${version} serves only some editors: update it to ${OLDEST} or newer.`
    : undefined;

/**
 * What `agy` is, without a session where one could not run: its version, and whether the profile is
 * signed in. `ask` is the ACP question of its models, asked only then.
 */
export const discover = (
  profile: Profile,
  ask: Effect.Effect<Discovery>,
): Effect.Effect<Discovery, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const { label } = profile;
    const version = JsonLines.versionOf(
      yield* JsonLines.output({
        command: profile.command,
        args: [...(profile.args ?? []), "--version"],
        env: profile.env,
      }),
    );
    const without = {
      installed: true,
      ...(version === undefined ? {} : { version }),
      models: [],
      source: "none",
    } as const;
    const old = tooOld(label, version);
    if (version === undefined || old !== undefined) {
      const message = old ?? `${label} did not start to say its version.`;
      return { ...without, auth: "unknown", unavailable: { reason: "failed", message } };
    }
    if (!isSignedIn(profile)) {
      const key = keyOf(profile.method);
      return {
        ...without,
        auth: "signed_out",
        unavailable: {
          reason: "signed_out",
          message:
            key === undefined
              ? `${label} is not signed in here. Its sign-in in Nest is apart from your own \`agy\`'s.`
              : `${label} has no key to run on: set ${key} among its variables.`,
        },
      };
    }
    const found = yield* ask;
    return found.unavailable === undefined ? { ...found, version, auth: "signed_in" } : found;
  });
