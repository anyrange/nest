// `nest/project`: the project convention, which the CLI runs. A project is a directory, empty or
// with `nest.config.ts` (what it changes of the defaults), `agents/<name>/instructions.md` with
// `agent.ts` beside it when the agent has tools or a typed result, and `app.ts` when it serves
// routes of its own. Loading it reads those files into the values Nest takes, so a project is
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
import * as Agent from "@nest/core/Agent";
import * as Job from "@nest/core/Job";
import type { NestOptions } from "@nest/core";
import { sqlite } from "@nest/core/storage/sqlite";

/**
 * What `nest.config.ts` exports: Nest's options without its agents, which are `agents/`, and its
 * `cwd`, which is the project's directory. Every field is optional, and a project needs no config
 * at all: the harnesses are the built-in ones and the models theirs. Storage defaults to SQLite
 * in `<root>/.nest/nest.db`.
 */
export type Config = Omit<NestOptions, "agents" | "cwd">;

/** What `nest.config.ts` exports: `export default defineConfig({ models: [...] })`. */
export const defineConfig = (config: Config): Config => config;

/**
 * - `bad_config`: `nest.config.ts` exports something else than the options.
 * - `bad_agent_name`, `bad_agent_module`, `no_instructions`, `bad_tools`: an agent's directory.
 * - `bad_app`: `app.ts` exports something else than a layer.
 * - `unloadable`, `unreadable`: a module could not be imported, or a file read.
 */
export const ProjectProblem = Schema.Literals([
  "bad_config",
  "bad_agent_name",
  "bad_agent_module",
  "no_instructions",
  "bad_tools",
  "bad_app",
  "unloadable",
  "unreadable",
]);

export class ProjectError extends Schema.TaggedError<ProjectError>()("ProjectError", {
  reason: ProjectProblem,
  /** The file, from the project's root, such as `agents/triage/agent.ts`. */
  file: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  /** For `bad_tools`: which rule a tool breaks, as `Tool.problemOf` words it. */
  problem: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const agent = `agents/${this.agent ?? ""}/`;
    switch (this.reason) {
      case "bad_config":
        return "nest.config.ts must export default defineConfig({ ... }).";
      case "bad_agent_name":
        return `${agent}: an agent's name is lowercase letters, digits, - and _.`;
      case "bad_agent_module":
        return `${agent}agent.ts must export default defineAgent({ ... }) or Agent.make({ ... }).`;
      case "no_instructions":
        return `${agent} has no instructions.md.`;
      case "bad_tools":
        return `${agent}: ${this.problem ?? "its tools are not valid."}`;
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

/**
 * `agents/<name>/instructions.md`, and `agent.ts` beside it if there is one: each agent named by
 * its directory, with the file's instructions. Its skills are the folders in `agents/<name>/skills/`,
 * and the shared ones in `skills/` that `agent.ts` names (`skills: ["unslop"]`). An agent is the same value `agent.ts` exports, so
 * an app that imports it dispatches to it.
 */
export const loadAgents = Effect.fn("Project.loadAgents")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, "agents");
  const agents: Array<Agent.Any> = [];
  if (!(yield* fs.exists(directory).pipe(Effect.mapError(unreadable("agents"))))) {
    return agents;
  }
  const names = (yield* fs
    .readDirectory(directory)
    .pipe(Effect.mapError(unreadable("agents")))).toSorted();
  for (const name of names) {
    const own = path.join(directory, name);
    const info = yield* fs.stat(own).pipe(Effect.mapError(unreadable(`agents/${name}`)));
    if (info.type !== "Directory") {
      continue;
    }
    if (!Agent.NAME.test(name)) {
      return yield* new ProjectError({ reason: "bad_agent_name", agent: name });
    }
    const exported = yield* loadModule(root, `agents/${name}/agent.ts`);
    if (exported !== undefined && !Agent.isAgent(exported)) {
      return yield* new ProjectError({ reason: "bad_agent_module", agent: name });
    }
    const definition = exported ?? Agent.make();
    const file = path.join(own, "instructions.md");
    const failed = unreadable(`agents/${name}/instructions.md`);
    const instructions = (yield* fs.exists(file).pipe(Effect.mapError(failed)))
      ? yield* fs.readFileString(file).pipe(Effect.mapError(failed))
      : Agent.specOf(definition).instructions;
    // A job has code where an agent has instructions.
    if (!Job.isJob(definition) && (instructions === undefined || instructions.trim() === "")) {
      return yield* new ProjectError({ reason: "no_instructions", agent: name });
    }
    // Tools that do not depend on creation data are checked now, not on the first run.
    const problem = Agent.toolProblemOf(definition);
    if (problem !== undefined) {
      return yield* new ProjectError({ reason: "bad_tools", agent: name, problem });
    }
    // Skills: `agents/<name>/skills/<skill>/`, and the shared `skills/<skill>/` it names.
    const ownSkills = path.join(own, "skills");
    const hasOwn = yield* fs
      .exists(ownSkills)
      .pipe(Effect.mapError(unreadable(`agents/${name}/skills`)));
    const skills = [
      ...Agent.specOf(definition).skills.map((skill) =>
        typeof skill === "string" && Agent.NAME.test(skill)
          ? path.join(root, "skills", skill)
          : skill,
      ),
      ...(hasOwn ? [ownSkills] : []),
    ];
    agents.push(Agent.named(definition, { name, instructions: instructions?.trim(), skills }));
  }
  return agents;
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
 * The project in `root` as Nest's options: its agents, its config (or `config` instead of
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
  const agents = yield* loadAgents(directory);
  // Named, not inferred: the declaration of an inferred spread names each field's type by
  // whichever package re-exports it, and the published declarations cannot name a private one.
  const loaded: NestOptions = {
    ...config,
    storage: config.storage ?? sqlite(path.join(directory, ".nest", "nest.db")),
    agents,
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
