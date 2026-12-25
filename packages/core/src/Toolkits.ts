// The built-in toolkits: `orchestration` (the agents, threads and runs: start, message, steer,
// wait, read, answer, cancel) and `schedules`. One set of handlers serves both callers: a client
// outside any run (an MCP client) reaches everything, as Nest's own API does; an agent inside a
// run reaches only what its thread started, by the rules in `Delegation`.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as Access from "./Access.ts";
import * as Agents from "./Agents.ts";
import * as Catalog from "./Catalog.ts";
import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { storedErrorMessage } from "./Errors.ts";
import * as Elsewhere from "./Elsewhere.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import * as Queries from "./Queries.ts";
import * as Recurrence from "./Recurrence.ts";
import type { Runtime } from "./Runtime.ts";
import * as Schedules from "./Schedules.ts";
import * as Following from "./Following.ts";
import * as Follows from "./Follows.ts";
import * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import * as Toolkit from "./Toolkit.ts";

// --- schemas -------------------------------------------------------------------------------------

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);

export const AgentInfo = Schema.Struct({
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** The JSON Schema of its typed result; `null` when its result is its last message. */
  result: Schema.NullOr(JsonObject),
  /** The JSON Schema of the creation data a new thread takes. */
  data: Schema.NullOr(JsonObject),
  /** Where its runs work: `current`, `path`, `worktree`, or `by data`. */
  workspace: Schema.String,
});

const ModelChoice = Schema.Struct({
  /** What `model` takes: `harness/model`. */
  model: Schema.String,
  label: Schema.String,
  efforts: Schema.Array(Schema.String),
});

/** A machine an agent may start agents on. */
const MachineChoice = Schema.Struct({
  /** What `machine` takes. */
  machine: Schema.String,
  /** Those of the agents it may start that the machine has. */
  agents: Schema.Array(Schema.String),
  models: Schema.optional(Schema.Array(ModelChoice)),
  /** Why it cannot be reached now. */
  problem: Schema.optional(Schema.String),
});

export const RunStatus = Schema.Struct({
  run: Schema.String,
  agent: Schema.String,
  project: Schema.String,
  thread: Schema.String,
  /** What it was given: its message, or why it runs. */
  input: Events.TurnInput,
  state: Events.RunState,
  /** Whether it has ended, one way or another. */
  done: Schema.Boolean,
  /** The run that started it, for a child. */
  parentRun: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  /** The typed result as JSON, for an agent with one. */
  output: Schema.optional(Schema.Unknown),
  /** The agent's final message. */
  text: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  /** For a cancelled run: who cancelled it, why, and the run that replaced it. */
  cancelledBy: Schema.optional(Events.Actor),
  cancelReason: Schema.optional(Schema.String),
  supersededBy: Schema.optional(Schema.String),
  /** The ref its worktree was put at. */
  ref: Schema.optional(Schema.String),
  /** Problems the agent reported with report_problem. */
  problems: Schema.optional(
    Schema.Array(
      Schema.Struct({ problem: Schema.String, details: Schema.optional(Schema.String) }),
    ),
  ),
  /** While it is paused for a usage limit: until when. */
  pausedUntil: Schema.optional(Schema.String),
  /** What it used: tokens and cost, as far as its harnesses report them. */
  usage: Schema.optional(Events.UsageTotals),
  /** For a run in a worktree, once it ended: its commits, its branch, changes left uncommitted. */
  worktree: Schema.optional(Events.WorktreeReport),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** Its last stored events. */
  events: Schema.optional(Schema.Array(Events.Stored)),
  /** The requests it waits on, in `ask` mode: answer them with answer_request. */
  pending: Schema.optional(Schema.Array(Store.Request)),
});
export type RunStatus = typeof RunStatus.Type;

const Started = Schema.Struct({
  run: Schema.String,
  agent: Schema.String,
  project: Schema.String,
  thread: Schema.String,
  state: Events.RunState,
});

const ThreadRead = Schema.Struct({
  thread: Store.Thread,
  runs: Schema.Array(RunStatus),
  transcript: Schema.Array(
    Schema.Struct({
      run: Schema.String,
      message: Schema.String,
      state: Events.RunState,
      text: Schema.optional(Schema.String),
      output: Schema.optional(Schema.Unknown),
      model: Schema.optional(Schema.String),
      at: Schema.String,
    }),
  ),
});

const Waited = Schema.Struct({
  /** `done`: the wait is met, and `settled` has the runs. `waiting`: end your turn. */
  status: Schema.Literals(["done", "waiting"]),
  wait: Schema.optional(Schema.String),
  settled: Schema.Array(Events.ChildOutcome),
  running: Schema.Array(Schema.String),
  note: Schema.optional(Schema.String),
});

const NonEmpty = Schema.String.check(Schema.isMinLength(1));
const Attachments = Schema.Array(Harness.Attachment);

const MAX_WAIT_SECONDS = 600;
const MAX_WAIT_CHILDREN_SECONDS = 7 * 24 * 60 * 60;

export const statusOf = (
  info: Store.Run,
  events?: ReadonlyArray<Events.Stored>,
  pending: ReadonlyArray<Store.Request> = [],
): RunStatus => ({
  run: info.id,
  agent: info.agent,
  project: info.project,
  thread: info.thread,
  input: info.input,
  state: info.state,
  done: Events.isSettled(info.state),
  ...(info.parentRun === undefined ? {} : { parentRun: info.parentRun }),
  ...(info.model === undefined ? {} : { model: info.model }),
  ...(info.output === undefined ? {} : { output: info.output }),
  ...(info.text === undefined ? {} : { text: info.text }),
  ...(info.error === undefined ? {} : { error: storedErrorMessage(info.error) }),
  ...(info.cancelledBy === undefined ? {} : { cancelledBy: info.cancelledBy }),
  ...(info.cancelReason === undefined ? {} : { cancelReason: info.cancelReason }),
  ...(info.supersededBy === undefined ? {} : { supersededBy: info.supersededBy }),
  ...(info.ref === undefined ? {} : { ref: info.ref }),
  ...(info.problems.length === 0
    ? {}
    : {
        problems: info.problems.map(({ problem, details }) =>
          details === undefined ? { problem } : { problem, details },
        ),
      }),
  ...(info.pausedUntil === undefined ? {} : { pausedUntil: info.pausedUntil }),
  ...(info.usage === undefined ? {} : { usage: info.usage }),
  ...(info.worktree === undefined ? {} : { worktree: info.worktree }),
  createdAt: info.createdAt,
  updatedAt: info.updatedAt,
  ...(events === undefined ? {} : { events }),
  ...(pending.length === 0 ? {} : { pending }),
});

const startedOf = (run: Store.Run) => ({
  run: run.id,
  agent: run.agent,
  project: run.project,
  thread: run.thread,
  state: run.state,
});

// --- helpers -------------------------------------------------------------------------------------

type Rt = Runtime;

const MAY_NOT_RAISE =
  "This client may lower an agent's access, not raise it (the server's raiseAccess).";

/**
 * Refuses a client that may not raise access (`/mcp` over HTTP, by default) asking for more
 * than the agent's own: what `POST /dispatch` refuses.
 */
const checkRaise = (
  rt: Rt,
  scope: Toolkit.CallerScope,
  agent: string,
  access: Events.RunAccess | undefined,
  permissions: Harness.Permissions | undefined,
) => {
  if (scope.kind !== "client" || scope.raiseAccess !== false) {
    return Effect.void;
  }
  const named = rt.agents.get(agent);
  const raised = named === undefined ? undefined : Agents.raisedBy(named, { access, permissions });
  return raised === undefined ? Effect.void : Effect.fail(`Refused: ${raised} ${MAY_NOT_RAISE}`);
};

/** Whether a caller may have an agent do more than its own access: every client not told it may not. */
const mayRaise = (scope: Toolkit.CallerScope) =>
  scope.kind === "client" && scope.raiseAccess !== false;

