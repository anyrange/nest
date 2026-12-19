// Perch's projects: local directories, by an id that is also the Nest `project` their threads are
// in. They are Perch's own records, not Nest's, so the list is a JSON file beside the store
// (FINDINGS.md, "No place for an app's own records").
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import * as Schema from "effect/Schema";

import { Project } from "../shared/api.ts";
import { gitRoot } from "./git.ts";

const ProjectsFile = Schema.Struct({ projects: Schema.Array(Project) });
const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(ProjectsFile));

export class ProjectError extends Error {
  override readonly name = "ProjectError";
}

/** A readable id for a directory, stable across restarts. */
const idOf = (path: string) =>
  `${
    NodePath.basename(path)
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "")
      .slice(0, 24) || "project"
  }-${createHash("sha256").update(path).digest("hex").slice(0, 6)}`;

export interface Projects {
  list(): ReadonlyArray<Project>;
  get(id: string): Project | undefined;
  add(path: string): Promise<Project>;
  /** A new git repository called `name` in `parent`. */
  create(name: string, parent?: string): Promise<Project>;
  /** A clone of `url` (or GitHub's `owner/repo`) in `parent`. */
  clone(url: string, parent?: string): Promise<Project>;
  /** Where `create` and `clone` put a project when not told: beside the last one added. */
  parent(): Promise<string>;
  rename(id: string, name: string): Promise<Project>;
  remove(id: string): Promise<void>;
}

const run = promisify(execFile);

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A Git URL from what the person typed: `owner/repo` is GitHub's. */
export const cloneUrl = (given: string) => {
  const trimmed = given.trim().replace(/\/+$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(trimmed) ? `https://github.com/${trimmed}.git` : trimmed;
};

/** The folder a clone of `url` gets: its last part without `.git`. */
export const cloneName = (url: string) =>
  url
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .at(-1)
    ?.replace(/\.git$/, "") ?? "";

export const openProjects = async (dataDir: string, home: string): Promise<Projects> => {
  const file = NodePath.join(dataDir, "projects.json");
  let projects: Array<Project> = [];
  try {
    projects = [...decodeFile(await readFile(file, "utf8")).projects];
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const save = async () => {
    await mkdir(dataDir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ projects }, null, 2)}\n`);
    await rename(temporary, file);
  };
  const find = (id: string) => {
    const project = projects.find((each) => each.id === id);
    if (project === undefined) {
      throw new ProjectError("There is no such project.");
    }
    return project;
  };
  const expand = (given: string) => {
    const trimmed = given.trim();
    return NodePath.resolve(
      trimmed === "~"
        ? home
        : trimmed.startsWith("~/")
          ? NodePath.join(home, trimmed.slice(2))
          : trimmed,
    );
  };
  const parent = async () => {
    const last = projects.at(-1);
    if (last !== undefined) {
      return NodePath.dirname(last.path);
    }
    const code = NodePath.join(home, "Code");
    return (await exists(code)) ? code : home;
  };
  const target = async (name: string, given: string | undefined) => {
    const clean = name.trim();
    if (clean === "" || clean === "." || clean === ".." || /[/\\]/.test(clean)) {
      throw new ProjectError("A project's name cannot be empty or hold a slash.");
    }
    const path = NodePath.join(given === undefined ? await parent() : expand(given), clean);
    if (await exists(path)) {
      throw new ProjectError(`${path} already exists.`);
    }
    return path;
  };
  const self: Projects = {
    list: () => projects,
    get: (id) => projects.find((project) => project.id === id),
    parent,
    create: async (name, given) => {
      const path = await target(name, given);
      await mkdir(path, { recursive: true });
      await run("git", ["init", "--quiet"], { cwd: path });
      return self.add(path);
    },
    clone: async (given, into) => {
      const url = cloneUrl(given);
      const path = await target(cloneName(url), into);
      await mkdir(NodePath.dirname(path), { recursive: true });
      try {
        await run("git", ["clone", "--quiet", "--", url, path], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
      } catch (error) {
        const said =
          error instanceof Error && "stderr" in error && typeof error.stderr === "string"
            ? error.stderr.trim().split("\n").at(-1)
            : undefined;
        throw new ProjectError(`Could not clone ${url}${said === undefined ? "." : `: ${said}`}`);
      }
      return self.add(path);
    },
    add: async (given) => {
      const path = expand(given);
      const info = await stat(path).catch(() => undefined);
      if (info === undefined || !info.isDirectory()) {
        throw new ProjectError(`${path} is not a directory.`);
      }
      const existing = projects.find((project) => project.path === path);
      if (existing !== undefined) {
        return existing;
      }
      const project: Project = {
        id: idOf(path),
        name: NodePath.basename(path),
        path,
        git: (await gitRoot(path)) !== undefined,
        addedAt: new Date().toISOString(),
      };
      projects = [...projects, project];
      await save();
      return project;
    },
    rename: async (id, name) => {
      const project = { ...find(id), name: name.trim() || find(id).name };
      projects = projects.map((each) => (each.id === id ? project : each));
      await save();
      return project;
    },
    remove: async (id) => {
      find(id);
      projects = projects.filter((project) => project.id !== id);
      await save();
    },
  };
  return self;
};
