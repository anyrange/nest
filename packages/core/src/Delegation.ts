// What an agent inside a run may do to other runs, through the orchestration toolkit: start a
// child thread of an agent it may start, message a thread it started, steer what works, wait for its children
// (suspending its run until they end), read and cancel what it started. The rules are here, each
// checked against the store in the transaction that writes: an agent reaches only the threads
// its own thread started and theirs, unless its host lets it reach its project's; a child never has
// more access than its parent, nor a project or data the model chose, and a model or a worktree only
// where the host lets it choose; the tree's depth and size are bounded.
// Refusals are strings: the tool tells them to the agent as errors, with the limit they hit.
import { createHash } from "node:crypto";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import type * as Agent from "./Agent.ts";
import * as Agents from "./Agents.ts";
import * as Commands from "./Commands.ts";
import { withCauses } from "./errorText.ts";
import * as Budget from "./Budget.ts";
import * as Elsewhere from "./Elsewhere.ts";
import * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import * as Lineups from "./Lineups.ts";
import * as Models from "./Models.ts";
import { accessOf } from "./Policy.ts";
import type { ArmedWait, Runtime } from "./Runtime.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import type * as Toolkit from "./Toolkit.ts";
import * as Workspace from "./Workspace.ts";

// --- options -------------------------------------------------------------------------------------

export const ORCHESTRATION = "orchestration";
export const SCHEDULES = "schedules";

export const DEFAULT_LIMITS = { maxDepth: 2, maxChildren: 8, maxRuns: 32 } as const;
export const DEFAULT_MAX_SCHEDULES = 10;

/** Makes a child thread's creation data from its parent's: the host's function. */
// oxlint-disable-next-line quality/no-unknown-returns -- the child's creation data, which the child agent's schema decodes when its thread is made.
export type DataFor = (parent: unknown, at: { readonly machine?: string }) => unknown;

const isDataFor = (value: unknown): value is DataFor => typeof value === "function";

/** The orchestration toolkit's options, read. */
export interface Orchestration {
  /** The agents it may start, each with the function that makes a child's creation data. */
  readonly agents: ReadonlyMap<string, DataFor | undefined>;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly maxRuns: number;
  /**
   * The threads `read_thread` and `list_threads` reach: those it started and theirs (`started`,
   * the default), or every thread of its project (`project`). Only reading: see `message`.
   */
  readonly read: "started" | "project";
  /**
   * The threads `send_message` and `steer_run` reach: those it started, or, of the agents it may
   * start, every one of its project. It waits for and cancels only what it started.
   */
  readonly message: "started" | "project";
  /**
   * The models it may choose for a child, each `harness/model` or a harness for all of its models;
   * `true` for any. None by default: a child runs on its agent's models, or on its parent's.
   */
  readonly models: true | ReadonlyArray<string>;
  /** Whether it may give a child a git worktree of its own, from the commit it works at. */
  readonly worktrees: boolean;
  /** The other machines it may start them on, by name; `true` for any. */
  readonly machines: true | ReadonlyArray<string>;
}

const Limit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const OrchestrationShape = Schema.Struct({
  agents: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.String,
        Schema.Struct({ agent: Schema.String, data: Schema.optional(Schema.Unknown) }),
      ]),
    ),
  ),
  maxDepth: Schema.optional(Limit),
  maxChildren: Schema.optional(Limit),
  maxRuns: Schema.optional(Limit),
  read: Schema.optional(Schema.Literals(["started", "project"])),
  message: Schema.optional(Schema.Literals(["started", "project"])),
  models: Schema.optional(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
  worktrees: Schema.optional(Schema.Boolean),
  machines: Schema.optional(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
});
const SchedulesShape = Schema.Struct({
  scope: Schema.optional(Schema.Literals(["thread", "project"])),
  agents: Schema.optional(Schema.Array(Schema.String)),
  access: Schema.optional(Events.AccessChoice),
  permissions: Schema.optional(Access.Permissions),
  toolkits: Schema.optional(Schema.Array(Schema.String)),
  maxSchedules: Schema.optional(Limit),
  minEverySeconds: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
});
const isOrchestration = Schema.is(OrchestrationShape);
const isSchedules = Schema.is(SchedulesShape);

/** The orchestration options as given, read; none valid gives none to start. */
export const orchestrationOf = (given: unknown): Orchestration => {
  const raw = isOrchestration(given) ? given : {};
  const agents = new Map<string, DataFor | undefined>();
  for (const entry of raw.agents ?? []) {
    if (typeof entry === "string") {
      agents.set(entry, undefined);
    } else {
      const data = entry.data;
      agents.set(entry.agent, isDataFor(data) ? data : undefined);
    }
  }
  return {
    agents,
    maxDepth: raw.maxDepth ?? DEFAULT_LIMITS.maxDepth,
    maxChildren: raw.maxChildren ?? DEFAULT_LIMITS.maxChildren,
    maxRuns: raw.maxRuns ?? DEFAULT_LIMITS.maxRuns,
    // What it may message it may read.
    read: raw.message === "project" ? "project" : (raw.read ?? "started"),
    message: raw.message ?? "started",
    models: raw.models === undefined || raw.models === false ? [] : raw.models,
    worktrees: raw.worktrees ?? false,
    machines: raw.machines === undefined || raw.machines === false ? [] : raw.machines,
  };
};

/** Whether it may choose any model for a child. */
export const choosesModels = ({ models }: Orchestration): boolean =>
  models === true || models.length > 0;

/** Whether it may choose `model` (`harness/model`, or a harness for its own default). */
export const mayChoose = ({ models }: Orchestration, model: string): boolean =>
  models === true || models.some((each) => each === model || model.startsWith(`${each}/`));

/** Whether it may start anything on another machine. */
export const reachesMachines = ({ machines }: Orchestration): boolean =>
  machines === true || machines.length > 0;

/** Whether it may start its agents on `machine`, by its name. */
export const mayReach = ({ machines }: Orchestration, machine: string): boolean =>
  machines === true || machines.includes(machine);

