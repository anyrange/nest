// The facts the store keeps, as events: who did something and why, what a run was given, and the
// events Nest's own projections fold (a thread's and a run's life, their requests). The harness's
// events (turns, messages, tools, usage ticks) are stored beside these as they come and fold into
// nothing here. Schemas only, and nothing of Node's: they load wherever the events are read.
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";

// --- identity ----------------------------------------------------------------------------------

const ID_BYTES = 9;

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** A new id with a prefix: `thr_...`, `run_...`, `sch_...`. */
export const makeId = (prefix: string): string =>
  `${prefix}_${base64url(globalThis.crypto.getRandomValues(new Uint8Array(ID_BYTES)))}`;

/** A thread's global id, `thr_<random>`, made by Nest. */
export const makeThreadId = (): string => makeId("thr");

/** A run's id, `run_<random>`. */
export const makeRunId = (): string => makeId("run");

/** The scope above threads; lists, the event feed and schedules filter by it. */
export const DEFAULT_PROJECT = "default";

// --- who and why -------------------------------------------------------------------------------

/** Who asked for something: a dispatch, a cancel, an answer, a change to a thread. */
export const Actor = Schema.Struct({
  kind: Schema.Literals(["user", "agent", "service", "system"]),
  id: Schema.String,
  label: Schema.optional(Schema.String),
});
export type Actor = typeof Actor.Type;

/** Why a thread or a run began. */
export const Origin = Schema.Union([
  /** A caller dispatched it. */
  Schema.Struct({ kind: Schema.Literal("caller"), actor: Schema.optional(Actor) }),
  /** A run's tool started it: a child of `parentRun`, in the tree of `rootRun`. */
  Schema.Struct({
    kind: Schema.Literal("agent"),
    parentRun: Schema.String,
    parentThread: Schema.String,
    rootRun: Schema.String,
    depth: Schema.Int,
  }),
  /**
   * A schedule fired, for the time it was due. One an agent's run made (`ownerRun`) fires in that
   * run's tree (`rootRun`, `depth`).
   */
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    schedule: Schema.String,
    scheduledFor: Schema.String,
    ownerRun: Schema.optional(Schema.String),
    rootRun: Schema.optional(Schema.String),
    depth: Schema.optional(Schema.Int),
    /** The execution of the schedule the run is of (`nest.schedules.history`). */
    execution: Schema.optional(Schema.String),
    /** Set on a run that only tells a thread how an execution ended (the schedule's `notify`). */
    notify: Schema.optional(Schema.Boolean),
  }),
  /**
   * A child's end started this run on its parent's thread: the child `run`, started with notify
   * by `parentRun`, in whose tree (`rootRun`, `depth`) this run is.
   */
  Schema.Struct({
    kind: Schema.Literal("child"),
    run: Schema.String,
    parentRun: Schema.optional(Schema.String),
    rootRun: Schema.optional(Schema.String),
    depth: Schema.optional(Schema.Int),
  }),
  /**
   * What a follow waited for has come (`nest.follows`), and this run tells its thread. One an
   * agent's run made (`ownerRun`) is in that run's tree (`rootRun`, `depth`).
   */
  Schema.Struct({
    kind: Schema.Literal("follow"),
    follow: Schema.String,
    ownerRun: Schema.optional(Schema.String),
    rootRun: Schema.optional(Schema.String),
    depth: Schema.optional(Schema.Int),
  }),
  /**
   * The harness's agent went on by itself: what it left running in the background of `ownerRun`
   * has ended, or woke it. The run is in that run's tree.
   */
  Schema.Struct({
    kind: Schema.Literal("background"),
    ownerRun: Schema.String,
    rootRun: Schema.String,
    depth: Schema.Int,
  }),
]);
export type Origin = typeof Origin.Type;

/**
 * The run that caused one of this origin: its parent, the run whose schedule fired it or whose
 * follow it tells of, whose child's notify it is, or whose background work woke its agent.
 */
export const causeOf = (origin: Origin): string | undefined => {
  switch (origin.kind) {
    case "agent":
    case "child":
      return origin.parentRun;
    case "schedule":
    case "follow":
    case "background":
      return origin.ownerRun;
    case "caller":
      return undefined;
  }
};

/**
 * What a message carries or refers to: a file, a page, the bytes themselves in base64, or bytes
 * Nest keeps, by their id.
 */
export const Attachment = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    mediaType: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    url: Schema.String,
    mediaType: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    data: Schema.String,
    mediaType: Schema.String,
    name: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    id: Schema.String,
    mediaType: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    /** In bytes. */
    size: Schema.optional(Schema.Number),
  }),
]);
export type Attachment = typeof Attachment.Type;

/**
 * - `queued`: dispatched, not yet taken by the worker.
 * - `running`: the worker runs a turn of it.
 * - `waiting_children`: it waits for runs it started; it holds no session.
 * - `waiting`: a job that waits for a person's answer, a signal or a time (and for runs it started, when
 *   it waits for those too); nothing of it runs.
 * - `paused`: it waits for a model's limit to reset; it holds no session.
 * - `succeeded`, `failed`, `cancelled`, `interrupted`: it ended.
 */