/** An object without its `undefined` fields, as an optional field must be left out. */
const definedOf = <T extends Record<string, unknown>>(
  fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the entries left are those whose value is not undefined.
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const agentOf = (call: Toolkit.Call): Toolkit.AgentCaller | undefined =>
  call.scope.kind === "agent" ? call.scope : undefined;

/** The project a client may reach: its own, when it has one. */
const projectFor = (scope: Toolkit.CallerScope, asked: string | undefined) =>
  Effect.gen(function* () {
    const own = scope.project;
    if (own !== undefined && asked !== undefined && asked !== own) {
      return yield* Effect.fail(`Refused: you reach project ${own} only.`);
    }
    return asked ?? own;
  });

const runOf = (rt: Rt, call: Toolkit.Call, id: string) =>
  Effect.gen(function* () {
    const scope = call.scope;
    if (scope.kind === "agent") {
      return yield* Delegation.reachRun(rt, scope, id);
    }
    const found = Option.getOrUndefined(yield* rt.store.runs.get(id));
    if (found === undefined || (scope.project !== undefined && found.project !== scope.project)) {
      return yield* Effect.fail(`There is no run ${id}.`);
    }
    return found;
  });

const threadOf = (rt: Rt, call: Toolkit.Call, id: string, hint = "") =>
  Effect.gen(function* () {
    const scope = call.scope;
    if (scope.kind === "agent") {
      return yield* Delegation.reachThread(rt, scope, id);
    }
    const found = Option.getOrUndefined(yield* rt.store.threads.get(id));
    if (
      found === undefined ||
      found.deletedAt !== undefined ||
      (scope.project !== undefined && found.project !== scope.project)
    ) {
      return yield* Effect.fail(`There is no thread ${id}.${hint}`);
    }
    return found;
  });

const workspaceOf = (agent: { readonly workspace: unknown }): string => {
  const workspace = agent.workspace;
  return workspace === undefined
    ? "current"
    : typeof workspace === "function"
      ? "by data"
      : typeof workspace === "string"
        ? workspace
        : typeof workspace === "object" && workspace !== null && "path" in workspace
          ? "path"
          : "worktree";
};

/** How often wait_run looks for a request to answer. */
const PENDING_POLL = Duration.millis(200);

const isDepthLeft = (scope: Toolkit.CallerScope) =>
  scope.kind === "client" || scope.depth < scope.limits.maxDepth;

// --- orchestration -------------------------------------------------------------------------------

const ORCHESTRATION_INSTRUCTIONS = (scope: Toolkit.AgentCaller, options: unknown) => {
  const orchestration = Delegation.orchestrationOf(options);
  const agents = [...orchestration.agents.keys()];
  const reads =
    orchestration.message === "project"
      ? " You can also read any thread of your project with list_threads and read_thread, and message those of the agents above, whoever started them: send_message for a thread's next message, steer_run for a run that works now."
      : orchestration.read === "project"
        ? " You can also read any thread of your project with list_threads and read_thread, when you need what it says."
        : "";
  const chooses = [
    ...(Delegation.choosesModels(orchestration)
      ? [
          "When a model is asked for, or suits the work better than your own, give it as `model` (and `effort`): list_agents has those you may choose.",
        ]
      : []),
    ...(orchestration.worktrees
      ? [
          "Give an agent that edits files while others do `worktree: true`: a git worktree of its own at the commit you are at, without your uncommitted changes. Tell it to commit its work: its outcome names its branch and commits, for you to merge.",
        ]
      : []),
    ...(Delegation.reachesMachines(orchestration)
      ? [
          "You can start an agent on another machine with `machine`: list_agents has those you reach, and which agents each has. It works on that machine's files, not on yours, and is waited for, messaged, steered and cancelled as any other.",
        ]
      : []),
  ];
  if (scope.depth >= scope.limits.maxDepth || agents.length === 0) {
    return `You have Nest's orchestration tools to read the runs and threads you started, to steer them (steer_run) and to cancel them. You cannot start more: this run is as deep as its tree goes.${reads}`;
  }
  return [
    `You can hand work to other agents with Nest's orchestration tools: ${agents.join(", ")}.`,
    "start_thread starts one on a new thread and returns at once with its run; send_message gives a thread you started its next message.",
    "steer_run adds a message to a run that is working now, to correct or redirect it; send_message is heard only after that run ends.",
    "To use what they answer, call wait_children with their runs and then end your turn: Nest stops this turn, and your next turn starts with their outcomes as its message. Do not poll. While you wait you hear nothing, so where you must stay free to steer them or to be spoken to, and your answer is your last message, start them with notify instead.",
    "To be told once something is over that you did not start with notify, or that you did not start at all (a run, a thread, a signal of the application), call notify_when and end your turn.",
    ...chooses,
    `Each run you start counts against your limits: at most ${orchestration.maxChildren} children, ${scope.limits.maxRuns} runs in the whole tree, ${scope.limits.maxDepth} levels deep.${reads}`,
  ].join(" ");
};

/** The models an agent may choose for a child that can run now, with the efforts each takes. */
const modelsFrom = (
  entries: ReadonlyArray<Catalog.Entry>,
  orchestration: Delegation.Orchestration,
): ReadonlyArray<typeof ModelChoice.Type> =>
  entries.flatMap((entry) =>
    !entry.available
      ? []
      : // A harness that lists none runs on its own default, by its name.
        (entry.models.length === 0
          ? [{ model: entry.name, label: entry.label, efforts: [] }]
          : entry.models
              .filter(({ hidden }) => hidden !== true)
              .map((info) => ({
                model: `${entry.name}/${info.id}`,
                label: info.label,
                efforts: info.options.flatMap((option) =>
                  option.id === "effort" && option.kind !== "boolean"
                    ? option.values.map(({ id }) => id)
                    : [],
                ),
              }))
        ).filter(({ model }) => Delegation.mayChoose(orchestration, model)),
  );

/** The machines an agent may start agents on, each with those it has and what they may run on. */
const machinesFor = (rt: Rt, orchestration: Delegation.Orchestration) =>
  Effect.flatMap(
    Elsewhere.reachAll(rt, (machine) => Delegation.mayReach(orchestration, machine)),
    (found) =>
      Effect.forEach(
        found,
        ({ machine, there, problem }) =>
          Effect.gen(function* () {
            if (there === undefined) {
              return { machine, agents: [], ...(problem === undefined ? {} : { problem }) };
            }
            const agents = there.agents.filter((name) => orchestration.agents.has(name));
            const models = Delegation.choosesModels(orchestration)
              ? yield* Effect.map(Effect.option(there.catalog()), (entries) =>
                  Option.match(entries, {
                    onNone: () => undefined,
                    onSome: (all) => modelsFrom(all, orchestration),
                  }),
                )
              : undefined;
            return { machine, agents, ...(models === undefined ? {} : { models }) };
          }),
        { concurrency: "unbounded" },
      ),
  );

const listAgents = Toolkit.builtin({
  name: "list_agents",
  description:
    "Lists the agents Nest can run: each one's name, description, the JSON Schema of its typed result, and of the creation data a new thread takes. Inside a run, the agents you may start, and, where you may choose what they run on, the models that can run now, each with its efforts; and, where you may reach other machines, each with the agents you may start there.",
  input: Schema.Struct({}),
  output: Schema.Struct({
    agents: Schema.Array(AgentInfo),
    models: Schema.optional(Schema.Array(ModelChoice)),
    machines: Schema.optional(Schema.Array(MachineChoice)),
  }),
  audience: "both",
  effect: "read",
  run: (_input, call, rt: Rt) => {
    const orchestration =
      call.scope.kind === "agent" ? Delegation.orchestrationOf(call.options) : undefined;
    const allowed = orchestration?.agents;
    const models =
      orchestration === undefined || !Delegation.choosesModels(orchestration)
        ? Effect.succeed(undefined)
        : Effect.map(rt.catalog.list(), (entries) => modelsFrom(entries, orchestration));
    const machines =
      orchestration === undefined || !Delegation.reachesMachines(orchestration)
        ? Effect.succeed(undefined)
        : machinesFor(rt, orchestration);
    return Effect.map(Effect.all([models, machines], { concurrency: 2 }), ([choices, reached]) => ({
      ...(choices === undefined ? {} : { models: choices }),
      ...(reached === undefined ? {} : { machines: reached }),
      agents: [...rt.agents.entries()].flatMap(([name, agent]) =>
        allowed !== undefined && !allowed.has(name)
          ? []
          : [
              {
                name,
                description: agent.description ?? null,
                result: agent.result === undefined ? null : agent.result.jsonSchema,
                data: agent.data === undefined ? null : agent.data.jsonSchema,
                workspace: workspaceOf(agent),
              },
            ],
      ),
    }));
  },
});

const listHarnesses = Toolkit.builtin({
  name: "list_harnesses",
  description:
    "Lists the harnesses Nest runs agents on (Claude Code, Codex, Antigravity, Pi, ...): whether each is installed and signed in, and why not; its version; its models, each with its settings (effort) and their allowed values and defaults; its default model; and every access with whether it holds it. Name a model to start_thread as harness/model. With refresh, each harness is asked again.",
  input: Schema.Struct({ refresh: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({ harnesses: Schema.Array(Catalog.Entry) }),
  audience: "client",
  effect: "read",
  run: ({ refresh }, _call, rt: Rt) =>
    Effect.map(rt.catalog.list({ refresh: refresh === true }), (entries) => ({
      harnesses: entries.map(Catalog.withoutAccount),
    })),
});

const startThreadClient = Toolkit.builtin({
  name: "start_thread",
  description:
    "Starts a thread: sends `message` to `agent` (default: Nest's own agent, which has no instructions but `instructions`) and returns at once with the run's and the thread's ids. With `key` (yours, unique per agent in a project), the thread that has the key gets the message instead, and a new thread takes it. `model` (harness/model, from list_harnesses) with `effort`, or `models` (a failover list), choose what it runs on; by default the agent's, else the first available harness's own. Follow the run with wait_run or read_run, and go on with send_message. A second start with the same idempotencyKey is the same run. With permissions: \"ask\", what the agent asks leave to do waits for answer_request instead of following its access.",
  input: Schema.Struct({
    agent: Schema.optional(Schema.String),
    message: NonEmpty,
    key: Schema.optional(Schema.String),
    project: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    data: Schema.optional(Schema.Unknown),
    attachments: Schema.optional(Attachments),
    idempotencyKey: Schema.optional(Schema.String),
    supersede: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    effort: Schema.optional(Schema.String),
    models: Schema.optional(Schema.Array(Schema.String)),
    instructions: Schema.optional(Schema.String),
    access: Schema.optional(Events.AccessChoice),
    permissions: Schema.optional(Access.Permissions),
  }),
  output: Started,
  audience: "client",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const project = yield* projectFor(call.scope, input.project);
      const access = Events.runAccessOf(input.access);
      yield* checkRaise(rt, call.scope, input.agent ?? Agents.DEFAULT, access, input.permissions);
      const dispatched = yield* Commands.dispatch(rt, input.agent ?? Agents.DEFAULT, {
        ...definedOf({
          message: input.message,
          key: input.key,
          title: input.title,
          data: input.data,
          attachments: input.attachments,
          idempotencyKey: input.idempotencyKey,
          supersede: input.supersede,
          model: input.model,
          options: input.effort === undefined ? undefined : { effort: input.effort },
          models: input.models,
          instructions: input.instructions,
          access,
          permissions: input.permissions,
          project,
        }),
        message: input.message,
        actor: call.scope.kind === "client" ? call.scope.actor : rt.config.actor,
      });
      return startedOf(dispatched.run);
    }),
});

const startThreadAgent = Toolkit.builtin({
  name: "start_thread",
  description:
    "Starts a thread of an agent you may start (see list_agents) with `message`, and returns at once with its run. To use its answer, call wait_children with the run and end your turn. With notify: true (only when your answer is your last message), you do not wait: when it ends, a new run of your thread starts with its outcome. Where the host allows it: model (harness/model, from list_agents) and effort choose what it runs on, instead of its own or yours; worktree: true gives it a git worktree of its own, from the commit you are at or from `base` (a commit, branch or tag); machine starts it on another machine (list_agents has them).",
  input: Schema.Struct({
    agent: Schema.String,
    message: NonEmpty,
    title: Schema.optional(Schema.String),
    notify: Schema.optional(Schema.Boolean),
    model: Schema.optional(NonEmpty),
    effort: Schema.optional(NonEmpty),
    worktree: Schema.optional(Schema.Boolean),
    base: Schema.optional(NonEmpty),
    machine: Schema.optional(NonEmpty),
  }),
  output: Started,
  audience: "agent",
  effect: "write",
  enabled: isDepthLeft,
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = agentOf(call);
      if (scope === undefined) {
        return yield* Effect.fail("Only an agent inside a run starts a child.");
      }
      const run = yield* Delegation.startChild(
        rt,
        scope,
        Delegation.orchestrationOf(call.options),
        input,
      );
      return startedOf(run);
    }),
});