/** The schedules toolkit's limit. */
export const maxSchedulesOf = (raw: unknown): number =>
  isSchedules(raw) ? (raw.maxSchedules ?? DEFAULT_MAX_SCHEDULES) : DEFAULT_MAX_SCHEDULES;

/** How often an agent's schedule may fire at most, by default: once a minute. */
export const DEFAULT_MIN_EVERY_SECONDS = 60;

/** The schedules toolkit's floor on `everySeconds`. */
export const minEveryOf = (raw: unknown): number =>
  isSchedules(raw) ? (raw.minEverySeconds ?? DEFAULT_MIN_EVERY_SECONDS) : DEFAULT_MIN_EVERY_SECONDS;

/** Checks orchestration options: the agents are known, and none may do more than the agent. */
export const checkOrchestration = (
  raw: unknown,
  context: Toolkit.CheckContext,
): string | undefined => {
  if (!isOrchestration(raw)) {
    return "its options are { agents?: [names, or { agent, data }], maxDepth?, maxChildren?, maxRuns?, read?: started or project, message?: started or project, models?: true or [harness or harness/model], worktrees?, machines?: true or [names] }.";
  }
  const own = context.access(context.agent);
  for (const entry of raw.agents ?? []) {
    const name = typeof entry === "string" ? entry : entry.agent;
    if (!context.agents.has(name)) {
      // One another machine has: which ones do is known once it is asked.
      if (raw.machines === true || (raw.machines !== false && (raw.machines?.length ?? 0) > 0)) {
        continue;
      }
      return `it may start ${name}, which is not an agent; agents: ${[...context.agents].join(", ")}.`;
    }
    if (typeof entry !== "string" && entry.data !== undefined && typeof entry.data !== "function") {
      return `the data for ${name} is a function of this agent's thread data.`;
    }
    const child = context.access(name);
    if (own !== undefined && child !== undefined && Access.exceeds(child, own)) {
      return `it may start ${name}, whose access (${Access.describe(child)}) is above its own (${Access.describe(own)}): a child never has more.`;
    }
  }
  return undefined;
};

/**
 * Checks schedules options: the agents it may schedule on their own are named, and known; what
 * only they need is not given without them.
 */
export const checkSchedules = (raw: unknown, context: Toolkit.CheckContext): string | undefined => {
  if (!isSchedules(raw)) {
    return "its options are { scope?: thread or project, agents?: [names], maxSchedules?, minEverySeconds?, access?, permissions?, toolkits?: [names] }.";
  }
  if (raw.scope !== "project") {
    const extra = (["agents", "access", "permissions", "toolkits"] as const).find(
      (name) => raw[name] !== undefined,
    );
    return extra === undefined
      ? undefined
      : `\`${extra}\` is for schedules that stand on their own: give it with scope: "project".`;
  }
  if (raw.agents === undefined || raw.agents.length === 0) {
    return 'scope: "project" names the agents it may schedule, itself included: agents: ["..."].';
  }
  const unknown = raw.agents.find((name) => !context.agents.has(name));
  return unknown === undefined
    ? undefined
    : `it may schedule ${unknown}, which is not an agent; agents: ${[...context.agents].join(", ")}.`;
};

/** The agents it may make schedules for that stand on their own: none without `scope: "project"`. */
export const scheduledAgentsOf = (raw: unknown): ReadonlySet<string> =>
  new Set(isSchedules(raw) && raw.scope === "project" ? (raw.agents ?? []) : []);

/**
 * The most the runs of a schedule that stands on its own may do: what the run that makes it
 * could, or what the host granted the toolkit instead (`access`, `permissions`, `toolkits`). The
 * grant is to the agent as the host made it: a run that was given less than its agent has, by its
 * dispatch or by what caused it, passes on no more than it has.
 */
export const scheduleCeilingOf = (
  rt: Runtime,
  run: Store.Run,
  raw: unknown,
): Events.Ceiling | undefined => {
  const named = rt.agents.get(run.agent);
  const own = causeOf(rt, run)?.ceiling;
  if (named === undefined || own === undefined || !isSchedules(raw)) {
    return own;
  }
  const narrowed =
    run.ceiling !== undefined ||
    run.access !== undefined ||
    (run.permissions === "ask" && named.permissions !== "ask") ||
    Object.values(run.toolkits ?? {}).includes(false);
  if (narrowed) {
    return own;
  }
  const granted = Agents.effective(named, { access: Events.runAccessOf(raw.access) });
  return Agents.ceilingOf(
    granted,
    raw.permissions ?? own.permissions,
    raw.toolkits ?? own.toolkits,
  );
};

/**
 * A run's toolkits: its agent's, with what its dispatch switched on or off, and only those its
 * ceiling has, for a run another run caused.
 */
export const toolkitsOf = (
  agent: Agents.Named,
  run: Pick<Store.Run, "toolkits" | "ceiling">,
): ReadonlyMap<string, unknown> => {
  const merged = new Map<string, unknown>();
  for (const [name, options] of Object.entries({ ...agent.toolkits, ...run.toolkits })) {
    if (options === false || options === undefined) {
      continue;
    }
    if (run.ceiling !== undefined && !run.ceiling.toolkits.includes(name)) {
      continue;
    }
    merged.set(name, options === true ? {} : options);
  }
  return merged;
};

/**
 * What a run may cause, as the store has it: the most a run it causes may do (its own access,
 * approvals and toolkits), and the tree that run is in with the tree's limits. `undefined` for a
 * run whose agent Nest no longer has.
 */
export const causeOf = (
  rt: Runtime,
  run: Store.Run,
): { readonly ceiling: Events.Ceiling; readonly limits: Events.TreeLimits } | undefined => {
  const named = rt.agents.get(run.agent);
  if (named === undefined) {
    return undefined;
  }
  const agent = Agents.effective(named, run);
  const toolkits = toolkitsOf(agent, run);
  return {
    ceiling: Agents.ceilingOf(agent, run.permissions, toolkits.keys()),
    limits: limitsOf(run, toolkits.get(ORCHESTRATION)),
  };
};

