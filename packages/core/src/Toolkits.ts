// The built-in toolkits: `delegation` (the threads and runs) and `schedules`. An agent inside a run
// hands tasks to threads of its own, and reaches only what its thread started, by the rules in
// `Delegation`; a client outside any run (an MCP client) has tools of its own, which reach
// everything, as Nest's API does.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as Access from "./Access.ts";
import * as Presets from "./Presets.ts";
import * as Catalog from "./Catalog.ts";
import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { definedOf } from "./definedOf.ts";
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

export const PresetInfo = Schema.Struct({
  name: Schema.String,
  /** Whether it is a job: code of the host's, which runs no model. */
  job: Schema.Boolean,
  description: Schema.NullOr(Schema.String),
  /** The JSON Schema of its typed result; `null` when its result is its last message. */
  result: Schema.NullOr(JsonObject),
  /** The JSON Schema of the creation data a new thread takes. */
  data: Schema.NullOr(JsonObject),
  /** Where its runs work: `current`, `path`, `worktree`, or `by data`. */
  workspace: Schema.String,
});

/** A model an agent may choose, as `target` takes it, with the settings it has. */
const ModelInfo = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  label: Schema.String,
  /** Each setting by the id `options` takes, with its values and its default. */
  options: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        values: Schema.optional(Schema.Array(Schema.String)),
        default: Schema.optional(Models.OptionValue),
      }),
    ),
  ),
});

/** A machine an agent may start children on. */
const MachineInfo = Schema.Struct({
  /** What `machine` takes. */
  machine: Schema.String,
  models: Schema.optional(Schema.Array(ModelInfo)),
  /** Why it cannot be reached now. */
  problem: Schema.optional(Schema.String),
});

export const RunStatus = Schema.Struct({
  run: Schema.String,
  /** What it was dispatched with, where it was a preset or a job. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  project: Schema.String,
  thread: Schema.String,
  /** What it was given: its message, or why it runs. */
  input: Events.TurnInput,
  state: Events.RunState,
  /** Whether it has ended, one way or another. */
  done: Schema.Boolean,
  /** The run that started it, for a child. */
  parentRun: Schema.optional(Schema.String),
  model: Schema.optional(Models.ModelSelection),
  /** The typed result as JSON, for a run that owes one. */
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
  thread: Schema.String,
  project: Schema.String,
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  state: Events.RunState,
});

const Transcript = Schema.Array(
  Schema.Struct({
    run: Schema.String,
    message: Schema.String,
    state: Events.RunState,
    text: Schema.optional(Schema.String),
    output: Schema.optional(Schema.Unknown),
    model: Schema.optional(Models.ModelSelection),
    at: Schema.String,
  }),
);

const ThreadRead = Schema.Struct({
  thread: Store.Thread,
  runs: Schema.Array(RunStatus),
  transcript: Transcript,
});

const NonEmpty = Schema.String.check(Schema.isMinLength(1));
const Attachments = Schema.Array(Harness.Attachment);

const MAX_WAIT_SECONDS = 600;

const labelsOf = ({ preset, job }: Store.Run) => definedOf({ preset, job });

const statusOf = (
  info: Store.Run,
  events?: ReadonlyArray<Events.Stored>,
  pending: ReadonlyArray<Store.Request> = [],
): RunStatus => ({
  run: info.id,
  ...labelsOf(info),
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
  thread: run.thread,
  project: run.project,
  ...labelsOf(run),
  state: run.state,
});

// --- helpers -------------------------------------------------------------------------------------

type Rt = Runtime;

const MAY_NOT_RAISE =
  "This client may lower a preset's access, not raise it (the server's raiseAccess).";

/** Refuses a client that may not raise access a steer of a run that has more than its preset. */
const checkSteer = (rt: Rt, scope: Toolkit.CallerScope, run: Store.Run) => {
  const raised = mayRaise(scope) ? undefined : Presets.goesOnRaised(Presets.baseOf(rt, run), run);
  return raised === undefined ? Effect.void : Effect.fail(`Refused: ${raised} ${MAY_NOT_RAISE}`);
};

/** Whether a caller may have a run do more than its preset: every client not told it may not. */
const mayRaise = (scope: Toolkit.CallerScope) =>
  scope.kind === "client" && scope.raiseAccess !== false;

const agentOf = (call: Toolkit.Call): Toolkit.AgentCaller | undefined =>
  call.scope.kind === "agent" ? call.scope : undefined;

/** The agent whose run makes this call. */
const callerIn = (call: Toolkit.Call): Effect.Effect<Toolkit.AgentCaller, string> => {
  const scope = agentOf(call);
  return scope === undefined
    ? Effect.fail("Only an agent inside a run may do this.")
    : Effect.succeed(scope);
};

