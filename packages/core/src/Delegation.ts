// What an agent inside a run may do to other runs, through the `delegation` toolkit: hand a task to a
// child thread, message or steer what it started, wait for it (suspending its run until it ends or
// asks), answer what it asks, read it and cancel it. The rules are here, each checked against the
// store in the transaction that writes: an agent reaches only the threads its own thread started
// and theirs, unless its host lets it reach its project's; a child never has more access than its
// parent, nor a project or data the model chose, and only the models and worktrees the host lets it
// choose; the tree's depth and size are bounded.
// Refusals are strings: the tool tells them to the agent as errors, with the limit they hit.
import { createHash } from "node:crypto";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Budget from "./Budget.ts";
import * as Commands from "./Commands.ts";
import * as Elsewhere from "./Elsewhere.ts";
import { withCauses } from "./errorText.ts";
import * as Events from "./Events.ts";
import * as History from "./History.ts";
import * as Lineups from "./Lineups.ts";
import * as Models from "./Models.ts";
import { accessOf } from "./Policy.ts";
import type * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
import type { ArmedWait, Runtime } from "./Runtime.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import type * as Toolkit from "./Toolkit.ts";
import * as Tracing from "./Tracing.ts";
import * as Workspace from "./Workspace.ts";

// --- options -------------------------------------------------------------------------------------

export const DELEGATION = "delegation";
export const SCHEDULES = "schedules";

const DEFAULT_LIMITS = { maxDepth: 2, maxChildren: 8, maxRuns: 32 } as const;
export const DEFAULT_MAX_SCHEDULES = 10;

/** Makes a child thread's creation data from its parent's: the host's function. */
export type DataFor = NonNullable<Preset.DelegationOptions<unknown>["data"]>;

const isDataFor = (value: unknown): value is DataFor => typeof value === "function";

/** The delegation toolkit's options, read. */
export interface Delegation {
  readonly models: "any" | "inherit" | ReadonlyArray<Models.ModelSelection>;
  readonly worktrees: boolean;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly maxRuns: number;
  /** The preset its children run with; `undefined` for its own. */
  readonly preset: string | undefined;
  readonly data: DataFor | undefined;
  readonly reach: "started" | "project";
  /** The other machines it may start them on, by name; `true` for any. */
  readonly machines: true | ReadonlyArray<string>;
}

const Limit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const DelegationShape = Schema.Struct({
  models: Schema.optional(
    Schema.Union([Schema.Literals(["any", "inherit"]), Schema.Array(Models.ModelSelection)]),
  ),
  worktrees: Schema.optional(Schema.Boolean),
  maxDepth: Schema.optional(Limit),
  maxChildren: Schema.optional(Limit),
  maxRuns: Schema.optional(Limit),
  preset: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown),
  reach: Schema.optional(Schema.Literals(["started", "project"])),
  machines: Schema.optional(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
});
const SchedulesShape = Schema.Struct({
  scope: Schema.optional(Schema.Literals(["thread", "project"])),
  presets: Schema.optional(Schema.Array(Schema.String)),
  access: Schema.optional(Events.AccessChoice),
  permissions: Schema.optional(Access.Permissions),
  toolkits: Schema.optional(Schema.Array(Schema.String)),
  maxSchedules: Schema.optional(Limit),
  minEverySeconds: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
});
const isDelegation = Schema.is(DelegationShape);
const isSchedules = Schema.is(SchedulesShape);

/** The delegation options as given, read. */
export const delegationOf = (given: unknown): Delegation => {
  const raw = isDelegation(given) ? given : {};
  return {
    models: raw.models ?? "any",
    worktrees: raw.worktrees ?? true,
    maxDepth: raw.maxDepth ?? DEFAULT_LIMITS.maxDepth,
    maxChildren: raw.maxChildren ?? DEFAULT_LIMITS.maxChildren,
    maxRuns: raw.maxRuns ?? DEFAULT_LIMITS.maxRuns,
    preset: raw.preset,
    data: isDataFor(raw.data) ? raw.data : undefined,
    reach: raw.reach ?? "started",
    machines: raw.machines === undefined || raw.machines === false ? [] : raw.machines,
  };
};

/** Whether it may choose any model for a child but its own. */
export const choosesModels = ({ models }: Delegation): boolean =>
  models === "any" || (models !== "inherit" && models.length > 0);

/** Whether it may choose a model for a child: one listed, or one of a provider listed as `default`. */
export const mayChoose = (
  { models }: Delegation,
  model: Pick<Models.ModelSelection, "model" | "provider">,
): boolean =>
  models === "any" ||
  (models !== "inherit" &&
    models.some(
      (each) =>
        each.provider === model.provider &&
        (each.model === Models.DEFAULT || each.model === model.model),
    ));