/**
 * The dispatch options a caused run of `agent` takes from its ceiling: the access, as far as the
 * agent's own goes under it, and, for the agent of the run that caused it, that run's toolkits.
 */
export const causedOptions = (
  rt: Runtime,
  agent: string,
  ceiling: Events.Ceiling,
  cause: { readonly agent: string; readonly toolkits?: Store.Run["toolkits"] },
  /** What it asks for, over the agent's own: it can only lower it. */
  asked?: Events.RunAccess,
): {
  readonly access?: Events.RunAccess;
  readonly toolkits?: NonNullable<Store.Run["toolkits"]>;
} => {
  const named = rt.agents.get(agent);
  if (named === undefined) {
    return {};
  }
  const own =
    asked === undefined
      ? named
      : Agents.capped(
          Agents.effective(named, { access: asked }),
          Agents.ceilingOf(named, named.permissions, []),
        );
  const capped = Agents.capped(own, ceiling);
  const settings = accessOf(capped, ceiling.permissions);
  return {
    access: {
      level: settings.level,
      network: settings.network,
      shell: settings.shell,
      enforce: capped.enforce,
    },
    ...(agent === cause.agent && cause.toolkits !== undefined ? { toolkits: cause.toolkits } : {}),
  };
};

/** A run's tree limits: what it inherited, lowered by its own orchestration options. */
export const limitsOf = (run: Store.Run, orchestration: unknown): Events.TreeLimits => {
  const own = orchestration === undefined ? DEFAULT_LIMITS : orchestrationOf(orchestration);
  return {
    maxDepth: Math.min(own.maxDepth, run.limits?.maxDepth ?? Number.POSITIVE_INFINITY),
    maxRuns: Math.min(own.maxRuns, run.limits?.maxRuns ?? Number.POSITIVE_INFINITY),
  };
};

// --- reach ---------------------------------------------------------------------------------------

/** The longest chain of threads followed up to their root. */
const MAX_CHAIN = 64;

const failWith = (error: unknown) => Effect.fail(withCauses(error));

/** Whether `thread` was started by `ancestor`, or by a thread it started, and so on. */
export const descends = Effect.fnUntraced(function* (
  rt: Runtime,
  ancestor: string,
  thread: Store.Thread,
) {
  let current = thread;
  for (let step = 0; step < MAX_CHAIN; step++) {
    if (current.origin.kind !== "agent") {
      return false;
    }
    if (current.origin.parentThread === ancestor) {
      return true;
    }
    const parent = yield* rt.store.threads.get(current.origin.parentThread);
    if (Option.isNone(parent)) {
      return false;
    }
    current = parent.value;
  }
  return false;
});

/** A thread an agent may reach: one its thread started, or one of theirs. */
export const reachThread = (rt: Runtime, scope: Toolkit.AgentCaller, id: string) =>
  Effect.gen(function* () {
    const found = yield* rt.store.threads.get(id);
    const thread = Option.getOrUndefined(found);
    if (thread === undefined || thread.deletedAt !== undefined) {
      return yield* Effect.fail(`There is no thread ${id}.`);
    }
    if (thread.id === scope.thread) {
      return yield* Effect.fail(
        `Refused: thread ${id} is your own. You reach only the threads you started and theirs.`,
      );
    }
    if (!(yield* descends(rt, scope.thread, thread))) {
      return yield* Effect.fail(
        `Refused: thread ${id} is outside what you started. You reach only the threads you started and theirs.`,
      );
    }
    return thread;
  }).pipe(Effect.catchTag("StoreError", failWith));

/**
 * A thread an agent may read: one it may reach, or, when its orchestration options say
 * `read: "project"`, any thread of its project.
 */
export const readableThread = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  id: string,
) =>
  orchestration.read === "started"
    ? reachThread(rt, scope, id)
    : Effect.gen(function* () {
        const thread = Option.getOrUndefined(yield* rt.store.threads.get(id));
        if (
          thread === undefined ||
          thread.deletedAt !== undefined ||
          thread.project !== scope.project
        ) {
          return yield* Effect.fail(`There is no thread ${id}.`);
        }
        return thread;
      }).pipe(Effect.catchTag("StoreError", failWith));

/**
 * A thread an agent may message: one its own thread started, or, when its orchestration options say
 * `message: "project"`, any of its project but its own.
 */
const messageableThread = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  id: string,
) =>
  Effect.gen(function* () {
    if (orchestration.message === "project") {
      const thread = yield* readableThread(rt, scope, orchestration, id);
      if (thread.id === scope.thread) {
        return yield* Effect.fail(`Refused: thread ${id} is your own.`);
      }
      if (thread.archived) {
        return yield* Effect.fail(`Refused: thread ${id} is archived.`);
      }
      return thread;
    }
    const thread = yield* reachThread(rt, scope, id);
    if (thread.origin.kind !== "agent" || thread.origin.parentThread !== scope.thread) {
      return yield* Effect.fail(
        `Refused: thread ${thread.id} was not started by your thread. You message only the threads you started.`,
      );
    }
    return thread;
  });

/** Whether `run` was started by a run of `ancestor`, or by one that run started, and so on. */
const runDescends = Effect.fnUntraced(function* (rt: Runtime, ancestor: string, run: Store.Run) {
  let parent = run.parentRun;
  for (let step = 0; step < MAX_CHAIN && parent !== undefined; step++) {
    const above = Option.getOrUndefined(yield* rt.store.runs.get(parent));
    if (above?.thread === ancestor) {
      return true;
    }
    parent = above?.parentRun;
  }
  return false;
});

/**
 * A run an agent may reach: one on a thread it may reach, or one that came of its own message to
 * another's thread.
 */
