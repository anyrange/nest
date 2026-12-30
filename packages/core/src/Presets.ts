// The presets and jobs Nest was given, each checked, named and with its skills read, and the plain
// one a dispatch that names none runs on. What a dispatch needs of them is here: which it named,
// which models it runs on (its own, or the default the catalog gives), whether a provider holds the
// access, what the dispatch changes, the thread's creation data.
import { isAbsolute } from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Preset from "./Preset.ts";
import type * as Catalog from "./Catalog.ts";
import { defaultOf, findModel, knowsModels } from "./Catalog.ts";
import { InvalidDispatch, InvalidOptions, UnknownPreset } from "./Errors.ts";
import type * as Events from "./Events.ts";
import type { Runtime } from "./Runtime.ts";
import * as Schemas from "./Schemas.ts";
import * as Harness from "./Harness.ts";
import * as Lineups from "./Lineups.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Models from "./Models.ts";
import { accessOf, holdingOf } from "./Policy.ts";
import * as Skills from "./Skills.ts";
import type * as Store from "./Store.ts";
import type * as Tool from "./Tool.ts";
import * as Workspace from "./Workspace.ts";

/** A preset as a run has it: named, and with its skills read. */
export type Named = Preset.Spec & {
  readonly name: string;
  readonly skills: ReadonlyArray<Preset.Skill>;
};

/** What of a dispatch is code, or typed by it: it lives in the process that dispatched the run. */
export interface Inline {
  readonly tools?: (data: unknown) => ReadonlyArray<Tool.Tool>;
  readonly result?: Schemas.Codec;
  readonly check?: Preset.Spec["check"];
  readonly data?: Schemas.Codec;
  readonly runData?: Schemas.Codec;
  /** Toolkits whose options hold functions, by name. */
  readonly toolkits?: Preset.ToolkitOptions;
}

/** The name of Nest's own MCP server in a session. */
const NEST_SERVER = "nest";

const decodeServers = Schema.decodeUnknownResult(Schema.Array(Harness.McpServerConfig));

/** What is wrong with a list of MCP servers, for whoever gave it; `undefined` for a good one. */
export const mcpServersProblem = (
  servers: ReadonlyArray<Harness.McpServerConfig>,
): string | undefined => {
  const decoded = decodeServers(servers);
  if (Result.isFailure(decoded)) {
    // Not the issue itself, which quotes what it was given: an `env` may hold a secret.
    return 'each MCP server is { name, transport: "stdio", command, args?, env?, cwd? } or { name, transport: "http", url, headers? }.';
  }
  const names = new Set<string>();
  for (const { name } of decoded.success) {
    if (name === NEST_SERVER) {
      return `"${name}" is the name of Nest's own MCP server: give it another.`;
    }
    if (names.has(name)) {
      return `two MCP servers are named "${name}".`;
    }
    names.add(name);
  }
  return undefined;
};

/** Lists of MCP servers as one: a server replaces the one of its name in the lists before. */
export const mergeServers = (
  ...lists: ReadonlyArray<ReadonlyArray<Harness.McpServerConfig> | undefined>
): ReadonlyArray<Harness.McpServerConfig> => [
  ...new Map(lists.flatMap((list) => list ?? []).map((server) => [server.name, server])).values(),
];

/** A preset's problem, or the preset with its name (its skills not read yet). */
const namePreset = (
  preset: Preset.Any,
): Effect.Effect<Preset.Spec & { readonly name: string }, InvalidOptions> => {
  if (!Preset.isPreset(preset)) {
    return Effect.fail(new InvalidOptions({ reason: "not_a_preset" }));
  }
  const spec = Preset.specOf(preset);
  const name = spec.name;
  if (name === undefined) {
    return Effect.fail(new InvalidOptions({ reason: "no_name" }));
  }
  if (!Preset.NAME.test(name) || name === DEFAULT) {
    return Effect.fail(new InvalidOptions({ reason: "bad_preset_name", preset: name }));
  }
  return problemOf(spec, name).pipe(
    Effect.as({ ...spec, name, instructions: spec.instructions?.trim() ?? "" }),
  );
};

/** What is wrong with a preset's options, whoever's they are. */
const problemOf = (spec: Preset.Spec, name: string): Effect.Effect<void, InvalidOptions> => {
  const problem = Preset.toolProblemOf(spec);
  if (problem !== undefined) {
    return Effect.fail(new InvalidOptions({ reason: "bad_tools", preset: name, problem }));
  }
  if (spec.model !== undefined && !isChoice(spec.model)) {
    return Effect.fail(new InvalidOptions({ reason: "bad_model", preset: name }));
  }
  const workspace = spec.workspace;
  if (
    workspace !== undefined &&
    typeof workspace !== "function" &&
    !Workspace.isChoice(workspace)
  ) {
    return Effect.fail(new InvalidOptions({ reason: "bad_workspace", preset: name }));
  }
  const servers = mcpServersProblem(spec.mcpServers);
  return servers === undefined
    ? Effect.void
    : Effect.fail(
        new InvalidOptions({ reason: "bad_mcp_servers", preset: name, problem: servers }),
      );
};