/** Whether it may start anything on another machine. */
export const reachesMachines = ({ machines }: Delegation): boolean =>
  machines === true || machines.length > 0;

/** Whether it may start children on `machine`, by its name. */
export const mayReach = ({ machines }: Delegation, machine: string): boolean =>
  machines === true || machines.includes(machine);

/** The schedules toolkit's limit. */
export const maxSchedulesOf = (raw: unknown): number =>
  isSchedules(raw) ? (raw.maxSchedules ?? DEFAULT_MAX_SCHEDULES) : DEFAULT_MAX_SCHEDULES;

/** How often an agent's schedule may fire at most, by default: once a minute. */
const DEFAULT_MIN_EVERY_SECONDS = 60;

/** The schedules toolkit's floor on `everySeconds`. */
export const minEveryOf = (raw: unknown): number =>
  isSchedules(raw) ? (raw.minEverySeconds ?? DEFAULT_MIN_EVERY_SECONDS) : DEFAULT_MIN_EVERY_SECONDS;

/** Checks delegation options: the preset its children run with is known. */
export const checkDelegation = (
  raw: unknown,
  context: Toolkit.CheckContext,
): string | undefined => {
  if (!isDelegation(raw)) {
    return 'its options are { models?: "any", "inherit" or [{ provider, model }], worktrees?, maxDepth?, maxChildren?, maxRuns?, preset?: a name, data?: a function, reach?: "started" or "project", machines?: true or [names] }.';
  }
  if (raw.data !== undefined && !isDataFor(raw.data)) {
    return "`data` is a function of this thread's data.";
  }
  const { preset } = raw;
  // One another machine has is known once that is asked.
  return preset === undefined || context.presets.has(preset) || reachesMachines(delegationOf(raw))
    ? undefined
    : `its children run with ${preset}, which is not a preset; presets: ${[...context.presets].join(", ") || "none"}.`;
};

/**
 * Checks schedules options: the presets it may schedule on their own are named, and known; what
 * only they need is not given without them.
 */
export const checkSchedules = (raw: unknown, context: Toolkit.CheckContext): string | undefined => {
  if (!isSchedules(raw)) {
    return "its options are { scope?: thread or project, presets?: [names], maxSchedules?, minEverySeconds?, access?, permissions?, toolkits?: [names] }.";
  }
  if (raw.scope !== "project") {
    const extra = (["presets", "access", "permissions", "toolkits"] as const).find(
      (name) => raw[name] !== undefined,
    );
    return extra === undefined
      ? undefined
      : `\`${extra}\` is for schedules that stand on their own: give it with scope: "project".`;
  }
  if (raw.presets === undefined || raw.presets.length === 0) {
    return 'scope: "project" names the presets it may schedule, its own included: presets: ["..."].';
  }
  const unknown = raw.presets.find((name) => !context.presets.has(name));
  return unknown === undefined
    ? undefined
    : `it may schedule ${unknown}, which is not a preset; presets: ${[...context.presets].join(", ")}.`;
};

/** The presets it may make schedules for that stand on their own: none without `scope: "project"`. */
export const scheduledPresetsOf = (raw: unknown): ReadonlySet<string> =>
  new Set(isSchedules(raw) && raw.scope === "project" ? (raw.presets ?? []) : []);

/**
 * The most the runs of a schedule that stands on its own may do: what the run that makes it
 * could, or what the host granted the toolkit instead (`access`, `permissions`, `toolkits`). The
 * grant is to the preset as the host made it: a run that was given less than its preset has, by its
 * dispatch or by what caused it, passes on no more than it has.
 */
export const scheduleCeilingOf = (
  rt: Runtime,
  run: Store.Run,
  raw: unknown,
): Events.Ceiling | undefined => {
  const base = Presets.baseOf(rt, run);
  const own = causeOf(rt, run)?.ceiling;
  if (base === undefined || own === undefined || !isSchedules(raw)) {
    return own;
  }
  const narrowed =
    run.ceiling !== undefined ||
    run.access !== undefined ||
    (run.permissions === "ask" && base.permissions !== "ask") ||
    Object.values(run.toolkits ?? {}).includes(false);
  if (narrowed) {
    return own;
  }
  const access = Events.runAccessOf(raw.access);
  const granted = Presets.effective(base, access === undefined ? {} : { access });
  return Presets.ceilingOf(
    granted,
    raw.permissions ?? own.permissions,
    raw.toolkits ?? own.toolkits,
  );
};

/**
 * A run's toolkits: its preset's, with what its dispatch switched on or off, and only those its
 * ceiling has, for a run another run caused.
 */
