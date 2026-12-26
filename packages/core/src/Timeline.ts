// A thread as a chat shows it: its runs, each with what it was asked and, in order, what its agent
// said, thought, ran, planned and asked. `buildTimeline` folds it from a thread's runs and events,
// and `applyEvent` folds one event more into it, so a client that read a timeline keeps it current
// from the feed. Both are pure and read no clock, and nothing here is of Node's: it loads in a
// browser too.
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as History from "./History.ts";
import * as Models from "./Models.ts";
import * as Store from "./Store.ts";

// --- the timeline ------------------------------------------------------------------------------

/** A tool call. */
export const TimelineToolCall = Schema.Struct({
  id: Schema.String,
  /** The subagent that made it; without one, the session's own agent. */
  agent: Schema.optional(Schema.String),
  title: Schema.String,
  /** ACP's tool kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`, ... */
  kind: Schema.String,
  tool: Schema.optional(Schema.String),
  /** One whose turn ended before it did is `failed`. */
  status: Schema.Literals(["running", "completed", "failed"]),
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  /** What it has printed so far. Left out once `output` has the whole. */
  outputStream: Schema.optional(Schema.String),
  locations: Schema.optional(Schema.Array(Harness.ToolLocation)),
  diffs: Schema.optional(Schema.Array(Harness.ToolDiff)),
  /** What it shows besides: text, images, links. */
  content: Schema.optional(Schema.Array(Harness.ContentBlock)),
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
});
export type TimelineToolCall = typeof TimelineToolCall.Type;

/**
 * A message of the agent's. Until it is `completed` its text is what came of it so far; one whose
 * turn ended first stays so (the store has no such message, so a timeline built later has not).
 */
export const TimelineMessage = Schema.Struct({
  id: Schema.String,
  agent: Schema.optional(Schema.String),
  text: Schema.String,
  completed: Schema.Boolean,
  /** When it began, or when it was completed if that is all that is known. */
  at: Schema.String,
});
export type TimelineMessage = typeof TimelineMessage.Type;

/** The model's reasoning, as a `TimelineMessage`. */
export const TimelineReasoning = Schema.Struct({ ...TimelineMessage.fields });
export type TimelineReasoning = typeof TimelineReasoning.Type;

/** What an agent means to do, as it last said: each update replaces the one before. */
export const TimelinePlan = Schema.Struct({
  steps: Schema.optional(Schema.Array(Harness.PlanStep)),
  markdown: Schema.optional(Schema.String),
  updatedAt: Schema.String,
});
export type TimelinePlan = typeof TimelinePlan.Type;

/**
 * An approval or a question. `id` is what it is answered by: Nest's own request, once the store
 * has one (`request.opened`), and until then, or for one the access policy answers, the harness's
 * (which the `payload` has as its `id` too).
 */
export const TimelineRequest = Schema.Struct({
  id: Schema.String,
  kind: Events.RequestKind,
  status: Schema.Literals(["open", "resolved", "cancelled"]),
  /** A `PermissionRequest`, or for a question a `QuestionRequest`. */
  payload: Schema.Unknown,
  /** A `Decision`, or for a question a `QuestionAnswer`. */
  response: Schema.optional(Schema.Unknown),
  /** Who answered: `policy` (the agent's access), or the caller by its label or id. */
  resolvedBy: Schema.optional(Schema.String),
  openedAt: Schema.String,
  resolvedAt: Schema.optional(Schema.String),
});
export type TimelineRequest = typeof TimelineRequest.Type;

/** The session's context was compacted. */
export const TimelineCompaction = Schema.Struct({
  ...Harness.CompactionResult.fields,
  at: Schema.String,
});
export type TimelineCompaction = typeof TimelineCompaction.Type;

/** The workspace's files as they were kept, before or after the run or a turn of it. */
export const TimelineCheckpoint = Schema.Struct({
  checkpoint: Schema.String,
  phase: Schema.optional(Schema.Literals(["before", "after"])),
  turn: Schema.optional(Schema.Int),
  /** The commit that holds the files. */
  commit: Schema.optional(Schema.String),
  at: Schema.String,
});
export type TimelineCheckpoint = typeof TimelineCheckpoint.Type;

/** A message the turn in progress took. */
export const TimelineSteer = Schema.Struct({
  steer: Schema.optional(Schema.String),
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(Events.Attachment)),
  by: Schema.optional(Events.Actor),
  at: Schema.String,
});
export type TimelineSteer = typeof TimelineSteer.Type;

const { type: _handoffType, ...handoffFields } = Events.ContextHandoff.fields;

/** A session was told what it had not heard of the thread: the fields of `context.handoff`. */
export const TimelineHandoff = Schema.Struct({ ...handoffFields, at: Schema.String });
export type TimelineHandoff = typeof TimelineHandoff.Type;

/** A problem with its task or environment that the agent reported. */
export const TimelineProblem = Schema.Struct({
  problem: Schema.String,
  details: Schema.optional(Schema.String),
  at: Schema.String,
});
export type TimelineProblem = typeof TimelineProblem.Type;

/**
 * A step of a job: its own work (`step`), work it handed to a run of its own (`delegate`, whose `run` it is), or a
 * wait for a time (`sleep`). What it asks a person is a request, whose payload has the step's name
 * as its `id`.
 */
export const TimelineStep = Schema.Struct({
  name: Schema.String,
  kind: Events.StepKind,
  /** `failed`: how it ended, or its job did before it. */
  status: Schema.Literals(["running", "completed", "failed"]),
  /** For `delegate`: the run it started. */
  run: Schema.optional(Schema.String),
  /** For `sleep`: until when (ISO). */
  until: Schema.optional(Schema.String),
  /** How far it is, as it last said, while it runs. */
  progress: Schema.optional(Schema.String),
  /** What it came to, as JSON. */
  value: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
});
export type TimelineStep = typeof TimelineStep.Type;

/** A subagent the harness ran, with its own work as `items`. */
export type TimelineSubagent = {
  readonly id: string;
  /** The tool call that launched it. */
  readonly launch?: string | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly prompt?: string | undefined;
  readonly state: "running" | "idle";
  readonly stopReason?: string | undefined;
  readonly error?: string | undefined;
  readonly items: ReadonlyArray<TimelineItem>;
};

/** A workflow the harness ran, with all of its agents by their `index`. */
export const TimelineWorkflow = Schema.Struct({
  id: Schema.String,
  /** The tool call that launched it. */
  launch: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  phases: Schema.Array(Harness.WorkflowPhase),
  agents: Schema.Array(Harness.WorkflowAgent),
  state: Harness.WorkflowState,
  error: Schema.optional(Schema.String),
  tokens: Schema.optional(Schema.Number),
  toolCalls: Schema.optional(Schema.Number),
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
});
export type TimelineWorkflow = typeof TimelineWorkflow.Type;

/**
 * One thing of a run, under its kind's name: a tool call and a request have a `kind` of their own.
 * An item keeps its place in its list, and is replaced, never changed, when it goes on.
 */