/** What a run without a preset is called where a name is due. */
export const DEFAULT = "default";

/**
 * What a dispatch that names no preset runs on: no instructions, `read` access, Nest's models, the
 * saved default or the first available provider's own.
 */
const plain: Named = {
  ...Preset.specOf(Preset.make()),
  name: DEFAULT,
  instructions: "",
  skills: [],
};

/** A preset named, checked, and with its skills read from `root`. */
const readOne = Effect.fnUntraced(function* (preset: Preset.Any, root: string) {
  const named = yield* namePreset(preset);
  const skills = yield* Skills.resolve(named.skills, root).pipe(
    Effect.mapError(
      (error) =>
        new InvalidOptions({ reason: "bad_skill", preset: named.name, problem: error.message }),
    ),
  );
  return { ...named, skills };
});

/** The presets and jobs by name, each checked and with its skills read (from `root`). */
export const check = Effect.fnUntraced(function* (given: ReadonlyArray<Preset.Any>, root: string) {
  const presets = new Map<string, Named>();
  for (const preset of given) {
    const named = yield* readOne(preset, root);
    if (presets.has(named.name)) {
      return yield* new InvalidOptions({ reason: "duplicate_preset", preset: named.name });
    }
    presets.set(named.name, named);
  }
  return presets;
});

/** The preset or job Nest has that a value is, or is a copy of. */
const known = (presets: ReadonlyMap<string, Named>, given: Preset.Any): Named | undefined => {
  const { name } = Preset.specOf(given);
  const byName = name === undefined ? undefined : presets.get(name);
  return byName !== undefined && Preset.identityOf(byName) === Preset.identityOf(given)
    ? byName
    : [...presets.values()].find((each) => Preset.identityOf(each) === Preset.identityOf(given));
};

const invalid = (error: InvalidOptions) =>
  new InvalidDispatch({
    reason: "invalid_preset",
    ...(error.preset === undefined ? {} : { preset: error.preset }),
    issues: error.message,
  });

/**
 * What a dispatch runs with. By a name, or by a value Nest was given, that one. A value with a name
 * that Nest was not given is Nest's from then on: its runs are recorded with its name, and one
 * another process takes up needs the preset there. A value without a name is only its options, and
 * comes back as the plain preset with them (`inline`).
 */
export const resolve = Effect.fnUntraced(function* (
  rt: Pick<Runtime, "config" | "presets" | "services" | "toolkits">,
  given: Preset.Any | string | undefined,
): Effect.fn.Return<Named, UnknownPreset | InvalidDispatch> {
  if (given === undefined) {
    return plain;
  }
  if (typeof given === "string") {
    // One that stands for a run on another machine (`Elsewhere`) is no name to dispatch by.
    const found = given.includes("@") ? undefined : rt.presets.get(given);
    return found ?? (yield* unknown(rt.presets, given));
  }
  if (!Preset.isPreset(given)) {
    return yield* new InvalidDispatch({ reason: "invalid_preset", issues: "it is not one." });
  }
  const found = known(rt.presets, given);
  if (found !== undefined) {
    return found;
  }
  const spec = Preset.specOf(given);
  if (spec.name === undefined) {
    yield* problemOf(spec, DEFAULT).pipe(Effect.mapError(invalid));
    const skills = yield* skillsOf(rt, DEFAULT, spec.skills);
    return { ...spec, name: DEFAULT, instructions: spec.instructions?.trim() ?? "", skills };
  }
  const named = yield* readOne(given, rt.config.root).pipe(
    Effect.provideContext(rt.services),
    Effect.mapError(invalid),
  );
  const other = rt.presets.get(named.name);
  if (other !== undefined) {
    return yield* invalid(new InvalidOptions({ reason: "duplicate_preset", preset: named.name }));
  }
  const problem = toolkitsProblem(rt.toolkits, rt.presets, named);
  if (problem !== undefined) {
    return yield* new InvalidDispatch({
      reason: "invalid_toolkits",
      preset: named.name,
      issues: problem,
    });
  }
  rt.presets.set(named.name, named);
  return named;
});

