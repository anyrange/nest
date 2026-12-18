// The workbench's projects: local directories, by an id that is also the Nest `project` their
// threads are in. Nest's store has no place for an application's own records, so the list is a
// JSON file beside it (FINDINGS.md, "No place for the app's own state").
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { promisify } from "node:util";

import * as Schema from "effect/Schema";

import { Project } from "../shared/api.ts";

const run = promisify(execFile);

const ProjectsFile = Schema.Struct({ projects: Schema.Array(Project) });
const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(ProjectsFile));

export class ProjectError extends Error {
  override readonly name = "ProjectError";
}

/** The top of the git checkout `dir` is in, or `undefined` for none. */
export const gitRoot = async (dir: string): Promise<string | undefined> => {
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-toplevel"], { cwd: dir });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
};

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
  remove(id: string): Promise<void>;
}

export const openProjects = async (dataDir: string): Promise<Projects> => {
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
  return {
    list: () => projects,
    get: (id) => projects.find((project) => project.id === id),
    add: async (given) => {
      const expanded = given.startsWith("~/")
        ? NodePath.join(process.env["HOME"] ?? "", given.slice(2))
        : given;
      const path = NodePath.resolve(expanded.trim());
      const info = await stat(path).catch(() => undefined);
      if (info === undefined || !info.isDirectory()) {
        throw new ProjectError(`${path} is not a directory.`);
      }
      const root = await gitRoot(path);
      const existing = projects.find((project) => project.path === path);
      if (existing !== undefined) {
        return existing;
      }
      const project: Project = {
        id: idOf(path),
        name: NodePath.basename(path),
        path,
        git: root !== undefined,
        addedAt: new Date().toISOString(),
      };
      projects = [...projects, project];
      await save();
      return project;
    },
    remove: async (id) => {
      projects = projects.filter((project) => project.id !== id);
      await save();
    },
  };
};