export const RunState = Schema.Literals([
  "queued",
  "running",
  "waiting_children",
  "waiting",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);
export type RunState = typeof RunState.Type;

export const SettledState = Schema.Literals(["succeeded", "failed", "cancelled", "interrupted"]);
export type SettledState = typeof SettledState.Type;

export const SETTLED_STATES: ReadonlyArray<SettledState> = SettledState.literals;

export const isSettled = (state: RunState): state is SettledState =>
  (SETTLED_STATES as ReadonlyArray<string>).includes(state);

/**
 * What a run did in its worktree, as its worker saw it when the run ended: the commits made
 * since the run first took the worktree (oldest first, at most 100), the branch it was on (none
 * when detached at a ref), and whether it left changes it did not commit. A run in the current
 * checkout or a directory has none.
 */
export const WorktreeReport = Schema.Struct({
  /** The worktree's id. */
  worktree: Schema.String,
  branch: Schema.optional(Schema.String),
  commits: Schema.Array(Schema.Struct({ sha: Schema.String, subject: Schema.String })),
  uncommitted: Schema.Boolean,
});
export type WorktreeReport = typeof WorktreeReport.Type;

/** How a child ended, as its parent is told. */
export const ChildOutcome = Schema.Struct({
  run: Schema.String,
  thread: Schema.String,
  /** What its thread is called. */
  title: Schema.optional(Schema.String),
  /** What it ran as, where it was a preset or a job. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  state: SettledState,
  text: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  /** What it did in its worktree, for one that worked in one: where its parent finds the work. */
  worktree: Schema.optional(WorktreeReport),
});
export type ChildOutcome = typeof ChildOutcome.Type;

/** What a child asks, as its parent is told: its parent, or a person, answers the request. */
export const ChildQuestion = Schema.Struct({
  run: Schema.String,
  thread: Schema.String,
  request: Schema.String,
  /** The questions, as the request has them. */
  asked: Schema.Unknown,
});
export type ChildQuestion = typeof ChildQuestion.Type;

/** What a turn was given. The core renders it to text for a harness at the edge. */
export const TurnInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("message"),
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(Attachment)),
  }),
  Schema.Struct({
    kind: Schema.Literal("children"),
    wait: Schema.String,
    mode: Schema.Literals(["all", "any"]),
    settled: Schema.Array(ChildOutcome),
    running: Schema.Array(Schema.String),
    /** What children ask that still run. */
    asking: Schema.optional(Schema.Array(ChildQuestion)),
  }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    schedule: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("steer"),
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(Attachment)),
  }),
  Schema.Struct({
    kind: Schema.Literal("system"),
    /** `result_retry`, `recovery`, ... */
    reason: Schema.String,
    text: Schema.String,
  }),
]);
export type TurnInput = typeof TurnInput.Type;

/**
 * What a request asks: an approval (its payload a `PermissionRequest`, its answer a `Decision`),
 * or a question for the user (a `QuestionRequest`, and a `QuestionAnswer`).
 */
export const RequestKind = Schema.Literals(["approval", "question"]);
export type RequestKind = typeof RequestKind.Type;

/**
 * What a run used, summed over its turns: tokens and cost, as far as its harnesses report. The
 * context window's are not summed: they are the last turn's.
 */
export const UsageTotals = Schema.Struct({
  inputTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
  cachedReadTokens: Schema.optional(Schema.Number),
  cachedWriteTokens: Schema.optional(Schema.Number),
  reasoningTokens: Schema.optional(Schema.Number),
  totalTokens: Schema.optional(Schema.Number),
  /** The tokens in the context window after its last turn, and the window's size. */
  contextUsed: Schema.optional(Schema.Number),
  contextSize: Schema.optional(Schema.Number),
  cost: Schema.optional(Schema.Struct({ amount: Schema.Number, currency: Schema.String })),
});
export type UsageTotals = typeof UsageTotals.Type;

/** What one model used. */
export const ModelUsage = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  usage: UsageTotals,
});
export type ModelUsage = typeof ModelUsage.Type;

/** The fields of a usage that count tokens used. */
export const TOKEN_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "reasoningTokens",
  "totalTokens",
] as const;

/**
 * Totals with more added: tokens and cost are summed (a cost in another currency than the one
 * there is left out), and the context window is as the later one left it.
 */
export const addUsage = (totals: UsageTotals | undefined, more: UsageTotals): UsageTotals => {
  const next: { -readonly [K in keyof UsageTotals]: UsageTotals[K] } = {};
  for (const key of TOKEN_KEYS) {
    const before = totals?.[key];
    const value = before === undefined ? more[key] : before + (more[key] ?? 0);
    if (value !== undefined) {
      next[key] = value;
    }
  }
  const { cost } = more;
  const before = totals?.cost;
  const total =
    cost === undefined || (before !== undefined && before.currency !== cost.currency)
      ? before
      : { amount: (before?.amount ?? 0) + cost.amount, currency: cost.currency };
  if (total !== undefined) {
    next.cost = total;
  }
  const contextUsed = more.contextUsed ?? totals?.contextUsed;
  const contextSize = more.contextSize ?? totals?.contextSize;
  if (contextUsed !== undefined) {
    next.contextUsed = contextUsed;
  }
  if (contextSize !== undefined) {
    next.contextSize = contextSize;
  }
  return next;
};

/** What a session runs on, as its harness says in `session.updated`. */
export const SessionSettings = Schema.Struct({
  model: Schema.optional(Schema.String),
  modelName: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  effortName: Schema.optional(Schema.String),
});
export type SessionSettings = typeof SessionSettings.Type;

/**
 * What a session runs on after a `session.updated`: one with a model is the whole setting, one
 * with only an effort changes the effort, and one with neither (a notice, a mode) changes nothing.
 */
export const settingsAfter = (
  settings: SessionSettings | undefined,
  said: SessionSettings,
): SessionSettings | undefined => {
  if (said.model === undefined && said.effort === undefined) {
    return settings;
  }
  const { model, modelName } = said.model === undefined ? (settings ?? {}) : said;
  const { effort, effortName } = said;
  return {
    ...(model === undefined ? {} : { model }),
    ...(modelName === undefined ? {} : { modelName }),
    ...(effort === undefined ? {} : { effort }),
    ...(effortName === undefined ? {} : { effortName }),
  };
};

