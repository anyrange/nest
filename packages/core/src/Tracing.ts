// What a run is as spans, by OpenTelemetry's conventions for `gen_ai` and Nest's own names. They are
// made on Effect's `Tracer`: with none given, a run has its trace recorded and nothing more is done.
//
// A run's trace outlives its process: `run.started` has the span that caused it (`Events.Trace`), and
// the worker opens each stretch of the run (`nest.run`) beneath that one. So a tree of runs is one
// trace, through waits, restarts and machines. A run that waits has no span open: what it waited
// for is told as it goes on (`waited`), with the times the store has.
import { randomBytes } from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import { Recorder } from "./Observability.ts";
import { redact } from "./Redact.ts";
import type * as Store from "./Store.ts";
import * as UsageReport from "./UsageReport.ts";

/**
 * Whether spans hold what was said: messages, and what tools were given and answered. `none` keeps
 * it out, `redacted` takes out what looks like a credential, `full` has it as it was.
 */
export type CaptureContent = "none" | "redacted" | "full";

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- what a span's attributes are to Effect's Tracer.
export type Attributes = Readonly<Record<string, unknown>>;

/** The most of one text a span holds. */
const MAX_CONTENT = 32 * 1024;

// --- the run a span is of ------------------------------------------------------------------------

interface Subject {
  /** What every span of the run has. */
  readonly attributes: Attributes;
  readonly capture: CaptureContent;
  /** What the run's own spans are beneath. */
  readonly trace?: Tracer.AnySpan | undefined;
}

/** The run the spans made here are of, given to all that works for it. */
export const Subject = Context.Reference<Subject>("nest/Tracing/Subject", {
  defaultValue: () => ({ attributes: {}, capture: "none" }),
});

/** `Effect.withSpan`, with the attributes of the run it is of. */
export const withSpan =
  (name: string, attributes: Attributes = {}, parent?: Tracer.AnySpan) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Subject, (subject) =>
      Effect.withSpan(effect, name, {
        attributes: { ...subject.attributes, ...attributes },
        ...(parent === undefined ? {} : { parent }),
      }),
    );

/** Adds to the span in progress what it is, and the run it is of. */
export const annotate = (attributes: Attributes): Effect.Effect<void> =>
  Effect.flatMap(Subject, (subject) =>
    Effect.annotateCurrentSpan({ ...subject.attributes, ...attributes }),
  );

/**
 * What has another fiber's work traced as if it were done here, whatever runtime it is in: a
 * harness may answer from one of its own, which has not this one's tracer.
 */
export const within = Effect.gen(function* () {
  const tracer = yield* Tracer.Tracer;
  const span = yield* Effect.option(Effect.currentParentSpan);
  const subject = yield* Subject;
  const recorder = yield* Recorder;
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    (Option.isNone(span) ? effect : Effect.withParentSpan(effect, span.value)).pipe(
      Effect.provideService(Subject, subject),
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provideService(Recorder, recorder),
    );
});

/** Whether anything takes spans: without it, those that only tell of a run are not made. */
export const isOn = Effect.map(Tracer.Tracer, (tracer) => tracer !== Tracer.nativeTracer);

/** A text as a span holds it. */
const contentOf = (capture: CaptureContent, whole: string): string => {
  // Cut last: half of a credential no longer looks like one.
  const text = capture === "redacted" ? redact(whole) : whole;
  return text.length > MAX_CONTENT ? `${text.slice(0, MAX_CONTENT)}…` : text;
};

/** What of a tool's `value` a span holds under `key`: nothing, where content is not captured. */
const valueIn = (capture: CaptureContent, key: string, value: unknown): Attributes =>
  capture === "none" || value === undefined
    ? {}
    : { [key]: contentOf(capture, typeof value === "string" ? value : JSON.stringify(value)) };

/** What was said, as `gen_ai` has messages. */
const messageIn = (
  capture: CaptureContent,
  key: string,
  role: "user" | "assistant",
  text: string | undefined,
): Attributes =>
  capture === "none" || text === undefined
    ? {}
    : {
        [key]: JSON.stringify([
          { role, parts: [{ type: "text", content: contentOf(capture, text) }] },
        ]),
      };

const annotateContent = (
  attributes: (capture: CaptureContent) => Attributes,
): Effect.Effect<void> =>
  Effect.flatMap(Subject, ({ capture }) =>
    capture === "none" ? Effect.void : Effect.annotateCurrentSpan(attributes(capture)),
  );