export type TimelineItem =
  | { readonly kind: "message"; readonly message: TimelineMessage }
  | { readonly kind: "reasoning"; readonly reasoning: TimelineReasoning }
  | { readonly kind: "tool"; readonly tool: TimelineToolCall }
  | { readonly kind: "subagent"; readonly subagent: TimelineSubagent }
  | { readonly kind: "workflow"; readonly workflow: TimelineWorkflow }
  | { readonly kind: "plan"; readonly plan: TimelinePlan }
  | { readonly kind: "request"; readonly request: TimelineRequest }
  | { readonly kind: "compaction"; readonly compaction: TimelineCompaction }
  | { readonly kind: "checkpoint"; readonly checkpoint: TimelineCheckpoint }
  | { readonly kind: "steer"; readonly steer: TimelineSteer }
  | { readonly kind: "handoff"; readonly handoff: TimelineHandoff }
  | { readonly kind: "problem"; readonly problem: TimelineProblem }
  | { readonly kind: "step"; readonly step: TimelineStep };

export const TimelineSubagent = Schema.Struct({
  id: Schema.String,
  launch: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String),
  state: Schema.Literals(["running", "idle"]),
  stopReason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  items: Schema.Array(Schema.suspend((): Schema.Codec<TimelineItem> => TimelineItem)),
});

export const TimelineItem: Schema.Codec<TimelineItem> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("message"), message: TimelineMessage }),
  Schema.Struct({ kind: Schema.Literal("reasoning"), reasoning: TimelineReasoning }),
  Schema.Struct({ kind: Schema.Literal("tool"), tool: TimelineToolCall }),
  Schema.Struct({ kind: Schema.Literal("subagent"), subagent: TimelineSubagent }),
  Schema.Struct({ kind: Schema.Literal("workflow"), workflow: TimelineWorkflow }),
  Schema.Struct({ kind: Schema.Literal("plan"), plan: TimelinePlan }),
  Schema.Struct({ kind: Schema.Literal("request"), request: TimelineRequest }),
  Schema.Struct({ kind: Schema.Literal("compaction"), compaction: TimelineCompaction }),
  Schema.Struct({ kind: Schema.Literal("checkpoint"), checkpoint: TimelineCheckpoint }),
  Schema.Struct({ kind: Schema.Literal("steer"), steer: TimelineSteer }),
  Schema.Struct({ kind: Schema.Literal("handoff"), handoff: TimelineHandoff }),
  Schema.Struct({ kind: Schema.Literal("problem"), problem: TimelineProblem }),
  Schema.Struct({ kind: Schema.Literal("step"), step: TimelineStep }),
]);

/** What a thread is told of the runs it started: `prompt` says the same to its agent, as text. */
export const TimelineChildren = Schema.Struct({
  settled: Schema.Array(Events.ChildOutcome),
  asking: Schema.optional(Schema.Array(Events.ChildQuestion)),
});
export type TimelineChildren = typeof TimelineChildren.Type;

/** A run: what was asked, what its agent did about it, and how it ended. */
export const TimelineRun = Schema.Struct({
  run: Schema.String,
  state: Events.RunState,
  /** The preset it runs with, or the job it is, by its name; neither for a run of the plain agent. */
  preset: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  /** Why it runs: a caller's message, another agent's, or what Nest had to tell the thread. */
  origin: Schema.optional(Events.Origin),
  /** The model that answered, or the one trying; for a run no model answered, the last one tried. */
  model: Schema.optional(Models.ModelSelection),
  /** The effort its session runs at, where the harness says. */
  effort: Schema.optional(Schema.String),
  /** The mode the dispatch asked for, then the one the harness says its session is in. */
  mode: Schema.optional(Schema.String),
  /** What it was asked, as text. Its attachments are beside it. */
  prompt: Schema.String,
  attachments: Schema.optional(Schema.Array(Events.Attachment)),
  /** For one that tells its thread of runs it started: how each ended, and what others ask. */
  children: Schema.optional(TimelineChildren),
  /** While it is paused for a usage limit: until when (ISO), where that is known. */
  pausedUntil: Schema.optional(Schema.String),
  items: Schema.Array(TimelineItem),
  text: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  /** What it has used, over its turns. */
  usage: Schema.optional(Events.UsageTotals),
  /** While it runs: what the turns before the one in progress used, which `usage` counts in. */
  usageBefore: Schema.optional(Events.UsageTotals),
  /**
   * While it runs: the `gseq` its turn in progress began at, or was last compacted at. What was
   * told live before it says nothing new.
   */
  usageAfter: Schema.optional(Schema.Int),
  worktree: Schema.optional(Events.WorktreeReport),
  createdAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
});
export type TimelineRun = typeof TimelineRun.Type;

/** A page of a thread's runs, oldest first. */
export const ThreadTimeline = Schema.Struct({
  /** The thread's id. */
  thread: Schema.String,
  title: Schema.String,
  status: Store.ThreadStatus,
  /** How many runs the thread has, on this page or not, without those rolled back. */
  totalRuns: Schema.Int,
  /** Whether there are runs before this page's: they are read with `beforeRun: nextCursor`. */
  hasMore: Schema.Boolean,
  /** Whether there are runs after this page's: a page that takes no new ones. */
  hasNewer: Schema.Boolean,
  nextCursor: Schema.optional(Schema.String),
  /** The tokens in the session's context window, as last told, and its size. */
  contextUsed: Schema.optional(Schema.Number),
  contextSize: Schema.optional(Schema.Number),
  /** The `gseq` of the last stored event folded in: a feed `after` it goes on from here. */
  after: Schema.optional(Schema.Int),
  runs: Schema.Array(TimelineRun),
});
export type ThreadTimeline = typeof ThreadTimeline.Type;

// --- reading events ----------------------------------------------------------------------------

const TimelineEvent = Schema.Union([
  Events.ThreadTitled,
  Events.ThreadRolledBack,
  Events.CheckpointCaptured,
  Events.RunStarted,
  Events.AttemptStarted,
  Events.AttemptFailed,
  Events.RunWaiting,
  Events.RunPaused,
  Events.RunResumed,
  Events.RunSucceeded,
  Events.RunFailed,
  Events.RunCancelled,
  Events.RunInterrupted,
  Events.RequestOpened,
  Events.RequestResolved,
  Events.RequestCancelled,
  Events.ContextHandoff,
  Events.TurnSteered,
  Events.ProblemReported,
  Events.JobStarted,
  Events.StepStarted,
  Events.StepCompleted,
  Events.StepFailed,
  Events.StepProgress,
  Events.TurnStarted,
  Harness.TurnCompleted,
  Harness.SessionUpdated,
  Harness.MessageStarted,
  Harness.MessageDelta,
  Harness.MessageCompleted,
  Harness.ReasoningStarted,
  Harness.ReasoningDelta,
  Harness.ReasoningCompleted,
  Harness.ToolStarted,
  Harness.ToolUpdated,
  Harness.ToolOutputDelta,
  Harness.ToolCompleted,
  Harness.SubagentUpdated,
  Harness.WorkflowUpdated,
  Harness.PlanUpdated,
  Harness.PermissionRequested,
  Harness.PermissionResolved,
  Harness.PermissionCancelled,
  Harness.QuestionRequested,
  Harness.QuestionResolved,
  Harness.QuestionCancelled,
  Harness.CompactionCompleted,
  Harness.Usage,
]);
type TimelineEvent = typeof TimelineEvent.Type;

/** An event the timeline folds; none for any other type, or one this Nest cannot read. */
const readEvent = Schema.decodeUnknownOption(TimelineEvent);

type Of<T extends TimelineEvent["type"]> = Extract<TimelineEvent, { readonly type: T }>;

// --- items -------------------------------------------------------------------------------------

type Items = ReadonlyArray<TimelineItem>;