const sendMessageClient = Toolkit.builtin({
  name: "send_message",
  description:
    "Sends a message to an existing thread, by its id, and returns at once with the run's id. With `supersede`, the thread's unfinished runs sent with the same key are cancelled first. Fails when there is no such thread; start one with start_thread.",
  input: Schema.Struct({
    thread: NonEmpty,
    message: NonEmpty,
    attachments: Schema.optional(Attachments),
    idempotencyKey: Schema.optional(Schema.String),
    supersede: Schema.optional(Schema.String),
  }),
  output: Started,
  audience: "client",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const thread = yield* threadOf(rt, call, input.thread, " Start one with start_thread.");
      const dispatched = yield* Commands.dispatch(rt, thread.agent, {
        ...definedOf({
          attachments: input.attachments,
          idempotencyKey: input.idempotencyKey,
          supersede: input.supersede,
        }),
        thread: input.thread,
        message: input.message,
        actor: call.scope.kind === "client" ? call.scope.actor : rt.config.actor,
      });
      return startedOf(dispatched.run);
    }),
});

const sendMessageAgent = Toolkit.builtin({
  name: "send_message",
  description:
    "Sends the next message to a thread you started (or, where the host allows it, any thread of your project), and returns at once with its run. Wait for it with wait_children, as for start_thread; notify works the same way. It runs on what the thread ran on last, unless you may choose model and effort and give them.",
  input: Schema.Struct({
    thread: NonEmpty,
    message: NonEmpty,
    notify: Schema.optional(Schema.Boolean),
    model: Schema.optional(NonEmpty),
    effort: Schema.optional(NonEmpty),
  }),
  output: Started,
  audience: "agent",
  effect: "write",
  enabled: isDepthLeft,
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = agentOf(call);
      if (scope === undefined) {
        return yield* Effect.fail("Only an agent inside a run messages a child.");
      }
      const run = yield* Delegation.startChild(
        rt,
        scope,
        Delegation.orchestrationOf(call.options),
        input,
      );
      return startedOf(run);
    }),
});

const steerRunClient = Toolkit.builtin({
  name: "steer_run",
  description:
    "Sends a message to the current turn (accepted) or queues a follow-up (queued, with its run id). The result is cancelled if cancellation wins, or uncertain if the turn may have received it. With queue: false, a message no turn takes is not_taken, with the reason, and nothing is queued. Reuse the same idempotencyKey on this run to retry safely.",
  input: Schema.Struct({
    run: NonEmpty,
    message: NonEmpty,
    attachments: Schema.optional(Attachments),
    idempotencyKey: Schema.optional(NonEmpty),
    queue: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    outcome: Schema.Literals(["accepted", "queued", "not_taken", "uncertain", "cancelled"]),
    steer: Schema.String,
    run: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
  audience: "client",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const run = yield* runOf(rt, call, input.run);
      const raised = mayRaise(call.scope)
        ? undefined
        : Agents.steerRaised(rt.agents.get(run.agent), run);
      if (raised !== undefined) {
        return yield* Effect.fail(`Refused: ${raised} ${MAY_NOT_RAISE}`);
      }
      const steered = yield* Commands.steer(rt, run, input.message, {
        ...(call.scope.kind === "client" ? { actor: call.scope.actor } : {}),
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.queue === undefined ? {} : { queue: input.queue }),
      });
      return steered.outcome === "queued" ? { ...steered, run: steered.run.id } : steered;
    }),
});

const steerRunAgent = Toolkit.builtin({
  name: "steer_run",
  description:
    "Adds a message to the turn a run is in now, to correct or redirect it while it works: a run you started, or one of theirs (the runs of a job you started included). accepted: its turn has the message, and reads it before it goes on. not_taken: no turn took it (reason: the run has ended or is between turns, or its harness takes none), and nothing was queued. uncertain: it may have it; read the run before you repeat it. cancelled: the run was cancelled first. For a thread's next message, use send_message.",
  input: Schema.Struct({
    run: NonEmpty,
    message: NonEmpty,
    idempotencyKey: Schema.optional(NonEmpty),
  }),
  output: Schema.Struct({
    outcome: Schema.Literals(["accepted", "not_taken", "uncertain", "cancelled"]),
    steer: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  audience: "agent",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = agentOf(call);
      if (scope === undefined) {
        return yield* Effect.fail("Only an agent inside a run steers what it started.");
      }
      const { id, status, reason } = yield* Delegation.steer(
        rt,
        scope,
        Delegation.orchestrationOf(call.options),
        input,
      );
      if (status !== "accepted" && status !== "not_taken" && status !== "cancelled") {
        return { outcome: "uncertain" as const, steer: id };
      }
      return {
        outcome: status,
        steer: id,
        ...(status !== "not_taken" || reason === undefined ? {} : { reason }),
      };
    }),
});