/** The project a caller may reach: its own, when it has one. */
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

const workspaceOf = ({ workspace }: { readonly workspace: unknown }): string => {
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

// --- delegation ----------------------------------------------------------------------------------

const instructionsFor = (scope: Toolkit.AgentCaller, given: unknown) => {
  const options = Delegation.delegationOf(given);
  const reads =
    options.reach === "project"
      ? " thread_read and thread_send reach every thread of your project, whoever started it."
      : "";
  if (scope.depth >= scope.limits.maxDepth) {
    return `This run is as deep as its tree of runs goes, so you cannot delegate further.${reads}`;
  }
  return [
    "You can hand work to other agents: `delegate` starts a task on a thread of its own and returns at once.",
    'You are not kept waiting: with mode "async" (the default where your answer is a message), end your turn or go on with something else, and a new turn of yours starts when what you started ends or asks something. With mode "wait", end your turn: your next one starts with the outcomes of all you wait for. Never poll or sleep.',
    "`thread_send` gives a thread its next message, or steers the turn it is in; `thread_read` shows what it did; `pending_request` answers what it asks; `thread_cancel` stops it.",
    ...(Delegation.choosesModels(options)
      ? [
          "It runs on your own model unless you give a `target`: `capabilities` lists the models there are, with their settings.",
        ]
      : []),
    ...(options.worktrees
      ? [
          'Where several edit files at once, give each isolation "worktree": a git worktree of its own at the commit you are at, without your uncommitted changes. Tell it to commit its work: its outcome names its branch and commits, for you to merge.',
        ]
      : []),
    ...(Delegation.reachesMachines(options)
      ? [
          "With `machine` it works on another machine, on that machine's files: `capabilities` lists them.",
        ]
      : []),
    `Give a task everything it needs: the other agent sees none of this conversation. At most ${options.maxChildren} children for a run, ${scope.limits.maxRuns} runs in the whole tree, ${scope.limits.maxDepth} levels deep.${reads}`,
  ].join(" ");
};

/** The models of the catalog that can run now, with their settings. */
const modelsFrom = (
  entries: ReadonlyArray<Catalog.Entry>,
  options: Delegation.Delegation,
  search: string | undefined,
): ReadonlyArray<typeof ModelInfo.Type> => {
  const wanted = (search ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  return entries
    .filter(({ available }) => available)
    .flatMap((entry) =>
      // A provider that lists none runs on its own default.
      entry.models.length === 0
        ? [{ provider: entry.name, model: Models.DEFAULT, label: entry.label }]
        : entry.models
            .filter(({ hidden }) => hidden !== true)
            .map((info) => ({
              provider: entry.name,
              model: info.id,
              label: `${info.label} (${entry.label})`,
              ...(info.options.length === 0
                ? {}
                : {
                    options: Object.fromEntries(
                      info.options.map((setting) => [
                        setting.id,
                        {
                          ...(setting.kind === "boolean"
                            ? {}
                            : { values: setting.values.map(({ id }) => id) }),
                          ...(setting.default === undefined ? {} : { default: setting.default }),
                        },
                      ]),
                    ),
                  }),
            })),
    )
    .filter(
      (model) =>
        Delegation.mayChoose(options, model) &&
        wanted.every((word) =>
          `${model.provider} ${model.model} ${model.label}`.toLowerCase().includes(word),
        ),
    );
};

/** The machines an agent may start children on, each with what they may run on there. */
const machinesFor = (rt: Rt, options: Delegation.Delegation, search: string | undefined) =>
  Effect.flatMap(
    Elsewhere.reachAll(rt, (machine) => Delegation.mayReach(options, machine)),
    (found) =>
      Effect.forEach(
        found,
        ({ machine, there, problem }) =>
          there === undefined
            ? Effect.succeed({ machine, ...(problem === undefined ? {} : { problem }) })
            : Effect.map(Effect.option(there.catalog()), (entries) => ({
                machine,
                models: modelsFrom(
                  Option.getOrElse(entries, () => []),
                  options,
                  search,
                ),
              })),
        { concurrency: "unbounded" },
      ),
  );

const capabilities = Toolkit.builtin({
  name: "capabilities",
  description:
    "What you may delegate with: the model you run on; the models `delegate` takes as `target`, each with its settings, their values and defaults (only those whose provider is installed and signed in); your access, which nothing you start exceeds; whether a child may have a worktree; the machines you reach; and how many more children you may start. `search` narrows the models by words of their provider or name.",
  input: Schema.Struct({ search: Schema.optional(Schema.String) }),
  output: Schema.Struct({
    own: Schema.optional(Models.ModelSelection),
    models: Schema.Array(ModelInfo),
    access: Access.Settings,
    isolation: Schema.Array(Schema.Literals(["shared", "worktree"])),
    machines: Schema.optional(Schema.Array(MachineInfo)),
    childrenLeft: Schema.Int,
    levelsLeft: Schema.Int,
  }),
  audience: "agent",
  effect: "read",
  run: ({ search }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      const options = Delegation.delegationOf(call.options);
      const run = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
      const [models, machines] = yield* Effect.all(
        [
          Delegation.choosesModels(options)
            ? Effect.map(rt.catalog.list(), (entries) => modelsFrom(entries, options, search))
            : Effect.succeed([]),
          Delegation.reachesMachines(options)
            ? machinesFor(rt, options, search)
            : Effect.succeed(undefined),
        ],
        { concurrency: 2 },
      );
      const children = yield* rt.store.runs.count({ parentRun: scope.run });
      return {
        ...(run?.model === undefined ? {} : { own: run.model }),
        models,
        access: scope.access,
        isolation: options.worktrees ? (["shared", "worktree"] as const) : (["shared"] as const),
        ...(machines === undefined ? {} : { machines }),
        childrenLeft: Math.max(0, options.maxChildren - children),
        levelsLeft: Math.max(0, scope.limits.maxDepth - scope.depth),
      };
    }),
});

const Mode = Schema.Literals(["async", "wait"]);

/** What an agent is told of a child that began: how it hears of it. */
const Delegated = Schema.Struct({
  thread: Schema.String,
  run: Schema.String,
  mode: Mode,
  next: Schema.String,
});

const ASYNC_NEXT =
  "It works on its own. Go on, or end your turn: a new turn of yours starts when it ends or asks something. Do not poll it.";
const WAIT_NEXT =
  "End your turn now, once you have started all you wait for: your next turn starts with what came of it.";

const delegatedOf = ({ run, mode }: Delegation.Began) => ({
  thread: run.thread,
  run: run.id,
  mode,
  next: mode === "async" ? ASYNC_NEXT : WAIT_NEXT,
});

const delegate = Toolkit.builtin({
  name: "delegate",
  description:
    "Hands a task to another agent on a thread of its own, and returns at once with the thread. It sees `task` and nothing of your conversation, and never has more access than you.",
  input: Schema.Struct({
    task: NonEmpty.annotate({ description: "All it needs to know, and what to answer with." }),
    title: Schema.optional(NonEmpty.annotate({ description: "A few words that name the task." })),
    target: Schema.optional(
      Models.ModelSelection.annotate({
        description:
          'The model it runs on, from capabilities: { provider, model, options? }, such as { "provider": "codex", "model": "default" }. Settings left out are the model\'s defaults. Default: your own model.',
      }),
    ),
    isolation: Schema.optional(
      Schema.Literals(["shared", "worktree"]).annotate({
        description:
          "Where it works: `shared` (the default), in your own directory; `worktree`, in a git worktree of its own.",
      }),
    ),
    base: Schema.optional(
      NonEmpty.annotate({
        description: "The commit, branch or tag its worktree starts from. Default: your commit.",
      }),
    ),
    mode: Schema.optional(
      Mode.annotate({
        description:
          "`async`: a new turn of yours starts when it ends or asks something. `wait`: you end your turn, and your next one starts with the outcomes of all you wait for; the only mode where you answer with a result.",
      }),
    ),
    access: Schema.optional(
      Access.Level.annotate({
        description: "Less access than yours: `none`, `read`, `workspace` or `full`.",
      }),
    ),
    role: Schema.optional(
      NonEmpty.annotate({ description: "What it does the task as, such as `reviewer`." }),
    ),
    machine: Schema.optional(
      NonEmpty.annotate({ description: "The machine it works on, from capabilities." }),
    ),
  }),
  output: Delegated,
  audience: "agent",
  effect: "write",
  enabled: isDepthLeft,
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      const options = Delegation.delegationOf(call.options);
      return delegatedOf(yield* Delegation.startChild(rt, scope, options, input));
    }),
});