/** A worktree's options, as a dispatch may give them: all of them JSON. */
export const WorktreeOptions = Schema.Struct({
  kind: Schema.Literal("worktree"),
  /** A path, or a URL to clone. Default: the repository Nest runs in. */
  repository: Schema.optional(Schema.String),
  /** The commit, branch or tag a new worktree starts from. Default `HEAD`. */
  base: Schema.optional(Schema.String),
  /** `thread` (until it is removed) or `run` (removed when each run settles). */
  retain: Schema.optional(Schema.Literals(["thread", "run"])),
  /** The branch to work on, made where there is none. Default: a new one, `nest/<id>`. */
  branch: Schema.optional(Schema.String),
  /** Fetches a repository on this machine first, to start from what its remote has. */
  fetch: Schema.optional(Schema.Boolean),
  /** Which submodules are checked out. Default `recursive`. */
  submodules: Schema.optional(Schema.Literals(["recursive", "top-level", "none"])),
  /** Patterns, as a `.gitignore` has them, of what is checked out. Default: all of it. */
  sparse: Schema.optional(Schema.Array(Schema.String)),
});
export type WorktreeOptions = typeof WorktreeOptions.Type;

/**
 * Where a run works, as a dispatch records it:
 *
 * - `"current"`: Nest's own directory (its `cwd`); `{ path }` another directory.
 * - `"worktree"` or `{ kind: "worktree", ... }`: a git worktree of the thread's own.
 * - `{ worktree: id }`: a worktree Nest made before, continued.
 */
export const WorkspaceChoice = Schema.Union([
  Schema.Literal("current"),
  Schema.Struct({ path: Schema.String }),
  Schema.Literal("worktree"),
  WorktreeOptions,
  Schema.Struct({ worktree: Schema.String }),
]);
export type WorkspaceChoice = typeof WorkspaceChoice.Type;

// --- streams and the envelope ------------------------------------------------------------------

/** A stream of events: a thread's own, or a run's. `seq` counts within it from 0. */
export const StreamRef = Schema.Struct({
  kind: Schema.Literals(["thread", "run"]),
  id: Schema.String,
});
export type StreamRef = typeof StreamRef.Type;

export const threadStream = (id: string): StreamRef => ({ kind: "thread", id });
export const runStream = (id: string): StreamRef => ({ kind: "run", id });

/**
 * An event as it is appended and read: its type and its encoded fields. A reader keeps an event
 * whose `type` it does not know, so an older Nest can still read a newer store.
 */
export const Fields = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
export type Fields = typeof Fields.Type;

/** Whether a value read as JSON is an event's fields: `Fields`, asked of every event read. */
export const isFields = (value: unknown): value is Fields =>
  Predicate.isObject(value) && "type" in value && typeof value.type === "string";

/**
 * An event as the store keeps it: `gseq` orders every event of the store, `(stream, seq)` names it
 * within its stream; `project`, `thread` and `run` (for a run's stream) say whose it is.
 */
export const Stored = Schema.Struct({
  gseq: Schema.Int,
  stream: StreamRef,
  seq: Schema.Int,
  at: Schema.String,
  project: Schema.String,
  thread: Schema.String,
  run: Schema.optional(Schema.String),
  event: Fields,
});
export type Stored = typeof Stored.Type;

// --- thread events -----------------------------------------------------------------------------

/** Always its thread's first event. */
export const ThreadCreated = Schema.Struct({
  type: Schema.Literal("thread.created"),
  thread: Schema.String,
  project: Schema.String,
  /** Unique in the project among threads not deleted. */
  key: Schema.optional(Schema.String),
  title: Schema.String,
  /** The creation data, as JSON: recorded once, never changed. */
  data: Schema.optional(Schema.Unknown),
  origin: Origin,
});

export const ThreadTitled = Schema.Struct({
  type: Schema.Literal("thread.titled"),
  title: Schema.String,
  by: Schema.optional(Actor),
});

/** The thread works in a workspace Nest keeps a record of: a worktree, by its `id`. */
export const WorkspaceAttached = Schema.Struct({
  type: Schema.Literal("workspace.attached"),
  id: Schema.String,
  kind: Schema.String,
  /** The directory its agent works in. */
  path: Schema.String,
});

export const ThreadArchived = Schema.Struct({
  type: Schema.Literal("thread.archived"),
  by: Schema.optional(Actor),
});
export const ThreadUnarchived = Schema.Struct({
  type: Schema.Literal("thread.unarchived"),
  by: Schema.optional(Actor),
});
/** Terminal: frees the thread's key. Its events stay. */
export const ThreadDeleted = Schema.Struct({
  type: Schema.Literal("thread.deleted"),
  by: Schema.optional(Actor),
});

/**
 * The thread began as a copy of another (`from`), as it was after its run `run`: on the new
 * thread's stream, after its `thread.created`.
 */
export const ThreadForked = Schema.Struct({
  type: Schema.Literal("thread.forked"),
  from: Schema.String,
  /** The last run of `from` the copy has. Left out, it has none. */
  run: Schema.optional(Schema.String),
  /** The harness's own copy of the session, for the first run to go on in, and whose it is. */
  session: Schema.optional(Schema.Struct({ model: Models.ModelSelection, id: Schema.String })),
  by: Schema.optional(Actor),
});

/**
 * The files of the thread's workspace were kept as they were, to go back to. On the thread's
 * stream, as it may come after its run has ended.
 */