/** What is wrong with the toolkits a preset switches on; `undefined` where nothing is. */
export const toolkitsProblem = (
  toolkits: Runtime["toolkits"],
  presets: ReadonlyMap<string, Named>,
  spec: Named,
  given: Preset.ToolkitOptions = spec.toolkits,
): string | undefined => {
  for (const [name, options] of Object.entries(given)) {
    if (options === false) {
      continue;
    }
    const kit = toolkits.get(name);
    if (kit === undefined) {
      return `there is no toolkit ${name}; toolkits: ${[...toolkits.keys()].join(", ")}.`;
    }
    const problem = kit.check(options === true ? {} : options, {
      preset: spec.name,
      presets: new Set([...presets.keys(), spec.name]),
      access: (other) => {
        const named = other === spec.name ? spec : presets.get(other);
        return named === undefined ? undefined : accessOf(named, named.permissions);
      },
    });
    if (problem !== undefined) {
      return problem;
    }
  }
  return undefined;
};

/** The skills a dispatch names, read. */
export const skillsOf = (
  rt: Pick<Runtime, "config" | "services">,
  preset: string,
  given: ReadonlyArray<string | Preset.Skill>,
): Effect.Effect<ReadonlyArray<Preset.Skill>, InvalidDispatch> =>
  given.length === 0
    ? Effect.succeed([])
    : Skills.resolve(given, rt.config.root).pipe(
        Effect.provideContext(rt.services),
        Effect.mapError(
          (error) =>
            new InvalidDispatch({ reason: "invalid_skills", preset, issues: error.message }),
        ),
      );

const unknown = (presets: ReadonlyMap<string, Named>, preset: string) =>
  new UnknownPreset({ preset, known: [...presets.keys()] });

/** Which preset or job a run is of, by its name; `undefined` for a run of neither. */
export const nameOf = (run: Pick<Store.Run, "job" | "preset">): string | undefined =>
  run.preset ?? run.job;

/** What a run is called where a name is due: its preset's, its job's, or `default`. */
export const labelOf = (run: Pick<Store.Run, "job" | "preset">): string => nameOf(run) ?? DEFAULT;

/** The preset or job a run names, as Nest has it, or the plain one; `undefined` when it is gone. */
export const baseOf = (
  rt: { readonly presets: ReadonlyMap<string, Named> },
  run: Pick<Store.Run, "job" | "preset">,
): Named | undefined => {
  const name = nameOf(run);
  return name === undefined ? plain : rt.presets.get(name);
};

/** `baseOf`, failing for one that is gone. */
export const needBase = (
  rt: Pick<Runtime, "presets">,
  run: Pick<Store.Run, "job" | "preset">,
): Effect.Effect<Named, UnknownPreset> => {
  const base = baseOf(rt, run);
  return base === undefined ? Effect.fail(unknown(rt.presets, labelOf(run))) : Effect.succeed(base);
};

const isSelection = Schema.is(Models.ModelSelection);
export const isChoice = Schema.is(Models.Choice);

/** The refs of models as a run recorded them, or a dispatch gave them. */
const refsOf = (
  preset: string,
  models: ReadonlyArray<Models.ModelSelection>,
): Effect.Effect<ReadonlyArray<Models.ModelRef>, InvalidDispatch> => {
  if (models.length === 0) {
    return Effect.fail(new InvalidDispatch({ reason: "no_models", preset }));
  }
  const bad = models.find((model) => !isSelection(model));
  return bad === undefined
    ? Effect.succeed(models.map(Models.refOf))
    : Effect.fail(
        new InvalidDispatch({ reason: "invalid_model", preset, model: JSON.stringify(bad) }),
      );
};

/**
 * One model on a provider Nest has now, checked against its catalog entry, where the entry lists
 * models: that it has the model, by its id or an alias, and that the settings it lists are ones it
 * takes (the provider says in the run of any it does not have). It comes back by the catalog's id.
 */
const checkModel = Effect.fnUntraced(function* (
  { harnesses, catalog }: Pick<Runtime, "catalog" | "harnesses">,
  preset: string,
  model: Models.ModelRef,
): Effect.fn.Return<Models.ModelRef, InvalidDispatch> {
  const { provider } = model;
  if (harnesses.current(provider) === undefined) {
    return yield* new InvalidDispatch({
      reason: "unknown_provider",
      preset,
      model: Models.keyOf(model),
      provider,
      issues: `Providers: ${harnesses.names().join(", ") || "none"}.`,
    });
  }
  // The provider's own default, as it is, is for the provider to know: nothing is asked of it.
  if (model.model === undefined && Object.keys(model.options ?? {}).length === 0) {
    return model;
  }
  const entry = yield* catalog.get(provider);
  if (entry === undefined || !knowsModels(entry)) {
    return model;
  }
  if (model.model === undefined) {
    return yield* withSettings(entry, preset, model);
  }
  const info = findModel(entry, model.model);
  if (info === undefined) {
    return yield* new InvalidDispatch({
      reason: "unknown_model",
      preset,
      model: model.model,
      provider: entry.label,
      issues: `Its models: ${entry.models.map((each) => each.id).join(", ")}.`,
    });
  }
  return yield* withSettings(entry, preset, { ...model, model: info.id });
});