const waitRun = Toolkit.builtin({
  name: "wait_run",
  description: `Waits for a run to finish, at most timeoutSeconds (default 60, at most ${MAX_WAIT_SECONDS}), and returns its state: with its typed result (output) once it has succeeded, or its error. A run still going when the time is up comes back with done: false; wait again. It returns early when the run waits for a request to be answered, listed in pending: answer it with answer_request.`,
  input: Schema.Struct({
    run: NonEmpty,
    timeoutSeconds: Schema.optional(
      Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_WAIT_SECONDS })),
    ),
  }),
  output: RunStatus,
  audience: "client",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const run = yield* runOf(rt, call, input.run);
      const pending = rt.store.requests.list({ run: run.id, status: "open" });
      const asking = pending.pipe(
        Effect.repeat({
          until: (open) => open.length > 0,
          schedule: Schedule.spaced(PENDING_POLL),
        }),
      );
      yield* Effect.raceFirst(
        Effect.exit(Queries.settledRun(rt, run.id)),
        Effect.exit(asking),
      ).pipe(Effect.timeoutOption(Duration.seconds(input.timeoutSeconds ?? 60)));
      const now = Option.getOrElse(yield* rt.store.runs.get(run.id), () => run);
      return statusOf(now, undefined, yield* pending);
    }),
});

const waitChildren = Toolkit.builtin({
  name: "wait_children",
  description: `Waits for runs you started (from start_thread or send_message). With inlineSeconds (default 0, at most ${Delegation.MAX_INLINE_SECONDS}) it blocks that long and answers status: done with their outcomes when they end within it. Otherwise it answers status: waiting: end your turn then, and your next turn starts with their outcomes as its message, when all of them have ended (mode all, the default), the first has (any), one has failed (failFast), or timeoutSeconds pass. A failed child does not fail you. While a wait is armed you cannot submit a result.`,
  input: Schema.Struct({
    runs: Schema.Array(NonEmpty).check(Schema.isMinLength(1)),
    mode: Schema.optional(Schema.Literals(["all", "any"])),
    failFast: Schema.optional(Schema.Boolean),
    timeoutSeconds: Schema.optional(
      Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: MAX_WAIT_CHILDREN_SECONDS })),
    ),
    inlineSeconds: Schema.optional(
      Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: Delegation.MAX_INLINE_SECONDS })),
    ),
  }),
  output: Waited,
  audience: "agent",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = agentOf(call);
      if (scope === undefined) {
        return yield* Effect.fail("Only an agent inside a run waits for its children.");
      }
      const targets = yield* Delegation.targetsOf(rt, scope, input.runs);
      const ids = targets.map((run) => run.id);
      const mode = input.mode ?? "all";
      const failFast = input.failFast ?? false;
      const now = yield* Delegation.waitInline(rt, ids, mode, failFast, input.inlineSeconds ?? 0);
      if (Commands.isMet(now, mode, failFast)) {
        const done = Commands.childrenInput("inline", mode, now);
        return { status: "done" as const, settled: done.settled, running: done.running };
      }
      const wait = Events.makeId("wait");
      const armed = yield* rt.local.armWait(scope.run, scope.turn, {
        wait,
        targets: ids,
        mode,
        failFast,
        timeoutAt:
          input.timeoutSeconds === undefined
            ? undefined
            : Date.now() + Math.round(input.timeoutSeconds * 1000),
      });
      if (!armed) {
        return yield* Effect.fail(
          "Refused: a wait is already armed in this turn, or the turn is not running here. End your turn to wait.",
        );
      }
      const known = Commands.childrenInput(wait, mode, now);
      return {
        status: "waiting" as const,
        wait,
        settled: known.settled,
        running: known.running,
        note: "End your turn now. Your next turn starts with these runs' outcomes.",
      };
    }),
});

const readRun = Toolkit.builtin({
  name: "read_run",
  description:
    "Reads a run's state, its result or error once it has one, its last stored events (the agent's messages, tool calls, requests, usage, attempts and failures), and the requests it waits on (pending).",
  input: Schema.Struct({
    run: NonEmpty,
    events: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))),
  }),
  output: RunStatus,
  audience: "both",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const run = yield* runOf(rt, call, input.run);
      const count = input.events ?? 20;
      const stored =
        count === 0 ? [] : (yield* rt.store.stream(Events.runStream(run.id))).slice(-count);
      return statusOf(run, stored, yield* rt.store.requests.list({ run: run.id, status: "open" }));
    }),
});

const answerRequest = Toolkit.builtin({
  name: "answer_request",
  description:
    "Answers a request a run waits on (see pending in read_run or wait_run), whichever process runs it. An approval takes an outcome: allow_once, allow_always (for the rest of the session, where the harness can; otherwise once) or reject, with an optional reason. A question takes answers: by each question's id, an option's id, the text written where the question takes one, or a list of them where several may be chosen; or outcome \"reject\" to decline to answer.",
  input: Schema.Struct({
    request: NonEmpty,
    outcome: Schema.optional(Schema.Literals(["allow_once", "allow_always", "reject"])),
    reason: Schema.optional(Schema.String),
    answers: Schema.optional(Harness.QuestionAnswer.fields.answers),
  }),
  output: Schema.Struct({ request: Schema.String, outcome: Schema.String }),
  audience: "client",
  effect: "write",
  run: ({ request, outcome, reason, answers }, call, rt: Rt) =>
    Effect.gen(function* () {
      const found = Option.getOrUndefined(yield* rt.store.requests.get(request));
      // A client limited to a project answers only that project's requests.
      const own = call.scope.project;
      if (found === undefined || (own !== undefined && found.project !== own)) {
        return yield* Effect.fail(`No request ${request} is waiting for an answer.`);
      }
      if ((outcome === undefined) === (answers === undefined)) {
        return yield* Effect.fail("Give an outcome, or the answers to a question: one of them.");
      }
      const response =
        answers !== undefined
          ? { answers }
          : found.kind === "question" && outcome === "reject"
            ? { answers: {}, cancelled: true }
            : { outcome, ...(reason === undefined ? {} : { reason }) };
      yield* Commands.answer(
        rt,
        request,
        response,
        call.scope.kind === "client" ? { actor: call.scope.actor } : {},
      ).pipe(Effect.mapError((error) => error.message));
      return { request, outcome: outcome ?? "answered" };
    }),
});

const cancelRun = Toolkit.builtin({
  name: "cancel_run",
  description:
    "Cancels a run, whichever process runs it: the agent's turn is stopped, and the run ends cancelled, with the runs it started. Inside a run, only a run you started, or one of theirs.",
  input: Schema.Struct({ run: NonEmpty, reason: Schema.optional(Schema.String) }),
  output: RunStatus,
  audience: "both",
  effect: "write",
  annotations: { destructiveHint: true },
  run: ({ run: id, reason }, call, rt: Rt) =>
    Effect.gen(function* () {
      const run = yield* runOf(rt, call, id);
      yield* Commands.cancel(rt, run.id, {
        actor: call.scope.actor,
        ...(reason === undefined ? {} : { reason }),
      });
      const info = Option.getOrElse(yield* rt.store.runs.get(run.id), () => run);
      if (!Events.isSettled(info.state)) {
        return yield* Effect.fail(
          `Run ${id} is still ${info.state}: its worker has not stopped it yet.`,
        );
      }
      return statusOf(info);
    }),
});

const listThreads = Toolkit.builtin({
  name: "list_threads",
  description:
    "Lists threads, most recently changed first: each one's id, agent, project, key, title, status (idle, queued, running, waiting for an answer, paused, failed, interrupted), and how many runs it has had. Archived threads only with archived: true. Inside a run, the threads you started and theirs, or, where the host allows it, every thread of your project.",
  input: Schema.Struct({
    agent: Schema.optional(Schema.String),
    project: Schema.optional(Schema.String),
    archived: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ threads: Schema.Array(Store.Thread) }),
  audience: "both",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = call.scope;
      if (scope.kind === "agent" && Delegation.orchestrationOf(call.options).read === "started") {
        const reached = yield* Delegation.reachableThreads(rt, scope);
        return {
          threads: reached.filter(
            (thread) =>
              (input.agent === undefined || thread.agent === input.agent) &&
              (input.archived === true || !thread.archived),
          ),
        };
      }
      const project = yield* projectFor(scope, input.project);
      const threads = yield* Queries.listThreads(rt, {
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(project === undefined ? {} : { project }),
        ...(input.archived === undefined ? {} : { archived: input.archived }),
      });
      return { threads };
    }),
});