export const CheckpointCaptured = Schema.Struct({
  type: Schema.Literal("checkpoint.captured"),
  checkpoint: Schema.String,
  /** The run it was taken for, and that run's turn, from 0. */
  run: Schema.optional(Schema.String),
  turn: Schema.optional(Schema.Int),
  /** Whether it has the files from before that turn, or run, or from after it. */
  when: Schema.optional(Schema.Literals(["before", "after"])),
  /** The commit that holds the files, where git does. */
  commit: Schema.optional(Schema.String),
  /**
   * Where it was taken, as the run had it then: its worktree's id (none for a directory of the
   * host's), the directory, and the repository that holds its ref (git's common directory). A
   * rollback, a diff and a removal go there, not to wherever the thread works now.
   */
  workspace: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
});

/**
 * The thread went back to where it was after its run `run`: the runs after it (`runs`) are no
 * longer part of the conversation, though their events stay.
 */
export const ThreadRolledBack = Schema.Struct({
  type: Schema.Literal("thread.rolled_back"),
  /** The last run it still has. Left out, it has none. */
  run: Schema.optional(Schema.String),
  /** The runs taken back, oldest first. */
  runs: Schema.Array(Schema.String),
  /** The checkpoint its files were put back to. Left out, they were not touched. */
  checkpoint: Schema.optional(Schema.String),
  by: Schema.optional(Actor),
});

// --- run events --------------------------------------------------------------------------------

/** The limits of a tree of runs, as a child inherits them from the run that started it. */
export const TreeLimits = Schema.Struct({
  /** How deep the tree goes: a run at this depth starts no child. */
  maxDepth: Schema.Int,
  /** How many runs the tree has at most, its root included. */
  maxRuns: Schema.Int,
});
export type TreeLimits = typeof TreeLimits.Type;

const Positive = Schema.Finite.check(Schema.isGreaterThan(0));

/** What a run and all it leads to may use: with either used up, none of them starts a turn. */
export const Budget = Schema.Struct({
  /** In US dollars, by the harness's word or by the prices set (`usage.setPrice`). */
  cost: Schema.optional(Positive),
  /** All of them, those read from a cache too. */
  tokens: Schema.optional(Positive),
});
export type Budget = typeof Budget.Type;

/**
 * The access a dispatch asked for instead of its preset's, as far as it said: its level, the
 * network, the shell, and what a harness that cannot hold it does.
 */
export const RunAccess = Schema.Struct({
  level: Schema.optional(Access.Level),
  network: Schema.optional(Schema.Boolean),
  shell: Schema.optional(Schema.Boolean),
  enforce: Schema.optional(Access.Enforce),
  /**
   * Whether the agent may launch subagents of its provider's own (Claude Code's Agent tool). One
   * has no more than its agent. Left out, there are none below `full`, as each costs a model's
   * work, and at `full` it is as the provider is set up on the machine. Only a provider with the
   * `subagents` capability is held to this: the run says so where it is not.
   */
  subagents: Schema.optional(Schema.Boolean),
});
export type RunAccess = typeof RunAccess.Type;

/**
 * The access a dispatch asks for, the one shape every surface takes (plain, Effect, HTTP, MCP,
 * the CLI's flags): a level, or `{ level?, network?, shell?, enforce?, subagents? }`.
 */
export const AccessChoice = Schema.Union([Access.Level, RunAccess]);
export type AccessChoice = typeof AccessChoice.Type;

/** An access choice as a `RunAccess`: a level alone is `{ level }`. */
export const runAccessOf = (choice: AccessChoice | undefined): RunAccess | undefined =>
  typeof choice === "string" ? { level: choice } : choice;

/**
 * The most a run another run caused (a child, a scheduled run, a notify's delivery) may do: the
 * access, approvals and toolkits of the run that caused it. Checked when it is dispatched and
 * again when it starts, so a preset changed since cannot raise it either.
 */
export const Ceiling = Schema.Struct({
  level: Access.Level,
  network: Schema.Boolean,
  shell: Schema.Boolean,
  enforce: Access.Enforce,
  permissions: Access.Permissions,
  /** The toolkits it may have, by name: those its cause had. */
  toolkits: Schema.Array(Schema.String),
});
export type Ceiling = typeof Ceiling.Type;

/** A skill: a folder with a `SKILL.md`, which the agent reads when it needs it. */
export const Skill = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  /** The folder, absolute once Nest has it. */
  path: Schema.String,
});
export type Skill = typeof Skill.Type;

/** Where a run another run caused sits in that run's tree, and the tree's limits. */
export const Tree = Schema.Struct({
  rootRun: Schema.String,
  depth: Schema.Int,
  limits: TreeLimits,
});
export type Tree = typeof Tree.Type;

/** The span a run came of, as W3C's trace context has one: its own spans are beneath it. */
export const Trace = Schema.Struct({
  /** 32 hex digits. */
  traceId: Schema.String,
  /** 16 hex digits. */
  spanId: Schema.String,
  /** Set when whoever began the trace did not want it kept. */
  sampled: Schema.optional(Schema.Literal(false)),
});
export type Trace = typeof Trace.Type;