/** An item of an agent: a subagent by its id, or without one the session's own. */
interface ItemRef {
  readonly item: string;
  readonly agent?: string | undefined;
}

const isItem = (
  known: { readonly id: string; readonly agent?: string | undefined },
  ref: ItemRef,
): boolean => known.id === ref.item && known.agent === ref.agent;

const ofAgent = (agent: string | undefined) => (agent === undefined ? {} : { agent });

/**
 * The items with one replaced: the last, subagents' items among them, for which `change` gives
 * another. None when it gives none for any.
 */
const replaceLast = (
  items: Items,
  change: (item: TimelineItem) => TimelineItem | undefined,
): Items | undefined => {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const changed = item === undefined ? undefined : (change(item) ?? replaceWithin(item, change));
    if (changed !== undefined) {
      return changed === item ? items : items.with(index, changed);
    }
  }
  return undefined;
};

const replaceWithin = (
  item: TimelineItem,
  change: (item: TimelineItem) => TimelineItem | undefined,
): TimelineItem | undefined => {
  if (item.kind !== "subagent") {
    return undefined;
  }
  const items = replaceLast(item.subagent.items, change);
  return items === undefined
    ? undefined
    : items === item.subagent.items
      ? item
      : { kind: "subagent", subagent: { ...item.subagent, items } };
};

/** Changes an agent's own items. A subagent nothing was told of yet is taken to have begun. */
const changeOwn = (items: Items, agent: string | undefined, change: (own: Items) => Items): Items =>
  agent === undefined
    ? change(items)
    : (replaceLast(items, (item) =>
        item.kind === "subagent" && item.subagent.id === agent
          ? { kind: "subagent", subagent: { ...item.subagent, items: change(item.subagent.items) } }
          : undefined,
      ) ?? [
        ...items,
        { kind: "subagent", subagent: { id: agent, state: "running", items: change([]) } },
      ]);

/** When an item began; none for one that does not say, or says when it last changed. */
const beganAt = (item: TimelineItem): string | undefined => {
  switch (item.kind) {
    case "message":
      return item.message.at;
    case "reasoning":
      return item.reasoning.at;
    case "tool":
      return item.tool.startedAt;
    case "workflow":
      return item.workflow.startedAt;
    case "request":
      return item.request.openedAt;
    case "compaction":
      return item.compaction.at;
    case "checkpoint":
      return item.checkpoint.at;
    case "steer":
      return item.steer.at;
    case "handoff":
      return item.handoff.at;
    case "problem":
      return item.problem.at;
    case "step":
      return item.step.startedAt;
    case "subagent":
    case "plan":
      return undefined;
  }
};

/** Adds an item told once it was over: before those that began after it did, where it says when. */
const addBegun = (
  items: Items,
  agent: string | undefined,
  item: TimelineItem,
  startedAt: string | undefined,
): Items =>
  changeOwn(items, agent, (own) => {
    if (startedAt === undefined) {
      return [...own, item];
    }
    const before = own.findLastIndex((each) => (beganAt(each) ?? startedAt) < startedAt);
    const later = own.findIndex(
      (each, index) => index > before && (beganAt(each) ?? startedAt) > startedAt,
    );
    return later === -1 ? [...own, item] : own.toSpliced(later, 0, item);
  });

const addItem = (items: Items, agent: string | undefined, item: TimelineItem): Items =>
  changeOwn(items, agent, (own) => [...own, item]);

/** An item's text, when it is this kind of text. */
const textOf = (item: TimelineItem, kind: "message" | "reasoning"): TimelineMessage | undefined =>
  item.kind === "message" && kind === "message"
    ? item.message
    : item.kind === "reasoning" && kind === "reasoning"
      ? item.reasoning
      : undefined;

const textItem = (kind: "message" | "reasoning", text: TimelineMessage): TimelineItem =>
  kind === "message" ? { kind, message: text } : { kind, reasoning: text };

/**
 * A text with a piece more, where its `offset` (where it starts in the whole) says it goes: a piece
 * of what the text has already is not added again, and one that overlaps its end adds the rest.
 * A piece after a gap (pieces missed) is put after what came: the completed text has the whole.
 * None when it adds nothing.
 */
const joinPiece = (text: string, piece: string, offset: number | undefined): string | undefined => {
  if (piece === "") {
    return undefined;
  }
  if (offset === undefined || offset >= text.length) {
    return text + piece;
  }
  const rest = piece.slice(text.length - offset);
  return rest === "" ? undefined : text + rest;
};

/** A piece of a text, put after those that came, or, with `completed`, the whole of it. */
const writeText = (
  items: Items,
  kind: "message" | "reasoning",
  ref: ItemRef,
  piece: {
    readonly text: string;
    readonly completed: boolean;
    readonly offset?: number | undefined;
    readonly startedAt?: string | undefined;
  },
  at: string,
): Items =>
  replaceLast(items, (item) => {
    const known = textOf(item, kind);
    if (known === undefined || !isItem(known, ref)) {
      return undefined;
    }
    if (piece.completed) {
      return textItem(kind, { ...known, text: piece.text, completed: true });
    }
    // A piece that comes after the whole says nothing new.
    const text = known.completed ? undefined : joinPiece(known.text, piece.text, piece.offset);
    return text === undefined ? item : textItem(kind, { ...known, text });
  }) ??
  addBegun(
    items,
    ref.agent,
    textItem(kind, {
      id: ref.item,
      ...ofAgent(ref.agent),
      text: piece.text,
      completed: piece.completed,
      at: piece.startedAt ?? at,
    }),
    piece.startedAt,
  );

/** Changes a tool call; one nothing was told of yet began now. */
const writeTool = (
  items: Items,
  ref: ItemRef,
  at: string,
  change: (known: TimelineToolCall) => TimelineToolCall,
): Items =>
  replaceLast(items, (item) => {
    if (item.kind !== "tool" || !isItem(item.tool, ref)) {
      return undefined;
    }
    const tool = change(item.tool);
    return tool === item.tool ? item : { kind: "tool", tool };
  }) ??
  addItem(items, ref.agent, {
    kind: "tool",
    tool: change({
      id: ref.item,
      ...ofAgent(ref.agent),
      title: "",
      kind: "other",
      status: "running",
      startedAt: at,
    }),
  });

/** What an event says of a tool call; a later one replaces each thing it says. */
const toldOf = (event: Of<"tool.started"> | Of<"tool.updated"> | Of<"tool.completed">) => ({
  ...(event.title === undefined ? {} : { title: event.title }),
  ...(event.kind === undefined ? {} : { kind: event.kind }),
  ...(!("tool" in event) || event.tool === undefined ? {} : { tool: event.tool }),
  ...(event.input === undefined ? {} : { input: event.input }),
  ...(event.locations === undefined ? {} : { locations: event.locations }),
  ...(event.diffs === undefined ? {} : { diffs: event.diffs }),
  ...(event.content === undefined ? {} : { content: event.content }),
});

const completeTool = (
  known: TimelineToolCall,
  event: Of<"tool.completed">,
  at: string,
): TimelineToolCall => {
  const { outputStream, ...rest } = known;
  return {
    ...rest,
    ...toldOf(event),
    status: event.status,
    ...(event.output !== undefined
      ? { output: event.output }
      : outputStream === undefined
        ? {}
        : { outputStream }),
    completedAt: at,
  };
};