export const reachRun = (rt: Runtime, scope: Toolkit.AgentCaller, id: string) =>
  Effect.gen(function* () {
    const run = Option.getOrUndefined(yield* rt.store.runs.get(id));
    if (run === undefined) {
      return yield* Effect.fail(`There is no run ${id}.`);
    }
    if (run.thread !== scope.thread && (yield* runDescends(rt, scope.thread, run))) {
      return run;
    }
    yield* reachThread(rt, scope, run.thread).pipe(
      Effect.mapError((refusal) =>
        refusal.startsWith("Refused") || refusal.startsWith("There is no")
          ? `Refused: run ${id} is outside what you started. You reach only the runs of threads you started and theirs.`
          : refusal,
      ),
    );
    return run;
  }).pipe(Effect.catchTag("StoreError", failWith));

/** The threads an agent may reach, most recently changed first. */
export const reachableThreads = (rt: Runtime, scope: Toolkit.AgentCaller) =>
  Effect.gen(function* () {
    // Down the run tree, by the store's indexes: a thread's runs, the runs they started, and
    // those runs' threads; not every thread of the project.
    const seen = new Set([scope.thread]);
    const reached: Array<Store.Thread> = [];
    let frontier = [scope.thread];
    for (let step = 0; step < MAX_CHAIN && frontier.length > 0; step++) {
      const next: Array<string> = [];
      for (const id of frontier) {
        for (const run of yield* rt.store.runs.list({ thread: id })) {
          for (const child of yield* rt.store.runs.list({ parentRun: run.id })) {
            if (seen.has(child.thread)) {
              continue;
            }
            seen.add(child.thread);
            const thread = Option.getOrUndefined(yield* rt.store.threads.get(child.thread));
            // A message to a thread does not make it one's own.
            if (
              thread?.origin.kind === "agent" &&
              thread.origin.parentThread === id &&
              thread.deletedAt === undefined
            ) {
              reached.push(thread);
              next.push(thread.id);
            }
          }
        }
      }
      frontier = next;
    }
    return reached.toSorted(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  }).pipe(Effect.catchTag("StoreError", failWith));

// --- starting a child ----------------------------------------------------------------------------

/** An agent's access held to its parent's: the lower level, and the network and shell both have. */
const clampedAccess = (agent: Agent.Spec, parent: Harness.Access): Events.RunAccess => {
  const own = accessOf(agent, "auto");
  const level = Access.lower(own.level, parent.level);
  return {
    level,
    network: own.network && parent.network,
    shell: level !== "none" && own.shell && parent.shell,
  };
};

/**
 * The models a child takes from its parent: the parent's list, the model it runs on now first,
 * with the effort each had. None when the parent has none recorded.
 */
const modelsOf = (parent: Store.Run): ReadonlyArray<Models.Entry> | undefined => {
  if (parent.models.length === 0) {
    return undefined;
  }
  const current = parent.models.find((entry) => Models.refOf(entry) === parent.model);
  return current === undefined
    ? parent.models
    : [current, ...parent.models.filter((entry) => entry !== current)];
};

export interface ChildRequest {
  /** A new thread of this agent, or ... */
  readonly agent?: string | undefined;
  /** ... the next message of a thread this one started. */
  readonly thread?: string | undefined;
  readonly message: string;
  readonly title?: string | undefined;
  /** Start a run on this thread with its outcome when it ends, instead of waiting for it. */
  readonly notify?: boolean | undefined;
  /** What it runs on, where the host lets the agent choose: `harness/model`, and its effort. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** A git worktree of its own for a new thread, where the host lets the agent give one. */
  readonly worktree?: boolean | undefined;
  /** The commit, branch or tag its worktree starts from: by default the commit its parent is at. */
  readonly base?: string | undefined;
  /** The machine a new thread is on, by its name, where the host lets the agent reach it. */
  readonly machine?: string | undefined;
}

/** Why the agent may not choose what it asks for, in words. */
const choiceRefusal = (
  orchestration: Orchestration,
  agent: Agents.Named,
  { thread, model, effort, worktree, base }: ChildRequest,
): string | undefined => {
  if (model !== undefined || effort !== undefined) {
    if (!choosesModels(orchestration)) {
      return "Refused: you may not choose the model or effort of what you start.";
    }
    if (agent.job !== undefined) {
      return `Refused: ${agent.name} is a job, which runs on no model of its own.`;
    }
    if (model !== undefined && !mayChoose(orchestration, model)) {
      return `Refused: you may not choose ${model}. list_agents has the models you may.`;
    }
  }
  if (worktree !== true) {
    return base === undefined ? undefined : "Give `base` with worktree: true.";
  }
  if (!orchestration.worktrees) {
    return "Refused: you may not give what you start a worktree.";
  }
  if (thread !== undefined) {
    return "A thread that is there stays where it works: a worktree is for a new one.";
  }
  return agent.job === undefined
    ? undefined
    : `Refused: ${agent.name} is a job, which works in no worktree.`;
};

/**
 * An agent's own models, a saved list's by its name as it is now, without those whose harness has
 * gone; none where it names none, or a list no one has saved.
 */
const ownModels = (
  rt: Runtime,
  agent: Agents.Named,
): Effect.Effect<ReadonlyArray<Models.Entry>, Store.StoreError> =>
  typeof agent.models !== "string"
    ? Effect.succeed(agent.models ?? [])
    : Effect.map(Lineups.read(rt.store, agent.models), (saved) =>
        Option.getOrElse(saved, (): ReadonlyArray<Models.Entry> => []).filter(
          (entry) => rt.harnesses.current(Models.harnessOf(Models.refOf(entry))) !== undefined,
        ),
      );

/**
 * What a run of `agent` started by `parent` runs on, when its parent does not choose: what the
 * thread it goes on with ran on last, where that is not the agent's own list (it was chosen for it,
 * or came from the run that started it); else the agent's own, or, for one with none, its parent's
 * and not Nest's default, which may be another model altogether.
 */
const inheritedFrom = (
  agent: Agents.Named,
  models: ReadonlyArray<Models.Entry>,
  parent: Store.Run,
  last: Store.Run | undefined,
) => {
  if (agent.job !== undefined) {
    return undefined;
  }
  const own = models.map(Models.refOf);
  if (last !== undefined && last.models.length > 0) {
    const names = last.models.map(Models.refOf);
    if (own.length !== names.length || own.some((name, index) => name !== names[index])) {
      return last;
    }
  }
  return own.length === 0 ? parent : undefined;
};

/** The worktree of a child that is given one: of the repository its parent works in, at its commit. */
const worktreeFor = Effect.fnUntraced(function* (
  rt: Runtime,
  agent: Agents.Named,
  data: unknown,
  from: string,
  base: string | undefined,
) {
  const at = yield* Effect.provideContext(
    Effect.gen(function* () {
      const commit = yield* Workspace.commitAt(from, base ?? "HEAD");
      const { repository, prefix } = yield* Workspace.sharedRepository(from);
      const nest = yield* Workspace.sharedRepository(rt.config.root).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      // Nest's own repository is the default, which keeps the directory of it that Nest works in.
      return nest?.repository === repository && nest.prefix === prefix
        ? { repository: undefined, base: commit }
        : { repository, base: commit };
    }),
    rt.services,
  );
  const own = yield* Agents.dataFor(agent, data, false).pipe(
    Effect.flatMap((made) => Agents.decodeData(agent, "new", made)),
    Effect.flatMap((decoded) => Agents.workspaceOf(agent, decoded)),
  );
  // An agent whose host has it work in worktrees keeps where its own are made and how long they
  // stay; the repository and the commit are its parent's.
  return typeof own === "object" && "kind" in own
    ? Workspace.worktree({ ...own, ...at })
    : Workspace.worktree(at);
});

/**
 * What to dispatch for a child on another machine: the job that stands for it (`Elsewhere`), with
 * what the machine is to be given. The agent, the machine and the model are checked here; whether
 * the machine has the agent is found out there.
 */
const planElsewhere = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  request: ChildRequest,
  parent: Store.Run,
  at: {
    readonly agent: string;
    /** By its name, or, for a thread that is there, its id. */
    readonly machine: string;
    readonly thread?: Store.Thread | undefined;
  },
) {
  const { agent, thread } = at;
  const machine = Option.getOrUndefined(yield* rt.machines.read(at.machine));
  // One it may not reach is not told of, whether it is there or not.
  if (machine === undefined || !mayReach(orchestration, machine.name)) {
    const names = (yield* rt.machines.list)
      .map(({ name }) => name)
      .filter((name) => mayReach(orchestration, name));
    return yield* Effect.fail(
      `Refused: you may not start anything on ${thread === undefined ? at.machine : "the machine of that thread"}. You may on: ${names.join(", ") || "none"}.`,
    );
  }
  if (!orchestration.agents.has(agent)) {
    return yield* Effect.fail(
      `Refused: you may not start ${agent}. You may start: ${[...orchestration.agents.keys()].join(", ") || "none"}.`,
    );
  }
  const { model, effort } = request;
  if (model !== undefined || effort !== undefined) {
    if (!choosesModels(orchestration)) {
      return yield* Effect.fail(
        "Refused: you may not choose the model or effort of what you start.",
      );
    }
    if (model !== undefined && !mayChoose(orchestration, model)) {
      return yield* Effect.fail(
        `Refused: you may not choose ${model}. list_agents has the models you may.`,
      );
    }
  }
  if (request.worktree === true || request.base !== undefined) {
    return yield* Effect.fail(
      "Refused: a worktree is of a repository on this machine. An agent on another works where its own host has it work.",
    );
  }
  const make = orchestration.agents.get(agent);
  const data =
    thread !== undefined
      ? undefined
      : yield* Effect.try({
          try: () => make?.(scope.data, { machine: machine.name }),
          catch: (cause) =>
            `The data for ${agent}'s thread could not be made: ${withCauses(cause)}`,
        });
  const standIn = rt.agents.get(thread?.agent ?? Elsewhere.nameOf(agent, machine.name));
  if (standIn === undefined) {
    return yield* Effect.fail(`There is no agent ${agent}.`);
  }
  return yield* Commands.prepare(
    rt,
    standIn,
    {
      ...(thread === undefined
        ? { data: { machine: machine.id, agent } satisfies Elsewhere.ThreadData }
        : { thread: thread.id }),
      project: scope.project,
      message: request.message,
      ...(request.title === undefined ? {} : { title: request.title }),
      runData: {
        ...(request.title === undefined ? {} : { title: request.title }),
        ...(data === undefined ? {} : { data }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      } satisfies Elsewhere.RunData,
      actor: scope.actor,
    },
    causeOf(rt, parent)?.ceiling,
  );
});