/** The model, once the settings its catalog entry lists are ones it takes. */
const withSettings = (
  entry: Catalog.Entry,
  preset: string,
  model: Models.ModelRef,
): Effect.Effect<Models.ModelRef, InvalidDispatch> => {
  const info = findModel(entry, model.model ?? entry.defaultModel ?? Models.DEFAULT);
  const issues =
    info === undefined
      ? undefined
      : Object.entries(model.options ?? {})
          .map(([id, value]) => settingProblem(info, id, value))
          .find((problem) => problem !== undefined);
  return issues === undefined
    ? Effect.succeed(model)
    : Effect.fail(
        new InvalidDispatch({
          reason: "invalid_model_options",
          preset,
          model: Models.keyOf(model),
          issues,
        }),
      );
};

/** Why a model does not take a value of a setting it lists, in words; `undefined` when it does. */
const settingProblem = (
  info: Harness.ModelInfo,
  id: string,
  value: Models.OptionValue,
): string | undefined => {
  const setting = info.options.find((option) => option.id === id);
  if (setting === undefined) {
    return undefined;
  }
  if (setting.kind === "boolean") {
    return typeof value === "boolean" ? undefined : `${id} is true or false.`;
  }
  return setting.values.length === 0 || setting.values.some((each) => each.id === String(value))
    ? undefined
    : `${id} ${String(value)} is not one it takes: ${setting.values.map((each) => each.id).join(", ")}.`;
};

/** Every model of a list, each checked. */
const checkAll = (
  rt: Pick<Runtime, "catalog" | "harnesses">,
  preset: string,
  models: ReadonlyArray<Models.ModelSelection>,
) =>
  Effect.flatMap(refsOf(preset, models), (refs) =>
    Effect.forEach(refs, (ref) => checkModel(rt, preset, ref)),
  );

/**
 * The models of a list kept from before (a saved one, or the last run's) that can run now: one
 * whose provider or model has gone since is passed over while another is left.
 */
const checkKept = Effect.fnUntraced(function* (
  rt: Pick<Runtime, "catalog" | "harnesses">,
  preset: string,
  kept: ReadonlyArray<Models.ModelSelection>,
) {
  const refs = yield* refsOf(preset, kept);
  const tried = yield* Effect.forEach(refs, (ref) => Effect.result(checkModel(rt, preset, ref)));
  const models = tried.flatMap((each) => (each._tag === "Success" ? [each.success] : []));
  const failed = tried.find((each) => each._tag === "Failure");
  return models.length === 0 && failed !== undefined ? yield* Effect.fail(failed.failure) : models;
});

/**
 * The models a dispatch runs on, in order: its own, else the ones its thread's last run had where
 * it goes on as that one did (`before`), else its preset's, else Nest's, else the saved list
 * `default`, else the default model of the first provider the catalog finds available, in Nest's
 * order. A saved list no one has saved says nothing: the next of these is asked.
 */
export const modelsFor = Effect.fnUntraced(function* (
  rt: Pick<Runtime, "catalog" | "config" | "harnesses" | "store">,
  preset: Named,
  given: Models.Choice | undefined,
  before: ReadonlyArray<Models.ModelSelection> | undefined,
): Effect.fn.Return<ReadonlyArray<Models.ModelRef>, InvalidDispatch | Store.StoreError> {
  const { name } = preset;
  const choices = [
    given,
    before,
    preset.model,
    rt.config.model,
    { list: Lineups.DEFAULT },
  ] as const;
  for (const choice of choices) {
    if (choice === undefined || (Array.isArray(choice) && choice.length === 0)) {
      continue;
    }
    if (!isChoice(choice)) {
      return yield* new InvalidDispatch({
        reason: "invalid_model",
        preset: name,
        model: JSON.stringify(choice),
      });
    }
    if (choice === before) {
      const kept = yield* Effect.result(checkKept(rt, name, before));
      if (kept._tag === "Success") {
        return kept.success;
      }
      continue;
    }
    if (Models.isSavedList(choice)) {
      yield* checkListName(name, choice.list);
      const saved = yield* Lineups.read(rt.store, choice.list);
      if (Option.isSome(saved) && saved.value.length > 0) {
        return yield* checkKept(rt, name, saved.value);
      }
      continue;
    }
    return yield* checkAll(rt, name, Models.listOf(choice));
  }
  const unavailable: Array<string> = [];
  for (const provider of rt.harnesses.names()) {
    const entry = yield* rt.catalog.get(provider);
    if (entry === undefined) {
      continue;
    }
    if (entry.available) {
      return yield* checkAll(rt, name, [defaultOf(entry)]);
    }
    unavailable.push(
      `  ${entry.name} (${entry.label}): ${entry.unavailable?.message ?? "unavailable"}`,
    );
  }
  return yield* new InvalidDispatch({
    reason: "no_provider",
    preset: name,
    issues: unavailable.length === 0 ? "  Nest has no provider." : unavailable.join("\n"),
  });
});