const readThread = Toolkit.builtin({
  name: "read_thread",
  description:
    "Reads a thread by its id: what the store has of it, every run with its state and result, and its transcript (each message and what answered it). Inside a run, a thread you started or one of theirs, or, where the host allows it, any thread of your project.",
  input: Schema.Struct({ thread: NonEmpty }),
  output: ThreadRead,
  audience: "both",
  effect: "read",
  run: ({ thread }, call, rt: Rt) =>
    Effect.gen(function* () {
      if (call.scope.kind === "agent") {
        const orchestration = Delegation.orchestrationOf(call.options);
        yield* Delegation.readableThread(rt, call.scope, orchestration, thread);
      } else {
        yield* threadOf(rt, call, thread);
      }
      const found = yield* Queries.readThread(rt, thread);
      if (Option.isNone(found)) {
        return yield* Effect.fail(`There is no thread ${thread}.`);
      }
      const { runs, ...rest } = found.value;
      return { ...rest, runs: runs.map((run) => statusOf(run)) };
    }),
});

const listEvents = Toolkit.builtin({
  name: "list_events",
  description:
    "Lists stored events in order, of a project, a thread (its own and its runs'), a run, or of some types: after `after` (a gseq), at most `limit` (default 100). Give the last gseq as `after` to page on.",
  input: Schema.Struct({
    after: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    project: Schema.optional(Schema.String),
    thread: Schema.optional(Schema.String),
    run: Schema.optional(Schema.String),
    types: Schema.optional(Schema.Array(Schema.String)),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  output: Schema.Struct({ events: Schema.Array(Events.Stored) }),
  audience: "client",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const project = yield* projectFor(call.scope, input.project);
      const events = yield* rt.store.page({
        ...input,
        ...(project === undefined ? {} : { project }),
        limit: Math.min(Math.max(input.limit ?? 100, 1), 1000),
      });
      return { events };
    }),
});

// --- follows and signals -------------------------------------------------------------------------

/** What a follow waits for, as `notify_when` takes it. */
const Followed = {
  runs: Schema.optional(
    Schema.Array(NonEmpty).annotate({ description: "Runs, to end: with success or not." }),
  ),
  threads: Schema.optional(
    Schema.Array(NonEmpty).annotate({
      description: "Threads, to have nothing left to do, what they started included.",
    }),
  ),
  signals: Schema.optional(
    Schema.Array(NonEmpty).annotate({
      description: "Signals the application sends, by name, such as a pull request's merge.",
    }),
  ),
  mode: Schema.optional(
    Schema.Literals(["all", "any"]).annotate({
      description: "Whether it waits for all of them (the default) or for the first.",
    }),
  ),
  message: Schema.optional(
    NonEmpty.annotate({ description: "What to do then: the message begins with it." }),
  ),
  timeoutSeconds: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "How long to wait at most: then the message says what has come so far.",
    }),
  ),
};

const FollowStatus = Schema.Struct({
  follow: Schema.String,
  state: Store.FollowState,
  thread: Schema.String,
});

const followStatus = ({ id, state, thread }: Store.Follow) => ({ follow: id, state, thread });

const notifyWhenClient = Toolkit.builtin({
  name: "notify_when",
  description:
    "Tells a thread once runs have ended, other threads have nothing left to do, or signals have come: by a message on `thread` that says what came of each. Answers at once with the follow.",
  input: Schema.Struct({ ...Followed, thread: NonEmpty }),
  output: FollowStatus,
  audience: "client",
  effect: "write",
  run: ({ timeoutSeconds, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* threadOf(rt, call, input.thread);
      for (const thread of input.threads ?? []) {
        yield* threadOf(rt, call, thread);
      }
      for (const run of input.runs ?? []) {
        yield* runOf(rt, call, run);
      }
      const follow = yield* Following.create(rt, {
        ...input,
        timeout: timeoutSeconds === undefined ? undefined : Duration.seconds(timeoutSeconds),
        actor: call.scope.kind === "client" ? call.scope.actor : undefined,
      });
      return followStatus(follow);
    }),
});

/** How many follows an agent's thread has at most that have not told it yet. */
const MAX_FOLLOWS = 16;

const notifyWhenAgent = Toolkit.builtin({
  name: "notify_when",
  description:
    "Starts a new run of your thread once runs have ended, threads have nothing left to do, or signals of the application have come, whoever started them, with what came of each. Answers at once: go on, or end your turn; do not poll. Something that is over already counts. Only when your answer is your last message.",
  input: Schema.Struct(Followed),
  output: FollowStatus,
  audience: "agent",
  effect: "write",
  run: ({ timeoutSeconds, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = agentOf(call);
      const run =
        scope === undefined
          ? undefined
          : Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
      const cause = run === undefined ? undefined : Delegation.causeOf(rt, run);
      if (scope === undefined || run === undefined || cause === undefined) {
        return yield* Effect.fail("Only an agent inside a run is told on its thread.");
      }
      if (rt.agents.get(scope.agent)?.result !== undefined) {
        return yield* Effect.fail(
          "Refused: notify_when is for an agent whose answer is its last message. You submit a result: wait for what you started with wait_children.",
        );
      }
      const options = Delegation.orchestrationOf(call.options);
      for (const thread of input.threads ?? []) {
        yield* Delegation.readableThread(rt, scope, options, thread);
      }
      for (const id of input.runs ?? []) {
        const followed = Option.getOrUndefined(yield* rt.store.runs.get(id));
        if (followed === undefined) {
          return yield* Effect.fail(`There is no run ${id}.`);
        }
        yield* Delegation.readableThread(rt, scope, options, followed.thread);
      }
      const follow = yield* rt.store.transaction((tx) =>
        Effect.gen(function* () {
          yield* checkLive(rt, tx, scope.run);
          const open = yield* tx.follows.list({
            thread: scope.thread,
            states: ["waiting", "met"],
          });
          if (open.length >= MAX_FOLLOWS) {
            return yield* Effect.fail(
              `Refused: your thread waits to be told of ${open.length} things, the most there may be. Cancel one with cancel_notify.`,
            );
          }
          // A signal that came while the run worked is news to it too.
          const sent = yield* Effect.forEach(input.signals ?? [], (name) =>
            tx.signals.list({ project: scope.project, name }),
          );
          const before = sent.flat().filter(({ at }) => at < run.createdAt);
          return yield* Follows.make(tx, {
            ...input,
            thread: scope.thread,
            until: timeoutSeconds === undefined ? undefined : tx.now + timeoutSeconds * 1000,
            after: before.reduce((last, { seq }) => Math.max(last, seq), 0),
            owner: {
              run: run.id,
              ceiling: cause.ceiling,
              tree: { rootRun: run.rootRun, depth: run.depth, limits: cause.limits },
            },
            createdBy: scope.actor,
          });
        }),
      );
      rt.local.wake();
      return followStatus(follow);
    }),
});

const cancelNotify = Toolkit.builtin({
  name: "cancel_notify",
  description:
    "Ends a notify_when that has not told its thread yet, by its follow's id. Inside a run, one your thread made.",
  input: Schema.Struct({ follow: NonEmpty }),
  output: FollowStatus,
  audience: "both",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const found = Option.getOrUndefined(yield* rt.store.follows.get(input.follow));
      const { scope } = call;
      const reached =
        found !== undefined &&
        (scope.kind === "agent"
          ? found.thread === scope.thread && found.ownerRun !== undefined
          : scope.project === undefined || scope.project === found.project);
      if (!reached) {
        return yield* Effect.fail(`There is no follow ${input.follow}.`);
      }
      return followStatus(yield* Following.cancel(rt, input.follow));
    }),
});

const sendSignal = Toolkit.builtin({
  name: "send_signal",
  description:
    "Says that something happened outside Nest, by a name the application uses: jobs that wait for it go on, and threads that follow it are told. `payload` is JSON; the same `id` again is the same signal.",
  input: Schema.Struct({
    name: NonEmpty,
    payload: Schema.optional(Schema.Unknown),
    project: Schema.optional(Schema.String),
    id: Schema.optional(NonEmpty),
  }),
  output: Schema.Struct({ signal: Schema.String, name: Schema.String, at: Schema.String }),
  audience: "client",
  effect: "write",
  run: ({ name, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      const project = yield* projectFor(call.scope, input.project);
      const sent = yield* Following.signal(rt, name, { ...input, project });
      return { signal: sent.id, name: sent.name, at: sent.at };
    }),
});