/** The subagent whose own tool call this is; none for one of the session's agent. */
const launcherOf = (items: Items, launch: string): string | undefined => {
  for (const item of items) {
    if (item.kind === "subagent") {
      const { id, items: own } = item.subagent;
      const launcher = own.some((each) => each.kind === "tool" && each.tool.id === launch)
        ? id
        : launcherOf(own, launch);
      if (launcher !== undefined) {
        return launcher;
      }
    }
  }
  return undefined;
};

const writeSubagent = (items: Items, event: Of<"subagent.updated">): Items => {
  const { type: _type, agent, state, ...said } = event;
  return (
    replaceLast(items, (item) => {
      if (item.kind !== "subagent" || item.subagent.id !== agent) {
        return undefined;
      }
      const { stopReason, error, ...rest } = item.subagent;
      // One that works again has not stopped.
      const stopped =
        state === "running"
          ? {}
          : {
              ...(stopReason === undefined ? {} : { stopReason }),
              ...(error === undefined ? {} : { error }),
            };
      return {
        kind: "subagent",
        subagent: { ...rest, ...stopped, ...said, ...(state === undefined ? {} : { state }) },
      };
    }) ??
    addItem(items, said.launch === undefined ? undefined : launcherOf(items, said.launch), {
      kind: "subagent",
      subagent: { id: agent, ...said, state: state ?? "running", items: [] },
    })
  );
};

/** A workflow's agents with those an event has in their places, by `index`. */
const mergeAgents = (
  known: TimelineWorkflow["agents"],
  changed: TimelineWorkflow["agents"],
): TimelineWorkflow["agents"] => {
  const agents = new Map(known.map((agent) => [agent.index, agent]));
  for (const agent of changed) {
    agents.set(agent.index, agent);
  }
  return [...agents.values()].sort((one, other) => one.index - other.index);
};

/** A workflow that ended: none of its agents works on. */
const endWorkflow = (
  workflow: TimelineWorkflow,
  state: TimelineWorkflow["state"],
  at: string,
): TimelineWorkflow => ({
  ...workflow,
  state,
  agents: workflow.agents.map((agent) =>
    agent.state === "running" || agent.state === "queued"
      ? { ...agent, state: "cancelled" }
      : agent,
  ),
  completedAt: at,
});

const writeWorkflow = (items: Items, event: Of<"workflow.updated">, at: string): Items => {
  const { type: _type, workflow: id, phases, agents = [], state, ...said } = event;
  const write = (known: TimelineWorkflow): TimelineItem => {
    const next = {
      ...known,
      ...said,
      phases: phases ?? known.phases,
      agents: mergeAgents(known.agents, agents),
    };
    return {
      kind: "workflow",
      workflow: state === undefined || state === "running" ? next : endWorkflow(next, state, at),
    };
  };
  return (
    replaceLast(items, (item) =>
      item.kind === "workflow" && item.workflow.id === id ? write(item.workflow) : undefined,
    ) ?? [...items, write({ id, phases: [], agents: [], state: "running", startedAt: at })]
  );
};

/** Each agent has one plan, where it first gave it. */
const writePlan = (items: Items, event: Of<"plan.updated">, at: string): Items => {
  const { type: _type, agent, ...said } = event;
  const plan: TimelineItem = { kind: "plan", plan: { ...said, updatedAt: at } };
  return changeOwn(items, agent, (own) => {
    const index = own.findLastIndex((item) => item.kind === "plan");
    return index === -1 ? [...own, plan] : own.with(index, plan);
  });
};

/** A job's step begins, for the first time or again after its process stopped in it. */
const beginStep = (items: Items, event: Of<"step.started">, at: string): Items => {
  const step: TimelineStep = {
    name: event.step,
    kind: event.kind,
    status: "running",
    ...(event.run === undefined ? {} : { run: event.run }),
    ...(event.until === undefined ? {} : { until: event.until }),
    startedAt: at,
  };
  return changeStep(items, event.step, () => step) ?? [...items, { kind: "step", step }];
};

const changeStep = (
  items: Items,
  name: string,
  change: (step: TimelineStep) => TimelineStep,
): Items | undefined =>
  replaceLast(items, (item) =>
    item.kind === "step" && item.step.name === name
      ? { kind: "step", step: change(item.step) }
      : undefined,
  );

const endStep = (
  items: Items,
  name: string,
  end: Pick<TimelineStep, "status" | "value" | "error">,
  at: string,
): Items =>
  changeStep(items, name, ({ progress: _progress, ...step }) => ({
    ...step,
    ...end,
    completedAt: at,
  })) ?? items;

// --- requests ----------------------------------------------------------------------------------

/** The harness's own id of what it asked, which its `permission.*` and `question.*` events name. */
const askedId = (payload: unknown): string | undefined =>
  Predicate.hasProperty(payload, "id") && Predicate.isString(payload.id) ? payload.id : undefined;

/**
 * A request, asked by the harness (`permission.requested`) and, when a caller is to answer it,
 * opened in the store (`request.opened`) under an id of its own: two events, in either order, of
 * one request.
 */
const openRequest = (
  items: Items,
  asked: Pick<TimelineRequest, "id" | "kind" | "payload">,
  at: string,
): Items => {
  const harness = askedId(asked.payload);
  return (
    replaceLast(items, (item) => {
      if (item.kind !== "request" || item.request.kind !== asked.kind) {
        return undefined;
      }
      const { request } = item;
      if (request.id === asked.id) {
        return item;
      }
      if (harness === undefined || askedId(request.payload) !== harness) {
        return undefined;
      }
      // Nest's id is the one it is answered by, whichever came last.
      return asked.id === harness ? item : { kind: "request", request: { ...request, ...asked } };
    }) ?? [...items, { kind: "request", request: { ...asked, status: "open", openedAt: at } }]
  );
};

/** Ends an open request, named by Nest's id or the harness's. The first to end it is the one kept. */
const endRequest = (
  items: Items,
  id: string,
  end: Pick<TimelineRequest, "status" | "response" | "resolvedBy">,
  at: string,
): Items =>
  replaceLast(items, (item) =>
    item.kind === "request" &&
    item.request.status === "open" &&
    (item.request.id === id || askedId(item.request.payload) === id)
      ? { kind: "request", request: { ...item.request, ...end, resolvedAt: at } }
      : undefined,
  ) ?? items;

/** Whether the store has the request: one it has not is the harness's alone. */
const isStored = (request: TimelineRequest): boolean => askedId(request.payload) !== request.id;

/**
 * Whether a request keeps its thread waiting for a caller. An approval the store does not have
 * does not: the access policy answers it at once.
 */
const isWaitedFor = (request: TimelineRequest): boolean =>
  request.status === "open" && (request.kind === "question" || isStored(request));

// --- ends --------------------------------------------------------------------------------------

/**
 * The items with what a turn's end, or the run's, leaves unfinished ended: its tool calls failed,
 * its subagents stopped, and the requests nobody will answer cancelled. A turn's end leaves one
 * the store has to its own event.
 */
const endItems = (items: Items, ended: "turn" | "run", at: string): Items => {
  const next = items.map((item) => endItem(item, ended, at));
  return next.every((item, index) => item === items[index]) ? items : next;
};

