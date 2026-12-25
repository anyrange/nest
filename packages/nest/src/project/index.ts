// `nest/project`: the project convention, which the CLI runs. A project is a directory, empty or
// with `nest.config.ts` (what it changes of the defaults), `presets/<name>/` with
// `instructions.md`, `preset.ts` (tools, a typed result, a model) or both, `jobs/<name>.ts`, and
// `app.ts` when it serves routes of its own. Loading it reads those files into the values Nest takes, so a project is
// only one way to build them: `createNest(await loadProject("."))` is the same Nest as
// `nest run` runs. Loading is importing TypeScript, which Node runs as it is.
import { pathToFileURL } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { runStandalone } from "@nest/core/adapter";
import * as Preset from "@nest/core/Preset";
import * as Job from "@nest/core/Job";
import type { NestOptions } from "@nest/core";
import { sqlite } from "@nest/core/storage/sqlite";

/**
 * What `nest.config.ts` exports: Nest's options without its presets and jobs, which are
 * `presets/` and `jobs/`, and its `cwd`, which is the project's directory. Every field is optional,
 * and a project needs no config at all: the providers are the built-in ones and the models theirs. Storage defaults to SQLite
 * in `<root>/.nest/nest.db`.
 */
export type Config = Omit<NestOptions, "cwd" | "jobs" | "presets">;

/** What `nest.config.ts` exports: `export default defineConfig({ model: { provider: "codex", model: "default" } })`. */
export const defineConfig = (config: Config): Config => config;

/**
 * - `bad_config`: `nest.config.ts` exports something else than the options.
 * - `bad_name`, `bad_preset`, `empty_preset`, `bad_tools`: a preset's directory.
 * - `bad_name`, `bad_job`: a job's file.
 * - `bad_app`: `app.ts` exports something else than a layer.
 * - `unloadable`, `unreadable`: a module could not be imported, or a file read.
 */
export const ProjectProblem = Schema.Literals([
  "bad_config",
  "bad_name",
  "bad_preset",
  "empty_preset",
  "bad_job",
  "bad_tools",
  "bad_app",
  "unloadable",
  "unreadable",
]);

export class ProjectError extends Schema.TaggedError<ProjectError>()("ProjectError", {
  reason: ProjectProblem,
  /** The file, from the project's root, such as `presets/triage/preset.ts`. */
  file: Schema.optional(Schema.String),
  /** For `bad_tools`: which rule a tool breaks, as `Tool.problemOf` words it. */
  problem: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const file = this.file ?? "A file";
    switch (this.reason) {
      case "bad_config":
        return "nest.config.ts must export default defineConfig({ ... }).";
      case "bad_name":
        return `${file}: a preset's or a job's name is lowercase letters, digits, - and _.`;
      case "bad_preset":
        return `${file} must export default definePreset({ ... }) or Preset.make({ ... }).`;
      case "empty_preset":
        return `${file} has neither instructions.md nor preset.ts.`;
      case "bad_job":
        return `${file} must export default defineJob({ ... }) or Job.make({ ... }).`;
      case "bad_tools":
        return `${file}: ${this.problem ?? "its tools are not valid."}`;
      case "bad_app":
        return "app.ts must export default a Layer of routes, such as HttpRouter.add(...).";
      case "unloadable":
        return `${this.file ?? "A module"} could not be loaded.`;
      default:
        return `${this.file ?? "The project"} could not be read.`;
    }
  }
}

const unreadable = (file: string) => (cause: unknown) =>
  new ProjectError({ reason: "unreadable", file, cause });

/** `<root>/<file>`'s default export (`null` when it has none), or `undefined` with no such file. */
export const loadModule = Effect.fn("Project.loadModule")(function* (root: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const full = path.join(root, file);
  if (!(yield* fs.exists(full).pipe(Effect.mapError(unreadable(file))))) {
    return undefined;
  }
  return yield* Effect.tryPromise({
    try: async () => {
      const module: unknown = await import(pathToFileURL(full).href);
      // `null` for a module without one: `undefined` says there is no file.
      return Predicate.hasProperty(module, "default") ? (module.default ?? null) : null;
    },
    catch: (cause) => new ProjectError({ reason: "unloadable", file, cause }),
  });
});

/** What is in `<root>/<directory>`, sorted; nothing with no such directory. */
const entriesIn = Effect.fnUntraced(function* (root: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const full = path.join(root, directory);
  const failed = Effect.mapError(unreadable(directory));
  return (yield* fs.exists(full).pipe(failed))
    ? (yield* fs.readDirectory(full).pipe(failed)).toSorted()
    : [];
});

/**
 * `presets/<name>/instructions.md`, `preset.ts` beside it, or either alone: each preset named by
 * its directory, with the file's instructions. Its skills are the folders in
 * `presets/<name>/skills/`, and the shared ones in `skills/` that `preset.ts` names
 * (`skills: ["unslop"]`). A preset is the same value `preset.ts` exports, so an app that imports
 * it dispatches with it.
 */