/** The dispatch was accepted: always its run's first event. The run is `queued`. */
export const RunStarted = Schema.Struct({
  type: Schema.Literal("run.started"),
  run: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  /** The preset, or the job, it was dispatched with, by its name in Nest; neither for one without. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  /**
   * For a child that runs as its parent's preset does: without the preset's instructions, result
   * and check, which are the parent's own.
   */
  asChild: Schema.optional(Schema.Boolean),
  /** The run before it on the thread. */
  previousRun: Schema.optional(Schema.String),
  origin: Origin,
  /** Where its spans belong: one trace for a tree of runs. */
  trace: Schema.optional(Trace),
  input: TurnInput,
  /** The models it is tried on, in order, each with its settings; none for a job. */
  models: Schema.Array(Models.ModelSelection),
  permissions: Schema.Literals(["auto", "ask"]),
  idempotencyKey: Schema.optional(Schema.String),
  /** A later dispatch with the same key cancels this run while it is unfinished. */
  supersede: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  /** The workspace the dispatch chose; without one, the thread's, else the preset's. */
  workspace: Schema.optional(WorkspaceChoice),
  ref: Schema.optional(Schema.String),
  /** How long each turn may take, in milliseconds, when the dispatch said. */
  turnTimeout: Schema.optional(Schema.Number),
  /** How long a turn may go without a harness event, in milliseconds, when the dispatch said. */
  idleTimeout: Schema.optional(Schema.Number),
  /** How long it may wait for a usage limit to reset, in milliseconds, when the dispatch said. */
  maxPause: Schema.optional(Schema.Number),
  /** How long the run may work, in milliseconds, from its start, when the dispatch said. */
  timeout: Schema.optional(Schema.Number),
  /** When its agent is told to finish, in milliseconds from its start, and with what words. */
  wrapUp: Schema.optional(Schema.Struct({ after: Schema.Number, message: Schema.String })),
  /** The group it is counted in, of Nest's `concurrency`. */
  concurrency: Schema.optional(Schema.String),
  /**
   * The toolkits the dispatch switched on or off, by name, over the preset's: each one's options
   * as JSON, or `false`.
   */
  toolkits: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** For a child a run started: its tree's limits, which it cannot raise. */
  limits: Schema.optional(TreeLimits),
  /** For the root of a tree: what the tree may use. */
  budget: Schema.optional(Budget),
  /** For a child: when it settles, its outcome starts a run on its parent's thread. */
  notify: Schema.optional(Schema.Boolean),
  /** Instructions the dispatch gave: the preset's own, then these. */
  instructions: Schema.optional(Schema.String),
  /** What those instructions do to the harness's own system prompt. Default: `append`. */
  instructionsMode: Schema.optional(Schema.Literals(["append", "replace"])),
  /** What the host knew of the moment, for the agent to read beside its instructions. */
  context: Schema.optional(Schema.String),
  /** The run's own data, for its tools and its check: the model is not told it. */
  runData: Schema.optional(Schema.Unknown),
  /** The mode the dispatch asked for, as the harness names its modes. */
  mode: Schema.optional(Schema.String),
  /**
   * The MCP servers the dispatch gave, over its preset's. They are kept, and read back by every
   * feed, as they are, `env` and `headers` too: one with a secret belongs on a preset, whose
   * servers are not recorded.
   */
  mcpServers: Schema.optional(Schema.Array(Harness.McpServerConfig)),
  /** Whether its workspace's files are kept before it and after it, when the dispatch said. */
  checkpoints: Schema.optional(Schema.Boolean),
  /** The access the dispatch asked for, over its preset's. */
  access: Schema.optional(RunAccess),
  /** The result the dispatch asked for, as JSON Schema: its output is held to it. */
  result: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** How many more answers a rejected result gets, when the dispatch said. */
  resultRetries: Schema.optional(Schema.Int),
  /** What becomes of it when its worker dies, when the dispatch said. */
  onInterrupted: Schema.optional(Schema.Literals(["resume", "report"])),
  /** The skills the dispatch gave, beside its preset's. */
  skills: Schema.optional(Schema.Array(Skill)),
  /** Whether it has the `report_problem` tool, when the dispatch said. */
  reportProblems: Schema.optional(Schema.Boolean),
  /** It begins a new session, told nothing of the thread's runs before it. */
  freshContext: Schema.optional(Schema.Boolean),
  /** For a run another run caused: the most it may do, whatever its preset says now. */
  ceiling: Schema.optional(Ceiling),
  /**
   * Its `cwd` stays inside its workspace with symbolic links resolved: set for a caller that may
   * not raise access (HTTP without `raiseAccess`). One that leads out fails the run.
   */
  restrictCwd: Schema.optional(Schema.Boolean),
  /**
   * The names of tools the dispatch gave, which live in the process that dispatched it: a run
   * another process takes up fails without them.
   */
  tools: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The rest of what the dispatch gave that is code (`check`, and the functions of a preset Nest
   * was not given), by name: it too lives in the process that dispatched it.
   */
  code: Schema.optional(Schema.Array(Schema.String)),
});

/** A model begins a turn, in a session. A queued run is `running` from its first. */
export const AttemptStarted = Schema.Struct({
  type: Schema.Literal("attempt.started"),
  model: Models.ModelSelection,
  session: Schema.String,
  resumed: Schema.Boolean,
  preamble: Schema.Literals(["none", "history", "summary"]),
});

/**
 * What the harness says the session runs on. Only these fields are folded; the harness's own
 * schema has the event.
 */
export const SessionUpdated = Schema.Struct({
  type: Schema.Literal("session.updated"),
  ...SessionSettings.fields,
});

/**
 * The run gave up its session to wait for runs it started (`targets`). A job may wait for answers
 * (`requests`) and for a time (`until`) too, and goes on at the first of them.
 */
export const RunWaiting = Schema.Struct({
  type: Schema.Literal("run.waiting"),
  wait: Schema.String,
  mode: Schema.Literals(["all", "any"]),
  targets: Schema.Array(Schema.String),
  /** The requests a job waits to have answered. */
  requests: Schema.optional(Schema.Array(Schema.String)),
  /** The signals a job waits for, by name. */
  signals: Schema.optional(Schema.Array(Schema.String)),
  /** When a job goes on at the latest (ISO). */
  until: Schema.optional(Schema.String),
});