const endItem = (item: TimelineItem, ended: "turn" | "run", at: string): TimelineItem => {
  switch (item.kind) {
    case "tool":
      return item.tool.status === "running"
        ? { kind: "tool", tool: { ...item.tool, status: "failed", completedAt: at } }
        : item;
    case "subagent": {
      const { subagent } = item;
      const items = endItems(subagent.items, ended, at);
      if (subagent.state === "running") {
        const stopped = { state: "idle", stopReason: "cancelled" } as const;
        return { kind: "subagent", subagent: { ...subagent, ...stopped, items } };
      }
      return items === subagent.items
        ? item
        : { kind: "subagent", subagent: { ...subagent, items } };
    }
    case "workflow":
      return item.workflow.state === "running"
        ? { kind: "workflow", workflow: endWorkflow(item.workflow, "cancelled", at) }
        : item;
    case "request":
      return item.request.status === "open" && (ended === "run" || !isStored(item.request))
        ? { kind: "request", request: { ...item.request, status: "cancelled", resolvedAt: at } }
        : item;
    case "step":
      return item.step.status === "running" && ended === "run"
        ? { kind: "step", step: { ...item.step, status: "failed", completedAt: at } }
        : item;
    default:
      return item;
  }
};

/** A run as it ended, for the first time it is told. */
const settle = (run: TimelineRun, state: Events.SettledState, at: string): TimelineRun => {
  const { usageBefore: _before, usageAfter: _after, pausedUntil: _until, ...rest } = run;
  return { ...rest, state, items: endItems(run.items, "run", at), completedAt: at };
};

// --- a run -------------------------------------------------------------------------------------

/** The context window as a usage tells it. */
const windowOf = (usage: Events.UsageTotals) => ({
  ...(usage.contextUsed === undefined ? {} : { contextUsed: usage.contextUsed }),
  ...(usage.contextSize === undefined ? {} : { contextSize: usage.contextSize }),
});

/**
 * A run's usage with its turn's so far: each field the event has counts from what the turns
 * before used, so a later event of the same turn replaces the one before it.
 */
const writeUsage = (run: TimelineRun, event: Of<"usage">): TimelineRun => {
  if (event.model !== undefined) {
    // Of a run on another machine: a whole for each model, not a turn's so far.
    return { ...run, usage: Events.addUsage(run.usage, event) };
  }
  const before = run.usageBefore;
  const usage: { -readonly [K in keyof Events.UsageTotals]: Events.UsageTotals[K] } = {
    ...run.usage,
    ...windowOf(event),
  };
  for (const key of Events.TOKEN_KEYS) {
    const value = event[key];
    if (value !== undefined) {
      usage[key] = (before?.[key] ?? 0) + value;
    }
  }
  if (event.cost !== undefined) {
    usage.cost = Events.addUsage(before, { cost: event.cost }).cost;
  }
  return Object.keys(usage).length === 0 ? run : { ...run, usage };
};

const newRun = (
  id: string,
  given: {
    readonly preset?: string | undefined;
    readonly job?: string | undefined;
    readonly origin?: Events.Origin | undefined;
    readonly input: Events.TurnInput;
  },
  at: string,
): TimelineRun => {
  const { input } = given;
  const attachments = History.attachmentsOf(input);
  return {
    run: id,
    state: "queued",
    ...(given.preset === undefined ? {} : { preset: given.preset }),
    ...(given.job === undefined ? {} : { job: given.job }),
    ...(given.origin === undefined ? {} : { origin: given.origin }),
    prompt: History.textOf(input, false),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(input.kind === "children"
      ? {
          children: {
            settled: input.settled,
            ...(input.asking === undefined ? {} : { asking: input.asking }),
          },
        }
      : {}),
    items: [],
    createdAt: at,
  };
};

const writeSession = (run: TimelineRun, event: Of<"session.updated">): TimelineRun => {
  const { effort: before, ...rest } = run;
  const effort = Events.settingsAfter({ effort: before }, event)?.effort;
  return {
    ...rest,
    ...(effort === undefined ? {} : { effort }),
    ...(event.mode === undefined ? {} : { mode: event.mode }),
  };
};

const settleWith = (
  run: TimelineRun,
  event: Of<"run.succeeded"> | Of<"run.failed"> | Of<"run.cancelled"> | Of<"run.interrupted">,
  at: string,
): TimelineRun => {
  const settled = {
    ...settle(run, Events.SETTLED_BY[event.type], at),
    ...(event.type === "run.interrupted" || event.worktree === undefined
      ? {}
      : { worktree: event.worktree }),
  };
  switch (event.type) {
    case "run.succeeded":
      return {
        ...settled,
        text: event.text,
        ...(event.model === undefined ? {} : { model: event.model }),
        ...(event.output === undefined ? {} : { output: event.output }),
        ...(event.usage === undefined ? {} : { usage: event.usage }),
      };
    case "run.failed":
      return { ...settled, error: event.error };
    default:
      return settled;
  }
};

/** The items of a run once an event is folded into them: the same ones when it is none of theirs. */
const writeItems = (items: Items, event: TimelineEvent, at: string): Items => {
  switch (event.type) {
    case "message.started":
      return writeText(items, "message", event, { text: "", completed: false }, at);
    case "message.delta":
    case "reasoning.delta": {
      const kind = event.type === "message.delta" ? "message" : "reasoning";
      const { text, offset } = event;
      return writeText(items, kind, event, { text, completed: false, offset }, at);
    }
    case "message.completed":
      return writeText(items, "message", event, { ...event, completed: true }, at);
    case "reasoning.started":
      return writeText(items, "reasoning", event, { text: "", completed: false }, at);
    case "reasoning.completed":
      return writeText(items, "reasoning", event, { ...event, completed: true }, at);
    case "tool.started":
    case "tool.updated":
      return writeTool(items, event, at, (known) =>
        known.completedAt === undefined ? { ...known, ...toldOf(event) } : known,
      );
    case "tool.output.delta":
      return writeTool(items, event, at, (known) => {
        const stream =
          known.completedAt === undefined
            ? joinPiece(known.outputStream ?? "", event.text, event.offset)
            : undefined;
        return stream === undefined ? known : { ...known, outputStream: stream };
      });
    case "tool.completed":
      return writeTool(items, event, at, (known) => completeTool(known, event, at));
    case "subagent.updated":
      return writeSubagent(items, event);
    case "workflow.updated":
      return writeWorkflow(items, event, at);
    case "plan.updated":
      return writePlan(items, event, at);
    case "permission.requested":
    case "question.requested": {
      const { request } = event;
      const kind = event.type === "question.requested" ? "question" : "approval";
      return openRequest(items, { id: request.id, kind, payload: request }, at);
    }
    case "request.opened": {
      const { request: id, kind, payload } = event;
      return openRequest(items, { id, kind, payload }, at);
    }
    case "permission.resolved":
    case "question.resolved": {
      const end = {
        status: "resolved",
        response: event.type === "question.resolved" ? event.answer : event.decision,
        ...(event.by === undefined ? {} : { resolvedBy: event.by }),
      } as const;
      return endRequest(items, event.request, end, at);
    }
    case "request.resolved": {
      const end = {
        status: "resolved",
        response: event.response,
        ...(event.by === undefined ? {} : { resolvedBy: event.by.label ?? event.by.id }),
      } as const;
      return endRequest(items, event.request, end, at);
    }
    case "permission.cancelled":
    case "question.cancelled":
    case "request.cancelled":
      return endRequest(items, event.request, { status: "cancelled" }, at);
    case "compaction.completed": {
      const { type: _type, ...compaction } = event;
      return [...items, { kind: "compaction", compaction: { ...compaction, at } }];
    }
    case "checkpoint.captured": {
      const { type: _type, run: _run, when, ...said } = event;
      const checkpoint = { ...said, ...(when === undefined ? {} : { phase: when }), at };
      return [...items, { kind: "checkpoint", checkpoint }];
    }
    case "context.handoff": {
      const { type: _type, ...handoff } = event;
      return [...items, { kind: "handoff", handoff: { ...handoff, at } }];
    }
    case "problem.reported": {
      const { type: _type, ...problem } = event;
      return [...items, { kind: "problem", problem: { ...problem, at } }];
    }
    // What a job asks is its request's item.
    case "step.started":
      return event.kind === "ask" ? items : beginStep(items, event, at);
    case "step.progress":
      return (
        changeStep(items, event.step, (step) =>
          step.status === "running" ? { ...step, progress: event.message } : step,
        ) ?? items
      );
    case "step.completed": {
      const value = event.value === undefined ? {} : { value: event.value };
      return endStep(items, event.step, { status: "completed", ...value }, at);
    }
    case "step.failed":
      return endStep(items, event.step, { status: "failed", error: event.error.message }, at);
    case "turn.steered": {
      const attachments = History.attachmentsOf(event.input);
      const steer = {
        ...(event.steer === undefined ? {} : { steer: event.steer }),
        text: History.textOf(event.input, false),
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(event.by === undefined ? {} : { by: event.by }),
        at,
      };
      return [...items, { kind: "steer", steer }];
    }
    // Nothing of a turn goes on after it, nor after the worker that ran it died (`run.resumed`).
    case "turn.completed":
    case "attempt.failed":
    case "run.resumed":
      return endItems(items, "turn", at);
    default:
      return items;
  }
};

