// How a run's permission requests are answered at once, by its agent's access: the `auto`
// policy. It is the `prompts` part of an access, and holds only as far as the harness asks; the
// harness's own sandbox and tool list hold the rest.
import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import * as NodePath from "node:path";

import * as Predicate from "effect/Predicate";

import * as Access from "./Access.ts";
import type * as Preset from "./Preset.ts";
import type * as Harness from "./Harness.ts";

/**
 * What `read` access allows of what an agent asks leave for: reading and searching. Anything else,
 * including a kind Nest does not know, is refused, as t3code's ACP client policy refuses all but
 * these in a read-only sandbox.
 */
const READ_KINDS = new Set(["read", "search", "think"]);

/** The first part of a glob's pattern that has a wildcard, or anything after it. */
const WILDCARD = /(?:^|\/)[^/]*[*?[{!(].*$/s;

/** The pattern of a request to search files by name; a grep's is a regular expression, not one. */
const globOf = (request: Harness.PermissionRequest): string | undefined =>
  /glob/i.test(request.tool ?? "") &&
  Predicate.hasProperty(request.input, "pattern") &&
  typeof request.input.pattern === "string"
    ? request.input.pattern
    : undefined;

/** The file paths a permission request's input names, where it names any. */
const pathsOf = (request: Harness.PermissionRequest): Array<string> => {
  const input = request.input;
  const named = ["file_path", "filePath", "path", "notebook_path"].flatMap((key) => {
    const value = Predicate.hasProperty(input, key) ? input[key] : undefined;
    return typeof value === "string" && value !== "" ? [value] : [];
  });
  const listed =
    Predicate.hasProperty(input, "paths") && Array.isArray(input.paths) ? input.paths : [];
  // Where a glob starts: its pattern as far as it is a path, from the directory it searches in.
  const start = globOf(request)?.replace(WILDCARD, (rest) => (rest.startsWith("/") ? "/" : ""));
  const from = /^[/~]/.test(start ?? "") ? undefined : named[0];
  return [
    ...named,
    ...listed.filter((value): value is string => typeof value === "string"),
    ...(start === undefined || start === ""
      ? []
      : [from === undefined ? start : `${from}/${start}`]),
  ];
};

/** Whether a glob goes up from what a wildcard of it matched, which no path tells the place of. */
const climbs = (request: Harness.PermissionRequest): boolean =>
  /(?:^|[/{,(|])\.\.(?:$|[/},)|])/.test(WILDCARD.exec(globOf(request) ?? "")?.[0] ?? "");

/** An input a harness cut to a bound (`Harness.bounded`): its paths cannot be read from it. */
const isCut = (input: unknown): boolean =>
  typeof input === "string" && / \[\.\.\. \d+ more characters\]$/.test(input);

/** The most links a path is followed through, as the system has a limit too: a loop never ends. */
const MAX_LINKS = 40;

const codeOf = (error: unknown): string =>
  Predicate.hasProperty(error, "code") ? String(error.code) : "";

/** Whether an error says that nothing is there. */
const isMissing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(codeOf(error));

/**
 * Where an absolute path leads, as far as it exists: part by part, as the system opens it, each
 * link followed before a `..` after it, one whose target is not there yet too, which a write
 * would create. `undefined` when it cannot be told: a loop of links, a directory that cannot be read.
 */
export const realOf = (file: string): string | undefined => {
  const { root } = NodePath.parse(file);
  const parts = file.slice(root.length).split(NodePath.sep);
  let at = root;
  let links = 0;
  for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
    // `join` takes a `..` off what is resolved already, and an empty part or a `.` as nothing.
    const next = NodePath.join(at, part);
    let target: string | undefined;
    if (part !== "..") {
      try {
        target = readlinkSync(next);
      } catch (error) {
        if (codeOf(error) !== "EINVAL" && !isMissing(error)) {
          return undefined;
        }
      }
    }
    if (target === undefined) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) {
      return undefined;
    }
    const absolute = NodePath.isAbsolute(target) ? NodePath.parse(target).root : "";
    at = absolute === "" ? at : absolute;
    parts.unshift(...target.slice(absolute.length).split(NodePath.sep));
  }
  // By the name the disk has it under, which may be in another case.
  const rest: Array<string> = [];
  for (let head = at; ; head = NodePath.dirname(head)) {
    try {
      return NodePath.join(realpathSync.native(head), ...rest);
    } catch (error) {
      if (!isMissing(error) || NodePath.dirname(head) === head) {
        return undefined;
      }
      rest.unshift(NodePath.basename(head));
    }
  }
};

/** Where `read` access reads: the session's directories, and the agent's skills. */
export interface ReadScope {
  /** Where relative paths are from: the session's working directory. */
  readonly cwd: string;
  /** The directories it may read in: its working directory, its workspace. */
  readonly roots: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<Preset.Skill>;
}

/**
 * Whether every path is in one of the directories, `~`, `..` and symbolic links resolved: as the
 * system opens it as it is, and as a program that takes the `..` out of it first does.
 */
const allInside = (
  files: ReadonlyArray<string>,
  cwd: string,
  directories: ReadonlyArray<string>,
): boolean => {
  const real = directories.map((directory) => realOf(NodePath.resolve(directory)));
  return files.every((file) => {
    const expanded = file === "~" || file.startsWith("~/") ? homedir() + file.slice(1) : file;
    const given = NodePath.isAbsolute(expanded) ? expanded : `${cwd}${NodePath.sep}${expanded}`;
    return [given, NodePath.resolve(given)].every((each) => {
      const resolved = realOf(each);
      return real.some(
        (directory) =>
          resolved !== undefined &&
          directory !== undefined &&
          (resolved === directory ||
            resolved.startsWith(
              directory.endsWith(NodePath.sep) ? directory : directory + NodePath.sep,
            )),
      );
    });
  });
};

/**
 * Whether a request is for one of Nest's own tools, which are always allowed: by its exact name
 * as a harness gives Nest's MCP server's tools (`mcp__nest__<name>`, `nest: <name>`,
 * `nest/<name>`). The tool's name decides when the harness gives it; otherwise its title. A
 * longer name, another server's, or a harness's own tool with the same bare name is not ours.
 * The host's MCP servers' tools are never ours: they follow the run's permissions (`isHostMcp`).
 */
export const isOurs = (
  names: ReadonlyArray<string>,
  request: Pick<Harness.PermissionRequest, "tool" | "title">,
): boolean => {
  const label = request.tool !== undefined && request.tool !== "" ? request.tool : request.title;
  return names.some(
    (name) =>
      label === `mcp__nest__${name}` || label === `nest: ${name}` || label === `nest/${name}`,
  );
};

/**
 * Whether a request is for a tool of one of the host's MCP servers, by the tool's name as the
 * harness gives it: `mcp__<server>__<tool>`, the server's name with any character a harness cannot
 * take as `_`. Only the tool's name tells it: a title (`docs: ...`, `docs/...`) is the harness's
 * description of the call, which any command or edit can begin with.
 */
export const isHostMcp = (
  mcpServers: ReadonlyArray<string>,
  request: Harness.PermissionRequest,
): boolean => {
  const tool = request.tool;
  if (tool === undefined || tool === "") {
    return false;
  }
  return mcpServers.some((server) => {
    const safe = server.replaceAll(/[^A-Za-z0-9_]/g, "_");
    return [`mcp__${server}__`, `mcp__${safe}__`].some(
      (prefix) => tool.startsWith(prefix) && tool.length > prefix.length,
    );
  });
};

const ALLOW: Harness.Decision = { outcome: "allow_once" };

const reject = (reason: string): Harness.Decision => ({ outcome: "reject", reason });

const OUTSIDE = reject(
  "The agent reads only in its working directory, its workspace and its skills' folders.",
);

/** What `workspace` access allows beside reading: changing files, inside the workspace. */
const WRITE_KINDS = new Set(["edit", "delete", "move"]);

/**
 * The `auto` policy, which answers at once what a harness asks leave for: Nest's own tools are
 * allowed, and the rest follows the agent's access.
 *
 * - The host's MCP servers' tools are allowed, known by the tool's name alone (`isHostMcp`).
 * - A fetch is allowed when the network is open, at every level.
 * - `none` refuses everything but that, Nest's tools and the host's MCP servers'.
 * - Without a shell, a command is refused at every level.
 * - `full` allows the rest.
 * - `read` allows reading and searching, where it names no path outside the session's
 *   directories and the agent's skills (a request that names none is allowed), and refuses the
 *   rest; a request of another kind that only reads a skill's files is allowed.
 * - `workspace` also allows edits, deletes and moves whose paths are all inside the session's
 *   directories.
 * - At `read` and `workspace` a command is refused, as nothing would keep it in the workspace,
 *   unless the harness vouches that it runs in its sandbox all the same (`sandboxed`). Claude Code
 *   asks for commands it cannot analyse (a long one, a quoted `$(...)`), and sandboxes them too.
 */
export const accessPolicy =
  (
    names: ReadonlyArray<string>,
    access: Harness.Access,
    scope: ReadScope,
    mcpServers: ReadonlyArray<string> = [],
  ) =>
  (request: Harness.PermissionRequest): Harness.Decision => {
    if (isOurs(names, request) || isHostMcp(mcpServers, request)) {
      return ALLOW;
    }
    if (request.kind === "fetch") {
      return access.network ? ALLOW : reject("The agent has no network access.");
    }
    if (access.level === "none") {
      return reject("The agent has no access of its own: only the application's tools.");
    }
    if (!access.shell && request.kind === "execute") {
      return reject("The agent has no shell.");
    }
    if (access.level === "full") {
      return ALLOW;
    }
    const files = pathsOf(request);
    const skills = scope.skills.map((skill) => skill.path);
    if (READ_KINDS.has(request.kind)) {
      if (isCut(request.input) || climbs(request)) {
        return OUTSIDE;
      }
      return allInside(files, scope.cwd, [...scope.roots, ...skills]) ? ALLOW : OUTSIDE;
    }
    if (request.kind === "execute") {
      return request.sandboxed === true
        ? ALLOW
        : reject(`The agent has ${access.level} access, and nothing holds this command to it.`);
    }
    if (access.level === "workspace" && WRITE_KINDS.has(request.kind)) {
      return !isCut(request.input) && files.length > 0 && allInside(files, scope.cwd, scope.roots)
        ? ALLOW
        : reject("The agent writes only inside its workspace.");
    }
    // Reading a skill is reading, whatever kind the harness gives it.
    return !WRITE_KINDS.has(request.kind) && files.length > 0 && allInside(files, scope.cwd, skills)
      ? ALLOW
      : reject(`The agent has ${access.level} access.`);
  };

/** The access a run's sessions are opened with: the agent's, with the run's permissions. */
export const accessOf = (agent: Preset.Spec, permissions: Harness.Permissions): Harness.Access =>
  Access.settings({
    level: agent.access,
    permissions,
    network: agent.network,
    shell: agent.shell,
  });

/** Whether, and by what, a harness holds an access: by its own table, else as far as it asks. */
export const holdingOf = (harness: Harness.Harness, access: Harness.Access): Access.Holding =>
  (harness.access ?? Access.promptsOnly)(access);