/** The orchestration toolkit: for a client, the tools `nest/mcp` serves. */
export const orchestration: Toolkit.Kit<Rt> = {
  name: Delegation.ORCHESTRATION,
  instructions: ORCHESTRATION_INSTRUCTIONS,
  check: Delegation.checkOrchestration,
  release: () => Effect.void,
  tools: [
    listAgents,
    listHarnesses,
    startThreadClient,
    startThreadAgent,
    sendMessageClient,
    sendMessageAgent,
    steerRunClient,
    steerRunAgent,
    waitRun,
    waitChildren,
    readRun,
    answerRequest,
    cancelRun,
    listThreads,
    readThread,
    listEvents,
    notifyWhenClient,
    notifyWhenAgent,
    cancelNotify,
    sendSignal,
  ],
};

// --- schedules -----------------------------------------------------------------------------------

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A schedule's settings that any caller may give, each described where its name is not enough. */
const timingFields = {
  name: NonEmpty,
  at: Schema.String.annotate({ description: "Once, at this ISO time." }),
  everySeconds: Seconds,
  cron: Schema.String.annotate({
    description:
      "Repeating, by a cron expression: minute hour day month weekday, on the clock of `timezone`.",
  }),
  timezone: Schema.String.annotate({
    description: "The IANA time zone of `cron`, such as Asia/Almaty. Default: Nest's own.",
  }),
  until: Schema.String.annotate({ description: "It does not fire after this ISO time." }),
  maxExecutions: Count,
  overlap: Store.Overlap.annotate({
    description:
      "What a time that comes while an execution has not ended does: skip it, queue it, or allow both (the default).",
  }),
  misfire: Store.Misfire.annotate({
    description:
      "What the times missed while Nest was down come to: skip them, once for all (the default), or catch-up, one for each.",
  }),
  retry: Schema.Struct({
    max: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
    delaySeconds: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  }).annotate({
    description:
      "How many more runs an execution gets while its run fails, and the pause before the first, which then doubles.",
  }),
  suspendAfter: Count.annotate({
    description: "Stops it once this many executions in a row failed.",
  }),
  timeoutSeconds: Seconds.annotate({ description: "How long each of its runs may take in all." }),
};

/** What its runs are dispatched with: a client's to choose, and an agent's for some schedules. */
const runFields = {
  model: Schema.String.annotate({ description: "harness/model, as a dispatch names it." }),
  options: Schema.Struct({ effort: Schema.optional(Schema.String) }),
  instructions: Schema.String,
  ref: Schema.String,
  access: Events.AccessChoice,
  permissions: Access.Permissions,
};

const clientFields = {
  ...timingFields,
  ...runFields,
  models: Schema.Array(Models.EntrySchema),
  workspace: Events.WorkspaceChoice,
  context: Store.ScheduleContext.annotate({
    description:
      "current goes on with `thread`; persistent with a thread of the schedule's own (or of `key`); fresh, the default, starts a new one each time.",
  }),
  thread: Schema.String,
  key: Schema.String,
  notify: Schema.Struct({ thread: Schema.String, on: Schema.optional(Store.NotifyOn) }).annotate({
    description: "The thread told how executions end: always (the default), on failure, or never.",
  }),
};

const agentFields = {
  ...timingFields,
  ...runFields,
  workspace: Schema.Literal("worktree").annotate({
    description: "Its runs work in a git worktree of their thread's own.",
  }),
  notify: Schema.Struct({
    thread: Schema.optional(Schema.String),
    on: Schema.optional(Store.NotifyOn),
  }).annotate({
    description:
      "The thread told how executions end, yours by default: always (the default), on failure, or never.",
  }),
};

const ClientSettings = Struct.map(clientFields, Schema.optional);
const AgentSettings = Struct.map(agentFields, Schema.optional);
/** To change a schedule: `null` takes a setting away. */
const ClientChanges = Struct.map(Struct.map(clientFields, Schema.NullOr), Schema.optional);
const AgentChanges = Struct.map(Struct.map(agentFields, Schema.NullOr), Schema.optional);

const millisOf = (seconds: number) => Math.round(seconds * 1000);

/**
 * The tools' seconds as the settings of `Schedules` have them. `N` is what stands for a setting
 * not given: `undefined`, and `null` in a change.
 */
const settingsOf = <N extends null | undefined, T extends object>({
  everySeconds,
  timeoutSeconds,
  retry,
  ...rest
}: T & {
  readonly everySeconds?: number | N;
  readonly timeoutSeconds?: number | N;
  readonly retry?: { readonly max: number; readonly delaySeconds?: number | undefined } | N;
}) => ({
  ...rest,
  every: typeof everySeconds === "number" ? millisOf(everySeconds) : everySeconds,
  timeout: typeof timeoutSeconds === "number" ? millisOf(timeoutSeconds) : timeoutSeconds,
  retry:
    typeof retry === "object" && retry !== null
      ? {
          max: retry.max,
          delay: retry.delaySeconds === undefined ? undefined : millisOf(retry.delaySeconds),
        }
      : retry,
});

const ScheduleId = { schedule: NonEmpty };

/** An agent's own thread and the threads it reaches. */
const reachableThreadIds = (rt: Rt, scope: Toolkit.AgentCaller) =>
  Effect.map(
    Delegation.reachableThreads(rt, scope),
    (reached) => new Set([scope.thread, ...reached.map((thread) => thread.id)]),
  );

/**
 * What an agent's toolkit lets it do with schedules: the threads it reaches, the agents it may
 * make schedules for that stand on their own, and how many, how often.
 */
interface Reach {
  readonly scope: Toolkit.AgentCaller;
  readonly run: Store.Run;
  readonly threads: ReadonlySet<string>;
  readonly agents: ReadonlySet<string>;
  readonly max: number;
  readonly floor: number;
  /** The most the runs of one that stands on its own may do; and of one that belongs to its run. */
  readonly granted: Events.Ceiling;
  readonly own: Events.Ceiling;
  readonly limits: Events.TreeLimits;
}

const reachOf = (rt: Rt, call: Toolkit.Call): Effect.Effect<Reach, unknown> =>
  Effect.gen(function* () {
    const scope = agentOf(call);
    if (scope === undefined) {
      return yield* Effect.fail("Only an agent inside a run schedules on its threads.");
    }
    const run = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
    const cause = run === undefined ? undefined : Delegation.causeOf(rt, run);
    const granted =
      run === undefined ? undefined : Delegation.scheduleCeilingOf(rt, run, call.options);
    if (run === undefined || cause === undefined || granted === undefined) {
      return yield* Effect.fail(`Run ${scope.run} is not running.`);
    }
    return {
      scope,
      run,
      threads: yield* reachableThreadIds(rt, scope),
      agents: Delegation.scheduledAgentsOf(call.options),
      max: Delegation.maxSchedulesOf(call.options),
      floor: Delegation.minEveryOf(call.options),
      granted,
      own: cause.ceiling,
      limits: cause.limits,
    };
  });

/** Whether an agent made it to stand on its own, and it is this agent's to manage. */
const isOwn = (reach: Reach, schedule: Store.Schedule) =>
  schedule.madeBy?.agent === reach.scope.agent && reach.agents.size > 0;

/**
 * Whether an agent reaches a schedule: one on its own thread or a thread it started, or, where
 * it may make schedules that stand on their own, one it made so from any of its threads.
 */
const reaches = (reach: Reach, schedule: Store.Schedule) =>
  schedule.project === reach.scope.project &&
  ((schedule.thread !== undefined && reach.threads.has(schedule.thread)) || isOwn(reach, schedule));