const moveToWorktree = Toolkit.builtin({
  name: "move_to_worktree",
  description:
    "Moves your own thread to a git worktree of its own, for work that should not touch the checkout you are in. Call it last in your turn: your next turn starts there, with `message`, and every later one is there too. It is at the commit you are at, without your uncommitted changes.",
  input: Schema.Struct({
    message: NonEmpty.annotate({ description: "What to go on with there, for yourself to read." }),
    base: Schema.optional(
      NonEmpty.annotate({
        description: "The commit, branch or tag it starts from. Default: your commit.",
      }),
    ),
  }),
  output: Schema.Struct({ run: Schema.String, next: Schema.String }),
  audience: "agent",
  effect: "write",
  // A child's outcome is the end of its run, and it was sent where it is.
  enabled: (scope, options) =>
    scope.kind === "agent" &&
    scope.depth === 0 &&
    scope.workspace.kind !== "worktree" &&
    Delegation.delegationOf(options).worktrees,
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      const options = Delegation.delegationOf(call.options);
      const run = yield* Delegation.moveToWorktree(rt, scope, options, input);
      return { run: run.id, next: "End your turn now: your next one starts in the worktree." };
    }),
});

const threadSend = Toolkit.builtin({
  name: "thread_send",
  description:
    'Sends a message to a thread you started. mode "queue" (the default): its next message, once what it does now is done, in the same conversation; you hear of its end as with delegate (`reply`). mode "steer": a message for the turn it is in now, to correct or redirect it; "not_taken" where no turn took it, and then nothing is sent.',
  input: Schema.Struct({
    thread: NonEmpty,
    message: NonEmpty,
    mode: Schema.optional(Schema.Literals(["queue", "steer"])),
    reply: Schema.optional(
      Mode.annotate({ description: "How you hear of a queued message's end: as delegate's mode." }),
    ),
  }),
  output: Schema.Struct({
    outcome: Schema.Literals(["queued", "accepted", "not_taken", "uncertain", "cancelled"]),
    thread: Schema.String,
    run: Schema.String,
    reason: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  audience: "agent",
  effect: "write",
  run: ({ thread, message, mode, reply }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      const options = Delegation.delegationOf(call.options);
      if (mode !== "steer") {
        const began = yield* Delegation.sendTo(rt, scope, options, {
          thread,
          message,
          mode: reply,
        });
        const { run, next } = delegatedOf(began);
        return { outcome: "queued" as const, thread, run, next };
      }
      const { run, status, reason } = yield* Delegation.steer(rt, scope, options, {
        thread,
        message,
      });
      const outcome =
        status === "accepted" || status === "not_taken" || status === "cancelled"
          ? status
          : ("uncertain" as const);
      return {
        outcome,
        thread,
        run: run.id,
        ...(status !== "not_taken" || reason === undefined ? {} : { reason }),
      };
    }),
});

/** A thread as an agent sees it in a list. */
const ThreadLine = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  status: Schema.String,
  updatedAt: Schema.String,
});