export const toolkitsOf = (
  spec: Presets.Named,
  run: Pick<Store.Run, "toolkits" | "ceiling">,
): ReadonlyMap<string, unknown> => {
  const merged = new Map<string, unknown>();
  for (const [name, options] of Object.entries({ ...spec.toolkits, ...run.toolkits })) {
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
 * run whose preset Nest no longer has.
 */
export const causeOf = (
  rt: Pick<Runtime, "inline" | "presets">,
  run: Store.Run,
): { readonly ceiling: Events.Ceiling; readonly limits: Events.TreeLimits } | undefined => {
  const spec = Presets.of(rt, run);
  if (spec === undefined) {
    return undefined;
  }
  const toolkits = toolkitsOf(spec, run);
  return {
    ceiling: Presets.ceilingOf(spec, run.permissions, toolkits.keys()),
    limits: limitsOf(run, toolkits.get(DELEGATION)),
  };
};

/** A run's tree limits: what it inherited, lowered by its own delegation options. */
export const limitsOf = (run: Store.Run, delegation: unknown): Events.TreeLimits => {
  const own = delegation === undefined ? DEFAULT_LIMITS : delegationOf(delegation);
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
const descends = Effect.fnUntraced(function* (rt: Runtime, ancestor: string, thread: Store.Thread) {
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
 * A thread an agent may read and message: one it may reach, or, when its delegation options say
 * `reach: "project"`, any thread of its project.
 */
export const readableThread = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  id: string,
) =>
  options.reach === "started"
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

/** A thread an agent may message: one it may read, but its own or an archived one. */
const messageableThread = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  id: string,
) =>
  Effect.gen(function* () {
    const thread = yield* readableThread(rt, scope, options, id);
    if (thread.id === scope.thread) {
      return yield* Effect.fail(`Refused: thread ${id} is your own.`);
    }
    if (thread.archived) {
      return yield* Effect.fail(`Refused: thread ${id} is archived.`);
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

/** What an agent asks to be done by a thread of its own. */
export interface ChildRequest {
  readonly task: string;
  readonly title?: string | undefined;
  /** What it does the task as: a line before the task, and nothing more. */
  readonly role?: string | undefined;
  readonly target?: Models.ModelSelection | undefined;
  /** Where it works: with its parent, or in a git worktree of its own. */
  readonly isolation?: "shared" | "worktree" | undefined;
  /** The commit, branch or tag its worktree starts from: by default the commit its parent is at. */
  readonly base?: string | undefined;
  readonly access?: Access.Level | undefined;
  /** Whether its end starts a run on this thread (`async`), or this run waits for it. */
  readonly mode?: "async" | "wait" | undefined;
  /** The machine it is on, by its name, where the host lets the agent reach it. */
  readonly machine?: string | undefined;
}

/** What an agent says to a thread that is there. */
export interface MessageRequest {
  readonly thread: string;
  readonly message: string;
  readonly mode?: "async" | "wait" | undefined;
}

/** What a child began as: how its parent hears of it. */
export interface Began {
  readonly run: Store.Run;
  readonly mode: "async" | "wait";
}

/**
 * The models a child takes from its parent: the parent's list, the model it runs on now first,
 * with the settings each had. None when the parent has none recorded.
 */
const modelsOf = (parent: Store.Run): ReadonlyArray<Models.ModelSelection> | undefined => {
  if (parent.models.length === 0) {
    return undefined;
  }
  const { model } = parent;
  const current =
    model === undefined
      ? undefined
      : parent.models.find((each) => Models.sameModel(Models.refOf(each), Models.refOf(model)));
  return current === undefined
    ? parent.models
    : [current, ...parent.models.filter((each) => each !== current)];
};

/** Whether a preset says what it runs on: a saved list no one has saved says nothing. */
const namesModels = (rt: Runtime, model: Models.Choice | undefined) =>
  model === undefined || !Models.isSavedList(model)
    ? Effect.succeed(model !== undefined)
    : Effect.map(Lineups.read(rt.store, model.list), (saved) =>
        Option.exists(saved, (models) => models.length > 0),
      );

/** An access held to its parent's, and to what was asked for it: the lowest of each. */
const childAccess = (
  own: Access.Settings,
  parent: Access.Settings,
  asked: Access.Level | undefined,
): Events.RunAccess => {
  const level = Access.lower(Access.lower(own.level, parent.level), asked ?? own.level);
  return {
    level,
    network: own.network && parent.network && (asked === undefined || Access.defaultNetwork(level)),
    shell: level !== "none" && own.shell && parent.shell,
  };
};

const modelRefusal = (options: Delegation, model: Models.ModelSelection | undefined) =>
  model === undefined || mayChoose(options, model)
    ? undefined
    : choosesModels(options)
      ? `Refused: you may not choose ${Models.keyOf(model)}. capabilities has the models you may.`
      : "Refused: what you start runs on your own model. Leave out `target`.";

/** The worktree of a child that is given one: of the repository its parent works in, at its commit. */
const worktreeFor = Effect.fnUntraced(function* (
  rt: Runtime,
  spec: Presets.Named,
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
  const own = yield* Presets.dataFor(spec, data, false).pipe(
    Effect.flatMap((made) => Presets.decodeData(spec, "new", made)),
    Effect.flatMap((decoded) => Presets.workspaceOf(spec, decoded)),
  );
  // A preset whose host has it work in worktrees keeps where its own are made and how long they
  // stay; the repository and the commit are its parent's.
  // What of that is the host's alone (its setup, say) the run gets from the preset itself, and a
  // branch one names is its own.
  const { branch: _branch, ...kept } = Workspace.recordedOptions(
    typeof own === "object" && "kind" in own ? own : Workspace.worktree(),
  );
  return Workspace.worktree({ ...kept, ...at });
});

/**
 * Moves the thread of the calling run to a git worktree of its own: its next run, which `message`
 * starts once this one has ended, works there, and so does every later one.
 */
export const moveToWorktree = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: { readonly message: string; readonly base?: string | undefined },
): Effect.Effect<Store.Run, string> =>
  Effect.gen(function* () {
    if (!options.worktrees) {
      return yield* Effect.fail("Refused: you may not work in a worktree of your own.");
    }
    const run = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
    const spec = run === undefined ? undefined : Presets.of(rt, run);
    const cause = run === undefined ? undefined : causeOf(rt, run);
    if (run === undefined || spec === undefined || cause === undefined) {
      return yield* Effect.fail(`Run ${scope.run} is not running.`);
    }
    if (spec.result !== undefined) {
      return yield* Effect.fail(
        "Refused: you answer with a result, which this run owes where it is.",
      );
    }
    const plan = yield* Commands.prepare(
      rt,
      undefined,
      {
        thread: scope.thread,
        message: request.message,
        actor: scope.actor,
        workspace: yield* worktreeFor(
          rt,
          spec,
          spec.data === undefined ? undefined : scope.data,
          scope.workspace.path,
          request.base,
        ),
      },
      cause.ceiling,
      false,
      Commands.keptFor(rt, run),
    );
    const { run: next } = yield* rt.store
      .transaction((tx) =>
        Effect.gen(function* () {
          yield* checkLive(tx, rt, scope.run);
          const moved = yield* tx.runs.list({ thread: scope.thread, states: ["queued"] });
          if (moved.some(({ origin }) => "parentRun" in origin && origin.parentRun === scope.run)) {
            return yield* Effect.fail("You are moving already: end your turn.");
          }
          const full = yield* Budget.full(tx, scope.rootRun, scope.limits);
          if (full !== undefined) {
            return yield* Effect.fail(`Refused: ${full}`);
          }
          return yield* Commands.write(tx, plan, {
            origin: {
              kind: "agent",
              parentRun: scope.run,
              parentThread: scope.thread,
              rootRun: scope.rootRun,
              depth: scope.depth,
            },
            limits: scope.limits,
          });
        }),
      )
      .pipe(Commands.withCode(rt, plan, ({ run: written }) => written.id === plan.id));
    return next;
  }).pipe(Tracing.withSpan("nest.move"), Effect.catch(failWith));

/** Where a parent works, as a child that shares it is sent there. */
const sharedWith = ({ id, kind, path }: Workspace.Workspace): Workspace.Choice =>
  id !== undefined ? { worktree: id } : kind === "path" ? { path } : "current";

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

/** What a child is dispatched with, once everything it asks for is found to be allowed. */
const planOf = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: ChildRequest,
  parent: Store.Run,
) {
  const refusal = modelRefusal(options, request.target);
  if (refusal !== undefined) {
    return yield* Effect.fail(refusal);
  }
  const isolation = request.isolation ?? "shared";
  if (isolation === "worktree" && !options.worktrees) {
    return yield* Effect.fail("Refused: you may not give what you start a worktree.");
  }
  if (request.base !== undefined && isolation !== "worktree") {
    return yield* Effect.fail('Give `base` with isolation: "worktree".');
  }
  const role = request.role?.trim() ?? "";
  const message = role === "" ? request.task : `Your role: ${role}\n\n${request.task}`;
  const title = request.title ?? History.titleOf(request.task);
  const cause = causeOf(rt, parent);
  if (request.machine !== undefined) {
    return yield* planElsewhere(rt, scope, options, request, {
      message,
      title,
      machine: request.machine,
      ceiling: cause?.ceiling,
    });
  }
  const own = yield* Presets.needBase(rt, parent);
  const named = options.preset === undefined ? own : rt.presets.get(options.preset);
  if (named === undefined) {
    return yield* Effect.fail(`There is no preset ${options.preset} on this machine.`);
  }
  if (named.job !== undefined) {
    return yield* Effect.fail(`Refused: ${named.name} is a job, which takes no task.`);
  }
  // One that runs with its parent's own preset is for its parent's task, not for this one: it goes
  // without the instructions, the result and the check.
  const asChild = options.preset === undefined;
  const data = yield* Effect.try({
    try: () =>
      options.data === undefined
        ? named.data === undefined
          ? undefined
          : scope.data
        : options.data(scope.data, {}),
    catch: (error) => `The data for the child's thread could not be made: ${withCauses(error)}`,
  });
  const workspace =
    isolation === "worktree"
      ? yield* worktreeFor(rt, named, data, scope.workspace.path, request.base)
      : asChild || named.workspace === undefined
        ? sharedWith(scope.workspace)
        : undefined;
  const models =
    request.target ??
    (asChild || !(yield* namesModels(rt, named.model)) ? modelsOf(parent) : undefined);
  const permissions = parent.permissions === "ask" ? "ask" : named.permissions;
  return yield* Commands.prepare(
    rt,
    asChild ? parent.preset : named.name,
    {
      ...(asChild ? Commands.childOf(rt, parent) : {}),
      project: scope.project,
      message,
      title,
      ...(data === undefined ? {} : { data }),
      ...(models === undefined ? {} : { model: models }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(isolation === "shared" && asChild && parent.cwd !== undefined ? { cwd: parent.cwd } : {}),
      // A child never has more access than its parent: a preset whose own is above it runs with
      // the parent's instead, rather than being refused.
      access: childAccess(
        asChild ? scope.access : accessOf(named, permissions),
        scope.access,
        request.access,
      ),
      permissions,
      actor: scope.actor,
    },
    cause?.ceiling,
    asChild,
    asChild ? Commands.keptFor(rt, parent) : {},
  );
});

/**
 * What to dispatch for a child on another machine: the job that stands for it (`Elsewhere`), with
 * what the machine is to be given. The machine and the model are checked here; whether the machine
 * has the preset and the model is found out there.
 */
const planElsewhere = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: ChildRequest,
  given: {
    readonly message: string;
    readonly title: string;
    readonly machine: string;
    readonly ceiling: Events.Ceiling | undefined;
  },
) {
  const machine = Option.getOrUndefined(yield* rt.machines.read(given.machine));
  // One it may not reach is not told of, whether it is there or not.
  if (machine === undefined || !mayReach(options, machine.name)) {
    const names = (yield* rt.machines.list)
      .map(({ name }) => name)
      .filter((name) => mayReach(options, name));
    return yield* Effect.fail(
      `Refused: you may not start anything on ${given.machine}. You may on: ${names.join(", ") || "none"}.`,
    );
  }
  if (request.base !== undefined) {
    return yield* Effect.fail(
      "Refused: `base` is a commit of a repository on this machine. Leave it out for a child on another.",
    );
  }
  const make = options.data;
  const data = yield* Effect.try({
    try: () => make?.(scope.data, { machine: machine.name }),
    catch: (cause) => `The data for the child's thread could not be made: ${withCauses(cause)}`,
  });
  const { preset } = options;
  const access = childAccess(scope.access, scope.access, request.access);
  return yield* Elsewhere.plan(rt, {
    machine,
    preset,
    options: {
      project: scope.project,
      message: given.message,
      title: given.title,
      actor: scope.actor,
    },
    chosen: {
      title: given.title,
      ...(data === undefined ? {} : { data }),
      ...(request.target === undefined ? {} : { model: request.target }),
      // Its preset there has an access of its own, held under this one's by the ceiling.
      ...(preset !== undefined && request.access === undefined ? {} : { access }),
      ...(request.isolation === "worktree" ? { worktree: true } : {}),
    },
    ceiling: given.ceiling,
  });
});

/** Writes a child of the calling run, once its tree has room for it: the one place one starts. */
const begin = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  asked: "async" | "wait" | undefined,
  planned: (parent: Store.Run) => Effect.Effect<Commands.Plan, unknown>,
) =>
  Effect.gen(function* () {
    const parent = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
    const spec = parent === undefined ? undefined : Presets.of(rt, parent);
    if (parent === undefined || spec === undefined) {
      return yield* Effect.fail(`Run ${scope.run} is not running.`);
    }
    if (asked === "async" && spec.result !== undefined) {
      return yield* Effect.fail(
        'Refused: you answer with a result, so this run waits for what it starts: use mode "wait".',
      );
    }
    const mode = asked ?? (spec.result === undefined ? "async" : "wait");
    if (scope.depth >= scope.limits.maxDepth) {
      return yield* Effect.fail(
        `Refused: this run is at depth ${scope.depth} of its tree, and the tree goes ${scope.limits.maxDepth} deep at most (maxDepth). Do the work yourself.`,
      );
    }
    const plan = yield* planned(parent);
    const { run } = yield* rt.store
      .transaction((tx) =>
        Effect.gen(function* () {
          yield* checkLive(tx, rt, scope.run);
          const children = yield* tx.runs.count({ parentRun: scope.run });
          if (children >= options.maxChildren) {
            return yield* Effect.fail(
              `Refused: this run has started ${children} children, its limit (maxChildren ${options.maxChildren}).`,
            );
          }
          const full = yield* Budget.full(tx, scope.rootRun, scope.limits);
          if (full !== undefined) {
            return yield* Effect.fail(`Refused: ${full}`);
          }
          return yield* Commands.write(tx, plan, {
            origin: {
              kind: "agent",
              parentRun: scope.run,
              parentThread: scope.thread,
              rootRun: scope.rootRun,
              depth: scope.depth + 1,
            },
            limits: scope.limits,
            ...(mode === "async" ? { notify: true } : {}),
          });
        }),
      )
      .pipe(Commands.withCode(rt, plan, ({ run: written }) => written.id === plan.id));
    if (mode === "wait") {
      yield* awaitChildren(rt, scope, [run.id]);
    }
    yield* Effect.annotateCurrentSpan({ "nest.delegate.run": run.id, "nest.delegate.mode": mode });
    return { run, mode } satisfies Began;
  }).pipe(Tracing.withSpan("nest.delegate"), Effect.catch(failWith));

/**
 * Starts a child of the calling run on a thread of its own. Its data, project and access are never
 * the model's to raise, and its model and worktree are only those the host lets it choose; the
 * tree's limits are checked in the transaction that writes it.
 */
export const startChild = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: ChildRequest,
): Effect.Effect<Began, string> =>
  begin(rt, scope, options, request.mode, (parent) => planOf(rt, scope, options, request, parent));