/** Fenced on the run's lease: a worker that lost the run (or a cancelled run) writes nothing. */
const checkLive = (rt: Rt, tx: Store.Tx, run: string) =>
  Effect.gen(function* () {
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
 * What an agent's schedule is held to, in the transaction that writes it, so that two calls at
 * once cannot both pass: how often it fires, how many are enabled, and what it may still change.
 */
const checkAgentSchedule =
  (rt: Rt, reach: Reach): Schedules.Guard<string> =>
  (tx, schedule, before) =>
    Effect.gen(function* () {
      yield* checkLive(rt, tx, reach.scope.run);
      if (before !== undefined) {
        yield* checkManaged(reach, before);
      }
      if (Recurrence.shortestGap(schedule) < reach.floor) {
        return yield* Effect.fail(
          `Refused: a schedule of yours fires every ${reach.floor} seconds at most often; give everySeconds of at least ${reach.floor} seconds, or a cron expression whose times are as far apart.`,
        );
      }
      if (schedule.enabled && before?.enabled !== true) {
        if (before !== undefined) {
          yield* checkHeld(before);
        }
        const existing = (yield* tx.schedules.list({
          project: reach.scope.project,
          enabled: true,
        })).filter(
          (each) =>
            (each.thread !== undefined && reach.threads.has(each.thread)) ||
            each.madeBy?.agent === reach.scope.agent,
        );
        if (existing.length >= reach.max) {
          return yield* Effect.fail(
            `Refused: your threads have ${existing.length} schedules, the limit (maxSchedules ${reach.max}). Cancel one first.`,
          );
        }
      }
    });

/** Refuses an agent a change that would have a schedule do more than it may make one do. */
const checkManaged = (reach: Reach, schedule: Store.Schedule) =>
  !reaches(reach, schedule)
    ? Effect.fail(
        `Refused: schedule ${schedule.id} is not on your thread or one you started, nor one you made.`,
      )
    : schedule.ceiling === undefined
      ? Effect.fail(
          `Refused: schedule ${schedule.id} was not made by an agent: you may read, pause or cancel it, not change or start it.`,
        )
      : schedule.madeBy !== undefined && !reach.agents.has(schedule.agent)
        ? Effect.fail(
            `Refused: you may not schedule ${schedule.agent}. You may schedule: ${[...reach.agents].join(", ") || "none"}.`,
          )
        : Effect.void;

/** Refuses an agent the start of a schedule its host paused: who stopped it starts it. */
const checkHeld = ({ id, stopped }: Store.Schedule) =>
  stopped?.reason === "paused" && stopped.by?.kind !== "agent"
    ? Effect.fail(`Refused: schedule ${id} was paused by its host, who alone resumes it.`)
    : Effect.void;

/** The `notify` an agent gives: its own thread, or one it reaches. */
const notifyOf = (
  reach: Reach,
  given:
    | { readonly thread?: string | undefined; readonly on?: Store.NotifyOn | undefined }
    | null
    | undefined,
) => {
  if (given === undefined || given === null) {
    return Effect.succeed(given);
  }
  const thread = given.thread ?? reach.scope.thread;
  return reach.threads.has(thread)
    ? Effect.succeed({ thread, on: given.on })
    : Effect.fail(
        `Refused: thread ${thread} is outside what you started. Notify your own thread or one you started.`,
      );
};

const RUN_FIELDS = [
  "model",
  "options",
  "instructions",
  "ref",
  "access",
  "permissions",
  "workspace",
] as const;

/** A setting only a schedule that stands on its own may give, among those given. */
const runFieldOf = (input: Pick<Schedules.Changes, (typeof RUN_FIELDS)[number]>) =>
  RUN_FIELDS.find((name) => isGiven(input[name]));

const isGiven = (value: unknown) => value !== undefined && value !== null;

/** The worktree an agent asks for: the target's own, where it has one with options. */
const worktreeFor = (rt: Rt, agent: string, asked: "worktree" | null | undefined) => {
  const own = rt.agents.get(agent)?.workspace;
  return asked === "worktree" &&
    own !== undefined &&
    typeof own !== "function" &&
    Steers.isWorktree(own)
    ? undefined
    : asked;
};

const scheduleRunClient = Toolkit.builtin({
  name: "schedule_run",
  description:
    "Schedules a message to an agent: once at `at` (an ISO time), every `everySeconds`, or by `cron`. On a thread by id (`thread`) or key (`key`), one of its own (`context`), or a new thread each time. Answers with the schedule.",
  input: Schema.Struct({
    ...ClientSettings,
    agent: Schema.String,
    message: NonEmpty,
    project: Schema.optional(Schema.String),
  }),
  output: Store.Schedule,
  audience: "client",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      return yield* Schedules.create(rt, {
        ...settingsOf(input),
        project: yield* projectFor(call.scope, input.project),
        raiseAccess: mayRaise(call.scope),
        actor: call.scope.actor,
      });
    }),
});

const scheduleRunAgent = Toolkit.builtin({
  name: "schedule_run",
  description:
    "Schedules a message: once at `at` (an ISO time), every `everySeconds`, or by `cron`. To your own thread, or to a thread you started (`thread`); such a schedule ends when your run is cancelled. Where your instructions name agents you may schedule, also to one of them (`agent`) on a new thread each time (`context: fresh`) or on one of the schedule's own (`persistent`); that one stands on its own. Answers with the schedule; manage it with update_schedule, pause_schedule, resume_schedule and cancel_schedule.",
  input: Schema.Struct({
    ...AgentSettings,
    message: NonEmpty,
    agent: Schema.optional(Schema.String),
    context: Schema.optional(Store.ScheduleContext),
    thread: Schema.optional(Schema.String),
  }),
  output: Store.Schedule,
  audience: "agent",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const reach = yield* reachOf(rt, call);
      const { scope, run } = reach;
      const { agent: asked, context: askedContext, thread: askedThread, ...rest } = input;
      const context =
        askedContext ?? (asked === undefined || askedThread !== undefined ? "current" : "fresh");
      if (context !== "current" && askedThread !== undefined) {
        return yield* Effect.fail(`Refused: \`thread\` is for context current, not ${context}.`);
      }
      const thread =
        context !== "current"
          ? undefined
          : askedThread === undefined || askedThread === scope.thread
            ? Option.getOrUndefined(yield* rt.store.threads.get(scope.thread))
            : yield* Delegation.reachThread(rt, scope, askedThread);
      if (context === "current" && thread === undefined) {
        return yield* Effect.fail(`There is no thread ${scope.thread}.`);
      }
      const agent = thread?.agent ?? asked ?? scope.agent;
      if (asked !== undefined && asked !== agent) {
        return yield* Effect.fail(
          `Refused: thread ${thread?.id ?? ""} is ${agent}'s, not ${asked}'s. For ${asked}, use context fresh or persistent.`,
        );
      }
      // One for an agent the host named stands on its own; any other belongs to this run, and is
      // on a thread it reaches, as that thread's agent is.
      const independent = reach.agents.has(agent);
      if (!independent) {
        if (thread === undefined) {
          return yield* Effect.fail(
            `Refused: you may not schedule ${agent} on threads of its own. ${reach.agents.size === 0 ? "You schedule only your own thread and the threads you started." : `You may schedule: ${[...reach.agents].join(", ")}.`}`,
          );
        }
        const field = runFieldOf(input);
        if (field !== undefined) {
          return yield* Effect.fail(
            `Refused: ${field} is for a schedule of an agent you may schedule on its own. This one runs as ${agent} does on its thread.`,
          );
        }
      }
      const depth =
        thread === undefined || thread.id === scope.thread
          ? run.depth
          : Math.max(
              scope.depth + 1,
              ...(yield* rt.store.runs.list({ thread: thread.id })).map((each) => each.depth),
            );
      return yield* Schedules.create(
        rt,
        {
          ...settingsOf(rest),
          workspace: worktreeFor(rt, agent, input.workspace) ?? undefined,
          notify: (yield* notifyOf(reach, input.notify)) ?? undefined,
          agent,
          context,
          thread: thread?.id,
          project: scope.project,
          // What the agent asks for may lower its target's access, never raise it.
          raiseAccess: false,
          actor: scope.actor,
        },
        {
          // Its runs, and the run that tells how they went, may do no more than this one could,
          // or than the host granted.
          ceiling: independent ? reach.granted : reach.own,
          notifyCeiling: reach.own,
          ...(independent
            ? { madeBy: { agent: scope.agent, run: scope.run } }
            : {
                owner: {
                  run: scope.run,
                  tree: { rootRun: run.rootRun, depth, limits: reach.limits },
                  ...(agent === run.agent && run.toolkits !== undefined
                    ? { toolkits: run.toolkits }
                    : {}),
                },
              }),
          check: checkAgentSchedule(rt, reach),
        },
      );
    }),
});