/** The state a wait leaves its run in: only one for its own children is `waiting_children`. */
export const waitingState = (
  event: Pick<typeof RunWaiting.Type, "requests" | "signals" | "until">,
): "waiting" | "waiting_children" =>
  event.requests === undefined && event.signals === undefined && event.until === undefined
    ? "waiting_children"
    : "waiting";

/** A wait accepted by the tool, before the parent ends its turn and can suspend. */
export const WaitArmed = Schema.Struct({
  type: Schema.Literal("run.wait_armed"),
  wait: Schema.String,
  mode: Schema.Literals(["all", "any"]),
  targets: Schema.Array(Schema.String),
  failFast: Schema.Boolean,
  timeoutAt: Schema.optional(Schema.Number),
});

/** Every model of the list is cooling after a usage limit; the run waits until `until` (ISO). */
export const RunPaused = Schema.Struct({
  type: Schema.Literal("run.paused"),
  reason: Schema.Literal("usage_limit"),
  until: Schema.optional(Schema.String),
});

/** The run goes on: after a wait, a pause, or a worker that died. */
export const RunResumed = Schema.Struct({
  type: Schema.Literal("run.resumed"),
  /** `children`, `answer`, `timeout`, `limit_reset`, `recovery`, ... */
  reason: Schema.String,
  /** What its next turn takes, when not what it took last (the children it waited for). */
  input: Schema.optional(TurnInput),
});

/**
 * How the setup of a run's new worktree went: `skipped` where an agent without full access may have
 * committed what is in it. On the run's stream; it folds into nothing.
 */
export const WorkspaceSetup = Schema.Struct({
  type: Schema.Literal("workspace.setup"),
  /** The worktree. */
  id: Schema.String,
  state: Schema.Literals(["started", "succeeded", "failed", "skipped"]),
});

/**
 * The worktree a run first took, and the commit it was at then: what its report counts from.
 * On the run's stream; it folds into nothing.
 */
export const RunWorktree = Schema.Struct({
  type: Schema.Literal("run.worktree"),
  id: Schema.String,
  path: Schema.String,
  head: Schema.String,
});

export const RunSucceeded = Schema.Struct({
  type: Schema.Literal("run.succeeded"),
  text: Schema.String,
  /** The typed result as JSON, for a run with one. */
  output: Schema.optional(Schema.Unknown),
  /** None for a job, which no model answers. */
  model: Schema.optional(Models.ModelSelection),
  usage: Schema.optional(UsageTotals),
  worktree: Schema.optional(WorktreeReport),
});

export const RunFailed = Schema.Struct({
  type: Schema.Literal("run.failed"),
  /** The error encoded with its own schema (`_tag` and its fields), without its cause. */
  error: Schema.Unknown,
  worktree: Schema.optional(WorktreeReport),
});

export const RunCancelled = Schema.Struct({
  type: Schema.Literal("run.cancelled"),
  by: Schema.optional(Actor),
  /** `supersede`, `parent_cancelled`, ... */
  reason: Schema.optional(Schema.String),
  /** The run that replaced it, when a dispatch with the same `supersede` key cancelled it. */
  supersededBy: Schema.optional(Schema.String),
  worktree: Schema.optional(WorktreeReport),
});

/** Its worker died while it ran, and it was to be reported. */
export const RunInterrupted = Schema.Struct({ type: Schema.Literal("run.interrupted") });

/** The agent reported a problem with its task or environment. */
export const ProblemReported = Schema.Struct({
  type: Schema.Literal("problem.reported"),
  problem: Schema.String,
  details: Schema.optional(Schema.String),
});

/** A request waits for an answer: `payload` is what the harness asked, in its own schema. */
export const RequestOpened = Schema.Struct({
  type: Schema.Literal("request.opened"),
  request: Schema.String,
  kind: RequestKind,
  payload: Schema.Unknown,
});

export const RequestResolved = Schema.Struct({
  type: Schema.Literal("request.resolved"),
  request: Schema.String,
  response: Schema.Unknown,
  by: Schema.optional(Actor),
});

export const RequestCancelled = Schema.Struct({
  type: Schema.Literal("request.cancelled"),
  request: Schema.String,
  reason: Schema.optional(Schema.String),
});

/** Someone asked the turn in progress to end where it was. Its run is not cancelled by it. */
export const TurnInterrupted = Schema.Struct({
  type: Schema.Literal("turn.interrupted"),
  /** The harness's id of the turn. */
  turn: Schema.String,
  by: Schema.optional(Actor),
  reason: Schema.optional(Schema.String),
});

// --- jobs ----------------------------------------------------------------------------------------
//
// A job is a run whose work is the host's code. Its steps are events of its run: what each came to
// is there, so that the code, started again from its top, is given it instead of doing it again.

/** The job's code began, from its top: the first time, and each time it is taken up again. */
export const JobStarted = Schema.Struct({ type: Schema.Literal("job.started") });

/**
 * What a step is: the host's own work (`step`), a run the job started (`delegate`), a question to a
 * person (`ask`), a wait for a time (`sleep`), or for a signal (`wait`).
 */
export const StepKind = Schema.Literals(["step", "delegate", "ask", "sleep", "wait"]);
export type StepKind = typeof StepKind.Type;

/**
 * A step began, by its name, which is its own in the job. The host's work (`step`) that was cut
 * off and is done again begins again; the others begin once.
 */
export const StepStarted = Schema.Struct({
  type: Schema.Literal("step.started"),
  step: Schema.String,
  kind: StepKind,
  /** For `delegate`: the run it started. */
  run: Schema.optional(Schema.String),
  /** For `ask`: the request a person answers. */
  request: Schema.optional(Schema.String),
  /** For `wait`: the signal's name, and the `seq` of the store's signals it comes after. */
  signal: Schema.optional(Schema.String),
  after: Schema.optional(Schema.Int),
  /** For `sleep`, and an `ask` or a `wait` with a timeout: until when (ISO). */
  until: Schema.optional(Schema.String),
});