/** The name of a list of models, where it is one. */
export const checkListName = (preset: string, name: string): Effect.Effect<void, InvalidDispatch> =>
  Lineups.isName(name)
    ? Effect.void
    : Effect.fail(new InvalidDispatch({ reason: "invalid_models_name", preset, model: name }));

/** Models to save, each checked as a dispatch's is, by the catalog's ids. */
export const checkSaved = (
  rt: Pick<Runtime, "catalog" | "harnesses">,
  models: ReadonlyArray<Models.ModelSelection>,
): Effect.Effect<ReadonlyArray<Models.ModelSelection>, InvalidDispatch> =>
  Effect.map(checkAll(rt, DEFAULT, models), (refs) => refs.map(Models.selectionOf));

/** Models as they were given, each only a selection: their providers may be away. */
export const checkSelections = (
  models: ReadonlyArray<Models.ModelSelection>,
): Effect.Effect<void, InvalidDispatch> =>
  models.length === 0 ? Effect.void : Effect.asVoid(refsOf(DEFAULT, models));

/** What Nest gives every run's session, beneath its preset's and its dispatch's. */
export interface SessionDefaults {
  readonly mode: string | undefined;
  readonly instructionsMode: Preset.InstructionsMode | undefined;
  readonly context: string | undefined;
  readonly mcpServers: ReadonlyArray<Harness.McpServerConfig>;
  readonly checkpoints: boolean;
}

/** What a run's session is opened with and its turns are given, beside its model and access. */
export type SessionSettings = SessionDefaults;

/**
 * A run's session settings: each its dispatch's, else its preset's, else Nest's. The contexts are
 * all told, Nest's first (the preset's for the thread's data); an MCP server takes the place of the
 * one of its name.
 */
export const sessionSettingsOf = (
  nest: SessionDefaults,
  spec: Preset.Spec,
  run: Pick<Store.Run, "checkpoints" | "context" | "instructionsMode" | "mcpServers" | "mode">,
  data: unknown,
): SessionSettings => {
  const context = joined([nest.context, spec.context(data), run.context]);
  return {
    mode: run.mode ?? spec.mode ?? nest.mode,
    instructionsMode: run.instructionsMode ?? spec.instructionsMode ?? nest.instructionsMode,
    context: context === "" ? undefined : context,
    mcpServers: mergeServers(nest.mcpServers, spec.mcpServers, run.mcpServers),
    checkpoints: run.checkpoints ?? spec.checkpoints ?? nest.checkpoints,
  };
};

/** Texts one after the other, each of a paragraph of its own. */
export const joined = (parts: ReadonlyArray<string | undefined>): string =>
  parts
    .flatMap((part) => {
      const text = part?.trim() ?? "";
      return text === "" ? [] : [text];
    })
    .join("\n\n");

/** Access over an access: a level given without the network or the shell takes their defaults. */
export const overAccess = (
  spec: Pick<Preset.Spec, "access" | "enforce" | "network" | "shell" | "subagents">,
  access: Events.RunAccess,
) => {
  const level = access.level ?? spec.access;
  const relevel = level !== spec.access;
  return {
    access: level,
    network: access.network ?? (relevel ? undefined : spec.network),
    shell: access.shell ?? (relevel ? undefined : spec.shell),
    enforce: access.enforce ?? spec.enforce,
    subagents: access.subagents ?? spec.subagents,
  };
};

/**
 * A preset as a run has it: with what the run's dispatch recorded over it, what of the dispatch
 * lives in this process (`inline`), and held under the run's ceiling. A child of the preset's own
 * runs without its instructions, result and check, which are for the parent's task.
 */
