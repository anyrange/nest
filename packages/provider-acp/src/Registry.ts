// The official registry of agents that speak ACP (Antigravity, OpenCode, Copilot, ...), for a person
// to add one from: what is in it, and how one is run on this machine. One is run by `npx` or
// `uvx`, at the version the registry names, or is a program that is downloaded, checked against the
// registry's sum where it gives one (it does not for every agent), and kept in Nest's own folder.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type * as Providers from "@nest/core/Providers";
import type { ListedAgent } from "@nest/core/ProviderRecord";

const URL_ = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_AGE = 5 * 60_000;
const READ_TIMEOUT = 30_000;
const DOWNLOAD_TIMEOUT = 5 * 60_000;

const Launch = Schema.Struct({
  package: Schema.String,
  args: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const Binary = Schema.Struct({
  archive: Schema.String,
  cmd: Schema.String,
  args: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  sha256: Schema.optional(Schema.String),
});
type Binary = typeof Binary.Type;
/** What becomes a folder's name: no path out of it. */
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/));
const Entry = Schema.Struct({
  id: Name,
  name: Schema.String,
  version: Schema.optional(Name),
  description: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  distribution: Schema.Struct({
    npx: Schema.optional(Launch),
    uvx: Schema.optional(Launch),
    binary: Schema.optional(Schema.Record(Schema.String, Binary)),
  }),
});
type Entry = typeof Entry.Type;

const decodeRegistry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ agents: Schema.Array(Schema.Unknown) })),
);
const decodeEntry = Schema.decodeUnknownOption(Entry);

export interface RegistryOptions {
  /** Where downloaded agents are kept. Default `$NEST_HOME/agents` (`~/.nest/agents`). */
  readonly dir?: string | undefined;
  /** Gives the registry, as JSON: a mirror of it. Default: the official one. */
  readonly read?: (() => Promise<string>) | undefined;
}

const run = promisify(execFile);

/** This machine as the registry names it: `darwin-aarch64`, `linux-x86_64`. */
const platform = () =>
  `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64" ? "aarch64" : "x86_64"
  }`;

/** The build for this machine; for a Linux on musl, its own where there is one. */
const buildOf = ({ distribution: { binary } }: Entry): Binary | undefined => {
  const musl = process.platform === "linux" && existsSync("/etc/alpine-release");
  return (musl ? binary?.[`${platform()}-musl`] : undefined) ?? binary?.[platform()];
};

const listed = (entry: Entry): ListedAgent => {
  const { npx, uvx } = entry.distribution;
  const by =
    npx !== undefined
      ? ("npx" as const)
      : uvx !== undefined
        ? ("uvx" as const)
        : buildOf(entry) === undefined
          ? undefined
          : ("download" as const);
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.version === undefined ? {} : { version: entry.version }),
    ...(entry.description === undefined ? {} : { description: entry.description }),
    ...(entry.icon === undefined ? {} : { icon: entry.icon }),
    ...(by === undefined ? {} : { by }),
  };
};

const ARCHIVE = /\.(?:zip|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|tar)$/i;

const get = async (url: string, what: string, timeout: number) => {
  if (!url.startsWith("https://")) {
    throw new Error(`${what} is not at a safe address.`);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) }).catch(() => {
    throw new Error(`${what} could not be reached.`);
  });
  if (!response.ok) {
    throw new Error(`${what} answered ${response.status}.`);
  }
  return response;
};

/** Windows has no `unzip`, and a `tar` that reads a zip, which one put before it on PATH may not. */
const unzip = (archive: string, into: string) =>
  process.platform === "win32"
    ? run(
        NodePath.join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "tar.exe"),
        ["-xf", archive, "-C", into],
      )
    : run("unzip", ["-q", "-o", archive, "-d", into]);

/** The program a failure to start says is not on this machine. */
const missingOf = (error: unknown): string | undefined =>
  Predicate.hasProperty(error, "code") &&
  error.code === "ENOENT" &&
  Predicate.hasProperty(error, "syscall") &&
  Predicate.isString(error.syscall)
    ? /^spawn (.+)$/.exec(error.syscall)?.[1]
    : undefined;

