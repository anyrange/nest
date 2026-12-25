// The agents Nest was given, each checked, named and with its skills read, and the built-in
// default agent beside them. What a dispatch needs of an agent is here: which agent, which
// models (named, or the default the catalog gives), whether a harness holds the access, what a
// dispatch changes of it, the thread's creation data.
import { isAbsolute } from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Agent from "./Agent.ts";
import type * as Catalog from "./Catalog.ts";
import { defaultRef, findModel, knowsModels } from "./Catalog.ts";
import { InvalidDispatch, InvalidOptions, UnknownAgent } from "./Errors.ts";
import type * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Lineups from "./Lineups.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Models from "./Models.ts";
import { accessOf, holdingOf } from "./Policy.ts";
import * as Skills from "./Skills.ts";
import type * as Store from "./Store.ts";
import * as Workspace from "./Workspace.ts";

/** An agent Nest was given, with its name, and its skills read. */
export type Named = Agent.Spec & {
  readonly name: string;
  readonly skills: ReadonlyArray<Agent.Skill>;
};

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

/** An agent's problem, or the agent with its name (its skills not read yet). */
const nameAgent = (
  agent: Agent.Any,
): Effect.Effect<Agent.Spec & { readonly name: string }, InvalidOptions> => {
  if (!Agent.isAgent(agent)) {
    return Effect.fail(new InvalidOptions({ reason: "not_an_agent" }));
  }
  const spec = Agent.specOf(agent);
  const name = spec.name;
  if (name === undefined) {
    return Effect.fail(new InvalidOptions({ reason: "no_name" }));
  }
  if (!Agent.NAME.test(name)) {
    return Effect.fail(new InvalidOptions({ reason: "bad_agent_name", agent: name }));
  }
  const problem = Agent.toolProblemOf(agent);
  if (problem !== undefined) {
    return Effect.fail(new InvalidOptions({ reason: "bad_tools", agent: name, problem }));
  }
  const workspace = spec.workspace;
  if (
    workspace !== undefined &&
    typeof workspace !== "function" &&
    !Workspace.isChoice(workspace)
  ) {
    return Effect.fail(new InvalidOptions({ reason: "bad_workspace", agent: name }));
  }
  const servers = mcpServersProblem(spec.mcpServers);
  if (servers !== undefined) {
    return Effect.fail(
      new InvalidOptions({ reason: "bad_mcp_servers", agent: name, problem: servers }),
    );
  }
  return Effect.succeed({ ...spec, name, instructions: spec.instructions?.trim() ?? "" });
};

/**
 * The name of the agent a dispatch that names none runs: Nest's own, with no instructions, or an
 * agent given by this name, which takes its place.
 */
export const DEFAULT = "default";

/**
 * The built-in default agent: no instructions of its own (a dispatch gives them), `read`
 * access, Nest's models, the saved default or the first available harness's own.
 */
export const defaultAgent: Agent.Any = Agent.make({
  name: DEFAULT,
  description: "Nest's own agent: no instructions but the dispatch's.",
});

/**
 * The agents by name, each checked and with its skills read (from `root`), and the default one
 * unless an agent is given its name.
 */
export const check = Effect.fnUntraced(function* (given: ReadonlyArray<Agent.Any>, root: string) {
  const agents = new Map<string, Named>();
  const all = given.some((agent) => Agent.isAgent(agent) && agent.name === DEFAULT)
    ? given
    : [...given, defaultAgent];
  for (const agent of all) {
    const named = yield* nameAgent(agent);
    if (agents.has(named.name)) {
      return yield* new InvalidOptions({ reason: "duplicate_agent", agent: named.name });
    }
    const skills = yield* Skills.resolve(named.skills, root).pipe(
      Effect.mapError(
        (error) =>
          new InvalidOptions({ reason: "bad_skill", agent: named.name, problem: error.message }),
      ),
    );
    agents.set(named.name, { ...named, skills });
  }
  return agents;
});

/** An agent `agents.get` made when it was asked for, given back. */
const standInOf = (agents: ReadonlyMap<string, Named>, given: Agent.Any): Named | undefined => {
  const { name } = Agent.specOf(given);
  const found = name === undefined ? undefined : agents.get(name);
  return found !== undefined && Agent.identityOf(found) === Agent.identityOf(given)
    ? found
    : undefined;
};