/** The most threads `thread_read` lists, and the most messages of one it gives. */
const MAX_READ = 50;

const threadRead = Toolkit.builtin({
  name: "thread_read",
  description:
    "Reads a thread you started: its state, and each message with what answered it, the last ones last. Without `thread`, lists the threads you started and theirs, the last changed first. It is for looking back: you are told when what you started ends.",
  input: Schema.Struct({
    thread: Schema.optional(NonEmpty),
    messages: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_READ })).annotate({
        description: "How many of its last messages: 10 by default.",
      }),
    ),
  }),
  output: Schema.Struct({
    threads: Schema.optional(Schema.Array(ThreadLine)),
    thread: Schema.optional(ThreadLine),
    transcript: Schema.optional(Transcript),
    questions: Schema.optional(Schema.Array(Events.ChildQuestion)),
  }),
  audience: "agent",
  effect: "read",
  run: ({ thread: id, messages }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      const options = Delegation.delegationOf(call.options);
      if (id === undefined) {
        const threads =
          options.reach === "project"
            ? yield* Queries.listThreads(rt, { project: scope.project })
            : yield* Delegation.reachableThreads(rt, scope);
        return {
          threads: threads
            .filter((each) => !each.archived && each.id !== scope.thread)
            .slice(0, MAX_READ)
            .map(lineOf),
        };
      }
      yield* Delegation.readableThread(rt, scope, options, id);
      const found = yield* Queries.readThread(rt, id);
      if (Option.isNone(found)) {
        return yield* Effect.fail(`There is no thread ${id}.`);
      }
      const { thread, transcript } = found.value;
      const questions = (yield* Delegation.questionsFor(rt, scope)).filter(
        (request) => request.thread === id,
      );
      return {
        thread: lineOf(thread),
        transcript: transcript.slice(-(messages ?? 10)),
        ...(questions.length === 0 ? {} : { questions: questions.map(asQuestion) }),
      };
    }),
});

const lineOf = ({ id, title, status, updatedAt }: Store.Thread) => ({
  thread: id,
  title,
  status,
  updatedAt,
});

const asQuestion = ({ id, run, thread, payload }: Store.Request): Events.ChildQuestion => ({
  run,
  thread,
  request: id,
  asked: payload,
});