/** Adds what a turn was asked, or answered, to its span, where content is captured. */
export const asked = (text: string) =>
  annotateContent((capture) => messageIn(capture, "gen_ai.input.messages", "user", text));
export const answered = (text: string) =>
  annotateContent((capture) => messageIn(capture, "gen_ai.output.messages", "assistant", text));

/**
 * The span of a call one of Nest's tools answers. It fails with an answer that is an error, though
 * the call is answered all the same: what was wrong is content.
 */
export const toolSpan =
  (tool: string, input: unknown) =>
  <R>(answer: Effect.Effect<Harness.Outcome, never, R>): Effect.Effect<Harness.Outcome, never, R> =>
    Effect.gen(function* () {
      const { capture } = yield* Subject;
      /** An answer that is an error, which its span's failure does not carry. */
      let refused: Harness.Outcome | undefined;
      const answered = Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan(valueIn(capture, "gen_ai.tool.call.arguments", input));
        const outcome = yield* answer;
        const { text, structured, isError } = outcome;
        yield* Effect.annotateCurrentSpan(
          valueIn(capture, "gen_ai.tool.call.result", structured ?? text),
        );
        if (isError) {
          refused = outcome;
          yield* Effect.annotateCurrentSpan("error.type", TOOL_ERROR);
          return yield* toolFailed(tool);
        }
        return outcome;
      }).pipe(
        withSpan(`execute_tool ${tool}`, {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": tool,
        }),
      );
      return yield* Effect.catch(answered, (error) =>
        refused === undefined ? Effect.die(error) : Effect.succeed(refused),
      );
    });

const attributesOf = (run: Store.Run): Attributes => {
  const actor = run.origin.kind === "caller" ? run.origin.actor : undefined;
  return {
    "nest.run.id": run.id,
    "nest.project": run.project,
    "gen_ai.conversation.id": run.thread,
    ...(actor?.kind === "user" ? { "user.id": actor.id } : {}),
  };
};

/** A model, as spans have it. */
export const modelAttributes = (model: Models.ModelRef | Models.ModelSelection): Attributes => ({
  "gen_ai.provider.name": model.provider,
  "gen_ai.request.model": model.model ?? Models.DEFAULT,
  ...Object.fromEntries(
    Object.entries(model.options ?? {}).map(([name, value]) => [
      `nest.model.options.${name}`,
      value,
    ]),
  ),
});

// --- a run's trace -------------------------------------------------------------------------------

/**
 * The trace of a run about to be written: the span it is written in, if that is of the trace of the
 * run that caused it, else that run's. One a caller dispatched is in the caller's trace; one of a
 * schedule no run made begins its own.
 */
export const traceFor = Effect.fnUntraced(function* (
  tx: Pick<Store.Reads, "runs">,
  origin: Events.Origin,
): Effect.fn.Return<Events.Trace, Store.StoreError> {
  const causedBy = Events.causeOf(origin);
  const cause =
    causedBy === undefined ? undefined : Option.getOrUndefined(yield* tx.runs.get(causedBy))?.trace;
  const span = Option.getOrUndefined(yield* Effect.option(Effect.currentParentSpan));
  const isCurrent =
    cause === undefined ? origin.kind === "caller" : cause.traceId === span?.traceId;
  if (span !== undefined && isCurrent) {
    return {
      // One of a library that has 64 bits of it.
      traceId: span.traceId.padStart(32, "0"),
      spanId: span.spanId,
      ...(span.sampled ? {} : { sampled: false }),
    };
  }
  return (
    cause ?? { traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex") }
  );
});

/** One stretch of a run, from when a worker took it to when it ended or began to wait. */
export const runSpan =
  (
    run: Store.Run,
    capture: CaptureContent,
    /** All that the store has of it so far. */
    events: Effect.Effect<ReadonlyArray<Events.Stored>, Store.StoreError>,
  ) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const attributes = attributesOf(run);
      const parent = run.trace === undefined ? undefined : Tracer.externalSpan(run.trace);
      const spanned = work.pipe(
        Effect.withSpan("nest.run", {
          ...(parent === undefined ? { root: true } : { parent }),
          attributes: {
            ...attributes,
            ...(run.job === undefined ? { "gen_ai.operation.name": "invoke_agent" } : {}),
            ...(run.preset === undefined ? {} : { "nest.preset": run.preset }),
            ...(run.job === undefined ? {} : { "nest.job": run.job }),
            "nest.run.origin": run.origin.kind,
            "nest.run.root": run.rootRun,
            "nest.run.depth": run.depth,
            ...(run.startedAt === undefined ? {} : { "nest.run.resumed": true }),
          },
        }),
      );
      return (run.startedAt === undefined ? spanned : Effect.andThen(waited(events), spanned)).pipe(
        Effect.provideService(Subject, { attributes, capture, trace: parent }),
      );
    });

