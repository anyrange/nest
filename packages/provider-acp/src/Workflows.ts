// Claude Code's workflows, as it tells of them: a script its `Workflow` tool runs in the
// background, with many agents in phases. ACP says nothing of one but the call that launched it, so
// the Claude adapter is asked to pass on the Agent SDK's own messages of its tasks
// (`emitRawSDKMessages`), which are read here.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { WorkflowAgent, WorkflowPhase, WorkflowUpdated } from "@nest/core/Harness";

/** The adapter's notification of an SDK message: ACP's extension methods start with `_`. */
export const SDK_MESSAGE = "_claude/sdkMessage";

/** The SDK messages that tell of workflows, for the adapter's `emitRawSDKMessages`. */
export const MESSAGES = [
  "task_started",
  "task_progress",
  "task_notification",
  "background_tasks_changed",
].map((subtype) => ({ type: "system", subtype }));

/** What Claude Code names a workflow among its tasks. */
const TASK_TYPE = "local_workflow";

/** How long a change in numbers alone (tokens, tool calls) waits for the next one. */
const NUMBERS_WAIT = 2000;

/** The most kept of an agent's prompt, answer or error. */
const MAX_TEXT = 1000;

const text = Schema.optional(Schema.String);
const count = Schema.optional(Schema.Number);

const Phase = Schema.Struct({
  type: Schema.Literal("workflow_phase"),
  index: Schema.Number,
  title: Schema.String,
});

const Agent = Schema.Struct({
  type: Schema.Literal("workflow_agent"),
  index: Schema.Number,
  label: Schema.String,
  state: Schema.String,
  phaseIndex: count,
  cached: Schema.optional(Schema.Boolean),
  model: text,
  attempt: count,
  promptPreview: text,
  resultPreview: text,
  error: text,
  lastToolName: text,
  lastToolSummary: text,
  tokens: count,
  toolCalls: count,
  startedAt: count,
  durationMs: count,
});

const Progress = {
  task_id: Schema.String,
  tool_use_id: text,
  description: text,
  summary: text,
  usage: Schema.optional(Schema.Struct({ total_tokens: count, tool_uses: count })),
  workflow_progress: Schema.optional(Schema.Array(Schema.Unknown)),
};

const Message = Schema.Union([
  Schema.Struct({
    ...Progress,
    subtype: Schema.Literal("task_started"),
    run_id: text,
    task_type: text,
    workflow_name: text,
  }),
  Schema.Struct({ ...Progress, subtype: Schema.Literal("task_progress") }),
  Schema.Struct({
    ...Progress,
    subtype: Schema.Literal("task_notification"),
    status: Schema.String,
  }),
  Schema.Struct({
    subtype: Schema.Literal("background_tasks_changed"),
    tasks: Schema.Array(Schema.Struct({ task_id: Schema.String })),
  }),
]);

const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeAgent = Schema.decodeUnknownOption(Agent);
const decodePhase = Schema.decodeUnknownOption(Phase);

const cut = (value: string) => (value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value);

/** The fields that are there, under their names. */
const present = <T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what is undefined is taken out.
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const stateOf = ({ state, startedAt }: typeof Agent.Type): WorkflowAgent["state"] => {
  switch (state) {
    case "done":
      return "completed";
    case "error":
      return "failed";
    case "queued":
      return "queued";
    // One is `start` as soon as it is scheduled, and has its time once there is room for it.
    case "start":
      return startedAt === undefined ? "queued" : "running";
    default:
      return "running";
  }
};

const agentOf = (agent: typeof Agent.Type): WorkflowAgent => ({
  index: agent.index,
  label: agent.label,
  state: stateOf(agent),
  ...present({
    phase: agent.phaseIndex,
    cached: agent.cached === true ? true : undefined,
    model: agent.model,
    attempt: (agent.attempt ?? 1) > 1 ? agent.attempt : undefined,
    prompt: agent.promptPreview === undefined ? undefined : cut(agent.promptPreview),
    result: agent.resultPreview === undefined ? undefined : cut(agent.resultPreview),
    error: agent.error === undefined ? undefined : cut(agent.error),
    latest:
      agent.lastToolName === undefined
        ? undefined
        : cut([agent.lastToolName, agent.lastToolSummary].filter(Boolean).join(": ")),
    tokens: agent.tokens,
    toolCalls: agent.toolCalls,
    startedAt: agent.startedAt,
    durationMs: agent.durationMs,
  }),
});

interface Workflow {
  readonly run: string | undefined;
  /** What it is, but for its phases and agents. */
  readonly said: Omit<WorkflowUpdated, "type" | "phases" | "agents" | "state">;
  phases: ReadonlyArray<WorkflowPhase>;
  agents: ReadonlyArray<WorkflowAgent>;
  state: Exclude<WorkflowUpdated["state"], undefined>;
  error: string | undefined;
  tokens: number | undefined;
  toolCalls: number | undefined;
  /** Whether any turn was told of it. */
  shown: boolean;
}

/** What the turn in progress was told of a workflow: of an agent, as JSON. */
interface Told {
  readonly agents: Map<number, { readonly state: WorkflowAgent["state"]; readonly json: string }>;
  phases: number;
  at: number;
}

