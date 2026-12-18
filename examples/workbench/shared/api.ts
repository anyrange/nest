// The workbench's own wire: what its server answers under `/api`, as Effect Schemas that the
// server's responses are typed by and the browser decodes them with. What is Nest's (a thread, a
// run, an event) is Nest's own schema from `nest/schemas`, which loads nothing of Node.
import * as Schema from "effect/Schema";
import { Request, Run, StoredEvent, Thread, WorkspaceRecord } from "nest/schemas";

/** A local directory added as a project. Nest has no such thing: the app keeps the list. */
export const Project = Schema.Struct({
  /** Also the Nest `project` its threads are in. */
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  /** Whether it is a git checkout, so a thread may work in a worktree of it. */
  git: Schema.Boolean,
  addedAt: Schema.String,
});
export type Project = typeof Project.Type;

/** Where a thread's runs work: the project's directory, or a worktree of the thread's own. */
export const WorkspaceMode = Schema.Literals(["local", "worktree"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

/** A thread's creation data, recorded by Nest on `thread.created`. */
export const ThreadData = Schema.Struct({
  root: Schema.String,
  workspace: WorkspaceMode,
});
export type ThreadData = typeof ThreadData.Type;

/**
 * What the agent may do on a run, after t3code's runtime modes: `read` (read only), `ask` (edits
 * and commands wait for an approval), `auto` (edits and commands in the workspace), `full`.
 */
export const AccessMode = Schema.Literals(["read", "ask", "auto", "full"]);
export type AccessMode = typeof AccessMode.Type;

/** What a message is sent with: the model, its effort, the access, and whether it may delegate. */
export const Settings = Schema.Struct({
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  mode: AccessMode,
  delegate: Schema.Boolean,
});
export type Settings = typeof Settings.Type;

export const StateResponse = Schema.Struct({
  projects: Schema.Array(Project),
  threads: Schema.Array(Thread),
  /** The last `gseq` the server has seen: the browser's feed starts after it. */
  cursor: Schema.Int,
  /** Whether the scripted harness (`fake`) is offered, for use without a login. */
  fake: Schema.Boolean,
});
export type StateResponse = typeof StateResponse.Type;

/** Text a turn is saying, from live deltas the server kept: Nest stores a message only whole. */
export const Partial = Schema.Struct({
  run: Schema.String,
  item: Schema.String,
  kind: Schema.Literals(["message", "reasoning"]),
  agent: Schema.optional(Schema.String),
  text: Schema.String,
  /** The `gseq` of the run's last stored event when the last delta came. */
  after: Schema.Int,
});
export type Partial = typeof Partial.Type;

export const ThreadResponse = Schema.Struct({
  thread: Thread,
  runs: Schema.Array(Run),
  events: Schema.Array(StoredEvent),
  partials: Schema.Array(Partial),
  requests: Schema.Array(Request),
  workspace: Schema.optional(WorkspaceRecord),
  data: Schema.optional(ThreadData),
  settings: Settings,
});
export type ThreadResponse = typeof ThreadResponse.Type;

export const DispatchResponse = Schema.Struct({ thread: Schema.String, run: Schema.String });
export type DispatchResponse = typeof DispatchResponse.Type;

export const DiffLine = Schema.Struct({
  kind: Schema.Literals(["context", "add", "remove"]),
  text: Schema.String,
  old: Schema.optional(Schema.Int),
  new: Schema.optional(Schema.Int),
});
export type DiffLine = typeof DiffLine.Type;

export const DiffFile = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.optional(Schema.String),
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "untracked"]),
  additions: Schema.Int,
  deletions: Schema.Int,
  binary: Schema.Boolean,
  hunks: Schema.Array(Schema.Struct({ header: Schema.String, lines: Schema.Array(DiffLine) })),
});
export type DiffFile = typeof DiffFile.Type;

export const DiffResponse = Schema.Struct({
  /** The directory the thread's runs work in, when it has one. */
  cwd: Schema.optional(Schema.String),
  /** What the diff is against: `HEAD`, or the commit a worktree started from. */
  base: Schema.optional(Schema.String),
  files: Schema.Array(DiffFile),
  /** Why there is no diff, when there is none to take. */
  note: Schema.optional(Schema.String),
});
export type DiffResponse = typeof DiffResponse.Type;

/** What the bench measured of one run, from the feed as the server followed it. */
export const RunMetric = Schema.Struct({
  run: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  model: Schema.optional(Schema.String),
  origin: Schema.String,
  depth: Schema.Int,
  state: Schema.String,
  createdAt: Schema.String,
  endedAt: Schema.optional(Schema.String),
  /** From `run.started` to the harness's first event of the turn. */
  firstEventMs: Schema.optional(Schema.Number),
  /** From `run.started` to the first text: a live delta, else the first stored message. */
  firstTokenMs: Schema.optional(Schema.Number),
  /** Whether `firstTokenMs` is from a stored message, the deltas having gone unseen. */
  firstTokenApprox: Schema.Boolean,
  durationMs: Schema.optional(Schema.Number),
  storedEvents: Schema.Int,
  liveEvents: Schema.Int,
  tools: Schema.Int,
  attempts: Schema.Int,
  recovered: Schema.Int,
  steers: Schema.Int,
  requests: Schema.Int,
  inputTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
  cost: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
});
export type RunMetric = typeof RunMetric.Type;