/** A run with one of its events more: `gseq` is where it is stored, none for a live one. */
const applyToRun = (
  before: TimelineRun,
  event: TimelineEvent,
  { at, gseq }: { readonly at: string; readonly gseq?: number | undefined },
): TimelineRun => {
  const items = writeItems(before.items, event, at);
  const run = items === before.items ? before : { ...before, items };
  switch (event.type) {
    case "run.succeeded":
    case "run.failed":
    case "run.cancelled":
    case "run.interrupted":
      return settleWith(run, event, at);
    default:
      break;
  }
  // Its row may tell how a run ended before its events do: it stays as it ended.
  if (Events.isSettled(run.state)) {
    return run;
  }
  switch (event.type) {
    case "run.started":
      return event.mode === undefined ? run : { ...run, mode: event.mode };
    case "attempt.started": {
      const { effort: _effort, ...rest } = run;
      return { ...rest, state: "running", model: event.model };
    }
    // The model that failed is the last one tried, until another starts: a run no model could
    // start has one too.
    case "attempt.failed":
      return { ...run, model: event.model };
    case "turn.started":
      return {
        ...run,
        ...(run.usage === undefined ? {} : { usageBefore: run.usage }),
        ...(gseq === undefined ? {} : { usageAfter: gseq }),
      };
    case "compaction.completed":
      return {
        ...run,
        ...(event.afterTokens === undefined
          ? {}
          : { usage: { ...run.usage, contextUsed: event.afterTokens } }),
        ...(gseq === undefined ? {} : { usageAfter: gseq }),
      };
    case "session.updated":
      return writeSession(run, event);
    case "usage":
      return writeUsage(run, event);
    case "job.started":
      return { ...run, state: "running" };
    case "run.waiting":
      return { ...run, state: Events.waitingState(event) };
    case "run.paused":
      return {
        ...run,
        state: "paused",
        ...(event.until === undefined ? {} : { pausedUntil: event.until }),
      };
    case "run.resumed": {
      const { pausedUntil: _until, ...rest } = run;
      return { ...rest, state: "running" };
    }
    default:
      return run;
  }
};

// --- the thread --------------------------------------------------------------------------------

/** What a thread's status is, by the run that holds its slot: its first that has not ended. */
const statusOf = (
  runs: ReadonlyArray<Pick<TimelineRun, "state" | "items">>,
): Store.ThreadStatus => {
  const active = runs.find(({ state }) => !Events.isSettled(state));
  if (active === undefined) {
    const last = runs.at(-1)?.state;
    return last === "failed" || last === "interrupted" ? last : "idle";
  }
  if (active.state === "running" || active.state === "waiting") {
    const waited = active.items.flatMap((item) =>
      item.kind === "request" && isWaitedFor(item.request) ? [item.request.kind] : [],
    );
    return waited.includes("question")
      ? "waiting_question"
      : waited.length > 0
        ? "waiting_approval"
        : active.state;
  }
  return active.state === "waiting_children" || active.state === "paused" ? active.state : "queued";
};

/** The timeline with other runs. An older page cannot tell its thread's status. */
const withRuns = (timeline: ThreadTimeline, runs: ReadonlyArray<TimelineRun>): ThreadTimeline => {
  // The status is as it was given until something it is made of changes: an active run before
  // the page is not seen here.
  const was = statusOf(timeline.runs);
  const now = statusOf(runs);
  return { ...timeline, runs, ...(timeline.hasNewer || was === now ? {} : { status: now }) };
};

const ENDED: ReadonlySet<Store.ThreadStatus> = new Set(["idle", "failed", "interrupted"]);

const addRun = (
  timeline: ThreadTimeline,
  event: Of<"run.started">,
  at: string,
): ThreadTimeline => ({
  ...timeline,
  runs: [
    ...timeline.runs,
    {
      ...newRun(event.run, event, at),
      ...(event.mode === undefined ? {} : { mode: event.mode }),
    },
  ],
  totalRuns: timeline.totalRuns + 1,
  // One dispatched behind a run that has not ended waits for it.
  status: ENDED.has(timeline.status) ? "queued" : timeline.status,
});

/**
 * The context window as the runs left it, the last told of each winning: each run's usage, then
 * a compaction after it ended. A timeline built again without the runs rolled back has the same.
 */
const contextOfRuns = (runs: ReadonlyArray<TimelineRun>): ReturnType<typeof windowOf> => {
  const context: { contextUsed?: number; contextSize?: number } = {};
  for (const run of runs) {
    Object.assign(context, run.usage === undefined ? {} : windowOf(run.usage));
    const compacted = run.items.findLast(
      (item) =>
        item.kind === "compaction" &&
        run.completedAt !== undefined &&
        item.compaction.at >= run.completedAt,
    );
    if (compacted?.kind === "compaction" && compacted.compaction.afterTokens !== undefined) {
      context.contextUsed = compacted.compaction.afterTokens;
    }
  }
  return context;
};

const rollBack = (timeline: ThreadTimeline, event: Of<"thread.rolled_back">): ThreadTimeline => {
  const gone = new Set(event.runs);
  const {
    contextUsed: _used,
    contextSize: _size,
    ...rest
  } = withRuns(
    timeline,
    timeline.runs.filter(({ run }) => !gone.has(run)),
  );
  return {
    ...rest,
    ...contextOfRuns(rest.runs),
    totalRuns: Math.max(0, timeline.totalRuns - gone.size),
  };
};

/** The context window as an event tells it. */
const contextOf = (event: TimelineEvent): ReturnType<typeof windowOf> => {
  switch (event.type) {
    case "usage":
      return windowOf(event);
    case "run.succeeded":
      return event.usage === undefined ? {} : windowOf(event.usage);
    case "compaction.completed":
      return event.afterTokens === undefined ? {} : { contextUsed: event.afterTokens };
    default:
      return {};
  }
};