export const loadPresets = Effect.fn("Project.loadPresets")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const presets: Array<Preset.Any> = [];
  for (const name of yield* entriesIn(root, "presets")) {
    const own = `presets/${name}`;
    const info = yield* fs.stat(path.join(root, own)).pipe(Effect.mapError(unreadable(own)));
    if (info.type !== "Directory") {
      continue;
    }
    if (!Preset.NAME.test(name)) {
      return yield* new ProjectError({ reason: "bad_name", file: own });
    }
    const module = `${own}/preset.ts`;
    const exported = yield* loadModule(root, module);
    if (exported !== undefined && (!Preset.isPreset(exported) || Job.isJob(exported))) {
      return yield* new ProjectError({ reason: "bad_preset", file: module });
    }
    const definition = exported ?? Preset.make();
    const file = path.join(root, own, "instructions.md");
    const failed = Effect.mapError(unreadable(`${own}/instructions.md`));
    const written = (yield* fs.exists(file).pipe(failed))
      ? yield* fs.readFileString(file).pipe(failed)
      : undefined;
    if (exported === undefined && written === undefined) {
      return yield* new ProjectError({ reason: "empty_preset", file: own });
    }
    // Tools that do not depend on creation data are checked now, not on the first run.
    const problem = Preset.toolProblemOf(definition);
    if (problem !== undefined) {
      return yield* new ProjectError({ reason: "bad_tools", file: own, problem });
    }
    const spec = Preset.specOf(definition);
    const ownSkills = path.join(root, own, "skills");
    const hasOwn = yield* fs.exists(ownSkills).pipe(Effect.mapError(unreadable(`${own}/skills`)));
    const skills = [
      ...spec.skills.map((skill) =>
        typeof skill === "string" && Preset.NAME.test(skill)
          ? path.join(root, "skills", skill)
          : skill,
      ),
      ...(hasOwn ? [ownSkills] : []),
    ];
    const instructions = (written ?? spec.instructions)?.trim();
    presets.push(Preset.named(definition, { name, instructions, skills }));
  }
  return presets;
});

/** `jobs/<name>.ts`: each job named by its file. */
export const loadJobs = Effect.fn("Project.loadJobs")(function* (root: string) {
  const jobs: Array<Preset.Any> = [];
  for (const entry of yield* entriesIn(root, "jobs")) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) {
      continue;
    }
    const file = `jobs/${entry}`;
    const name = entry.slice(0, -".ts".length);
    if (!Preset.NAME.test(name)) {
      return yield* new ProjectError({ reason: "bad_name", file });
    }
    const exported = yield* loadModule(root, file);
    if (!Preset.isPreset(exported) || !Job.isJob(exported)) {
      return yield* new ProjectError({ reason: "bad_job", file });
    }
    jobs.push(Preset.named(exported, { name, instructions: undefined }));
  }
  return jobs;
});

/** `nest.config.ts`'s export; no options when there is no such file. */
export const loadConfig = Effect.fn("Project.loadConfig")(function* (root: string) {
  const exported = yield* loadModule(root, "nest.config.ts");
  if (exported === undefined) {
    const none: Config = {};
    return none;
  }
  if (typeof exported !== "object" || exported === null || Array.isArray(exported)) {
    return yield* new ProjectError({ reason: "bad_config", file: "nest.config.ts" });
  }
  const config = exported as Config;
  return config;
});

/**
 * The project in `root` as Nest's options: its presets and jobs, its config (or `config` instead of
 * `nest.config.ts`), `root` as `cwd`, and its store in `<root>/.nest/nest.db` unless the config
 * names a storage.
 */
export const load = Effect.fn("Project.load")(function* (
  root: string,
  options: { readonly config?: Config } = {},
) {
  const path = yield* Path.Path;
  const directory = path.resolve(root);
  const config = options.config ?? (yield* loadConfig(directory));
  const presets = yield* loadPresets(directory);
  const jobs = yield* loadJobs(directory);
  // Named, not inferred: the declaration of an inferred spread names each field's type by
  // whichever package re-exports it, and the published declarations cannot name a private one.
  const loaded: NestOptions = {
    ...config,
    storage: config.storage ?? sqlite(path.join(directory, ".nest", "nest.db")),
    presets,
    jobs,
    cwd: directory,
  };
  return loaded;
});

/** `app.ts`'s routes: a layer of `HttpRouter` routes, or nothing. */
export const loadApp = Effect.fn("Project.loadApp")(function* (root: string) {
  const exported = yield* loadModule(root, "app.ts");
  if (exported !== undefined && !Layer.isLayer(exported)) {
    return yield* new ProjectError({ reason: "bad_app", file: "app.ts" });
  }
  return exported;
});

/**
 * The project in `root` as Nest's options, for `createNest`:
 *
 * ```ts
 * const nest = await createNest(await loadProject("."));
 * ```
 */
export const loadProject = (root = "."): Promise<NestOptions> =>
  runStandalone(load(root).pipe(Effect.provide(NodeServices.layer)));
