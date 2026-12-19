// The ACP agents the person added beside the built-in harnesses, as t3code adds them: from the
// official ACP registry (run by `npx`, `uvx`, or a binary Perch downloads and checks), or a local
// command. They are Perch's own records, a JSON file beside the store like the projects; Nest runs
// each with `acp()` from `nest/acp`.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import * as Schema from "effect/Schema";

import { BUILT_IN, CustomAgent } from "../shared/api.ts";
import type { RegistryAgent } from "../shared/api.ts";

const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
/** How long a read of the registry is reused for a search. */
const REGISTRY_MAX_AGE = 5 * 60 * 1000;
/** Harness names Perch has already. */
const TAKEN = new Set(["claude", "codex", "pi", "demo"]);

export class AgentError extends Error {
  override readonly name = "AgentError";
}

// --- the registry, decoded at the boundary -----------------------------------------------------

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
const Entry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  distribution: Schema.Struct({
    npx: Schema.optional(Launch),
    uvx: Schema.optional(Launch),
    binary: Schema.optional(Schema.Record(Schema.String, Binary)),
  }),
});
type Entry = typeof Entry.Type;
const Registry = Schema.Struct({ agents: Schema.Array(Schema.Unknown) });
const decodeRegistry = Schema.decodeUnknownSync(Schema.fromJsonString(Registry));
const decodeEntry = Schema.decodeUnknownOption(Entry);

const AgentsFile = Schema.Struct({
  agents: Schema.Array(CustomAgent),
  /** The built-in harnesses the person removed, by name. */
  removed: Schema.optional(Schema.Array(Schema.String)),
});

const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(AgentsFile));

/** This machine as the registry names platforms: `darwin-aarch64`, `linux-x86_64`. */
const platform = () =>
  `${process.platform === "win32" ? "windows" : process.platform}-${
    process.arch === "arm64" ? "aarch64" : "x86_64"
  }`;

const via = (entry: Entry): RegistryAgent["via"] =>
  entry.distribution.npx !== undefined
    ? "npx"
    : entry.distribution.uvx !== undefined
      ? "uvx"
      : entry.distribution.binary?.[platform()] !== undefined
        ? "binary"
        : undefined;

/** A harness name from a label: lower case, dashes, and not one Perch has. */
const nameFor = (label: string, taken: ReadonlySet<string>) => {
  const base =
    label
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "")
      .slice(0, 24) || "agent";
  let name = base;
  for (let index = 2; taken.has(name) || TAKEN.has(name); index += 1) {
    name = `${base}-${index}`;
  }
  return name;
};

const run = promisify(execFile);

export interface Agents {
  list(): ReadonlyArray<CustomAgent>;
  /** The registry's agents, each marked if it is added. */
  registry(): Promise<ReadonlyArray<RegistryAgent>>;
  /** Adds the registry's agent of that id, downloading it first when it is a binary. */
  addFromRegistry(id: string): Promise<CustomAgent>;
  addCommand(label: string, command: string, args: ReadonlyArray<string>): Promise<CustomAgent>;
  /** Removes an added agent, or leaves a built-in harness out of Nest from now on. */
  remove(id: string): Promise<void>;
  /** The built-in harnesses removed. */
  removed(): ReadonlyArray<string>;
  /** Brings a removed built-in harness back. */
  restore(name: string): Promise<void>;
}