export interface ApplyOptions {
  /** Whether subagents have their own work as `items`. Default true; give what the build had. */
  readonly includeSubagentItems?: boolean | undefined;
}

/** The types of a session's items, which a subagent's own work comes as, with its `agent`. */
const WORK_TYPES: ReadonlySet<string> = new Set([
  "message.started",
  "message.delta",
  "message.completed",
  "reasoning.started",
  "reasoning.delta",
  "reasoning.completed",
  "tool.started",
  "tool.updated",
  "tool.output.delta",
  "tool.completed",
  "plan.updated",
]);

/**
 * Whether an event is a subagent's own work, not what is told of it (`subagent.updated`), nor a
 * run's (`run.started` names the run's agent).
 */
const isSubagentWork = (event: TimelineEvent): boolean =>
  WORK_TYPES.has(event.type) && "agent" in event && event.agent !== undefined;

/**
 * The run a compaction on the thread's own stream (one asked for between runs) goes with: the
 * last that had started by then. None on a page of older runs, as a newer one may have.
 */
const compactedRun = (timeline: ThreadTimeline, at: string): number =>
  timeline.hasNewer ? -1 : timeline.runs.findLastIndex(({ createdAt }) => createdAt <= at);

/**
 * A thread's timeline with one event more, as the feed gives it: stored or live. Each run and item
 * the event does not touch is the same object as before. A stored event already folded in (by its
 * `gseq`) changes nothing, nor does another thread's. After a rollback
 * (`thread.rolled_back`) a page with a limit is to be read again: what it goes by then may be a run
 * it does not have.
 */
export const applyEvent = (
  timeline: ThreadTimeline,
  event: Events.FeedEvent,
  options: ApplyOptions = {},
): ThreadTimeline => {
  const live = Events.isLive(event);
  if (
    event.thread !== timeline.thread ||
    (!live && timeline.after !== undefined && event.gseq <= timeline.after)
  ) {
    return timeline;
  }
  const read = Option.getOrUndefined(readEvent(event.event));
  const seen: ThreadTimeline = {
    ...timeline,
    ...(live ? {} : { after: event.gseq }),
  };
  if (read === undefined) {
    return seen;
  }
  if (read.type === "thread.titled") {
    return { ...seen, title: read.title };
  }
  if (read.type === "thread.rolled_back") {
    return rollBack(seen, read);
  }
  if (options.includeSubagentItems === false && isSubagentWork(read)) {
    return seen;
  }
  // A checkpoint is on the thread's stream, and names its run; a compaction there goes with the
  // run before it.
  const onThread = event.run === undefined && read.type === "compaction.completed";
  const id = event.run ?? (read.type === "checkpoint.captured" ? read.run : undefined);
  const index = onThread
    ? compactedRun(seen, event.at)
    : seen.runs.findLastIndex(({ run }) => run === id);
  const run = seen.runs[index];
  // A live event still on its way when the run ended says nothing the run's end does not, nor does
  // a turn's usage once the next has begun, or its context was compacted.
  if (
    live &&
    run !== undefined &&
    (Events.isSettled(run.state) || (read.type === "usage" && event.after < (run.usageAfter ?? 0)))
  ) {
    return seen;
  }
  const told: ThreadTimeline = { ...seen, ...contextOf(read) };
  if (run === undefined) {
    return read.type === "run.started" && !told.hasNewer ? addRun(told, read, event.at) : told;
  }
  const changed = applyToRun(run, read, event);
  return changed === run ? told : withRuns(told, told.runs.with(index, changed));
};

// --- a page of the thread ----------------------------------------------------------------------

export interface BuildInput {
  readonly thread: Store.Thread;
  /** Every run of the thread, whichever page is asked for. */
  readonly runs: ReadonlyArray<Store.Run>;
  /**
   * The thread's own events and those of the page's runs, read after `runs`. Those of its other
   * runs may be left out; with them, any page has the thread's latest context window.
   */
  readonly events: ReadonlyArray<Events.FeedEvent>;
  /**
   * How many runs a page has at most: the newest. The newest page has every run that has not ended,
   * whatever the limit. Default: all.
   */
  readonly limit?: number | undefined;
  /** Only runs before this one: another page's `nextCursor`. One the thread has not gives none. */
  readonly beforeRun?: string | undefined;
  /** Whether subagents have their own work as `items`. Default true. */
  readonly includeSubagentItems?: boolean | undefined;
}

/** Where an event comes in the feed: a live one right after the stored one it followed. */
const positionOf = (event: Events.FeedEvent): number =>
  Events.isLive(event) ? event.after + 0.5 : event.gseq;

/** The runs the thread took back, as its events say. */
const rolledBack = (events: ReadonlyArray<Events.FeedEvent>): ReadonlySet<string> =>
  new Set(
    events.flatMap(({ event }) => {
      if (event.type !== "thread.rolled_back") {
        return [];
      }
      const read = Option.getOrUndefined(readEvent(event));
      return read?.type === "thread.rolled_back" ? read.runs : [];
    }),
  );

/**
 * A run as its events fold, completed by what its row says: how it ended, when the events stop
 * before that, and where it is, when they do not have it at all (`told`).
 */
const withRow = (run: TimelineRun, row: Store.Run, told: boolean): TimelineRun => {
  const session = {
    // Its row has the last model that started: its events, one that could not start too.
    ...(run.model === undefined && row.model !== undefined ? { model: row.model } : {}),
    ...(row.settings?.effort === undefined ? {} : { effort: row.settings.effort }),
  };
  if (!Events.isSettled(row.state)) {
    return told
      ? run
      : {
          ...run,
          ...session,
          state: row.state,
          ...(row.pausedUntil === undefined ? {} : { pausedUntil: row.pausedUntil }),
        };
  }
  return {
    ...(Events.isSettled(run.state) ? run : settle(run, row.state, row.endedAt ?? row.updatedAt)),
    ...session,
    ...(row.text === undefined ? {} : { text: row.text }),
    ...(row.output === undefined ? {} : { output: row.output }),
    ...(row.error === undefined ? {} : { error: row.error }),
    ...(row.usage === undefined ? {} : { usage: row.usage }),
    ...(row.worktree === undefined ? {} : { worktree: row.worktree }),
  };
};

/** A run folded from the events that are its own, whichever page it is then on. */
export interface FoldedRun {
  readonly run: TimelineRun;
  /** Whether its events have its start: without it, its row says where it is. */
  readonly told: boolean;
  /** The context window as it left it, and where in the feed it last said so. */
  readonly context: ReturnType<typeof windowOf>;
  readonly contextAt: number;
  /** The `gseq` of its last stored event; 0 for none. */
  readonly after: number;
}

/** The types `contextOf` reads. */
const CONTEXT_TYPES: ReadonlySet<string> = new Set([
  "usage",
  "run.succeeded",
  "compaction.completed",
]);

const inOrder = (events: ReadonlyArray<Events.FeedEvent>): ReadonlyArray<Events.FeedEvent> =>
  events.toSorted((a, b) => positionOf(a) - positionOf(b));

/**
 * A run of a thread, from its row and the events that are its own: those of its stream, its live
 * ones, and those of the thread's stream that go with it (`ownersOf`), in whatever order.
 */