export const effective = <A extends Preset.Spec>(
  spec: A,
  run: Partial<
    Pick<
      Store.Run,
      | "access"
      | "asChild"
      | "ceiling"
      | "instructions"
      | "onInterrupted"
      | "reportProblems"
      | "result"
      | "resultRetries"
      | "skills"
    >
  >,
  inline: Inline = {},
): A => {
  const child = run.asChild === true;
  const result =
    inline.result ??
    (run.result === undefined
      ? child
        ? undefined
        : spec.result
      : Schemas.jsonCodecOf(run.result, "The run's result"));
  // A check is of its own result: a dispatch that asks for another has only its own.
  const own = child || run.result !== undefined ? undefined : spec.check;
  const tools = inline.tools;
  const named: A = {
    ...spec,
    instructions: joined([child ? undefined : spec.instructions, run.instructions]),
    result,
    check: inline.check ?? own,
    resultRetries: run.resultRetries ?? spec.resultRetries,
    reportProblems: run.reportProblems ?? spec.reportProblems,
    onInterrupted: run.onInterrupted ?? spec.onInterrupted,
    skills: [...spec.skills, ...(run.skills ?? [])],
    data: inline.data ?? spec.data,
    runData: inline.runData ?? spec.runData,
    ...(tools === undefined
      ? {}
      : { tools: (data: unknown) => [...spec.tools(data), ...tools(data)] }),
    ...(inline.toolkits === undefined
      ? {}
      : { toolkits: { ...spec.toolkits, ...inline.toolkits } }),
    ...(run.access === undefined ? {} : overAccess(spec, run.access)),
  };
  return run.ceiling === undefined ? named : capped(named, run.ceiling);
};

/** The spec a run runs with here; `undefined` when its preset, or its job, is gone. */
export const of = (rt: Pick<Runtime, "inline" | "presets">, run: Store.Run): Named | undefined => {
  const base = baseOf(rt, run);
  return base === undefined ? undefined : effective(base, run, rt.inline.get(run.id));
};

/** A preset held under a ceiling: never more access than it, nor a looser `enforce`. */
export const capped = <A extends Preset.Spec>(spec: A, ceiling: Events.Ceiling): A => {
  const own = accessOf(spec, "auto");
  const level = Access.lower(own.level, ceiling.level);
  return {
    ...spec,
    access: level,
    network: own.network && ceiling.network,
    shell: level !== "none" && own.shell && ceiling.shell,
    enforce: ceiling.enforce === "strict" ? "strict" : spec.enforce,
  };
};

/** An access asked for over a preset's, as far as it lowers the preset's own. */
export const lowered = (spec: Named, asked: Events.RunAccess): Events.RunAccess => {
  const held = capped(effective(spec, { access: asked }), ceilingOf(spec, spec.permissions, []));
  const { level, network, shell } = accessOf(held, "auto");
  return { level, network, shell, enforce: held.enforce };
};

/**
 * The most a run this one causes may do: its access, its approvals (`ask` stays `ask`), its
 * `enforce`, and its toolkits by name.
 */
export const ceilingOf = (
  spec: Named,
  permissions: Harness.Permissions,
  toolkits: Iterable<string>,
): Events.Ceiling => {
  const settings = accessOf(spec, permissions);
  return {
    level: settings.level,
    network: settings.network,
    shell: settings.shell,
    enforce: spec.enforce,
    permissions,
    toolkits: [...toolkits].toSorted(),
  };
};

/** Two ceilings as one: the lower of each. */
export const meet = (a: Events.Ceiling, b: Events.Ceiling): Events.Ceiling => ({
  level: Access.lower(a.level, b.level),
  network: a.network && b.network,
  shell: a.shell && b.shell,
  enforce: a.enforce === "strict" || b.enforce === "strict" ? "strict" : "best",
  permissions: a.permissions === "ask" || b.permissions === "ask" ? "ask" : "auto",
  toolkits: a.toolkits.filter((name) => b.toolkits.includes(name)),
});

/** What a caller that may not raise access is held to: the preset's own, or the plain one's. */
const whose = (spec: Preset.Spec) =>
  spec.name === undefined || spec.name === DEFAULT ? "a dispatch without a preset" : spec.name;

/**
 * Why a dispatch's access or permissions would let the agent do more than its preset's say, or
 * nothing: a higher level, the network or a shell it lacks, `auto` where it asks, or `best`
 * where it is `strict`.
 */
export const raisedBy = (
  spec: Preset.Spec,
  asked: {
    readonly access?: Events.RunAccess | undefined;
    readonly permissions?: Harness.Permissions | undefined;
  },
): string | undefined => {
  const name = whose(spec);
  const own = accessOf(spec, spec.permissions);
  const wanted = effective(spec, { access: asked.access });
  const settings = accessOf(wanted, asked.permissions ?? spec.permissions);
  if (Access.exceeds(settings, own)) {
    return `access ${Access.describe(settings)} is above that of ${name} (${Access.describe(own)}).`;
  }
  if (Access.fewerApprovals(settings.permissions, own.permissions)) {
    return `permissions auto would answer what ${name} asks a caller to approve.`;
  }
  if (wanted.enforce === "best" && spec.enforce === "strict") {
    return `enforce best would run ${name} on a provider that cannot hold its access.`;
  }
  if (wanted.subagents === true && spec.subagents !== true) {
    return `subagents would be there for ${name}, which has none.`;
  }
  return undefined;
};