/**
 * Fenced on the calling run's lease: a worker that lost the run, or a cancelled run, does nothing
 * more for it.
 */
export const checkLive = Effect.fnUntraced(function* (tx: Store.Tx, rt: Runtime, run: string) {
  const live = yield* tx.runs.get(run);
  const lease = yield* tx.runs.lease(run);
  if (
    Option.isNone(live) ||
    live.value.state !== "running" ||
    Option.isNone(lease) ||
    lease.value.owner !== rt.local.owner
  ) {
    return yield* Effect.fail(`Run ${run} is not running.`);
  }
});

/**
 * Starts a child of the calling run: a run on a new thread of an agent it may start, or on a
 * thread it may message. Its data, project and access are never the model's to choose, and its model
 * and worktree only where the host lets it; the tree's limits are checked in the transaction that
 * writes it.
 */
export const startChild = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  request: ChildRequest,
) =>
  Effect.gen(function* () {
    const parent = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
    const caller = rt.agents.get(scope.agent);
    if (parent === undefined || caller === undefined) {
      return yield* Effect.fail(`Run ${scope.run} is not running.`);
    }
    if (request.notify === true && caller.result !== undefined) {
      return yield* Effect.fail(
        "Refused: notify is for an agent whose answer is its last message; you answer with a result, so wait for your children with wait_children.",
      );
    }
    if (scope.depth >= scope.limits.maxDepth) {
      return yield* Effect.fail(
        `Refused: this run is at depth ${scope.depth} of its tree, and the tree goes ${scope.limits.maxDepth} deep at most (maxDepth). Do the work yourself.`,
      );
    }
    const plan = yield* planOf(rt, scope, orchestration, request, parent);
    return yield* rt.store.transaction((tx) =>
      Effect.gen(function* () {
        yield* checkLive(tx, rt, scope.run);
        const children = yield* tx.runs.count({ parentRun: scope.run });
        if (children >= orchestration.maxChildren) {
          return yield* Effect.fail(
            `Refused: this run has started ${children} children, its limit (maxChildren ${orchestration.maxChildren}).`,
          );
        }
        const full = yield* Budget.full(tx, scope.rootRun, scope.limits);
        if (full !== undefined) {
          return yield* Effect.fail(`Refused: ${full}`);
        }
        const dispatched = yield* Commands.write(tx, plan, {
          origin: {
            kind: "agent",
            parentRun: scope.run,
            parentThread: scope.thread,
            rootRun: scope.rootRun,
            depth: scope.depth + 1,
          },
          limits: scope.limits,
          ...(request.notify === true ? { notify: true } : {}),
        });
        return dispatched.run;
      }),
    );
  }).pipe(Effect.catch(failWith));