const listSchedules = Toolkit.builtin({
  name: "list_schedules",
  description:
    "Lists schedules, oldest first, each with when it fires next and how it last went. Inside a run, those of your thread and the threads you started, and those you made that stand on their own.",
  input: Schema.Struct({
    project: Schema.optional(Schema.String),
    thread: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({ schedules: Schema.Array(Store.Schedule) }),
  audience: "both",
  effect: "read",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = call.scope;
      if (scope.kind === "agent") {
        const reach = yield* reachOf(rt, call);
        const all = yield* Schedules.list(rt, {
          project: scope.project,
          thread: input.thread,
          name: input.name,
        });
        return { schedules: all.filter((each) => reaches(reach, each)) };
      }
      return {
        schedules: yield* Schedules.list(rt, {
          project: yield* projectFor(scope, input.project),
          thread: input.thread,
          name: input.name,
        }),
      };
    }),
});

/** Refuses a schedule the caller does not reach: an agent's, or a client's of one project. */
const reachSchedule = (rt: Rt, call: Toolkit.Call, id: string) =>
  Effect.gen(function* () {
    const scope = call.scope;
    const found = Option.getOrUndefined(yield* rt.store.schedules.get(id));
    if (found === undefined || (scope.project !== undefined && found.project !== scope.project)) {
      return yield* Effect.fail(`There is no schedule ${id}.`);
    }
    if (scope.kind === "agent" && !reaches(yield* reachOf(rt, call), found)) {
      return yield* Effect.fail(
        `Refused: schedule ${id} is not on your thread or one you started.`,
      );
    }
    return found;
  });

/** The check of a write that only stops or deletes: an agent's run still has its lease. */
const liveOnly = (rt: Rt, call: Toolkit.Call): Schedules.Caller<unknown> => {
  const scope = agentOf(call);
  return {
    actor: call.scope.actor,
    ...(scope === undefined ? {} : { check: (tx) => checkLive(rt, tx, scope.run) }),
  };
};

const cancelSchedule = Toolkit.builtin({
  name: "cancel_schedule",
  description:
    "Deletes a schedule and its history, by its id. Inside a run, one of your threads' schedules, or one you made.",
  input: Schema.Struct(ScheduleId),
  output: Schema.Struct({ schedule: Schema.String, deleted: Schema.Boolean }),
  audience: "both",
  effect: "write",
  annotations: { destructiveHint: true },
  run: ({ schedule }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      yield* Schedules.remove(rt, schedule, liveOnly(rt, call));
      return { schedule, deleted: true };
    }),
});

const updateScheduleClient = Toolkit.builtin({
  name: "update_schedule",
  description:
    "Changes a schedule: what is given replaces what it had, and null takes a setting away. One of `at`, `everySeconds` and `cron` replaces when it fires; one of `context`, `thread` and `key`, the thread it is on. Answers with the schedule.",
  input: Schema.Struct({
    ...ClientChanges,
    ...ScheduleId,
    message: Schema.optional(NonEmpty),
  }),
  output: Store.Schedule,
  audience: "client",
  effect: "write",
  run: ({ schedule, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      return yield* Schedules.update(rt, schedule, settingsOf(input), {
        raiseAccess: mayRaise(call.scope),
      });
    }),
});

const updateScheduleAgent = Toolkit.builtin({
  name: "update_schedule",
  description:
    "Changes a schedule you made: what is given replaces what it had, and null takes a setting away. One of `at`, `everySeconds` and `cron` replaces when it fires. Answers with the schedule.",
  input: Schema.Struct({
    ...AgentChanges,
    ...ScheduleId,
    message: Schema.optional(NonEmpty),
  }),
  output: Store.Schedule,
  audience: "agent",
  effect: "write",
  run: ({ schedule, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      const found = yield* reachSchedule(rt, call, schedule);
      const reach = yield* reachOf(rt, call);
      const field = found.madeBy === undefined ? runFieldOf(input) : undefined;
      if (field !== undefined) {
        return yield* Effect.fail(
          `Refused: ${field} is for a schedule of an agent you may schedule on its own. This one runs as ${found.agent} does on its thread.`,
        );
      }
      return yield* Schedules.update(
        rt,
        schedule,
        {
          ...settingsOf(input),
          workspace: worktreeFor(rt, found.agent, input.workspace),
          notify: yield* notifyOf(reach, input.notify),
        },
        {
          raiseAccess: false,
          // Its message is this run's now: so is the most it may do, where that is less.
          ceiling: found.madeBy === undefined ? reach.own : reach.granted,
          notifyCeiling: reach.own,
          check: checkAgentSchedule(rt, reach),
        },
      );
    }),
});

const pauseSchedule = Toolkit.builtin({
  name: "pause_schedule",
  description:
    "Stops a schedule until it is resumed; a run of it under way goes on. Answers with the schedule.",
  input: Schema.Struct(ScheduleId),
  output: Store.Schedule,
  audience: "both",
  effect: "write",
  run: ({ schedule }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      return yield* Schedules.pause(rt, schedule, liveOnly(rt, call));
    }),
});

const resumeSchedule = Toolkit.builtin({
  name: "resume_schedule",
  description:
    "Starts a schedule that stopped again: paused, suspended after failures, or ended. Answers with the schedule.",
  input: Schema.Struct(ScheduleId),
  output: Store.Schedule,
  audience: "both",
  effect: "write",
  run: ({ schedule }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      return yield* Schedules.resume(
        rt,
        schedule,
        call.scope.kind === "agent"
          ? { check: checkAgentSchedule(rt, yield* reachOf(rt, call)) }
          : {},
      );
    }),
});

const triggerSchedule = Toolkit.builtin({
  name: "trigger_schedule",
  description:
    "Runs a schedule once now, beside its own times, whether it is paused or not. Answers with the execution; see how it went with schedule_history.",
  input: Schema.Struct(ScheduleId),
  output: Store.ScheduleExecution,
  audience: "both",
  effect: "write",
  run: ({ schedule }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      if (call.scope.kind === "client") {
        return yield* Schedules.trigger(rt, schedule, { actor: call.scope.actor });
      }
      const reach = yield* reachOf(rt, call);
      const check: Schedules.Guard<unknown> = (tx, found) =>
        Effect.gen(function* () {
          yield* checkLive(rt, tx, reach.scope.run);
          yield* checkManaged(reach, found);
          yield* checkHeld(found);
          const since = tx.now - reach.floor * 1000;
          const recent = (yield* tx.schedules.executions({
            schedule,
            order: "desc",
            limit: 100,
          })).some(({ trigger, scheduledFor }) => trigger === "manual" && scheduledFor > since);
          if (recent) {
            return yield* Effect.fail(
              `Refused: schedule ${schedule} was triggered less than ${reach.floor} seconds ago.`,
            );
          }
        });
      return yield* Schedules.trigger(rt, schedule, { actor: reach.scope.actor, check });
    }),
});

const scheduleHistory = Toolkit.builtin({
  name: "schedule_history",
  description:
    "Lists a schedule's executions, the latest first: when each was due, how it ended, and its runs.",
  input: Schema.Struct({
    ...ScheduleId,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ executions: Schema.Array(Store.ScheduleExecution) }),
  audience: "both",
  effect: "read",
  run: ({ schedule, limit }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* reachSchedule(rt, call, schedule);
      return { executions: yield* Schedules.history(rt, schedule, { limit: limit ?? 20 }) };
    }),
});

/** The schedules toolkit. */
export const schedules: Toolkit.Kit<Rt> = {
  name: Delegation.SCHEDULES,
  instructions: (_scope, options) => {
    const agents = [...Delegation.scheduledAgentsOf(options)];
    return [
      "You can schedule a message to your own thread, or to a thread you started, with schedule_run: once at a time, every so long, or by a cron expression. Each fires as a new run.",
      ...(agents.length === 0
        ? []
        : [
            `You can also schedule these agents on threads of their own, in schedules that go on after your run: ${agents.join(", ")}.`,
          ]),
    ].join(" ");
  },
  check: Delegation.checkSchedules,
  release: () => Effect.void,
  tools: [
    scheduleRunClient,
    scheduleRunAgent,
    listSchedules,
    cancelSchedule,
    updateScheduleClient,
    updateScheduleAgent,
    pauseSchedule,
    resumeSchedule,
    triggerSchedule,
    scheduleHistory,
  ],
};

/** The built-in toolkits, by name. */
export const builtins: ReadonlyArray<Toolkit.Kit<Rt>> = [orchestration, schedules];

/** What a client outside any run is served: every toolkit's client tools. */
export const forClient = (
  rt: Rt,
  scope: Toolkit.ClientCaller,
  kits: ReadonlyArray<Toolkit.Kit<Rt>> = [...rt.toolkits.values()],
): Harness.ToolSet =>
  Toolkit.serve({
    mounted: kits.map((kit) => ({ kit, options: undefined })),
    scope,
    live: Effect.succeed(scope),
    rt,
  });