/**
 * The next message of a thread the calling run reaches, as a child of it: the thread goes on as its
 * last run did, held to what this one may do.
 */
export const sendTo = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: MessageRequest,
): Effect.Effect<Began, string> =>
  begin(rt, scope, options, request.mode, (parent) =>
    Effect.gen(function* () {
      const thread = yield* messageableThread(rt, scope, options, request.thread);
      const last =
        thread.lastRun === undefined
          ? undefined
          : Option.getOrUndefined(yield* rt.store.runs.get(thread.lastRun));
      const next = {
        thread: thread.id,
        project: scope.project,
        message: request.message,
        actor: scope.actor,
      };
      const ceiling = causeOf(rt, parent)?.ceiling;
      if (last === undefined || !Commands.isElsewhere(last)) {
        return yield* Commands.prepare(rt, undefined, next, ceiling);
      }
      const at = Elsewhere.partsOf(last.job ?? "");
      const id = Elsewhere.machineOf(last, thread);
      const machine =
        id === undefined ? undefined : Option.getOrUndefined(yield* rt.machines.read(id));
      if (machine === undefined || !mayReach(options, machine.name)) {
        return yield* Effect.fail("Refused: you may not start anything on that thread's machine.");
      }
      return yield* Elsewhere.plan(rt, {
        machine,
        preset: at?.preset,
        options: next,
        chosen: {},
        ceiling,
      });
    }),
  );