/** Where a run is sent, and what it is given, beyond its access. */
export interface Reach {
  readonly workspace?: Store.Run["workspace"];
  readonly cwd?: Store.Run["cwd"];
  readonly mcpServers?: Store.Run["mcpServers"];
  readonly toolkits?: Store.Run["toolkits"];
  readonly skills?: ReadonlyArray<string | Preset.Skill> | undefined;
}

/** Where a dispatch sends its run, or what it gives it, beyond what its preset has. */
const reachRaised = (spec: Preset.Spec, body: Reach): string | undefined => {
  const { workspace, cwd } = body;
  const name = whose(spec);
  if (
    workspace !== undefined &&
    workspace !== "worktree" &&
    !(typeof workspace === "object" && "kind" in workspace && workspace.repository === undefined) &&
    !(workspace === "current" && (spec.workspace ?? "current") === "current")
  ) {
    return `workspace ${JSON.stringify(workspace)} is another than that of ${name}; a worktree of Nest's repository is all that may be asked for.`;
  }
  if (typeof workspace === "object" && "kind" in workspace && workspace.branch !== undefined) {
    return `branch ${JSON.stringify(workspace.branch)} may be one that ${name} was not given to work on.`;
  }
  if (cwd !== undefined && (isAbsolute(cwd) || cwd.split(/[\\/]/).includes(".."))) {
    return `cwd ${JSON.stringify(cwd)} is outside the run's workspace.`;
  }
  if (body.mcpServers !== undefined && body.mcpServers.length > 0) {
    return "MCP servers run programs, or reach servers, that the preset was not given.";
  }
  if (body.skills !== undefined && body.skills.length > 0) {
    return "skills are folders of this machine that the preset was not given.";
  }
  const switched = Object.entries(body.toolkits ?? {})
    .filter(([, given]) => given !== false)
    .map(([kit]) => kit);
  if (switched.length > 0) {
    return `toolkits ${switched.join(", ")} would be switched on, or changed, for ${name}.`;
  }
  return undefined;
};

/** Why a run with these settings is more than its preset's own, in words; none when it is not. */
export const raisedOver = (
  spec: Preset.Spec,
  given: Reach & {
    readonly access?: Events.RunAccess | undefined;
    readonly permissions?: Access.Permissions | undefined;
  },
): string | undefined => raisedBy(spec, given) ?? reachRaised(spec, given);

/**
 * Why a message that goes on as `run` did would reach more than a dispatch of its preset could,
 * for a caller that may not raise access: a steer's words go to the run's session, or to a
 * follow-up that keeps its settings, and so do those of a dispatch on its thread that names no
 * preset. A run whose preset is gone is refused as well, as nothing is left to hold it to.
 */
export const goesOnRaised = (base: Preset.Spec | undefined, run: Store.Run): string | undefined => {
  if (base === undefined) {
    return `${labelOf(run)}, which ${run.id} is of, is not known here.`;
  }
  if ([...(run.tools ?? []), ...(run.code ?? [])].length > 0) {
    return `Run ${run.id} was dispatched with private tools, which are not reached without raiseAccess.`;
  }
  if (run.cwd !== undefined && run.restrictCwd !== true) {
    return `Run ${run.id} was dispatched with an unrestricted cwd, which is not reached without raiseAccess.`;
  }
  const raised = raisedOver(base, run);
  return raised === undefined ? undefined : `Run ${run.id} was dispatched with more: ${raised}`;
};

/** Why `model` cannot hold `access`, in words. */
export const unheldReason = (
  model: Models.ModelRef,
  access: Harness.Access,
  holding: Access.Holding,
) =>
  `${Models.keyOf(model)} cannot hold access ${Access.describe(access)}${holding.note === undefined ? "" : `: ${holding.note}`}`;

/**
 * Under `enforce: "strict"`, a dispatch that no provider of its models can hold is refused at
 * once.
 */
export const checkAccess = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  spec: Named,
  models: ReadonlyArray<Models.ModelRef>,
  permissions: Harness.Permissions,
) {
  if (spec.enforce !== "strict") {
    return;
  }
  const access = accessOf(spec, permissions);
  const reasons: Array<string> = [];
  for (const model of models) {
    // None for a provider removed since: the run says so, when it starts.
    const holding = yield* harnesses.use(model.provider).pipe(
      Effect.map(({ harness }) => holdingOf(harness, access)),
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );
    if (holding === undefined || holding.held) {
      return;
    }
    reasons.push(unheldReason(model, access, holding));
  }
  return yield* new InvalidDispatch({
    reason: "access_not_held",
    preset: spec.name,
    issues: reasons.join("; "),
  });
});