/** What to dispatch for a child, once everything it asks for is found to be allowed. */
const planOf = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  request: ChildRequest,
  parent: Store.Run,
) {
  let agent: string;
  let data: unknown;
  /** The last run of the thread it goes on with. */
  let last: Store.Run | undefined;
  if (request.thread !== undefined) {
    const thread = yield* messageableThread(rt, scope, orchestration, request.thread);
    const there = Elsewhere.partsOf(thread.agent);
    if (there !== undefined) {
      return yield* planElsewhere(rt, scope, orchestration, request, parent, {
        agent: there.agent,
        machine: Elsewhere.machineOf(thread) ?? there.machine,
        thread,
      });
    }
    last =
      thread.lastRun === undefined
        ? undefined
        : Option.getOrUndefined(yield* rt.store.runs.get(thread.lastRun));
    agent = thread.agent;
  } else if (request.agent !== undefined) {
    agent = request.agent;
    if (request.machine !== undefined) {
      return yield* planElsewhere(rt, scope, orchestration, request, parent, {
        agent,
        machine: request.machine,
      });
    }
  } else {
    return yield* Effect.fail("Give the agent to start, or the thread to message.");
  }
  if (!orchestration.agents.has(agent)) {
    return yield* Effect.fail(
      `Refused: you may not start ${agent}. You may start: ${[...orchestration.agents.keys()].join(", ") || "none"}.`,
    );
  }
  const named = rt.agents.get(agent);
  if (named === undefined) {
    return yield* Effect.fail(
      `There is no agent ${agent} on this machine: list_agents has the machines that have it.`,
    );
  }
  const refusal = choiceRefusal(orchestration, named, request);
  if (refusal !== undefined) {
    return yield* Effect.fail(refusal);
  }
  const permissions = parent.permissions === "ask" ? "ask" : named.permissions;
  // A child never has more access than its parent: an agent whose own is above it runs with
  // the parent's instead, as its ceiling holds it, rather than being refused.
  const clamped = Access.exceeds(accessOf(named, permissions), scope.access)
    ? clampedAccess(named, scope.access)
    : undefined;
  if (request.thread === undefined) {
    const make = orchestration.agents.get(agent);
    data = yield* Effect.try({
      try: () => make?.(scope.data, {}),
      catch: (cause) => `The data for ${agent}'s thread could not be made: ${withCauses(cause)}`,
    });
  }
  const cause = causeOf(rt, parent);
  const own = yield* ownModels(rt, named);
  const from = request.model === undefined ? inheritedFrom(named, own, parent, last) : undefined;
  const { effort } = request;
  const base = from === undefined ? undefined : modelsOf(from);
  // An effort alone is for the model it would run on anyway, in place of the one that has; the
  // others of the list are for when that one cannot run, and keep their own.
  const models =
    effort === undefined || request.model !== undefined
      ? base
      : (base ?? own).map((entry, index) =>
          index > 0 ? entry : { model: Models.refOf(entry), effort },
        );
  const workspace =
    request.worktree === true
      ? yield* worktreeFor(rt, named, data, scope.workspace.path, request.base)
      : undefined;
  const prepared = yield* Commands.prepare(
    rt,
    agent,
    {
      ...(request.thread === undefined ? {} : { thread: request.thread }),
      project: scope.project,
      message: request.message,
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(data === undefined ? {} : { data }),
      ...(request.model === undefined
        ? {}
        : { model: request.model, ...(effort === undefined ? {} : { options: { effort } }) }),
      ...(models === undefined ? {} : { models }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(clamped === undefined ? {} : { access: clamped }),
      permissions,
      actor: scope.actor,
    },
    cause?.ceiling,
  );
  const settings = from?.modelOptions;
  const plan: Commands.Plan =
    settings === undefined || prepared.modelOptions !== undefined
      ? prepared
      : {
          ...prepared,
          modelOptions: effort === undefined ? settings : { ...settings, effort },
        };
  return plan;
});

// --- steering ------------------------------------------------------------------------------------

/**
 * Why the calling run may not steer `run`: it may do more than the caller, or was given more by
 * whoever dispatched it on a thread the caller started. An agent does nothing through another that
 * it could not do itself.
 */
const steerRefusal = (rt: Runtime, scope: Toolkit.AgentCaller, run: Store.Run) => {
  const named = rt.agents.get(run.agent);
  if (named === undefined) {
    return `There is no agent ${run.agent}.`;
  }
  // One on another machine was started by an agent, so under no more than that one's access.
  if (Elsewhere.partsOf(run.agent) !== undefined) {
    return run.ceiling === undefined || Access.exceeds(run.ceiling, scope.access)
      ? `Refused: run ${run.id} may do more than you.`
      : Access.fewerApprovals(run.ceiling.permissions, scope.access.permissions)
        ? `Refused: run ${run.id} answers its own approvals, and yours are asked for.`
        : undefined;
  }
  if (named.job !== undefined) {
    return `Refused: ${run.agent} is a job, which has no turn to steer. Steer a run it started: list_threads has their threads.`;
  }
  const access = accessOf(Agents.effective(named, run), run.permissions);
  if (Access.exceeds(access, scope.access)) {
    return `Refused: run ${run.id} has access ${Access.describe(access)}, above your own (${Access.describe(scope.access)}).`;
  }
  if (Access.fewerApprovals(access.permissions, scope.access.permissions)) {
    return `Refused: run ${run.id} answers its own approvals, and yours are asked for.`;
  }
  const given = run.ceiling === undefined ? Agents.steerRaised(named, run) : undefined;
  return given === undefined ? undefined : `Refused: ${given}`;
};