/** The agent by its name, or by the value (or a copy of it); the default one for none. */
export const resolve = (
  agents: ReadonlyMap<string, Named>,
  agentOrName: Agent.Any | string | undefined,
): Effect.Effect<Named, UnknownAgent> => {
  if (agentOrName === undefined) {
    agentOrName = DEFAULT;
  }
  const found =
    typeof agentOrName === "string"
      ? // One that stands for an agent of another machine (`Elsewhere`) is no name to dispatch by.
        agentOrName.includes("@")
        ? undefined
        : agents.get(agentOrName)
      : ([...agents.values()].find(
          (named) => Agent.identityOf(named) === Agent.identityOf(agentOrName),
        ) ?? standInOf(agents, agentOrName));
  return found === undefined
    ? Effect.fail(
        new UnknownAgent({
          agent:
            typeof agentOrName === "string"
              ? agentOrName
              : (agentOrName.name ?? "(an agent this Nest was not given)"),
          known: [...agents.keys()],
        }),
      )
    : Effect.succeed(found);
};

/** A list of models, each parsed; Nest may not have their harnesses. */
export const parseModels = (
  agent: string,
  entries: ReadonlyArray<Models.Entry>,
): Effect.Effect<ReadonlyArray<Models.ModelRef>, InvalidDispatch> =>
  entries.length === 0
    ? Effect.fail(new InvalidDispatch({ reason: "no_models", agent }))
    : Effect.forEach(entries, (entry) =>
        Models.parse(entry).pipe(
          Effect.mapError(
            (cause) =>
              new InvalidDispatch({
                reason: "invalid_model",
                agent,
                model: typeof entry === "string" ? entry : entry.model,
                cause,
              }),
          ),
        ),
      );

/** A model as it was parsed, if Nest has its harness now. */
const onHarness = (
  harnesses: Harnesses.Harnesses,
  agent: string,
  model: Models.ModelRef,
): Effect.Effect<Models.ModelRef, InvalidDispatch> =>
  harnesses.current(model.harness) === undefined
    ? Effect.fail(
        new InvalidDispatch({
          reason: "unknown_harness",
          agent,
          model: model.ref,
          harness: model.harness,
          issues: `Harnesses: ${harnesses.names().join(", ") || "none"}.`,
        }),
      )
    : Effect.succeed(model);

/** A dispatch's list of models, each parsed and on a harness Nest has now. */
const modelsOn = (
  harnesses: Harnesses.Harnesses,
  agent: string,
  entries: ReadonlyArray<Models.Entry>,
) =>
  Effect.flatMap(parseModels(agent, entries), (models) =>
    Effect.forEach(models, (model) => onHarness(harnesses, agent, model)),
  );

/** What a dispatch says of its models: one with its options, a failover list, or neither. */
export interface ModelChoice {
  readonly model?: string | undefined;
  readonly options?: Models.Options | undefined;
  readonly models?: Models.List | undefined;
}

/** What of a choice does not go together; none where it does. */
export const choiceProblem = (
  agent: string,
  { model, options, models }: ModelChoice,
): InvalidDispatch | undefined =>
  models === undefined
    ? undefined
    : model !== undefined
      ? new InvalidDispatch({ reason: "model_and_models", agent })
      : options !== undefined
        ? new InvalidDispatch({
            reason: "invalid_model_options",
            agent,
            issues: "options go with model; in a list of models, give each entry its effort.",
          })
        : undefined;

/** The models a run is tried on, and their settings beside the effort each has. */
export interface Chosen {
  readonly models: ReadonlyArray<Models.ModelRef>;
  readonly options: Models.Options | undefined;
}

/**
 * The models a dispatch runs on, in order: its own (`model` with its `options`, or `models`),
 * else its agent's, else Nest's, else the saved list `default`, else the default model of the first
 * harness the catalog finds available, in Nest's order. A list by its name that no one has saved
 * says nothing: the next of these is asked. Each named model, with its settings, is checked against
 * the catalog where it lists its harness's models; where it lists none, the model is passed through.
 */