const threadCancel = Toolkit.builtin({
  name: "thread_cancel",
  description:
    "Stops what a thread you started is doing, and what waits on it, with all that started from it. Its files stay as they are, and you may send it another message.",
  input: Schema.Struct({ thread: NonEmpty, reason: Schema.optional(NonEmpty) }),
  output: Schema.Struct({ thread: Schema.String, cancelled: Schema.Array(Schema.String) }),
  audience: "agent",
  effect: "write",
  annotations: { destructiveHint: true },
  run: ({ thread, reason }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      yield* Delegation.reachThread(rt, scope, thread);
      // The last first: one that waits does not begin as the one before it ends.
      const open = yield* rt.store.runs.list({
        thread,
        states: Commands.OPEN_STATES,
        order: "desc",
      });
      for (const { id } of open) {
        yield* Commands.cancel(rt, id, {
          actor: scope.actor,
          ...(reason === undefined ? {} : { reason }),
        });
      }
      return { thread, cancelled: open.map(({ id }) => id) };
    }),
});

const pendingRequest = Toolkit.builtin({
  name: "pending_request",
  description:
    "The questions that what you started waits on. Without `request`, lists them. With `request` and `answers` (by each question's id: an option's id, your own words where it takes them, or a list where several may be chosen), answers one; with `decline: true`, says that you will not. What is asked leave for is not here: a person decides that.",
  input: Schema.Struct({
    request: Schema.optional(NonEmpty),
    answers: Schema.optional(Harness.QuestionAnswer.fields.answers),
    decline: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    questions: Schema.optional(Schema.Array(Events.ChildQuestion)),
    answered: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
  }),
  audience: "agent",
  effect: "write",
  run: ({ request, answers, decline }, call, rt: Rt) =>
    Effect.gen(function* () {
      const scope = yield* callerIn(call);
      if (request === undefined) {
        return { questions: (yield* Delegation.questionsFor(rt, scope)).map(asQuestion) };
      }
      if ((answers === undefined) === (decline !== true)) {
        return yield* Effect.fail("Give `answers`, or `decline: true`: one of them.");
      }
      const { waits } = yield* Delegation.answerFor(rt, scope, request, answers);
      return { answered: request, next: waits ? WAIT_NEXT : ASYNC_NEXT };
    }),
});

const listPresets = Toolkit.builtin({
  name: "list_presets",
  description:
    "Lists the presets and jobs start_thread takes, each with its description, the JSON Schemas of its typed result and of the data a new thread of it takes, and where it works. A preset is a set of run options with a name; a thread needs none.",
  input: Schema.Struct({}),
  output: Schema.Struct({ presets: Schema.Array(PresetInfo) }),
  audience: "client",
  effect: "read",
  run: (_input, _call, rt: Rt) =>
    Effect.succeed({
      presets: [...rt.presets].map(([name, spec]) => ({
        name,
        job: spec.job !== undefined,
        description: spec.description ?? null,
        result: spec.result === undefined ? null : spec.result.jsonSchema,
        data: spec.data === undefined ? null : spec.data.jsonSchema,
        workspace: workspaceOf(spec),
      })),
    }),
});