/** What a step came to, as JSON; none for one that gives nothing. It is not done again. */
export const StepCompleted = Schema.Struct({
  type: Schema.Literal("step.completed"),
  step: Schema.String,
  value: Schema.optional(Schema.Unknown),
});

/** A step failed, and fails the same way when the job's code comes to it again. */
export const StepFailed = Schema.Struct({
  type: Schema.Literal("step.failed"),
  step: Schema.String,
  error: Schema.Struct({
    /** `interrupted`: its process stopped in the middle of it, so it may have been done. */
    reason: Schema.Literals(["failed", "interrupted", "not_json"]),
    message: Schema.String,
    /** For `delegate`: the run that did not succeed, where one was started. */
    run: Schema.optional(Schema.String),
    /** For `delegate`: that run's own error, or the refused dispatch's, as a run's is kept. */
    error: Schema.optional(Schema.Unknown),
  }),
});

/** How far a step is, in its own words. No store keeps it: it is live only. */
export const StepProgress = Schema.Struct({
  type: Schema.Literal("step.progress"),
  step: Schema.String,
  message: Schema.String,
});

// --- Nest's events that fold into nothing ------------------------------------------------------

/** A turn began, with its index in the run (from 0) and what it was given. */
export const TurnStarted = Schema.Struct({
  type: Schema.Literal("turn.started"),
  turn: Schema.String,
  session: Schema.String,
  model: Schema.optional(Models.ModelSelection),
  index: Schema.Int,
  input: TurnInput,
});

/**
 * The session of the attempt just started was handed what it had not heard of the thread, before
 * its first turn: another session's, model's or harness's work, or runs that ended without it.
 * The handed text itself is not kept: it is made of the events of the runs it names.
 */
export const ContextHandoff = Schema.Struct({
  type: Schema.Literal("context.handoff"),
  /** The model and session it was given to. */
  model: Models.ModelSelection,
  session: Schema.String,
  /** `thread`: a new session, told the thread so far; `missed`: one gone on with, told the rest. */
  scope: Schema.Literals(["thread", "missed"]),
  /** The models whose work it tells. */
  from: Schema.Array(Models.ModelSelection),
  /** The runs it tells of, oldest first: the attempt's own among them when it has turns already. */
  runs: Schema.Array(Schema.String),
  /** What its budget left out: whole runs, and turns of the runs it tells of. */
  omittedRuns: Schema.Int,
  omittedTurns: Schema.Int,
  /** How many of the turns it tells have their texts cut. */
  shortened: Schema.Int,
  /** The size of the text, in UTF-8 bytes. */
  bytes: Schema.Int,
});

/** That model could not finish the turn; the next one is tried. */
export const AttemptFailed = Schema.Struct({
  type: Schema.Literal("attempt.failed"),
  model: Models.ModelSelection,
  error: Schema.Struct({
    kind: Schema.String,
    reason: Schema.String,
    message: Schema.String,
    /** The code the harness's process ended with, where it ended with one. */
    exitCode: Schema.optional(Schema.Int),
    /** The end of what it said of its failure, cleaned and bounded (`Harness.failureDetail`). */
    detail: Schema.optional(Schema.String),
  }),
});

/**
 * A model was not tried: its provider cannot hold the run's access (`access`), or Nest does not
 * have it (`unknown_provider`).
 */
export const AttemptSkipped = Schema.Struct({
  type: Schema.Literal("attempt.skipped"),
  model: Models.ModelSelection,
  kind: Schema.String,
  reason: Schema.String,
});

/**
 * A result was not taken: `missing`, `schema` or `check`. `failures` are what the agent was
 * told; `attempt` counts the answers, from 1.
 */
export const ResultRejected = Schema.Struct({
  type: Schema.Literal("result.rejected"),
  attempt: Schema.Int,
  by: Schema.Literals(["missing", "schema", "check"]),
  failures: Schema.Array(Schema.String),
});

/** A message was added to the turn in progress, which the harness took. */
export const TurnSteered = Schema.Struct({
  type: Schema.Literal("turn.steered"),
  turn: Schema.String,
  input: TurnInput,
  by: Schema.optional(Actor),
  /** The steer it came from (`steer.requested`). */
  steer: Schema.optional(Schema.String),
});

// --- steers ------------------------------------------------------------------------------------
//
// A steer is an operation of its own, on its thread's stream: a run's stream ends with the run,
// and a steer may settle after it.

/** Someone asked to add a message to a run's turn in progress. The steer is `pending`. */
export const SteerRequested = Schema.Struct({
  type: Schema.Literal("steer.requested"),
  steer: Schema.String,
  /** The run it is for. */
  run: Schema.String,
  input: TurnInput,
  /** The caller's name for it, one per run: asking again with it is the same steer. */
  idempotencyKey: Schema.optional(Schema.String),
  by: Schema.optional(Actor),
  /** `false`: a turn takes it or no one does; it never becomes a run of its own. */
  queue: Schema.optional(Schema.Boolean),
});

/**
 * A worker is about to hand it to the turn's harness: from here until it settles, the harness may
 * have it. Written before the harness is asked, so a worker that dies leaves it known as such.
 */
export const SteerDelivering = Schema.Struct({
  type: Schema.Literal("steer.delivering"),
  steer: Schema.String,
  /** The worker, by its lease's owner. */
  worker: Schema.String,
  /** The harness's id of the turn in progress. */
  turn: Schema.String,
});