/** Times a call may be made again in one turn after no turn took it, each a steer of its own. */
const MAX_REPEATS = 64;

/**
 * The calling run's name for a steer, one per target: its own key, or one made of the turn and the
 * words, so a call repeated by its transport is not a second message. A repeat of words that no
 * turn took is a new try.
 */
const steerKey = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  run: string,
  request: { readonly message: string; readonly idempotencyKey?: string | undefined },
) {
  if (request.idempotencyKey !== undefined) {
    return `agent:${scope.run}:key:${request.idempotencyKey}`;
  }
  const words = createHash("sha256").update(request.message).digest("hex");
  const base = `agent:${scope.run}:${scope.turn}:${words}`;
  for (let step = 0; step < MAX_REPEATS; step++) {
    const key = step === 0 ? base : `${base}:${step}`;
    const prior = yield* rt.store.steers.byKey({ run, idempotencyKey: key });
    if (Option.isNone(prior) || prior.value.status !== "not_taken") {
      return key;
    }
  }
  return yield* Effect.fail(`Refused: run ${run} did not take this message ${MAX_REPEATS} times.`);
});

/** A run an agent may steer: one it reaches, or any of a thread of its project it may message. */
const steerableRun = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  id: string,
) =>
  orchestration.message === "started"
    ? reachRun(rt, scope, id)
    : Effect.gen(function* () {
        const run = Option.getOrUndefined(yield* rt.store.runs.get(id));
        if (run === undefined || run.project !== scope.project) {
          return yield* Effect.fail(`There is no run ${id}.`);
        }
        const thread = yield* messageableThread(rt, scope, orchestration, run.thread);
        const started = yield* descends(rt, scope.thread, thread);
        if (!started && !orchestration.agents.has(run.agent)) {
          return yield* Effect.fail(
            `Refused: you may not message ${run.agent}. You may message: ${[...orchestration.agents.keys()].join(", ") || "none"}.`,
          );
        }
        return run;
      }).pipe(Effect.catchTag("StoreError", failWith));

/**
 * Adds a message to the turn of a run the caller reaches (its thread's children and theirs, a
 * job's agents among them). It is never queued: an agent that says "stop, do this instead" is not
 * served by a run that hears it once the work is done, and a run of the tree is not started by it.
 */
export const steer = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  orchestration: Orchestration,
  request: {
    readonly run: string;
    readonly message: string;
    readonly idempotencyKey?: string | undefined;
  },
) =>
  Effect.gen(function* () {
    const run = yield* steerableRun(rt, scope, orchestration, request.run);
    const refusal = steerRefusal(rt, scope, run);
    if (refusal !== undefined) {
      return yield* Effect.fail(refusal);
    }
    if (Elsewhere.partsOf(run.agent) !== undefined) {
      yield* rt.store.transaction((tx) => checkLive(tx, rt, scope.run));
      return yield* Elsewhere.steer(rt, run, {
        message: request.message,
        idempotencyKey: yield* steerKey(rt, scope, run.id, request),
        actor: scope.actor,
      });
    }
    return yield* Steers.ask(rt.store, run, {
      input: { kind: "steer", text: request.message },
      by: scope.actor,
      idempotencyKey: yield* steerKey(rt, scope, run.id, request),
      queue: false,
      guard: (tx) => checkLive(tx, rt, scope.run),
    });
  }).pipe(Effect.catch(failWith));

// --- waiting -------------------------------------------------------------------------------------

/** Most a `wait_children` call blocks before it arms its wait. */
export const MAX_INLINE_SECONDS = 30;

/** The runs a wait names, each a child of the calling run that was not started with `notify`. */
export const targetsOf = (rt: Runtime, scope: Toolkit.AgentCaller, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const unique = [...new Set(ids)];
    if (unique.length === 0) {
      return yield* Effect.fail("Give the runs to wait for.");
    }
    const runs: Array<Store.Run> = [];
    for (const id of unique) {
      const run = Option.getOrUndefined(yield* rt.store.runs.get(id));
      if (run === undefined || run.parentRun !== scope.run) {
        return yield* Effect.fail(
          `Refused: run ${id} is not a child of this run. Wait only for the runs this run started.`,
        );
      }
      if (run.notify === true) {
        return yield* Effect.fail(
          `Refused: run ${id} was started with notify: its end starts a run on your thread, so it is not waited for.`,
        );
      }
      runs.push(run);
    }
    return runs;
  }).pipe(Effect.catchTag("StoreError", failWith));

/** The runs again, until the wait is met or `seconds` pass. */
export const waitInline = (
  rt: Runtime,
  ids: ReadonlyArray<string>,
  mode: "all" | "any",
  failFast: boolean,
  seconds: number,
) =>
  Effect.gen(function* () {
    const read = Effect.map(
      Effect.forEach(ids, (id) => rt.store.runs.get(id)),
      (found) => found.flatMap((run) => (Option.isSome(run) ? [run.value] : [])),
    );
    const first = yield* read;
    if (seconds <= 0 || Commands.isMet(first, mode, failFast)) {
      return first;
    }
    const polled = yield* read.pipe(
      Effect.repeat({
        until: (runs) => Commands.isMet(runs, mode, failFast),
        schedule: Schedule.spaced(Duration.millis(100)),
      }),
      Effect.timeoutOption(Duration.seconds(seconds)),
    );
    return Option.isSome(polled) ? polled.value : yield* read;
  }).pipe(Effect.catchTag("StoreError", failWith));