export const modelsFor = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  catalog: Catalog.Catalog["Service"],
  agent: Named,
  choice: ModelChoice,
  nestModels: Models.List | undefined,
  saved: (name: string) => Effect.Effect<Option.Option<Lineups.Lineup>, Store.StoreError>,
): Effect.fn.Return<Chosen, InvalidDispatch | Store.StoreError> {
  const problem = choiceProblem(agent.name, choice);
  if (problem !== undefined) {
    return yield* problem;
  }
  const { options } = choice;
  const effort = options?.effort;
  const withEffort = (entry: Models.Entry): Models.Entry => {
    if (effort === undefined) {
      return entry;
    }
    return typeof entry === "string"
      ? { model: entry, effort }
      : { model: entry.model, effort: entry.effort ?? effort };
  };
  const lists: ReadonlyArray<Models.List | undefined> =
    choice.model !== undefined
      ? [[choice.model]]
      : [choice.models, agent.models, nestModels, Lineups.DEFAULT];
  for (const list of lists) {
    if (list === undefined || list.length === 0) {
      continue;
    }
    if (typeof list !== "string") {
      const models = yield* modelsOn(harnesses, agent.name, list.map(withEffort));
      return {
        models: yield* Effect.forEach(models, (model) =>
          checkModel(catalog, agent.name, model, options),
        ),
        options,
      };
    }
    yield* checkListName(agent.name, list);
    const kept = yield* saved(list);
    if (Option.isSome(kept) && kept.value.models.length > 0) {
      return yield* fromSaved(harnesses, catalog, agent.name, kept.value, options);
    }
  }
  const unavailable: Array<string> = [];
  for (const name of harnesses.names()) {
    const entry = yield* catalog.get(name);
    if (entry === undefined) {
      continue;
    }
    if (entry.available) {
      const models = yield* modelsOn(harnesses, agent.name, [withEffort(defaultRef(entry))]);
      return {
        models: yield* Effect.forEach(models, (model) =>
          checkModel(catalog, agent.name, model, options),
        ),
        options,
      };
    }
    unavailable.push(
      `  ${entry.name} (${entry.label}): ${entry.unavailable?.message ?? "unavailable"}`,
    );
  }
  return yield* new InvalidDispatch({
    reason: "no_harness",
    agent: agent.name,
    issues: unavailable.length === 0 ? "  Nest has no harness." : unavailable.join("\n"),
  });
});

/** The name of a list of models, where it is one. */
export const checkListName = (agent: string, name: string): Effect.Effect<void, InvalidDispatch> =>
  Lineups.isName(name)
    ? Effect.void
    : Effect.fail(new InvalidDispatch({ reason: "invalid_models_name", agent, model: name }));

/**
 * The models of a saved list that can run now: one whose harness or model has gone since it was
 * saved, or that does not take the dispatch's settings, is passed over while another is left. The
 * dispatch's settings go before the saved ones: the dispatch is the nearer word.
 */
const fromSaved = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  catalog: Catalog.Catalog["Service"],
  agent: string,
  saved: Lineups.Lineup,
  given: Models.Options | undefined,
): Effect.fn.Return<Chosen, InvalidDispatch> {
  const options = mergeOptions(saved.options, given);
  const tried = yield* Effect.forEach(saved.models, (entry) => {
    const { model, effort } = typeof entry === "string" ? { model: entry } : entry;
    return Effect.result(
      checkNamed(harnesses, catalog, agent, model, {
        ...options,
        effort: given?.effort ?? effort ?? options?.effort,
      }),
    );
  });
  const models = tried.flatMap((each) => (each._tag === "Success" ? [each.success] : []));
  const failed = tried.find((each) => each._tag === "Failure");
  return models.length === 0 && failed !== undefined
    ? yield* Effect.fail(failed.failure)
    : { models, options };
});