/**
 * A span of what is over, with the times it had: in milliseconds since the epoch. It is beside its
 * run's, not beneath the one in progress, which may have begun after it.
 */
export const tell = (options: {
  readonly name: string;
  readonly start: number;
  readonly end?: number;
  readonly attributes?: Attributes;
  /** What went wrong, where it did. */
  readonly error?: Failed | undefined;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!(yield* isOn)) {
      return;
    }
    const tracer = yield* Tracer.Tracer;
    const { attributes, trace } = yield* Subject;
    const now = yield* Clock.currentTimeNanos;
    const parent = Option.fromUndefinedOr(trace);
    const span = spanOf(tracer, options.name, parent, nanosOf(options.start), {
      ...attributes,
      ...options.attributes,
    });
    end(span, options.end === undefined ? now : nanosOf(options.end), options.error);
  });

/** Tells of what a run waited for, as it goes on: from the last event of it that said so. */
const waited = (
  events: Effect.Effect<ReadonlyArray<Events.Stored>, Store.StoreError>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!(yield* isOn)) {
      return;
    }
    const log = yield* events;
    const resumed = log.findLast(({ event }) => event.type === "run.resumed");
    const began = log.findLast(({ event }) => WAITS.has(event.type));
    if (resumed === undefined || began === undefined || began.gseq > resumed.gseq) {
      return;
    }
    // Resumed since for another reason: that wait has been told of.
    const since = log.find(({ event, gseq }) => event.type === "run.resumed" && gseq > began.gseq);
    if (since !== resumed) {
      return;
    }
    const { event } = began;
    yield* tell({
      name: "nest.wait",
      start: Date.parse(began.at),
      end: Date.parse(resumed.at),
      attributes: { "nest.wait.for": waitsFor(event) },
    });
  }).pipe(Effect.ignore);

const WAITS = new Set(["run.waiting", "run.paused"]);

const hasSome = (value: unknown) => Array.isArray(value) && value.length > 0;

const waitsFor = (event: Events.Fields): string =>
  event.type === "run.paused"
    ? "limit"
    : hasSome(event["targets"])
      ? "runs"
      : hasSome(event["requests"])
        ? "request"
        : hasSome(event["signals"])
          ? "signal"
          : "time";

// --- a turn --------------------------------------------------------------------------------------

/** Something an agent used failed: what its span ends with. */
export class Failed extends Schema.TaggedError<Failed>()("nest/Tracing/Failed", {
  /** The span's `error.type`. */
  kind: Schema.String,
  message: Schema.String,
}) {
  /** What it goes by where errors are told apart: what failed, not that Nest told of it. */
  override get name(): string {
    return this.kind;
  }
}

/** With no stack: it is made where it was heard of, which says nothing of where it went wrong. */
const failed = (kind: string, message: string): Failed =>
  Object.assign(new Failed({ kind, message }), { stack: "" });

const TOOL_ERROR = "tool_error";
const toolFailed = (tool: string) => failed(TOOL_ERROR, `${tool} failed`);

const spanOf = (
  tracer: Tracer.Tracer,
  name: string,
  parent: Option.Option<Tracer.AnySpan>,
  startTime: bigint,
  attributes: Attributes,
): Tracer.Span => {
  const span = tracer.span({
    name,
    parent,
    annotations: Context.empty(),
    links: [],
    startTime,
    kind: "internal",
    root: Option.isNone(parent),
    sampled: Option.match(parent, { onNone: () => true, onSome: ({ sampled }) => sampled }),
  });
  for (const [key, value] of Object.entries(attributes)) {
    span.attribute(key, value);
  }
  return span;
};

const end = (span: Tracer.Span, at: bigint, error?: Failed): void => {
  if (error !== undefined) {
    span.attribute("error.type", error.kind);
  }
  span.end(at, error === undefined ? Exit.void : Exit.fail(error));
};

const nanosOf = (millis: number): bigint => BigInt(Math.trunc(millis)) * 1_000_000n;