export const Measurement = Schema.Struct({
  label: Schema.String,
  value: Schema.Number,
  unit: Schema.Literals(["ms", "count", "ratio"]),
});
export type Measurement = typeof Measurement.Type;

export const ScenarioId = Schema.Literals([
  "concurrent",
  "delegate",
  "interrupt",
  "steer",
  "approval",
  "restart",
]);
export type ScenarioId = typeof ScenarioId.Type;

export const ScenarioResult = Schema.Struct({
  id: Schema.String,
  scenario: ScenarioId,
  /** The model it ran on: `fake/...` for the scripted harness. */
  model: Schema.String,
  startedAt: Schema.String,
  durationMs: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  measurements: Schema.Array(Measurement),
  notes: Schema.Array(Schema.String),
});
export type ScenarioResult = typeof ScenarioResult.Type;

export const BenchResponse = Schema.Struct({
  runs: Schema.Array(RunMetric),
  scenarios: Schema.Array(ScenarioResult),
  /** Since the server started: how long it took to open Nest, and runs it took over. */
  boot: Schema.Struct({
    startedAt: Schema.String,
    openMs: Schema.Number,
    recoveredRuns: Schema.Int,
  }),
});
export type BenchResponse = typeof BenchResponse.Type;

export const ErrorResponse = Schema.Struct({
  error: Schema.String,
  tag: Schema.optional(Schema.String),
});

// --- requests ------------------------------------------------------------------------------------

export const AddProjectBody = Schema.Struct({ path: Schema.String });

export const NewThreadBody = Schema.Struct({
  project: Schema.String,
  message: Schema.String,
  workspace: WorkspaceMode,
  settings: Settings,
});
export type NewThreadBody = typeof NewThreadBody.Type;

export const MessageBody = Schema.Struct({
  message: Schema.String,
  settings: Settings,
});
export type MessageBody = typeof MessageBody.Type;

export const ScenarioBody = Schema.Struct({
  scenario: ScenarioId,
  /** A real model to run it on; the scripted harness when left out. */
  model: Schema.optional(Schema.String),
});
export type ScenarioBody = typeof ScenarioBody.Type;

// --- Nest's shapes `nest/schemas` does not have ----------------------------------------------------

/**
 * A harness as `GET /catalog` lists it: the fields the composer reads. `nest/schemas` has no schema
 * for the catalog (FINDINGS.md), so this is the app's own copy of the part it uses.
 */
export const CatalogEntry = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  available: Schema.Boolean,
  unavailable: Schema.optional(Schema.Struct({ reason: Schema.String, message: Schema.String })),
  version: Schema.optional(Schema.String),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      description: Schema.optional(Schema.String),
      options: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          label: Schema.String,
          values: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
          default: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
  defaultModel: Schema.optional(Schema.String),
  capabilities: Schema.Struct({
    steer: Schema.optional(Schema.Boolean),
    resume: Schema.optional(Schema.Boolean),
  }),
  access: Schema.Array(
    Schema.Struct({
      level: Schema.String,
      permissions: Schema.String,
      network: Schema.Boolean,
      shell: Schema.Boolean,
      held: Schema.Boolean,
      by: Schema.String,
      note: Schema.optional(Schema.String),
    }),
  ),
});
export type CatalogEntry = typeof CatalogEntry.Type;

/**
 * Events Nest stores that `nest/schemas` has no schema for: those that fold into nothing
 * (`Events.Event` leaves them out), which a transcript still shows.
 */
export const TurnSteered = Schema.Struct({
  type: Schema.Literal("turn.steered"),
  turn: Schema.String,
  input: Schema.Struct({ kind: Schema.String, text: Schema.optional(Schema.String) }),
});
export const AttemptFailed = Schema.Struct({
  type: Schema.Literal("attempt.failed"),
  model: Schema.String,
  error: Schema.Struct({ kind: Schema.String, reason: Schema.String, message: Schema.String }),
});
export const AttemptSkipped = Schema.Struct({
  type: Schema.Literal("attempt.skipped"),
  model: Schema.String,
  kind: Schema.String,
  reason: Schema.String,
});
export const ContextHandoff = Schema.Struct({
  type: Schema.Literal("context.handoff"),
  model: Schema.String,
  scope: Schema.Literals(["thread", "missed"]),
  runs: Schema.Array(Schema.String),
  bytes: Schema.Int,
});
export const WaitArmed = Schema.Struct({
  type: Schema.Literal("run.wait_armed"),
  targets: Schema.Array(Schema.String),
});