export const openAgents = async (
  dataDir: string,
  /** The registry's text; its JSON is decoded here. Tests give their own. */
  fetchRegistry: () => Promise<string> = () =>
    fetch(REGISTRY_URL, { signal: AbortSignal.timeout(30_000) }).then((response) => {
      if (!response.ok) {
        throw new AgentError(`The ACP registry answered ${response.status}.`);
      }
      return response.text();
    }),
): Promise<Agents> => {
  const file = NodePath.join(dataDir, "agents.json");
  let agents: Array<CustomAgent> = [];
  let removed: Array<string> = [];
  try {
    const saved = decodeFile(await readFile(file, "utf8"));
    agents = [...saved.agents];
    removed = [...(saved.removed ?? [])];
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const save = async () => {
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ agents, removed }, null, 2)}\n`);
    await rename(temporary, file);
  };
  const add = async (agent: CustomAgent) => {
    agents = [...agents, agent];
    await save();
    return agent;
  };

  let cached: { at: number; entries: ReadonlyArray<Entry> } | undefined;
  const entries = async (fresh: boolean) => {
    if (!fresh && cached !== undefined && Date.now() - cached.at < REGISTRY_MAX_AGE) {
      return cached.entries;
    }
    const raw = decodeRegistry(await fetchRegistry());
    const decoded = raw.agents.flatMap((each) => {
      const entry = decodeEntry(each);
      return entry._tag === "Some" ? [entry.value] : [];
    });
    cached = { at: Date.now(), entries: decoded };
    return decoded;
  };

  /** Downloads a binary agent into the data folder, checks its hash, and unpacks it. */
  const install = async (entry: Entry, binary: typeof Binary.Type) => {
    const dir = NodePath.join(dataDir, "agents", entry.id);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const response = await fetch(binary.archive, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) {
      throw new AgentError(`Downloading ${entry.name} failed: ${response.status}.`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      binary.sha256 !== undefined &&
      createHash("sha256").update(bytes).digest("hex") !== binary.sha256.toLowerCase()
    ) {
      throw new AgentError(`${entry.name}'s download does not match the registry's checksum.`);
    }
    const name = new URL(binary.archive).pathname.split("/").at(-1) ?? "download";
    const archive = NodePath.join(dir, name);
    await writeFile(archive, bytes);
    if (/\.zip$/i.test(name)) {
      await run("unzip", ["-q", "-o", archive, "-d", dir]);
      await rm(archive);
    } else if (/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|tar)$/i.test(name)) {
      await run("tar", ["-xf", archive, "-C", dir]);
      await rm(archive);
    }
    const command = NodePath.resolve(dir, binary.cmd);
    if (!command.startsWith(dir + NodePath.sep)) {
      throw new AgentError(`${entry.name}'s command is outside its folder.`);
    }
    // A bare binary (no archive) is the command itself under the registry's name for it.
    if (!/\.(zip|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|tar)$/i.test(name) && archive !== command) {
      await rename(archive, command);
    }
    await chmod(command, 0o755);
    return command;
  };

  return {
    list: () => agents,
    registry: async () =>
      (await entries(false)).map((entry) => ({
        id: entry.id,
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(entry.version === undefined ? {} : { version: entry.version }),
        ...(entry.icon === undefined ? {} : { icon: entry.icon }),
        ...(via(entry) === undefined ? {} : { via: via(entry) }),
        added: agents.some((agent) => agent.registryId === entry.id),
      })),
    addFromRegistry: async (registryId) => {
      const entry = (await entries(true)).find((each) => each.id === registryId);
      if (entry === undefined) {
        throw new AgentError("The ACP registry has no such agent.");
      }
      if (agents.some((agent) => agent.registryId === registryId)) {
        throw new AgentError(`${entry.name} is added already.`);
      }
      const taken = new Set(agents.map((agent) => agent.id));
      const common = {
        id: nameFor(entry.name, taken),
        label: entry.name,
        registryId,
        ...(entry.version === undefined ? {} : { version: entry.version }),
        ...(entry.icon === undefined ? {} : { icon: entry.icon }),
      };
      const { npx, uvx } = entry.distribution;
      const binary = entry.distribution.binary?.[platform()];
      if (npx !== undefined || uvx !== undefined) {
        const launch = npx ?? uvx;
        return add({
          ...common,
          command: npx === undefined ? "uvx" : "npx",
          args: [
            ...(npx === undefined ? [] : ["-y"]),
            launch?.package ?? "",
            ...(launch?.args ?? []),
          ],
          ...(launch?.env === undefined ? {} : { env: launch.env }),
        });
      }
      if (binary !== undefined) {
        const command = await install(entry, binary);
        return add({
          ...common,
          command,
          args: [...(binary.args ?? [])],
          ...(binary.env === undefined ? {} : { env: binary.env }),
        });
      }
      throw new AgentError(`${entry.name} has no build for this machine.`);
    },
    addCommand: async (label, command, args) => {
      const trimmed = label.trim();
      if (trimmed === "" || command.trim() === "") {
        throw new AgentError("An agent needs a name and a command.");
      }
      return add({
        id: nameFor(trimmed, new Set(agents.map((agent) => agent.id))),
        label: trimmed,
        command: command.trim(),
        args: [...args],
      });
    },
    removed: () => removed,
    restore: async (name) => {
      if (!removed.includes(name)) {
        throw new AgentError(`${BUILT_IN[name] ?? name} is not removed.`);
      }
      removed = removed.filter((each) => each !== name);
      await save();
    },
    remove: async (id) => {
      const agent = agents.find((each) => each.id === id);
      if (agent === undefined) {
        if (BUILT_IN[id] === undefined || removed.includes(id)) {
          throw new AgentError("There is no such agent.");
        }
        removed = [...removed, id];
        await save();
        return;
      }
      agents = agents.filter((each) => each !== agent);
      await save();
      if (agent.registryId !== undefined) {
        await rm(NodePath.join(dataDir, "agents", agent.registryId), {
          recursive: true,
          force: true,
        });
      }
    },
  };
};