/** Settings over others: each one `over` has is its own. */
const mergeOptions = (
  under: Models.Options | undefined,
  over: Models.Options | undefined,
): Models.Options | undefined => {
  if (under === undefined || over === undefined) {
    return over ?? under;
  }
  return {
    effort: over.effort ?? under.effort,
    mode: over.mode ?? under.mode,
    fastMode: over.fastMode ?? under.fastMode,
    serviceTier: over.serviceTier ?? under.serviceTier,
    thinking: over.thinking ?? under.thinking,
    extra: { ...under.extra, ...over.extra },
  };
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

/**
 * A model checked against its harness's catalog entry, where the entry lists models: that it
 * has the model, and that its effort and the other settings it lists are ones it takes (the
 * harness says in the run of any it does not have). A model named loosely (by its label, or some
 * of its words) comes back by the catalog's id for it.
 */
const checkModel = Effect.fnUntraced(function* (
  catalog: Catalog.Catalog["Service"],
  agent: string,
  model: Models.ModelRef,
  options: Models.Options | undefined,
) {
  if (model.model === undefined) {
    return model;
  }
  const entry = yield* catalog.get(model.harness);
  if (entry === undefined || !knowsModels(entry)) {
    return model;
  }
  const info = findModel(entry, model.model);
  if (info === undefined) {
    return yield* new InvalidDispatch({
      reason: "unknown_model",
      agent,
      model: model.model,
      harness: entry.label,
      issues: `Its models: ${entry.models.map((each) => `${entry.name}/${each.id}`).join(", ")}.`,
    });
  }
  const asked = {
    ...Models.settingsOf(options),
    ...(model.effort === undefined ? {} : { effort: model.effort }),
  };
  for (const [id, value] of Object.entries(asked)) {
    const issues = settingProblem(info, id, value);
    if (issues !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_model_options",
        agent,
        model: model.ref,
        issues,
      });
    }
  }
  return info.id === model.model
    ? model
    : { ...model, model: info.id, ref: `${model.harness}/${info.id}` };
});

/** One model by its ref and settings, on a harness Nest has, checked against the catalog. */
const checkNamed = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  catalog: Catalog.Catalog["Service"],
  agent: string,
  model: string,
  options: Models.Options | undefined,
) {
  const parsed = yield* Models.parse({ model, effort: options?.effort }).pipe(
    Effect.mapError(
      (cause) => new InvalidDispatch({ reason: "invalid_model", agent, model, cause }),
    ),
  );
  return yield* checkModel(catalog, agent, yield* onHarness(harnesses, agent, parsed), options);
});

/** A model to save as the default, checked as a dispatch's is, by the catalog's id for it. */
export const checkDefault = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  catalog: Catalog.Catalog["Service"],
  model: string,
  options: Models.Options,
): Effect.fn.Return<Lineups.DefaultModel, InvalidDispatch> {
  const checked = yield* checkNamed(harnesses, catalog, DEFAULT, model, options);
  const kept = {
    ...(checked.effort === undefined ? {} : { effort: checked.effort }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.fastMode === undefined ? {} : { fastMode: options.fastMode }),
    ...(options.serviceTier === undefined ? {} : { serviceTier: options.serviceTier }),
    ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
    ...(options.extra === undefined ? {} : { extra: options.extra }),
  };
  return {
    model: checked.ref,
    ...(Object.keys(kept).length === 0 ? {} : { options: kept }),
  };
});

/** A list of models to save by a name, each checked as a dispatch's is, by the catalog's ids. */
export const checkLineup = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  catalog: Catalog.Catalog["Service"],
  name: string,
  entries: ReadonlyArray<Models.Entry>,
): Effect.fn.Return<ReadonlyArray<Models.Entry>, InvalidDispatch> {
  yield* checkListName(DEFAULT, name);
  const models = yield* modelsOn(harnesses, `The list ${name}`, entries);
  return yield* Effect.forEach(models, (model) =>
    Effect.map(checkModel(catalog, DEFAULT, model, undefined), Models.entryOf),
  );
});

/** What Nest gives every run's session, beneath its agent's and its dispatch's. */
export interface SessionDefaults {
  readonly mode: string | undefined;
  readonly instructionsMode: Agent.InstructionsMode | undefined;
  readonly context: string | undefined;
  readonly mcpServers: ReadonlyArray<Harness.McpServerConfig>;
  readonly checkpoints: boolean;
}

/** What a run's session is opened with and its turns are given, beside its model and access. */
export interface SessionSettings extends SessionDefaults {
  readonly modelOptions: Readonly<Record<string, Models.OptionValue>> | undefined;
}

/**
 * A run's session settings: each its dispatch's, else its agent's, else Nest's. The contexts are
 * all told, Nest's first (the agent's for the thread's data); an MCP server takes the place of the one of its name.
 */