/** Downloads a build into `into`, a folder of its own, and gives the path of its program there. */
const download = async (entry: Entry, build: Binary, into: string): Promise<string> => {
  const command = NodePath.resolve(into, build.cmd);
  if (!command.startsWith(into + NodePath.sep)) {
    throw new Error(`${entry.name}'s program is outside its folder.`);
  }
  if (existsSync(command)) {
    return command;
  }
  const response = await get(build.archive, `The download of ${entry.name}`, DOWNLOAD_TIMEOUT);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (
    build.sha256 !== undefined &&
    createHash("sha256").update(bytes).digest("hex") !== build.sha256.toLowerCase()
  ) {
    throw new Error(`The download of ${entry.name} is not what the registry says it is.`);
  }
  // Beside its place, and moved there whole: one cut short leaves nothing that looks installed.
  const temporary = `${into}.${randomBytes(4).toString("hex")}.part`;
  await mkdir(temporary, { recursive: true });
  try {
    const name = new URL(build.archive).pathname.split("/").at(-1) ?? "download";
    const archive = NodePath.join(temporary, name);
    const program = NodePath.resolve(temporary, build.cmd);
    await writeFile(archive, bytes);
    if (ARCHIVE.test(name)) {
      await (/\.zip$/i.test(name)
        ? unzip(archive, temporary)
        : run("tar", ["-xf", archive, "-C", temporary]));
      await rm(archive);
    } else if (archive !== program) {
      // Not an archive: the program itself, by the registry's name for it.
      await mkdir(NodePath.dirname(program), { recursive: true });
      await rename(archive, program);
    }
    await chmod(program, 0o755);
    await rm(into, { recursive: true, force: true });
    await rename(temporary, into);
    return command;
  } catch (error) {
    const missing = missingOf(error);
    throw new Error(
      `${entry.name} could not be unpacked${missing === undefined ? "" : `: ${missing} is not installed`}.`,
      { cause: error },
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
};

/**
 * Leaves the version there now, the one before it, which a run may still be on, and those whose
 * program is one of `inUse`.
 */
const prune = async (dir: string, now: string, inUse: ReadonlyArray<string>) => {
  const others = (await readdir(dir)).filter(
    (name) =>
      name !== now &&
      !name.endsWith(".part") &&
      !inUse.some((command) => command.startsWith(NodePath.join(dir, name) + NodePath.sep)),
  );
  const aged = await Promise.all(
    others.map(async (name) => ({ name, at: (await stat(NodePath.join(dir, name))).mtimeMs })),
  );
  await Promise.all(
    aged
      .toSorted((a, b) => b.at - a.at)
      .slice(1)
      .map(({ name }) => rm(NodePath.join(dir, name), { recursive: true, force: true })),
  );
};

/** The registry, for `createNest({ providerRegistry })`. It is there with nothing said. */
export const acpRegistry = (options: RegistryOptions = {}): Providers.Registry => {
  const dir = () =>
    options.dir ??
    NodePath.join(process.env["NEST_HOME"] ?? NodePath.join(homedir(), ".nest"), "agents");
  const read =
    options.read ?? (async () => (await get(URL_, "The registry of agents", READ_TIMEOUT)).text());
  let kept: { readonly at: number; readonly entries: ReadonlyArray<Entry> } | undefined;
  const entries = async () => {
    if (kept !== undefined && Date.now() - kept.at < MAX_AGE) {
      return kept.entries;
    }
    const registry = decodeRegistry(await read());
    if (Option.isNone(registry)) {
      throw new Error("The registry of agents answered with something else.");
    }
    // One that does not read is left out, and not the rest with it.
    const all = registry.value.agents.flatMap((each) => Option.toArray(decodeEntry(each)));
    kept = { at: Date.now(), entries: all };
    return all;
  };

  return {
    list: async () => (await entries()).map(listed),
    resolve: async (id, inUse = []) => {
      const entry = (await entries()).find((each) => each.id === id);
      if (entry === undefined) {
        return undefined;
      }
      const { npx, uvx } = entry.distribution;
      const launch = npx ?? uvx;
      if (launch !== undefined) {
        const args = [launch.package, ...(launch.args ?? [])];
        return {
          agent: listed(entry),
          command: npx === undefined ? "uvx" : "npx",
          args: npx === undefined ? args : ["-y", ...args],
          env: launch.env ?? {},
        };
      }
      const build = buildOf(entry);
      if (build === undefined) {
        throw new Error(`${entry.name} has no build for this machine.`);
      }
      const own = NodePath.join(dir(), entry.id);
      const version = entry.version ?? "latest";
      const command = await download(entry, build, NodePath.join(own, version));
      await prune(own, version, inUse);
      return { agent: listed(entry), command, args: build.args ?? [], env: build.env ?? {} };
    },
    remove: async (id) => {
      if (Option.isSome(Schema.decodeUnknownOption(Name)(id))) {
        await rm(NodePath.join(dir(), id), { recursive: true, force: true });
      }
    },
  };
};