/** A workflow that ended by itself: its agent goes on with a turn of its own, about this run. */
export interface Ended {
  readonly run: string;
}

/** The workflows of one session. */
export interface Workflows {
  /** Takes an SDK message, and gives the workflows it ended whose agent will answer them. */
  readonly read: (message: unknown) => ReadonlyArray<Ended>;
  /** Those at work, in words. */
  readonly running: () => ReadonlyArray<string>;
  /** What a turn has not been told: only what changed, and of one that ended, for the last time. */
  readonly news: (now: number) => ReadonlyArray<WorkflowUpdated>;
  /**
   * A turn begins, which has been told nothing: `news` gives it all of each, but for those that
   * ended since the turn that showed them did.
   */
  readonly retell: () => void;
}

export const make = (): Workflows => {
  const workflows = new Map<string, Workflow>();
  const told = new Map<string, Told>();

  const newsOf = (id: string, workflow: Workflow, now: number): WorkflowUpdated | undefined => {
    const known = told.get(id);
    const before: Told = known ?? { agents: new Map(), phases: 0, at: 0 };
    const changed = workflow.agents.flatMap((agent) => {
      const json = JSON.stringify(agent);
      const last = before.agents.get(agent.index);
      return last?.json === json ? [] : [{ agent, json, moved: last?.state !== agent.state }];
    });
    const phased = workflow.phases.length !== before.phases;
    const ended = workflow.state !== "running";
    // Its numbers change many times a second, and each event is stored.
    const matters = known === undefined || ended || phased || changed.some(({ moved }) => moved);
    if (!matters && (changed.length === 0 || now - before.at < NUMBERS_WAIT)) {
      return undefined;
    }
    for (const { agent, json } of changed) {
      before.agents.set(agent.index, { state: agent.state, json });
    }
    before.phases = workflow.phases.length;
    before.at = now;
    told.set(id, before);
    workflow.shown = true;
    return {
      type: "workflow.updated",
      ...(known === undefined ? workflow.said : { workflow: id }),
      ...(phased ? { phases: workflow.phases } : {}),
      ...(changed.length === 0 ? {} : { agents: changed.map(({ agent }) => agent) }),
      ...(known === undefined || ended ? { state: workflow.state } : {}),
      ...present({
        error: workflow.error,
        tokens: workflow.tokens,
        toolCalls: workflow.toolCalls,
      }),
    };
  };

  return {
    read: (given) => {
      const message = Option.getOrUndefined(decodeMessage(given));
      if (message === undefined) {
        return [];
      }
      if (message.subtype === "background_tasks_changed") {
        // All that is at work, told after each end: one not in it whose end was not told is over.
        const live = new Set(message.tasks.map((task) => task.task_id));
        for (const [id, workflow] of workflows) {
          if (workflow.state === "running" && !live.has(id)) {
            workflow.state = "cancelled";
          }
        }
        return [];
      }
      const id = message.task_id;
      if (message.subtype === "task_started") {
        if (message.task_type !== TASK_TYPE) {
          return [];
        }
        told.delete(id);
        workflows.set(id, {
          run: message.run_id,
          said: {
            workflow: id,
            ...present({
              launch: message.tool_use_id,
              title: message.workflow_name ?? message.description,
              description: message.description,
            }),
          },
          phases: [],
          agents: [],
          state: "running",
          error: undefined,
          tokens: undefined,
          toolCalls: undefined,
          shown: false,
        });
      }
      const workflow = workflows.get(id);
      if (workflow === undefined || workflow.state !== "running") {
        return [];
      }
      workflow.tokens = message.usage?.total_tokens ?? workflow.tokens;
      workflow.toolCalls = message.usage?.tool_uses ?? workflow.toolCalls;
      // Each has all of the phases and agents so far; some messages have only counts, which come
      // again with the next that has them.
      const entries = message.workflow_progress ?? [];
      const phases = entries.flatMap((entry) => Option.toArray(decodePhase(entry)));
      const agents = entries.flatMap((entry) => Option.toArray(decodeAgent(entry)));
      if (phases.length > 0) {
        workflow.phases = phases.map(({ index, title }) => ({ index, title }));
      }
      if (agents.length > 0) {
        workflow.agents = agents.map(agentOf);
      }
      if (message.subtype !== "task_notification") {
        return [];
      }
      workflow.state =
        message.status === "completed"
          ? "completed"
          : message.status === "failed"
            ? "failed"
            : "cancelled";
      if (workflow.state === "failed" && message.summary !== undefined) {
        workflow.error = cut(message.summary);
      }
      // One that was stopped is not answered.
      return workflow.state === "cancelled" ? [] : [{ run: workflow.run ?? id }];
    },
    running: () =>
      [...workflows.values()].flatMap(({ state, said }) =>
        state === "running" ? [`workflow ${said.title ?? said.workflow}`] : [],
      ),
    news: (now) =>
      [...workflows].flatMap(([id, workflow]) => {
        const news = newsOf(id, workflow, now);
        if (workflow.state !== "running") {
          workflows.delete(id);
          told.delete(id);
        }
        return news === undefined ? [] : [news];
      }),
    retell: () => {
      told.clear();
      for (const [id, { state, shown }] of workflows) {
        if (shown && state !== "running") {
          workflows.delete(id);
        }
      }
    },
  };
};