export const sessionSettingsOf = (
  nest: SessionDefaults,
  agent: Agent.Spec,
  run: Pick<
    Store.Run,
    "checkpoints" | "context" | "instructionsMode" | "mcpServers" | "mode" | "modelOptions"
  >,
  data: unknown,
): SessionSettings => {
  const context = [nest.context, agent.context(data), run.context]
    .flatMap((part) => {
      const text = part?.trim() ?? "";
      return text === "" ? [] : [text];
    })
    .join("\n\n");
  return {
    mode: run.mode ?? agent.mode ?? nest.mode,
    modelOptions: run.modelOptions,
    instructionsMode: run.instructionsMode ?? agent.instructionsMode ?? nest.instructionsMode,
    context: context === "" ? undefined : context,
    mcpServers: mergeServers(nest.mcpServers, agent.mcpServers, run.mcpServers),
    checkpoints: run.checkpoints ?? agent.checkpoints ?? nest.checkpoints,
  };
};

/**
 * The agent as a run has it: its instructions, then the dispatch's; the access the dispatch
 * asked for over its own (a level given without the network or the shell takes their defaults
 * for that level).
 */
export const effective = <A extends Agent.Spec>(
  agent: A,
  run: {
    readonly instructions?: string | undefined;
    readonly access?: Events.RunAccess | undefined;
    readonly ceiling?: Events.Ceiling | undefined;
  },
): A => {
  const access = run.access;
  const instructions =
    run.instructions === undefined || run.instructions.trim() === ""
      ? agent.instructions
      : [agent.instructions ?? "", run.instructions.trim()]
          .filter((part) => part !== "")
          .join("\n\n");
  let named: A = instructions === agent.instructions ? agent : { ...agent, instructions };
  if (access !== undefined) {
    const level = access.level ?? agent.access;
    const relevel = access.level !== undefined && access.level !== agent.access;
    named = {
      ...named,
      access: level,
      network: access.network ?? (relevel ? undefined : agent.network),
      shell: access.shell ?? (relevel ? undefined : agent.shell),
      enforce: access.enforce ?? agent.enforce,
    };
  }
  return run.ceiling === undefined ? named : capped(named, run.ceiling);
};

/** The agent's access as a whole, with these permissions: the network and shell resolved. */
export const settingsOf = (agent: Agent.Spec, permissions: Harness.Permissions): Access.Settings =>
  Access.settings({
    level: agent.access,
    permissions,
    network: agent.network,
    shell: agent.shell,
  });

/** An agent held under a ceiling: never more access than it, nor a looser `enforce`. */
export const capped = <A extends Agent.Spec>(agent: A, ceiling: Events.Ceiling): A => {
  const own = settingsOf(agent, "auto");
  const level = Access.lower(own.level, ceiling.level);
  return {
    ...agent,
    access: level,
    network: own.network && ceiling.network,
    shell: level !== "none" && own.shell && ceiling.shell,
    enforce: ceiling.enforce === "strict" ? "strict" : agent.enforce,
  };
};

/**
 * The most a run this one causes may do: its access, its approvals (`ask` stays `ask`), its
 * `enforce`, and its toolkits by name.
 */