/** The creation data as JSON, checked against the preset's schema, for a new thread. */
export const dataFor = Effect.fnUntraced(function* (spec: Named, data: unknown, exists: boolean) {
  const schema = spec.data;
  if (schema === undefined) {
    if (data !== undefined) {
      return yield* new InvalidDispatch({ reason: "no_data_schema", preset: spec.name });
    }
    return undefined;
  }
  if (exists) {
    return undefined;
  }
  return yield* schema
    .toJson(data)
    .pipe(
      Effect.mapError(
        (issues) => new InvalidDispatch({ reason: "invalid_data", preset: spec.name, issues }),
      ),
    );
});

/** The thread's creation data, decoded with the preset's schema. */
export const decodeData = (
  spec: Named,
  thread: string,
  stored: unknown,
): Effect.Effect<unknown, InvalidDispatch> =>
  spec.data === undefined
    ? Effect.succeed(undefined)
    : spec.data.decode(stored).pipe(
        Effect.map((decoded) => decoded.value),
        Effect.mapError(
          (issues) =>
            new InvalidDispatch({
              reason: "invalid_stored_data",
              preset: spec.name,
              thread,
              cause: new Error(issues),
            }),
        ),
      );

/**
 * A dispatch's run data as JSON, checked against the preset's schema; none when it gave none. A
 * job's code is written for its run data, so one that needs it is refused without.
 */
export const runDataFor = Effect.fnUntraced(function* (spec: Named, given: unknown) {
  if (given === undefined && (spec.job === undefined || spec.runData === undefined)) {
    return undefined;
  }
  if (spec.runData === undefined) {
    return yield* new InvalidDispatch({ reason: "no_run_data_schema", preset: spec.name });
  }
  return yield* spec.runData
    .toJson(given)
    .pipe(
      Effect.mapError(
        (issues) => new InvalidDispatch({ reason: "invalid_run_data", preset: spec.name, issues }),
      ),
    );
});

/** The run's own data, decoded with the preset's schema; none for a run that was given none. */
export const decodeRunData = (
  spec: Named,
  run: Pick<Store.Run, "thread" | "runData">,
): Effect.Effect<unknown, InvalidDispatch> =>
  spec.runData === undefined || run.runData === undefined
    ? Effect.succeed(undefined)
    : spec.runData.decode(run.runData).pipe(
        Effect.map((decoded) => decoded.value),
        Effect.mapError(
          (issues) =>
            new InvalidDispatch({
              reason: "invalid_stored_run_data",
              preset: spec.name,
              thread: run.thread,
              cause: new Error(issues),
            }),
        ),
      );

/** The preset's workspace for a thread with this creation data. */
export const workspaceOf = (
  spec: Named,
  data: unknown,
): Effect.Effect<Workspace.Choice, InvalidDispatch> => {
  const choice = spec.workspace;
  if (choice === undefined) {
    return Effect.succeed("current");
  }
  return Effect.try({
    try: () => (typeof choice === "function" ? choice(data) : choice),
    catch: (cause) =>
      new InvalidDispatch({ reason: "invalid_workspace", preset: spec.name, cause }),
  }).pipe(
    Effect.flatMap((given) =>
      Workspace.isChoice(given)
        ? Effect.succeed(given)
        : Effect.fail(new InvalidDispatch({ reason: "invalid_workspace", preset: spec.name })),
    ),
  );
};

/**
 * Where a thread's last run worked, or where its next one will: Nest's own directory, another, or
 * the worktree the thread has. None for a thread whose worktree is not made yet.
 */
export const placeOf = Effect.fnUntraced(function* (
  spec: Named,
  host: { readonly root: string; readonly path: Path.Path },
  thread: Store.Thread,
  run: Store.Run | undefined,
) {
  const choice =
    run?.workspace ??
    (thread.workspace === undefined
      ? yield* workspaceOf(spec, yield* decodeData(spec, thread.id, thread.data))
      : "worktree");
  if (choice === "current") {
    return { id: undefined, kind: "current" as const, path: host.root };
  }
  if (typeof choice === "object" && "path" in choice) {
    return {
      id: undefined,
      kind: "path" as const,
      path: host.path.resolve(host.root, choice.path),
    };
  }
  return thread.workspace === undefined
    ? undefined
    : { id: thread.workspace.id, kind: "worktree" as const, path: thread.workspace.path };
});