// --- steering ------------------------------------------------------------------------------------

/**
 * Why the calling run may not steer `run`: it may do more than the caller, or was given more by
 * whoever dispatched it on a thread the caller reaches. An agent does nothing through another that
 * it could not do itself.
 */
const steerRefusal = (rt: Runtime, scope: Toolkit.AgentCaller, run: Store.Run) => {
  // One on another machine was started by an agent, so under no more than that one's access.
  if (Commands.isElsewhere(run)) {
    return run.ceiling === undefined || Access.exceeds(run.ceiling, scope.access)
      ? `Refused: run ${run.id} may do more than you.`
      : Access.fewerApprovals(run.ceiling.permissions, scope.access.permissions)
        ? `Refused: run ${run.id} answers its own approvals, and yours are asked for.`
        : undefined;
  }
  const spec = Presets.of(rt, run);
  if (spec === undefined) {
    return `Refused: ${Presets.labelOf(run)}, which run ${run.id} is of, is not known here.`;
  }
  if (spec.job !== undefined) {
    return `Refused: ${spec.name} is a job, which has no turn to steer.`;
  }
  const access = accessOf(spec, run.permissions);
  if (Access.exceeds(access, scope.access)) {
    return `Refused: run ${run.id} has access ${Access.describe(access)}, above your own (${Access.describe(scope.access)}).`;
  }
  if (Access.fewerApprovals(access.permissions, scope.access.permissions)) {
    return `Refused: run ${run.id} answers its own approvals, and yours are asked for.`;
  }
  const given =
    run.ceiling === undefined ? Presets.goesOnRaised(Presets.baseOf(rt, run), run) : undefined;
  return given === undefined ? undefined : `Refused: ${given}`;
};