/**
 * At a turn's end, with a wait armed, in the transaction `tx` (fenced on the run's lease): the
 * next turn's input when the wait is met (or timed out) already, and otherwise the run waits
 * (`run.waiting`, the wait in the store, a timeout row) and gives up its lease.
 */
export const suspendOrContinue = (tx: Store.Tx, run: string, armed: ArmedWait, owner: string) =>
  Store.keyNotTaken(
    Effect.gen(function* () {
      const targets = yield* Commands.runsIn(tx, armed.targets);
      const timedOut = armed.timeoutAt !== undefined && armed.timeoutAt <= tx.now;
      if (timedOut || Commands.isMet(targets, armed.mode, armed.failFast)) {
        const input = Commands.childrenInput(armed.wait, armed.mode, targets);
        yield* tx.append(Events.runStream(run), [
          Events.encode({
            type: "run.resumed",
            reason: timedOut ? "timeout" : "children",
            input,
          }),
        ]);
        return { kind: "continue", input } as const;
      }
      yield* tx.append(Events.runStream(run), [
        Events.encode({
          type: "run.waiting",
          wait: armed.wait,
          mode: armed.mode,
          targets: [...armed.targets],
        }),
      ]);
      yield* tx.waits.arm({
        run,
        wait: armed.wait,
        mode: armed.mode,
        failFast: armed.failFast,
        targets: [...armed.targets],
        ...(armed.timeoutAt === undefined ? {} : { timeoutAt: armed.timeoutAt }),
      });
      if (armed.timeoutAt !== undefined) {
        yield* tx.outbox.add({
          kind: "run.wake",
          payload: { run, wait: armed.wait },
          runAt: armed.timeoutAt,
          dedupeKey: `wake:${run}`,
        });
      }
      yield* tx.runs.releaseLease({ run, owner });
      return { kind: "suspended" } as const;
    }),
  );

// --- notify --------------------------------------------------------------------------------------

const NotifyPayload = Schema.Struct({ child: Schema.String, parentRun: Schema.String });
const decodeNotify = Schema.decodeUnknownOption(NotifyPayload);

/**
 * Delivers children started with `notify` to their parent's thread: one run with every child
 * of the same parent run that ended while the thread was busy, written in the transaction that
 * removes their rows (at most once in effect; a crash before it leaves the rows, so at least
 * once). The run is in the parent run's tree, counts against its `maxRuns`, and may do no more
 * than the parent run could (`causeOf`). `busy` while the thread has a run that has not ended;
 * nothing when the parent run or its tree's root was cancelled, its thread archived or deleted,
 * or the tree has no room for another run.
 */
export const deliver = (rt: Runtime, item: Store.OutboxItem) =>
  Effect.gen(function* () {
    const payload = Option.getOrUndefined(decodeNotify(item.payload));
    if (payload === undefined) {
      return "done" as const;
    }
    const parent = Option.getOrUndefined(yield* rt.store.runs.get(payload.parentRun));
    const thread =
      parent === undefined
        ? undefined
        : Option.getOrUndefined(yield* rt.store.threads.get(parent.thread));
    const cause = parent === undefined ? undefined : causeOf(rt, parent);
    if (
      parent === undefined ||
      cause === undefined ||
      thread === undefined ||
      thread.deletedAt !== undefined ||
      thread.archived
    ) {
      return "done" as const;
    }
    const plan = yield* Commands.prepare(
      rt,
      thread.agent,
      {
        thread: thread.id,
        message: "",
        actor: Commands.SYSTEM,
        ...causedOptions(rt, thread.agent, cause.ceiling, parent),
      },
      cause.ceiling,
    );
    return yield* rt.store.transaction((tx) =>
      Effect.gen(function* () {
        yield* Store.holdsWorker(tx, rt.local.owner);
        // Checked again where it is written: archived or deleted since, it gets nothing.
        const now = Option.getOrUndefined(yield* tx.threads.get(thread.id));
        if (now === undefined || now.deletedAt !== undefined || now.archived) {
          return "done" as const;
        }
        if ((yield* tx.runs.list({ thread: thread.id, states: Commands.OPEN_STATES })).length > 0) {
          return "busy" as const;
        }
        const rows = (yield* tx.outbox.list({ kind: "child.notify" })).flatMap((row) => {
          const decoded = Option.getOrUndefined(decodeNotify(row.payload));
          return decoded === undefined || decoded.parentRun !== parent.id
            ? []
            : [{ row, ...decoded }];
        });
        const parentNow = Option.getOrUndefined(yield* tx.runs.get(parent.id));
        const root = Option.getOrUndefined(yield* tx.runs.get(parent.rootRun));
        const children: Array<Store.Run> = [];
        for (const row of rows) {
          yield* tx.outbox.remove(row.row.id);
          const child = Option.getOrUndefined(yield* tx.runs.get(row.child));
          if (child !== undefined) {
            children.push(child);
          }
        }
        const [first] = children;
        // Not to a parent run, or a tree, that was cancelled or superseded.
        if (
          first === undefined ||
          parentNow === undefined ||
          parentNow.state === "cancelled" ||
          root?.state === "cancelled"
        ) {
          return "done" as const;
        }
        const full = yield* Budget.full(tx, parent.rootRun, cause.limits);
        if (full !== undefined) {
          yield* Effect.logWarning(
            `Nest: ${children.length} notify outcome(s) for thread ${thread.id} were not delivered: ${full}`,
          );
          return "done" as const;
        }
        yield* Commands.write(tx, plan, {
          origin: {
            kind: "child",
            run: first.id,
            parentRun: parent.id,
            rootRun: parent.rootRun,
            depth: parent.depth,
          },
          limits: cause.limits,
          input: {
            kind: "children",
            wait: "notify",
            mode: "all",
            settled: children.map(Commands.outcomeOf),
            running: [],
          },
        });
        return "done" as const;
      }),
    );
  });