const listProviders = Toolkit.builtin({
  name: "list_providers",
  description:
    "Lists the providers Nest runs models on (Claude Code, Codex, Antigravity, Pi, ...): whether each is installed and signed in, and why not; its version; its models, each with its settings (effort) and their allowed values and defaults; its default model; and every access with whether it holds it. start_thread takes a model as { provider, model, options? }. With refresh, each provider is asked again.",
  input: Schema.Struct({ refresh: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({ providers: Schema.Array(Catalog.Entry) }),
  audience: "client",
  effect: "read",
  run: ({ refresh }, _call, rt: Rt) =>
    Effect.map(rt.catalog.list({ refresh: refresh === true }), (entries) => ({
      providers: entries.map(Catalog.withoutAccount),
    })),
});

const startThread = Toolkit.builtin({
  name: "start_thread",
  description:
    "Starts a thread with `message`, and returns at once with the run's and the thread's ids. `model` ({ provider, model, options? }, from list_providers; or a list of them, tried in order) chooses what it runs on; by default the preset's, else Nest's, else the first available provider's own. `preset` (from list_presets) runs it with options that have a name. With `key` (yours, unique in a project), the thread that has the key gets the message instead, and a new thread takes it. Follow the run with wait_run or read_run, and go on with send_message. A second start with the same idempotencyKey is the same run. With permissions: \"ask\", what the agent asks leave to do waits for answer_request instead of following its access.",
  input: Schema.Struct({
    message: NonEmpty,
    preset: Schema.optional(Schema.String),
    model: Schema.optional(Models.Choice),
    key: Schema.optional(Schema.String),
    project: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    data: Schema.optional(Schema.Unknown),
    attachments: Schema.optional(Attachments),
    idempotencyKey: Schema.optional(Schema.String),
    supersede: Schema.optional(Schema.String),
    instructions: Schema.optional(Schema.String),
    access: Schema.optional(Events.AccessChoice),
    permissions: Schema.optional(Access.Permissions),
  }),
  output: Started,
  audience: "client",
  effect: "write",
  run: ({ preset, project: asked, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      const project = yield* projectFor(call.scope, asked);
      const dispatched = yield* Commands.dispatch(rt, preset, {
        ...definedOf({ ...input, project }),
        message: input.message,
        raiseAccess: mayRaise(call.scope),
        actor: call.scope.actor,
      });
      return startedOf(dispatched.run);
    }),
});

const sendMessage = Toolkit.builtin({
  name: "send_message",
  description:
    "Sends a message to an existing thread, by its id, and returns at once with the run's id. It goes on as the thread's last run did, on its model or on the one given. With `supersede`, the thread's unfinished runs sent with the same key are cancelled first. Fails when there is no such thread; start one with start_thread.",
  input: Schema.Struct({
    thread: NonEmpty,
    message: NonEmpty,
    model: Schema.optional(Models.Choice),
    attachments: Schema.optional(Attachments),
    idempotencyKey: Schema.optional(Schema.String),
    supersede: Schema.optional(Schema.String),
  }),
  output: Started,
  audience: "client",
  effect: "write",
  run: (input, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* threadOf(rt, call, input.thread, " Start one with start_thread.");
      const dispatched = yield* Commands.dispatch(rt, undefined, {
        ...definedOf(input),
        thread: input.thread,
        message: input.message,
        raiseAccess: mayRaise(call.scope),
        actor: call.scope.actor,
      });
      return startedOf(dispatched.run);
    }),
});

const steerRun = Toolkit.builtin({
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
      yield* checkSteer(rt, call.scope, run);
      const steered = yield* Commands.steer(rt, run, input.message, {
        actor: call.scope.actor,
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.queue === undefined ? {} : { queue: input.queue }),
      });
      return steered.outcome === "queued" ? { ...steered, run: steered.run.id } : steered;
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

const readRun = Toolkit.builtin({
  name: "read_run",
  description:
    "Reads a run's state, its result or error once it has one, its last stored events (the agent's messages, tool calls, requests, usage, attempts and failures), and the requests it waits on (pending).",
  input: Schema.Struct({
    run: NonEmpty,
    events: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))),
  }),
  output: RunStatus,
  audience: "client",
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
      yield* Commands.answer(rt, request, response, { actor: call.scope.actor });
      return { request, outcome: outcome ?? "answered" };
    }),
});

const cancelRun = Toolkit.builtin({
  name: "cancel_run",
  description:
    "Cancels a run, whichever process runs it: the agent's turn is stopped, and the run ends cancelled, with the runs it started.",
  input: Schema.Struct({ run: NonEmpty, reason: Schema.optional(Schema.String) }),
  output: RunStatus,
  audience: "client",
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
    "Lists threads, most recently changed first: each one's id, project, key, title, status (idle, queued, running, waiting for an answer, paused, failed, interrupted), and how many runs it has had. Those an agent started for a task of its own only with children: true, and archived ones only with archived: true.",
  input: Schema.Struct({
    project: Schema.optional(Schema.String),
    archived: Schema.optional(Schema.Boolean),
    children: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ threads: Schema.Array(Store.Thread) }),
  audience: "client",
  effect: "read",
  run: ({ children, archived, ...input }, call, rt: Rt) =>
    Effect.gen(function* () {
      const project = yield* projectFor(call.scope, input.project);
      const threads = yield* Queries.listThreads(rt, definedOf({ project, archived }));
      return {
        threads:
          children === true ? threads : threads.filter(({ origin }) => origin.kind !== "agent"),
      };
    }),
});