export const foldRun = (
  row: Store.Run,
  events: ReadonlyArray<Events.FeedEvent>,
  options: ApplyOptions = {},
): FoldedRun => {
  let timeline: ThreadTimeline = {
    thread: row.thread,
    title: "",
    status: "idle",
    totalRuns: 1,
    hasMore: false,
    hasNewer: false,
    runs: [newRun(row.id, row, row.createdAt)],
  };
  let told = false;
  let contextAt = 0;
  for (const event of inOrder(events)) {
    told ||= event.event.type === "run.started";
    if (CONTEXT_TYPES.has(event.event.type)) {
      contextAt = positionOf(event);
    }
    timeline = applyEvent(timeline, event, options);
  }
  const [run] = timeline.runs;
  return {
    run: withRow(run ?? newRun(row.id, row, row.createdAt), row, told),
    told,
    context: windowOf(timeline),
    contextAt,
    after: timeline.after ?? 0,
  };
};

/**
 * The events of a thread's own stream that go with a run, by run: its checkpoints, which name it,
 * and a compaction between runs, which goes with the run before it, whichever page that is on.
 */
export const ownersOf = (
  rows: ReadonlyArray<Store.Run>,
  events: ReadonlyArray<Events.FeedEvent>,
): ReadonlyMap<string, ReadonlyArray<Events.FeedEvent>> => {
  const ofThread = rows.toSorted((a, b) => a.gseq - b.gseq);
  const owned = new Map<string, Array<Events.FeedEvent>>();
  const give = (run: string, event: Events.FeedEvent) => {
    const known = owned.get(run);
    if (known === undefined) {
      owned.set(run, [event]);
    } else {
      known.push(event);
    }
  };
  for (const event of events) {
    if (Events.isLive(event) || event.run !== undefined) {
      continue;
    }
    if (event.event.type === "checkpoint.captured") {
      const { run } = event.event;
      if (typeof run === "string") {
        give(run, event);
      }
    } else if (event.event.type === "compaction.completed") {
      const owner = ofThread.findLast(({ gseq }) => gseq < event.gseq);
      if (owner !== undefined) {
        give(owner.id, { ...event, run: owner.id });
      }
    }
  }
  return owned;
};

/** Which of a thread's runs a page has, and what there is around it. */
export const pageOf = (
  input: Pick<BuildInput, "thread" | "runs" | "limit" | "beforeRun">,
  gone: (run: string) => boolean,
) => {
  const { thread, beforeRun, limit } = input;
  const rows = input.runs
    .filter((run) => run.thread === thread.id && !gone(run.id))
    .toSorted((a, b) => a.gseq - b.gseq);
  // A run since rolled back is a cursor still.
  const before =
    beforeRun === undefined
      ? Number.POSITIVE_INFINITY
      : (input.runs.find(({ id }) => id === beforeRun)?.gseq ?? Number.NEGATIVE_INFINITY);
  const older = rows.filter(({ gseq }) => gseq < before);
  const counted =
    limit === undefined ? 0 : Math.max(0, older.length - Math.max(1, Math.floor(limit)));
  // The newest page has every run that has not ended: the thread's status is that of the first.
  const open = rows.findIndex((run) => !Events.isSettled(run.state));
  const start = older.length < rows.length || open === -1 ? counted : Math.min(counted, open);
  return {
    rows,
    page: older.slice(start),
    hasMore: start > 0,
    hasNewer: older.length < rows.length,
  };
};

/**
 * A page of a thread's timeline, from its runs and their events, in whatever order they come.
 * `folded` gives a run folded already, whose events are then not needed.
 */
export const buildTimeline = (
  input: BuildInput,
  folded: (run: Store.Run) => FoldedRun | undefined = () => undefined,
): ThreadTimeline => {
  const { thread } = input;
  const events = input.events.filter((event) => event.thread === thread.id);
  const gone = rolledBack(events);
  const { rows, page, hasMore, hasNewer } = pageOf(input, (run) => gone.has(run));
  const known = new Set(input.runs.map(({ id }) => id));
  const onPage = new Set(page.map(({ id }) => id));
  const owned = ownersOf(
    input.runs.filter((row) => row.thread === thread.id),
    events,
  );

  const byRun = new Map<string, Array<Events.FeedEvent>>();
  /** Those of runs that are not on the page, or that no row has yet, and the thread's own. */
  const others: Array<Events.FeedEvent> = [];
  let after = 0;
  for (const event of events) {
    if (!Events.isLive(event)) {
      after = Math.max(after, event.gseq);
    }
    const { run } = event;
    if (run === undefined || !onPage.has(run)) {
      others.push(event);
      continue;
    }
    const own = byRun.get(run);
    if (own === undefined) {
      byRun.set(run, [event]);
    } else {
      own.push(event);
    }
  }

  const folds = page.map(
    (row) =>
      folded(row) ??
      foldRun(row, [...(byRun.get(row.id) ?? []), ...(owned.get(row.id) ?? [])], input),
  );
  const told = new Set(folds.filter((fold) => fold.told).map(({ run }) => run.run));
  // Each run told the context window after the one before it.
  const context: ReturnType<typeof windowOf> = {};
  for (const fold of folds.toSorted((a, b) => a.contextAt - b.contextAt)) {
    Object.assign(context, fold.context);
  }
  const contextAt = Math.max(0, ...folds.map((fold) => fold.contextAt));
  const first = page[0];
  // What went with a run taken back went with it.
  const back = new Set([...gone].flatMap((run) => owned.get(run)?.map(positionOf) ?? []));
  let timeline: ThreadTimeline = {
    thread: thread.id,
    title: thread.title,
    status: thread.status,
    totalRuns: rows.length,
    hasMore,
    hasNewer,
    ...(hasMore && first !== undefined ? { nextCursor: first.id } : {}),
    ...context,
    runs: folds.map(({ run }) => run),
  };
  for (const event of inOrder(others)) {
    const { run } = event;
    const { type } = event.event;
    if (type === "thread.titled" || (run !== undefined && !gone.has(run) && !known.has(run))) {
      // One of a run dispatched since the rows were read begins it here.
      if (run !== undefined && type === "run.started") {
        told.add(run);
      }
      timeline = applyEvent(timeline, event, input);
    } else if (
      CONTEXT_TYPES.has(type) &&
      (run === undefined ? !back.has(positionOf(event)) : !gone.has(run)) &&
      positionOf(event) > contextAt
    ) {
      const read = Option.getOrUndefined(readEvent(event.event));
      timeline = { ...timeline, ...(read === undefined ? {} : contextOf(read)) };
    }
  }
  after = Math.max(after, ...folds.map((fold) => fold.after));

  // The thread's status is its row's, unless the run that makes it was folded here: its events
  // may have gone on past the row.
  const { runs } = timeline;
  const here = new Map(runs.map((run) => [run.run, run]));
  const every = [
    ...rows.map((row) => here.get(row.id) ?? { run: row.id, state: row.state, items: [] }),
    ...runs.filter(({ run }) => !known.has(run)),
  ];
  const holder = every.find(({ state }) => !Events.isSettled(state)) ?? every.at(-1);
  const isFolded = holder !== undefined && here.has(holder.run) && told.has(holder.run);
  const { after: _after, ...rest } = timeline;
  return {
    ...rest,
    ...(after === 0 ? {} : { after }),
    status: isFolded ? statusOf(every) : thread.status,
  };
};