/** Times a call may be made again in one turn after no turn took it, each a steer of its own. */
const MAX_REPEATS = 64;

/**
 * The calling run's name for a steer, one per target, made of the turn and the words, so a call
 * repeated by its transport is not a second message. A repeat of words that no turn took is a new
 * try.
 */
const steerKey = Effect.fnUntraced(function* (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  run: string,
  message: string,
) {
  const words = createHash("sha256").update(message).digest("hex");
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

/**
 * Adds a message to the turn that works on a thread the caller reaches. It is never queued: an agent
 * that says "stop, do this instead" is not served by a run that hears it once the work is done.
 */
export const steer = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  options: Delegation,
  request: { readonly thread: string; readonly message: string },
) =>
  Effect.gen(function* () {
    const thread = yield* messageableThread(rt, scope, options, request.thread);
    const [run] = yield* rt.store.runs.list({
      thread: thread.id,
      states: ["running"],
      limit: 1,
    });
    if (run === undefined) {
      return yield* Effect.fail(
        `Nothing works on thread ${thread.id} now: send it its next message with mode "queue".`,
      );
    }
    const refusal = steerRefusal(rt, scope, run);
    if (refusal !== undefined) {
      return yield* Effect.fail(refusal);
    }
    const idempotencyKey = yield* steerKey(rt, scope, run.id, request.message);
    if (Commands.isElsewhere(run)) {
      yield* rt.store.transaction((tx) => checkLive(tx, rt, scope.run));
      const { id, status, reason } = yield* Elsewhere.steer(rt, run, {
        message: request.message,
        idempotencyKey,
        actor: scope.actor,
      });
      return { run, id, status, reason };
    }
    const { id, status, reason } = yield* Steers.ask(rt.store, run, {
      input: { kind: "steer", text: request.message },
      by: scope.actor,
      idempotencyKey,
      queue: false,
      guard: (tx) => checkLive(tx, rt, scope.run),
    });
    return { run, id, status, reason };
  }).pipe(Effect.catch(failWith));

// --- waiting -------------------------------------------------------------------------------------

/**
 * The children of a run it waits for: those not started to wake it, that have not ended or whose
 * end it was not told of (one that ended while the run answered another's question).
 */
const awaitedBy = Effect.fnUntraced(function* (
  reads: Pick<Store.Reads, "runs" | "stream">,
  run: string,
) {
  const children = yield* reads.runs.list({ parentRun: run });
  const told = yield* Commands.toldOf(reads, run);
  return children
    .filter((child) => child.notify !== true && !told.outcomes.has(child.id))
    .map(({ id }) => id);
});

/** Has the calling run wait, once its turn ends, for children beside those it waits for already. */
const awaitChildren = (rt: Runtime, scope: Toolkit.AgentCaller, targets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const armed = yield* rt.local.armWait(scope.run, scope.turn, {
      wait: Events.makeId("wait"),
      targets,
      mode: "all",
      failFast: false,
    });
    if (!armed) {
      return yield* Effect.fail(
        "What you started works, but the turn it was to be waited for in is over.",
      );
    }
  });