export const ceilingOf = (
  agent: Named,
  permissions: Harness.Permissions,
  toolkits: Iterable<string>,
): Events.Ceiling => {
  const settings = settingsOf(agent, permissions);
  return {
    level: settings.level,
    network: settings.network,
    shell: settings.shell,
    enforce: agent.enforce,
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

/**
 * Why a dispatch's access or permissions would let the agent do more than its own say, or
 * nothing: a higher level, the network or a shell it lacks, `auto` where it asks, or `best`
 * where it is `strict`.
 */
export const raisedBy = (
  agent: Agent.Spec,
  asked: {
    readonly access?: Events.RunAccess | undefined;
    readonly permissions?: Harness.Permissions | undefined;
  },
): string | undefined => {
  const name = agent.name ?? "the agent";
  const own = settingsOf(agent, agent.permissions);
  const wanted = effective(agent, { access: asked.access });
  const settings = settingsOf(wanted, asked.permissions ?? agent.permissions);
  if (Access.exceeds(settings, own)) {
    return `access ${Access.describe(settings)} is above ${name}'s own (${Access.describe(own)}).`;
  }
  if (Access.fewerApprovals(settings.permissions, own.permissions)) {
    return `permissions auto would answer what ${name} asks a caller to approve.`;
  }
  if (wanted.enforce === "best" && agent.enforce === "strict") {
    return `enforce best would run ${name} on a harness that cannot hold its access.`;
  }
  return undefined;
};

/** Where a run is sent, and what it is given, beyond its access. */
export interface Reach {
  readonly workspace?: Store.Run["workspace"];
  readonly cwd?: Store.Run["cwd"];
  readonly mcpServers?: Store.Run["mcpServers"];
  readonly toolkits?: Store.Run["toolkits"];
}

/** Where a dispatch sends its run, or what it gives it, beyond what its agent has. */
const reachRaised = (agent: string, named: Agent.Spec, body: Reach): string | undefined => {
  const { workspace, cwd } = body;
  if (
    workspace !== undefined &&
    workspace !== "worktree" &&
    !(typeof workspace === "object" && "kind" in workspace && workspace.repository === undefined) &&
    !(workspace === "current" && (named.workspace ?? "current") === "current")
  ) {
    return `workspace ${JSON.stringify(workspace)} is another than ${agent}'s own; a worktree of Nest's repository is all that may be asked for.`;
  }
  if (cwd !== undefined && (isAbsolute(cwd) || cwd.split(/[\\/]/).includes(".."))) {
    return `cwd ${JSON.stringify(cwd)} is outside the run's workspace.`;
  }
  if (body.mcpServers !== undefined && body.mcpServers.length > 0) {
    return "MCP servers run programs, or reach servers, that the agent was not given.";
  }
  const switched = Object.entries(body.toolkits ?? {})
    .filter(([, given]) => given !== false)
    .map(([name]) => name);
  if (switched.length > 0) {
    return `toolkits ${switched.join(", ")} would be switched on, or changed, for ${agent}.`;
  }
  return undefined;
};

/** Why a run with these settings is more than its agent's own, in words; none when it is not. */
export const raisedOver = (
  agent: string,
  named: Agent.Spec,
  given: Reach & {
    readonly access?: Events.RunAccess | undefined;
    readonly permissions?: Access.Permissions | undefined;
  },
): string | undefined =>
  (given.access === undefined && given.permissions === undefined
    ? undefined
    : raisedBy(named, { access: given.access, permissions: given.permissions })) ??
  reachRaised(agent, named, given);

/**
 * Why a steer of `run` would reach more than a dispatch of its agent could, for a caller that may
 * not raise access: its words go to the run's session, or to a follow-up that keeps its settings.
 * A run whose agent is gone is refused as well, as nothing is left to hold it to.
 */
export const steerRaised = (named: Agent.Spec | undefined, run: Store.Run): string | undefined => {
  if (named === undefined) {
    return `${run.agent}, the agent of ${run.id}, is not known here.`;
  }
  if (run.tools !== undefined && run.tools.length > 0) {
    return `Run ${run.id} was dispatched with private tools, which are not reached without raiseAccess.`;
  }
  if (run.cwd !== undefined && run.restrictCwd !== true) {
    return `Run ${run.id} was dispatched with an unrestricted cwd, which is not reached without raiseAccess.`;
  }
  const raised = raisedOver(run.agent, named, run);
  return raised === undefined ? undefined : `Run ${run.id} was dispatched with more: ${raised}`;
};

/** Why `model` cannot hold `access`, in words. */
export const unheldReason = (
  model: Models.ModelRef,
  access: Harness.Access,
  holding: Access.Holding,
) =>
  `${model.ref} cannot hold access ${Access.describe(access)}${holding.note === undefined ? "" : `: ${holding.note}`}`;

/**
 * Under `enforce: "strict"`, a dispatch that no harness of its models can hold is refused at
 * once.
 */
export const checkAccess = Effect.fnUntraced(function* (
  harnesses: Harnesses.Harnesses,
  agent: Named,
  models: ReadonlyArray<Models.ModelRef>,
  permissions: Harness.Permissions,
) {
  if (agent.enforce !== "strict") {
    return;
  }
  const access = accessOf(agent, permissions);
  const holdings: Array<{ model: Models.ModelRef; holding: Access.Holding | undefined }> = [];
  for (const model of models) {
    holdings.push({
      model,
      // None for a harness removed since: the run says so, when it starts.
      holding: yield* harnesses.use(model.harness).pipe(
        Effect.map(({ harness }) => holdingOf(harness, access)),
        Effect.scoped,
        Effect.orElseSucceed(() => undefined),
      ),
    });
  }
  if (holdings.every(({ holding }) => holding !== undefined && !holding.held)) {
    return yield* Effect.fail(
      new InvalidDispatch({
        reason: "access_not_held",
        agent: agent.name,
        issues: holdings
          .map(({ model, holding }) =>
            holding === undefined ? model.ref : unheldReason(model, access, holding),
          )
          .join("; "),
      }),
    );
  }
});

/** The creation data as JSON, checked against the agent's schema, for a new thread. */
export const dataFor = Effect.fnUntraced(function* (agent: Named, data: unknown, exists: boolean) {
  const schema = agent.data;
  if (schema === undefined) {
    if (data !== undefined) {
      return yield* new InvalidDispatch({ reason: "no_data_schema", agent: agent.name });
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
        (issues) => new InvalidDispatch({ reason: "invalid_data", agent: agent.name, issues }),
      ),
    );
});

/** The thread's creation data, decoded with the agent's schema. */
export const decodeData = (
  agent: Named,
  thread: string,
  stored: unknown,
): Effect.Effect<unknown, InvalidDispatch> =>
  agent.data === undefined
    ? Effect.succeed(undefined)
    : agent.data.decode(stored).pipe(
        Effect.map((decoded) => decoded.value),
        Effect.mapError(
          (issues) =>
            new InvalidDispatch({
              reason: "invalid_stored_data",
              agent: agent.name,
              thread,
              cause: new Error(issues),
            }),
        ),
      );

/**
 * A dispatch's run data as JSON, checked against the agent's schema; none when it gave none. A
 * job's code is written for its run data, so one that needs it is refused without.
 */
export const runDataFor = Effect.fnUntraced(function* (agent: Named, given: unknown) {
  if (given === undefined && (agent.job === undefined || agent.runData === undefined)) {
    return undefined;
  }
  if (agent.runData === undefined) {
    return yield* new InvalidDispatch({ reason: "no_run_data_schema", agent: agent.name });
  }
  return yield* agent.runData
    .toJson(given)
    .pipe(
      Effect.mapError(
        (issues) => new InvalidDispatch({ reason: "invalid_run_data", agent: agent.name, issues }),
      ),
    );
});

/** The run's own data, decoded with the agent's schema; none for a run that was given none. */
export const decodeRunData = (
  agent: Named,
  run: Pick<Store.Run, "thread" | "runData">,
): Effect.Effect<unknown, InvalidDispatch> =>
  agent.runData === undefined || run.runData === undefined
    ? Effect.succeed(undefined)
    : agent.runData.decode(run.runData).pipe(
        Effect.map((decoded) => decoded.value),
        Effect.mapError(
          (issues) =>
            new InvalidDispatch({
              reason: "invalid_stored_run_data",
              agent: agent.name,
              thread: run.thread,
              cause: new Error(issues),
            }),
        ),
      );

/** The agent's workspace for a thread with this creation data. */
export const workspaceOf = (
  agent: Named,
  data: unknown,
): Effect.Effect<Workspace.Choice, InvalidDispatch> => {
  const choice = agent.workspace;
  if (choice === undefined) {
    return Effect.succeed("current");
  }
  return Effect.try({
    try: () => (typeof choice === "function" ? choice(data) : choice),
    catch: (cause) =>
      new InvalidDispatch({ reason: "invalid_workspace", agent: agent.name, cause }),
  }).pipe(
    Effect.flatMap((given) =>
      Workspace.isChoice(given)
        ? Effect.succeed(given)
        : Effect.fail(new InvalidDispatch({ reason: "invalid_workspace", agent: agent.name })),
    ),
  );
};

/**
 * Where a thread's last run worked, or where its next one will: Nest's own directory, another, or
 * the worktree the thread has. None for a thread whose worktree is not made yet.
 */
export const placeOf = Effect.fnUntraced(function* (
  agent: Named,
  host: { readonly root: string; readonly path: Path.Path },
  thread: Store.Thread,
  run: Store.Run | undefined,
) {
  const choice =
    run?.workspace ??
    (thread.workspace === undefined
      ? yield* workspaceOf(agent, yield* decodeData(agent, thread.id, thread.data))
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