interface OpenWorkflow {
  readonly startedAt: bigint;
  title: string | undefined;
  state: string;
  error: string | undefined;
  readonly parent: Tracer.AnySpan;
  readonly phases: Map<number, string>;
  readonly agents: Map<number, Harness.WorkflowAgent>;
}

/** The spans of what an agent does in a turn, from what its harness says of it. */
export interface TurnSpans {
  readonly observe: (event: Harness.SessionEvent) => void;
  /** Ends what is still open, as the turn's end leaves it. */
  readonly end: Effect.Effect<void>;
}

/**
 * Follows a turn whose span is the current one. `isOurs` is of Nest's own tools, whose calls have
 * their span where Nest answers them.
 */
export const turnSpans = (
  isOurs: (call: { readonly title: string; readonly tool?: string | undefined }) => boolean,
): Effect.Effect<TurnSpans | undefined> =>
  Effect.gen(function* () {
    const current = yield* Effect.option(Effect.currentParentSpan);
    if (Option.isNone(current) || !(yield* isOn)) {
      return undefined;
    }
    const turn = current.value;
    const clock = yield* Clock.Clock;
    const tracer = yield* Tracer.Tracer;
    const { attributes, capture } = yield* Subject;
    const tools = new Map<
      string,
      { readonly span: Tracer.Span; readonly tool: string; input: unknown }
    >();
    const agents = new Map<string, Tracer.Span>();
    const workflows = new Map<string, OpenWorkflow>();
    let usage: Partial<typeof Harness.Usage.Type> = {};

    const begin = (name: string, parent: Tracer.AnySpan, at: bigint, own: Attributes) =>
      spanOf(tracer, name, Option.some(parent), at, { ...attributes, ...own });
    /** What an event of a subagent's is beneath. */
    const parentOf = (agent: string | undefined): Tracer.AnySpan =>
      (agent === undefined ? undefined : agents.get(agent)) ?? turn;

    const endTool = (
      item: string,
      at: bigint,
      last: { readonly output?: unknown; readonly failed?: boolean },
    ) => {
      const open = tools.get(item);
      if (open === undefined) {
        return;
      }
      tools.delete(item);
      for (const [key, value] of Object.entries({
        ...valueIn(capture, "gen_ai.tool.call.arguments", open.input),
        ...valueIn(capture, "gen_ai.tool.call.result", last.output),
      })) {
        open.span.attribute(key, value);
      }
      end(open.span, at, last.failed === true ? toolFailed(open.tool) : undefined);
    };

    /** A workflow's phases and agents, all told once it has ended, with the times it gave. */
    const endWorkflow = (id: string, workflow: OpenWorkflow, at: bigint) => {
      workflows.delete(id);
      const name = workflow.title ?? id;
      const own = { "nest.workflow.name": name };
      const whole = begin("nest.workflow", workflow.parent, workflow.startedAt, own);
      const timesOf = (agent: Harness.WorkflowAgent) => {
        const start = agent.startedAt === undefined ? workflow.startedAt : nanosOf(agent.startedAt);
        const until = agent.durationMs === undefined ? at : start + nanosOf(agent.durationMs);
        return { start, until: agent.cached === true ? start : until };
      };
      const all = [...workflow.agents.values()].filter(({ state }) => state !== "queued");
      const tellAgents = (parent: Tracer.AnySpan, of: ReadonlyArray<Harness.WorkflowAgent>) => {
        for (const agent of of) {
          const { start, until } = timesOf(agent);
          const span = begin("nest.workflow.agent", parent, start, {
            ...own,
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": agent.label,
            ...(agent.model === undefined ? {} : { "gen_ai.request.model": agent.model }),
            ...(agent.cached === true ? { "nest.workflow.cached": true } : {}),
            ...(agent.tokens === undefined ? {} : { "nest.workflow.tokens": agent.tokens }),
            ...messageIn(capture, "gen_ai.input.messages", "user", agent.prompt),
            ...messageIn(capture, "gen_ai.output.messages", "assistant", agent.result),
          });
          end(
            span,
            until,
            agent.state === "failed"
              ? failed("workflow_agent", agent.error ?? "failed")
              : undefined,
          );
        }
      };
      for (const [index, title] of workflow.phases) {
        const within = all.filter(({ phase }) => phase === index);
        if (within.length === 0) {
          continue;
        }
        const times = within.map(timesOf);
        const earliest = times.reduce((a, { start }) => (start < a ? start : a), at);
        const latest = times.reduce((a, { until }) => (until > a ? until : a), earliest);
        const phase = begin("nest.workflow.phase", whole, earliest, {
          ...own,
          "nest.workflow.phase": title,
        });
        tellAgents(phase, within);
        end(phase, latest);
      }
      tellAgents(
        whole,
        all.filter(({ phase }) => phase === undefined || !workflow.phases.has(phase)),
      );
      end(
        whole,
        at,
        workflow.state === "failed"
          ? failed("workflow", workflow.error ?? `${name} failed`)
          : undefined,
      );
    };

    const take = (event: Harness.SessionEvent, at: bigint): void => {
      switch (event.type) {
        case "tool.started": {
          if (isOurs(event)) {
            return;
          }
          const tool = event.tool ?? event.kind;
          const span = begin(`execute_tool ${tool}`, parentOf(event.agent), at, {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": tool,
            "gen_ai.tool.call.id": event.item,
          });
          tools.set(event.item, { span, tool, input: event.input });
          return;
        }
        case "tool.updated": {
          const open = tools.get(event.item);
          if (open !== undefined && event.input !== undefined) {
            open.input = event.input;
          }
          return;
        }
        case "tool.completed":
          return endTool(event.item, at, {
            output: event.output,
            failed: event.status === "failed",
          });
        case "subagent.updated": {
          const open = agents.get(event.agent);
          if (open === undefined) {
            if (event.state === "idle") {
              return;
            }
            const launch = event.launch === undefined ? undefined : tools.get(event.launch)?.span;
            const span = begin("nest.subagent", launch ?? turn, at, {
              "gen_ai.operation.name": "invoke_agent",
              ...(event.title === undefined ? {} : { "gen_ai.agent.name": event.title }),
              ...messageIn(capture, "gen_ai.input.messages", "user", event.prompt),
            });
            agents.set(event.agent, span);
          } else if (event.state === "idle") {
            agents.delete(event.agent);
            end(
              open,
              at,
              event.stopReason === "error"
                ? failed("subagent", event.error ?? "failed")
                : undefined,
            );
          }
          return;
        }
        case "workflow.updated": {
          const launch = event.launch === undefined ? undefined : tools.get(event.launch)?.span;
          const workflow = workflows.get(event.workflow) ?? {
            startedAt: at,
            title: undefined,
            state: "running",
            error: undefined,
            parent: launch ?? turn,
            phases: new Map(),
            agents: new Map(),
          };
          workflows.set(event.workflow, workflow);
          workflow.title = event.title ?? workflow.title;
          workflow.state = event.state ?? workflow.state;
          workflow.error = event.error ?? workflow.error;
          for (const { index, title } of event.phases ?? []) {
            workflow.phases.set(index, title);
          }
          for (const agent of event.agents ?? []) {
            workflow.agents.set(agent.index, agent);
          }
          if (workflow.state !== "running") {
            endWorkflow(event.workflow, workflow, at);
          }
          return;
        }
        case "usage":
          usage = { ...usage, ...event };
          return;
        default:
          return;
      }
    };

    return {
      observe: (event) => take(event, clock.currentTimeNanosUnsafe()),
      end: Effect.suspend(() => {
        const at = clock.currentTimeNanosUnsafe();
        for (const [id, workflow] of workflows) {
          endWorkflow(id, workflow, at);
        }
        for (const item of tools.keys()) {
          tools.get(item)?.span.attribute("nest.interrupted", true);
          endTool(item, at, {});
        }
        for (const span of agents.values()) {
          span.attribute("nest.interrupted", true);
          end(span, at);
        }
        agents.clear();
        return Effect.annotateCurrentSpan(usageAttributes(usage));
      }),
    };
  });

/** Its input has the cached in it, as OpenTelemetry says, whichever way its harness counts. */
const usageAttributes = (usage: Partial<typeof Harness.Usage.Type>): Attributes => {
  const { outputTokens, cachedReadTokens, cachedWriteTokens, reasoningTokens, cost } = usage;
  return Object.fromEntries(
    Object.entries({
      "gen_ai.usage.input_tokens": UsageReport.allInputOf(usage),
      "gen_ai.usage.output_tokens": outputTokens,
      "gen_ai.usage.cache_read.input_tokens": cachedReadTokens,
      "gen_ai.usage.cache_creation.input_tokens": cachedWriteTokens,
      "gen_ai.usage.reasoning.output_tokens": reasoningTokens,
      "gen_ai.usage.cost": cost?.currency === "USD" ? cost.amount : undefined,
    }).filter(([, value]) => value !== undefined),
  );
};