/**
 * At a turn's end, with a wait armed, in the transaction `tx` (fenced on the run's lease): the
 * next turn's input when the wait is met (or timed out) already, or a child asks something the run
 * was not told of; and otherwise the run waits (`run.waiting`, the wait in the store, a timeout
 * row) and gives up its lease.
 */
export const suspendOrContinue = (tx: Store.Tx, run: string, armed: ArmedWait, owner: string) =>
  Store.keyNotTaken(
    Effect.gen(function* () {
      const targets = yield* Commands.runsIn(tx, armed.targets);
      const timedOut = armed.timeoutAt !== undefined && armed.timeoutAt <= tx.now;
      const asking = yield* Commands.askingOf(tx, run, targets);
      const met = Commands.isMet(targets, armed.mode, armed.failFast);
      if (timedOut || met || asking.length > 0) {
        const input = yield* Commands.childrenInput(tx, armed.wait, armed.mode, targets, asking);
        yield* tx.append(Events.runStream(run), [
          Events.encode({
            type: "run.resumed",
            reason: timedOut ? "timeout" : met ? "children" : "question",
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

// --- questions -----------------------------------------------------------------------------------

/** The questions open on the runs the calling one started, and on theirs. */
export const questionsFor = (rt: Runtime, scope: Toolkit.AgentCaller) =>
  Effect.gen(function* () {
    const found: Array<Store.Request> = [];
    for (const { id } of yield* rt.store.runs.list({
      rootRun: scope.rootRun,
      states: Commands.OPEN_STATES,
    })) {
      const run = Option.getOrUndefined(yield* rt.store.runs.get(id));
      if (run === undefined || !(yield* runDescends(rt, scope.thread, run))) {
        continue;
      }
      for (const request of yield* rt.store.requests.list({ run: id, status: "open" })) {
        if (Commands.isForParent(run, request)) {
          found.push(request);
        }
      }
    }
    return found;
  }).pipe(Effect.catchTag("StoreError", failWith));

/**
 * Answers a question of a run the calling one started, or of one of theirs. Whoever waits for its
 * children goes on waiting for them: the answer arms the wait again.
 */
export const answerFor = (
  rt: Runtime,
  scope: Toolkit.AgentCaller,
  request: string,
  answers: Readonly<Record<string, string | ReadonlyArray<string>>> | undefined,
) =>
  Effect.gen(function* () {
    const open = yield* questionsFor(rt, scope);
    const found = open.find(({ id }) => id === request);
    if (found === undefined) {
      return yield* Effect.fail(
        `No question ${request} of what you started is open. Approvals are for people to answer.`,
      );
    }
    yield* rt.store.transaction((tx) => checkLive(tx, rt, scope.run));
    yield* Commands.answer(
      rt,
      request,
      answers === undefined ? { answers: {}, cancelled: true } : { answers },
      { actor: scope.actor },
    );
    const awaited = yield* awaitedBy(rt.store, scope.run);
    if (awaited.length > 0) {
      yield* awaitChildren(rt, scope, awaited);
    }
    return { waits: awaited.length > 0 };
  }).pipe(Effect.catch(failWith));

// --- waking a parent -----------------------------------------------------------------------------

const NotifyPayload = Schema.Struct({
  child: Schema.String,
  parentRun: Schema.String,
  /** The question it asks; none for a child that has ended. */
  request: Schema.optional(Schema.String),
});
const decodeNotify = Schema.decodeUnknownOption(NotifyPayload);

/**
 * Wakes the thread of a run whose children it does not wait for: one run with every child of it
 * that ended, or asked something, while the thread was busy, written in the transaction that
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
      undefined,
      { thread: thread.id, message: "", actor: Commands.SYSTEM },
      cause.ceiling,
      false,
      Commands.keptFor(rt, parent),
    );
    const write = rt.store.transaction((tx) =>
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
        const ended: Array<Store.Run> = [];
        const asking: Array<Events.ChildQuestion> = [];
        for (const row of rows) {
          yield* tx.outbox.remove(row.row.id);
          const child = Option.getOrUndefined(yield* tx.runs.get(row.child));
          if (child === undefined) {
            continue;
          }
          if (row.request === undefined) {
            ended.push(child);
            continue;
          }
          const request = Option.getOrUndefined(yield* tx.requests.get(row.request));
          // Answered by someone else meanwhile, it is no question any more.
          if (request?.status === "open") {
            asking.push(Commands.questionOf(child, request));
          }
        }
        const first = ended[0]?.id ?? asking[0]?.run;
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
            `Nest: what ${rows.length} run(s) came to was not told to thread ${thread.id}: ${full}`,
          );
          return "done" as const;
        }
        yield* Commands.write(tx, plan, {
          origin: {
            kind: "child",
            run: first,
            parentRun: parent.id,
            rootRun: parent.rootRun,
            depth: parent.depth,
          },
          limits: cause.limits,
          input: {
            kind: "children",
            wait: "notify",
            mode: "all",
            settled: yield* Commands.outcomesOf(tx, ended),
            running: [],
            ...(asking.length === 0 ? {} : { asking }),
          },
        });
        return "written" as const;
      }),
    );
    const came = yield* write.pipe(Commands.withCode(rt, plan, (each) => each === "written"));
    return came === "busy" ? came : ("done" as const);
  });