const readThread = Toolkit.builtin({
  name: "read_thread",
  description:
    "Reads a thread by its id: what the store has of it, every run with its state and result, and its transcript (each message and what answered it).",
  input: Schema.Struct({ thread: NonEmpty }),
  output: ThreadRead,
  audience: "client",
  effect: "read",
  run: ({ thread }, call, rt: Rt) =>
    Effect.gen(function* () {
      yield* threadOf(rt, call, thread);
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
        limit: input.limit ?? 100,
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
        actor: call.scope.actor,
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
      const scope = yield* callerIn(call);
      const run = Option.getOrUndefined(yield* rt.store.runs.get(scope.run));
      const cause = run === undefined ? undefined : Delegation.causeOf(rt, run);
      if (run === undefined || cause === undefined) {
        return yield* Effect.fail(`Run ${scope.run} is not running.`);
      }
      if (Presets.of(rt, run)?.result !== undefined) {
        return yield* Effect.fail(
          'Refused: notify_when is for an agent whose answer is its last message, and you answer with a result: use delegate with mode "wait".',
        );
      }
      const options = Delegation.delegationOf(call.options);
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
          yield* Delegation.checkLive(tx, rt, scope.run);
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

/** The delegation toolkit: its agent's tools, and the client's, which `nest/mcp` serves. */
const delegation: Toolkit.Kit<Rt> = {
  name: Delegation.DELEGATION,
  instructions: instructionsFor,
  check: Delegation.checkDelegation,
  release: () => Effect.void,
  tools: [
    capabilities,
    delegate,
    moveToWorktree,
    threadRead,
    threadSend,
    threadCancel,
    pendingRequest,
    notifyWhenAgent,
    listPresets,
    listProviders,
    startThread,
    sendMessage,
    steerRun,
    waitRun,
    readRun,
    answerRequest,
    cancelRun,
    listThreads,
    readThread,
    listEvents,
    notifyWhenClient,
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
  model: Models.Choice.annotate({
    description: "{ provider, model, options? }, a list of them, or a saved list ({ list }).",
  }),
  instructions: Schema.String,
  ref: Schema.String,
  access: Events.AccessChoice,
  permissions: Access.Permissions,
};

const clientFields = {
  ...timingFields,
  ...runFields,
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
 * What an agent's toolkit lets it do with schedules: the threads it reaches, the presets it may
 * make schedules for that stand on their own, and how many, how often.
 */
interface Reach {
  readonly scope: Toolkit.AgentCaller;
  readonly run: Store.Run;
  readonly threads: ReadonlySet<string>;
  readonly presets: ReadonlySet<string>;
  readonly max: number;
  readonly floor: number;
  /** The most the runs of one that stands on its own may do; and of one that belongs to its run. */
  readonly granted: Events.Ceiling;
  readonly own: Events.Ceiling;
  readonly limits: Events.TreeLimits;
}

const reachOf = (rt: Rt, call: Toolkit.Call): Effect.Effect<Reach, unknown> =>
  Effect.gen(function* () {
    const scope = yield* callerIn(call);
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
      presets: Delegation.scheduledPresetsOf(call.options),
      max: Delegation.maxSchedulesOf(call.options),
      floor: Delegation.minEveryOf(call.options),
      granted,
      own: cause.ceiling,
      limits: cause.limits,
    };
  });

/** Whether an agent made it to stand on its own, of a preset this one may schedule so too. */
const isOwn = (reach: Reach, schedule: Store.Schedule) =>
  schedule.madeBy !== undefined && reach.presets.has(Presets.labelOf(schedule));

/**
 * Whether an agent reaches a schedule: one on its own thread or a thread it started, or, where
 * it may make schedules that stand on their own, one an agent made so of the same presets.
 */
const reaches = (reach: Reach, schedule: Store.Schedule) =>
  schedule.project === reach.scope.project &&
  ((schedule.thread !== undefined && reach.threads.has(schedule.thread)) || isOwn(reach, schedule));

/**
 * What an agent's schedule is held to, in the transaction that writes it, so that two calls at
 * once cannot both pass: how often it fires, how many are enabled, and what it may still change.
 */
const checkAgentSchedule =
  (rt: Rt, reach: Reach): Schedules.Guard<string> =>
  (tx, schedule, before) =>
    Effect.gen(function* () {
      yield* Delegation.checkLive(tx, rt, reach.scope.run);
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
            (each.thread !== undefined && reach.threads.has(each.thread)) || isOwn(reach, each),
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
      : schedule.madeBy !== undefined && !isOwn(reach, schedule)
        ? Effect.fail(notScheduled(reach, Presets.labelOf(schedule)))
        : Effect.void;

const notScheduled = ({ presets }: Reach, name: string) =>
  `Refused: you may not schedule ${name}. You may schedule: ${[...presets].join(", ") || "none"}.`;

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

const RUN_FIELDS = [...Struct.keys(runFields), "workspace"] as const;

/** A setting only a schedule that stands on its own may give, among those given. */
const runFieldOf = (input: Pick<Schedules.Changes, (typeof RUN_FIELDS)[number]>) =>
  RUN_FIELDS.find((name) => isGiven(input[name]));

const isGiven = (value: unknown) => value !== undefined && value !== null;

/** The worktree an agent asks for: the target's own, where it has one with options. */
const worktreeFor = (rt: Rt, preset: string | undefined, asked: "worktree" | null | undefined) => {
  const own = preset === undefined ? undefined : rt.presets.get(preset)?.workspace;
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
    "Schedules a message: once at `at` (an ISO time), every `everySeconds`, or by `cron`. On a thread by id (`thread`) or key (`key`), one of its own (`context`), or a new thread each time; with a `preset`, or as the thread goes on. Answers with the schedule.",
  input: Schema.Struct({
    ...ClientSettings,
    preset: Schema.optional(Schema.String),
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
    "Schedules a message: once at `at` (an ISO time), every `everySeconds`, or by `cron`. To your own thread, or to a thread you started (`thread`); such a schedule ends when your run is cancelled. Where your instructions name presets you may schedule, also with one of them (`preset`) on a new thread each time (`context: fresh`) or on one of the schedule's own (`persistent`); that one stands on its own. Answers with the schedule; manage it with update_schedule, pause_schedule, resume_schedule and cancel_schedule.",
  input: Schema.Struct({
    ...AgentSettings,
    message: NonEmpty,
    preset: Schema.optional(Schema.String),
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
      const { preset, context: askedContext, thread: askedThread, ...rest } = input;
      const context = askedContext ?? (preset === undefined ? "current" : "fresh");
      // One of a preset the host named stands on its own; any other belongs to this run, and goes on
      // with a thread it reaches.
      if (preset === undefined ? context !== "current" : context === "current") {
        return yield* Effect.fail(
          preset === undefined
            ? `Refused: a schedule on threads of its own (context ${context}) needs a \`preset\` you may schedule: ${[...reach.presets].join(", ") || "none"}.`
            : "Refused: a schedule on a thread that is there goes on as that thread does: leave out `preset`.",
        );
      }
      if (preset !== undefined && !reach.presets.has(preset)) {
        return yield* Effect.fail(notScheduled(reach, preset));
      }
      if (preset !== undefined && askedThread !== undefined) {
        return yield* Effect.fail(`Refused: \`thread\` is for context current, not ${context}.`);
      }
      const field = preset === undefined ? runFieldOf(input) : undefined;
      if (field !== undefined) {
        return yield* Effect.fail(
          `Refused: ${field} is for a schedule of a preset you may schedule on its own. This one runs as its thread does.`,
        );
      }
      const thread =
        preset !== undefined
          ? undefined
          : askedThread === undefined || askedThread === scope.thread
            ? Option.getOrUndefined(yield* rt.store.threads.get(scope.thread))
            : yield* Delegation.reachThread(rt, scope, askedThread);
      if (preset === undefined && thread === undefined) {
        return yield* Effect.fail(`There is no thread ${scope.thread}.`);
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
          workspace: worktreeFor(rt, preset, input.workspace) ?? undefined,
          notify: (yield* notifyOf(reach, input.notify)) ?? undefined,
          preset,
          context,
          thread: thread?.id,
          project: scope.project,
          // What the agent asks for may lower its preset's access, never raise it.
          raiseAccess: false,
          actor: scope.actor,
        },
        {
          // Its runs, and the run that tells how they went, may do no more than this one could,
          // or than the host granted.
          ceiling: preset === undefined ? reach.own : reach.granted,
          notifyCeiling: reach.own,
          ...(preset === undefined
            ? {
                owner: {
                  run: scope.run,
                  tree: { rootRun: run.rootRun, depth, limits: reach.limits },
                },
              }
            : { madeBy: { thread: scope.thread, run: scope.run } }),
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
      const found = yield* Schedules.list(rt, {
        project: yield* projectFor(scope, input.project),
        thread: input.thread,
        name: input.name,
      });
      if (scope.kind === "client") {
        return { schedules: found };
      }
      const reach = yield* reachOf(rt, call);
      return { schedules: found.filter((each) => reaches(reach, each)) };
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
    ...(scope === undefined ? {} : { check: (tx) => Delegation.checkLive(tx, rt, scope.run) }),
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
          `Refused: ${field} is for a schedule of a preset you may schedule on its own. This one runs as its thread does.`,
        );
      }
      return yield* Schedules.update(
        rt,
        schedule,
        {
          ...settingsOf(input),
          workspace: worktreeFor(rt, found.preset, input.workspace),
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
          yield* Delegation.checkLive(tx, rt, reach.scope.run);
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

const schedules: Toolkit.Kit<Rt> = {
  name: Delegation.SCHEDULES,
  instructions: (_scope, options) => {
    const presets = [...Delegation.scheduledPresetsOf(options)];
    return [
      "You can schedule a message to your own thread, or to a thread you started, with schedule_run: once at a time, every so long, or by a cron expression. Each fires as a new run.",
      ...(presets.length === 0
        ? []
        : [
            `You can also schedule these presets on threads of their own, in schedules that go on after your run: ${presets.join(", ")}.`,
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

export const builtins: ReadonlyArray<Toolkit.Kit<Rt>> = [delegation, schedules];

/** What a client outside any run is served: every toolkit's client tools. */
export const forClient = (rt: Rt, scope: Toolkit.ClientCaller): Harness.ToolSet =>
  Toolkit.serve({
    mounted: [...rt.toolkits.values()].map((kit) => ({ kit, options: undefined })),
    scope,
    live: Effect.succeed(scope),
    rt,
  });