/** What came of a steer, as its last event says. */
export const SteerResult = Schema.Literals([
  "accepted",
  "queued",
  "not_taken",
  "uncertain",
  "cancelled",
  "failed",
]);
export type SteerResult = typeof SteerResult.Type;

/**
 * What came of it, once:
 *
 * - `accepted`: the turn took it.
 * - `queued`: no turn took it, and it is the message of a run of its own (`queuedRun`), written in
 *   the same transaction.
 * - `not_taken`: no turn took it, and it was asked for with `queue: false`: nothing came of it.
 * - `uncertain`: it was handed to the harness, and whether the turn took it is not known. It is
 *   neither sent again nor queued.
 * - `cancelled`: its run was cancelled, or its thread deleted, before it was handed over.
 * - `failed`: no turn took it, and it could not be queued (`detail` says why).
 */
export const SteerSettled = Schema.Struct({
  type: Schema.Literal("steer.settled"),
  steer: Schema.String,
  outcome: SteerResult,
  queuedRun: Schema.optional(Schema.String),
  /**
   * Why it was not accepted: `no_turn`, `declined`, `run_ended`, `not_taken`, `no_answer`,
   * `worker_lost`, `run_cancelled`, `thread_deleted`, `max_runs`.
   */
  reason: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});

/** Someone asked the worker to cancel the run; the worker settles it. */
export const RunCancelRequested = Schema.Struct({
  type: Schema.Literal("run.cancel_requested"),
  by: Schema.optional(Actor),
  reason: Schema.optional(Schema.String),
  supersededBy: Schema.optional(Schema.String),
});

/** Someone asked the worker to end the run's turn where it is; `turn.interrupted` says it was. */
export const RunInterruptRequested = Schema.Struct({
  type: Schema.Literal("run.interrupt_requested"),
  by: Schema.optional(Actor),
  reason: Schema.optional(Schema.String),
});

/**
 * A thread's context was compacted between its runs (on the thread's stream) or in one (on the
 * run's, as its harness says it). `request` is the one of another process it answers.
 */
export const CompactionCompleted = Schema.Struct({
  ...Harness.CompactionCompleted.fields,
  request: Schema.optional(Schema.String),
});

/** A compaction another process asked for did not come about: on the thread's stream. */
export const CompactionFailed = Schema.Struct({
  type: Schema.Literal("compaction.failed"),
  request: Schema.String,
  /** The error, encoded with its own schema, without its cause. */
  error: Schema.Unknown,
});

/**
 * An event no store keeps: a piece of a message, of reasoning or of what a tool call prints, as
 * it comes, from the worker that runs the run, to a feed of that process.
 */
export const Live = Schema.Struct({
  live: Schema.Literal(true),
  at: Schema.String,
  project: Schema.String,
  thread: Schema.String,
  run: Schema.String,
  /** The `gseq` of the run's last stored event when it came: a feed gives it after that one. */
  after: Schema.Int,
  event: Fields,
});
export type Live = typeof Live.Type;

/** What a feed gives: the events the store keeps, and the live ones of the worker's process. */
export const FeedEvent = Schema.Union([Stored, Live]);
export type FeedEvent = Stored | Live;

export const isLive = (event: FeedEvent): event is Live => "live" in event;

/** The events that end a run, with the state each leaves it in. */
export const SETTLED_BY = {
  "run.succeeded": "succeeded",
  "run.failed": "failed",
  "run.cancelled": "cancelled",
  "run.interrupted": "interrupted",
} as const satisfies Record<string, SettledState>;

/** The types that end a run. */
export const SETTLE_TYPES: ReadonlyArray<string> = Object.keys(SETTLED_BY);

/** Whether an event of a feed ends its run. */
export const endsRun = (event: FeedEvent): boolean =>
  !isLive(event) && SETTLE_TYPES.includes(event.event.type);

/** The events the store's projections fold. Any other type is kept and folds into nothing. */
export const Event = Schema.Union([
  ThreadCreated,
  ThreadTitled,
  WorkspaceAttached,
  ThreadArchived,
  ThreadUnarchived,
  ThreadDeleted,
  ThreadForked,
  ThreadRolledBack,
  CheckpointCaptured,
  CompactionCompleted,
  CompactionFailed,
  SteerRequested,
  SteerDelivering,
  SteerSettled,
  RunStarted,
  AttemptStarted,
  JobStarted,
  SessionUpdated,
  RunWaiting,
  RunPaused,
  RunResumed,
  RunSucceeded,
  RunFailed,
  RunCancelled,
  RunInterrupted,
  ProblemReported,
  RequestOpened,
  RequestResolved,
  RequestCancelled,
  TurnInterrupted,
  StepStarted,
  StepCompleted,
  StepFailed,
]);
export type Event = typeof Event.Type;

export const THREAD_EVENTS: ReadonlySet<string> = new Set([
  "thread.created",
  "thread.titled",
  "workspace.attached",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.forked",
  "thread.rolled_back",
  "checkpoint.captured",
  "steer.requested",
  "steer.delivering",
  "steer.settled",
]);

const decodeEvent = Schema.decodeUnknownOption(Event);
const encodeEvent = Schema.encodeSync(Event);

/** An event's fields as one Nest folds, or `undefined` for a type it does not fold. */
export const eventOf = (fields: Fields): Event | undefined =>
  Option.getOrUndefined(decodeEvent(fields));

/** Whether this Nest folds events of this type. */
export const isKnownType = (type: string): boolean => KNOWN_TYPES.has(type);

const KNOWN_TYPES: ReadonlySet<string> = new Set(
  Event.members.map((member) => member.fields.type.literal),
);

/** An event in the encoded form the store keeps. */
export const encode = (event: Event): Fields => encodeEvent(event);
