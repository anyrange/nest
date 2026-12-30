// How the worker runs a run: its workspace, its thread's history, a session on the first model of
// its list that can answer (sessions are kept per thread between runs), each turn's events
// written to the store as they come, the result taken and checked, and a pause when every model
// is cooling after a usage limit. What it returns is the answer, or the time to resume at; the
// worker settles the run.
import { existsSync } from "node:fs";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as Access from "./Access.ts";
import * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
import type * as Attachments from "./Attachments.ts";
import * as Checkpoints from "./Checkpoints.ts";
import * as Commands from "./Commands.ts";
import * as Delegation from "./Delegation.ts";
import { definedOf } from "./definedOf.ts";
import { withCauses } from "./errorText.ts";
import { InvalidDispatch, NoResult, ThreadError, UnsupportedCapability } from "./Errors.ts";
import type { RunError } from "./Errors.ts";
import * as Budget from "./Budget.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Handoff from "./Handoff.ts";
import * as History from "./History.ts";
import * as Limits from "./Limits.ts";
import * as Metrics from "./Metrics.ts";
import * as Models from "./Models.ts";
import { accessOf, accessPolicy, holdingOf, isOurs, realOf } from "./Policy.ts";
import type { ArmedWait, Interrupt, Runtime } from "./Runtime.ts";
import * as Schemas from "./Schemas.ts";
import * as Skills from "./Skills.ts";
import type * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import * as Tool from "./Tool.ts";
import * as Tracing from "./Tracing.ts";
import * as Toolkit from "./Toolkit.ts";
import * as ToolHost from "./ToolHost.ts";
import * as Workspace from "./Workspace.ts";

// Harnesses list MCP tools under their own names, such as `mcp__nest__submit_result`.
const RESULT_INSTRUCTIONS = `When you are done, call the \`${Tool.SUBMIT_RESULT}\` tool (listed as \`mcp__nest__${Tool.SUBMIT_RESULT}\` or \`nest/${Tool.SUBMIT_RESULT}\` on some harnesses) with your result. That call is your answer: what you write after it is not read. If it answers with errors, correct them and call it again.`;

const RESULT_REMINDER = `You ended your turn without calling the \`${Tool.SUBMIT_RESULT}\` tool, so your answer was not received. Call it now with your result: it is Nest's MCP tool, listed as \`mcp__nest__${Tool.SUBMIT_RESULT}\` on some harnesses.`;

/** What the agent is told when its check rejected its result. */
const checkFailures = (failures: ReadonlyArray<string>, native: boolean) =>
  `Your result was checked, and these need fixing:\n${failures.map((failure) => `- ${failure}`).join("\n")}\n${native ? "Answer again with the whole corrected result." : `Call \`${Tool.SUBMIT_RESULT}\` again with the whole corrected result.`}`;

const ReportedProblem = Schema.Struct({
  problem: Schema.String.check(Schema.isMinLength(1)),
  details: Schema.optional(Schema.String),
});

const REPORT_PROBLEM_DESCRIPTION =
  "Report a problem with your task or your environment to the people who run you: a file or tool you need is missing, a credential fails, a command or tool gives nothing or the wrong thing, or the task cannot be done as asked. It is recorded with the run and does not end your turn: after it, go on as far as you can.";

/** A duration in words: `30 minutes`, `1 hour 30 minutes`, `45 seconds`. */
const inWords = (millis: number): string => {
  const total = Math.max(1, Math.round(millis / 1000));
  const parts = [
    [Math.floor(total / 3600), "hour"],
    [Math.floor((total % 3600) / 60), "minute"],
    [total % 60, "second"],
  ] as const;
  return parts
    .values()
    .filter(([count]) => count > 0)
    .map(([count, unit]) => `${count} ${unit}${count === 1 ? "" : "s"}`)
    .toArray()
    .join(" ");
};

/** The sentence that starts a turn's first message: its time limit and when it started. */
const timeLimitLine = (startedAt: number, limitMillis: number): string =>
  `You have ${inWords(limitMillis)} for this message: it started at ${new Date(startedAt).toISOString()}, and the turn is stopped at ${new Date(startedAt + limitMillis).toISOString()}.`;

/** What the host knows of the moment, as the message it was given with starts with it. */
const contextBlock = (context: string): string =>
  [
    "<context>",
    "What the application knows of the moment: facts to use, not a request.",
    "",
    context.replaceAll("</context>", "</ context>"),
    "</context>",
  ].join("\n");

/**
 * How long the whole handshake of an interrupt may take, the harness's answer to the ask
 * included, before the turn is stopped.
 */
const INTERRUPT_GRACE = Duration.seconds(20);

/** How long the end of a stopped turn's message may take to be written. */
const FLUSH_TIMEOUT = Duration.seconds(5);

/**
 * The largest input of a permission request a caller is asked about, as JSON: one larger cannot
 * be inspected, and is refused rather than shown cut.
 */
const MAX_APPROVAL_INPUT = 256 * 1024;

/**
 * The repository that holds a directory's checkpoint refs: its main working tree, or the bare
 * repository its worktree was made from. Its worktree may be gone when its checkpoints go.
 */
const repositoryOf = (dir: string) =>
  Workspace.sharedRepository(dir).pipe(
    Effect.map(({ repository }) => repository),
    Effect.orElseSucceed(() => undefined),
  );

/** Whether `file` is `dir` or inside it; a path that could not be resolved is not. */
const isInside = (file: string | undefined, dir: string | undefined): boolean => {
  if (file === undefined || dir === undefined) {
    return false;
  }
  const relative = NodePath.relative(dir, file);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

/** A message that is a harness's command (`/compact`): nothing may come before it. */
const isSlashCommand = (input: Events.TurnInput): boolean =>
  input.kind === "message" && input.text.startsWith("/");

/** How long a session may take to copy itself. */
const FORK_TIMEOUT = Duration.minutes(1);

/** Before the message of a run picked up after its worker died in the middle of its turn. */
const RESUMED_NOTE =
  "Your answer to the message below was cut off: the process running you stopped. Answer it again from the start; anything you did before may already show in the workspace.";

/** Before the message of a turn whose model failed in the middle of it, for whichever goes on. */
const unfinishedNote = (model: string, reason: string) =>
  `The message below was being answered by ${model}, which did not finish: ${reason} Go on from what it did: that may already show in the workspace.`;

/**
 * How long at most a session is kept from being closed as idle for what its agent left running:
 * a server it started and forgot would keep it for good.
 */
const MAX_BACKGROUND = Duration.toMillis(Duration.hours(12));

/** How long after it could not be given a run of its own an agent's turn is looked at again. */
const BACKGROUND_RETRY = Duration.millis(250);

/** How long one of Nest's tools, called in a turn no run has taken yet, waits for one that does. */
const ADOPT_WAIT = Duration.seconds(30);

/** What a run its agent began by itself takes, for when its session is gone and it must be told. */
const backgroundText = (ended: ReadonlyArray<string>): string =>
  ended.length === 0
    ? "Something you left waiting in the background came. Go on from there."
    : `What you left running in the background has ended:\n${ended.map((what) => `- ${what}`).join("\n")}\nLook at what came of it, and go on from there.`;

const isHarnessError = Schema.is(Harness.HarnessError);
const decodeDecision = Schema.decodeUnknownOption(Harness.Decision);
const decodeQuestionAnswer = Schema.decodeUnknownOption(Harness.QuestionAnswer);
const decodeContent = Schema.decodeUnknownOption(Schema.Array(Harness.ContentBlock));
const decodeDiffs = Schema.decodeUnknownOption(Schema.Array(Harness.ToolDiff));
const decodePermission = Schema.decodeUnknownOption(Harness.PermissionRequested);
const decodeResolved = Schema.decodeUnknownOption(Events.RequestResolved);
const decodePaused = Schema.decodeUnknownOption(Events.RunPaused);
const encodeHandoff = Schema.encodeSync(Events.ContextHandoff);
const encodeTurnStarted = Schema.encodeSync(Events.TurnStarted);

/**
 * A transaction for a run, as its worker writes it: fenced on the run's lease, and tried again
 * while the store fails. A worker that finds the lease another's stops the run's fiber, which
 * writes nothing more.
 */
export type Fence = <A, E>(
  f: (tx: Store.Tx) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | Store.StoreError>;

/** The fence of a run its worker `owner` took; `lost` is done when it finds the lease another's. */
export const fenceOf =
  (store: Store.Store["Service"], owner: string, run: string, lost: Effect.Effect<void>): Fence =>
  (f) =>
    Store.retryTransient(
      store.transaction((tx) =>
        Effect.flatMap(tx.runs.lease(run), (lease) =>
          Option.isSome(lease) && lease.value.owner === owner
            ? Effect.map(f(tx), Option.some)
            : Effect.succeed(Option.none()),
        ),
      ),
    ).pipe(
      Effect.flatMap((written) =>
        Option.isSome(written)
          ? Effect.succeed(written.value)
          : Effect.andThen(lost, Effect.interrupt),
      ),
    );

/** What a run came to in the worker: an answer, or a pause until a limit resets. */
export type Outcome =
  | {
      readonly kind: "answered";
      readonly text: string;
      /** None for a job. */
      readonly model?: Models.ModelSelection | undefined;
      /** The typed result's JSON, for an agent with one, or a job. */
      readonly output: unknown;
    }
  | { readonly kind: "paused"; readonly until: number }
  /** It gave up its session, or the job its code, to wait: `run.waiting` is written. */
  | { readonly kind: "waiting" };

/** The turn a session is in, for the run it is part of. */
interface LiveTurn {
  readonly run: Store.Run;
  /** The run's own data, decoded. */
  readonly runData: unknown;
  /** The harness's id of the turn in progress, from its `turn.started`: what a steer names. */
  id: string | undefined;
  /** The run's turn, from 0. */
  index: number;
  /** The result `submit_result` took. */
  submitted: Option.Option<Schemas.Decoded>;
  /** The wait `delegate` armed, for the turn's end. */
  wait: ArmedWait | undefined;
  readonly fence: Fence;
  readonly permit: Harness.SessionOptions["permit"];
  readonly ask: NonNullable<Harness.SessionOptions["ask"]>;
  readonly report: (problem: string, details: string | undefined) => Effect.Effect<void>;
  /** Stores one of the run's events, fenced on its lease. */
  readonly record: (event: Events.Fields) => Effect.Effect<void>;
  /** Has what is done for the turn in progress traced as its. */
  traced: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * When a session's harness last said anything, and how many waits it is in that are not its own
 * (an approval, one of Nest's tools): the idle timer counts neither. Nor does it count the time
 * a workflow of its agent's works, whose agents may say nothing for long.
 */
interface Activity {
  last: number;
  busy: number;
  /** The workflows at work in the turn, since when one is, and for how long one was before. */
  readonly workflows: Set<string>;
  since: number;
  worked: number;
}

/** What a turn's event says of its workflows. */
const noteWorkflow = (activity: Activity, event: Harness.WorkflowUpdated, now: number) => {
  const { workflows } = activity;
  const before = workflows.size;
  if (event.state === "running") {
    workflows.add(event.workflow);
    activity.since = before === 0 ? now : activity.since;
  } else if (event.state !== undefined && workflows.delete(event.workflow)) {
    activity.worked += workflows.size === 0 ? now - activity.since : 0;
  }
};

/**
 * Waits until a turn has taken `timeoutMillis`, without the time its workflows worked, of which
 * no more than `MAX_BACKGROUND` is let off.
 */
const turnLimit = (activity: Activity, timeoutMillis: number) =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis;
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      const working = activity.workflows.size > 0;
      const worked = activity.worked + (working ? now - activity.since : 0);
      const left = timeoutMillis - (now - began - Math.min(worked, MAX_BACKGROUND));
      if (left <= 0) {
        return;
      }
      yield* Effect.sleep(Duration.millis(working ? Math.max(left, 1000) : left));
    }
  });

/** Runs `effect` as a wait that is not the harness's: the idle timer stops until it ends. */
const busyWhile = <A, E, R>(activity: Activity, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      activity.busy += 1;
    }),
    () => effect,
    () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => {
          activity.busy -= 1;
          activity.last = now;
        }),
      ),
  );

/**
 * Fails once the harness has said nothing for `idleMillis`, outside the waits that are not its
 * own; never succeeds. Raced with the turn, which its failure interrupts.
 */
const idleWatch = (activity: Activity, idleMillis: number, harness: string) =>
  Effect.gen(function* () {
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      const quiet = activity.busy > 0 || activity.workflows.size > 0 ? 0 : now - activity.last;
      if (quiet >= idleMillis) {
        return yield* new Harness.HarnessError({
          kind: "idle",
          harness,
          reason: "idle",
          timeoutMillis: idleMillis,
        });
      }
      yield* Effect.sleep(Duration.millis(Math.max(idleMillis - quiet, 10)));
    }
  });

/** A model a run may use, on the harness its name had as the run started, held while it runs. */
interface Usable extends Models.ModelRef {
  readonly on: Harnesses.Held;
}

/** A harness session kept open for a thread between its runs. */
interface LiveSession {
  /** The model it runs on: another of its harness may be set in place. */
  model: Models.ModelRef;
  /** The harness it is open on: one since replaced is not the next run's. */
  readonly slot: Harnesses.Slot;
  /** What it runs on, as its harness last said: it says so once, and each run records it. */
  said: Events.SessionSettings | undefined;
  readonly access: Harness.Access;
  /** What its agent may do, by `access`: a run that goes on in it has the same (`sessionFor`). */
  readonly policy: (request: Harness.PermissionRequest) => Harness.Decision;
  /** A session opened under `best` may lack the access: a `strict` run opens its own. */
  readonly enforce: Access.Enforce;
  readonly cwd: string;
  readonly workspace: string;
  readonly session: Harness.Session;
  readonly scope: Scope.Closeable;
  /** Whether the harness returns the result itself. */
  readonly native: boolean;
  /** Nest's own tools in it, which are always allowed. */
  readonly tools: ReadonlyArray<string>;
  /** Its tools as its agent was told of them, which is once: by name, with what each takes. */
  readonly toolShape: string;
  /** What serves its tools: another run's, of the same shape, take their place. */
  readonly toolSet: ToolHost.DynamicToolSet;
  /** What else it was opened with, as a key: another run reuses it only with the same. */
  readonly kits: string;
  /** The mode it was asked to work in. */
  mode: string | undefined;
  /** When a run last let go of it. */
  lastUsedAt: number;
  /** Whether no message has been sent in it yet. */
  fresh: boolean;
  turn: LiveTurn | undefined;
  /** The code the last run's dispatch gave: a run its agent begins by itself has it too. */
  inline: Presets.Inline | undefined;
  /** When its harness last said anything: the idle timer's. */
  readonly activity: Activity;
}

const sameAccess = (a: Harness.Access, b: Harness.Access) =>
  a.level === b.level &&
  a.permissions === b.permissions &&
  a.network === b.network &&
  a.shell === b.shell;

const reject = (reason: string): Harness.Decision => ({ outcome: "reject", reason });
/** What a question nobody answers comes to. */
const UNANSWERED: Harness.QuestionAnswer = { answers: {}, cancelled: true };

/** The harness returns the result of this run itself. */
const isNative = (spec: Presets.Named, harness: Harness.Harness) =>
  harness.capabilities.structuredOutput && spec.result !== undefined;

/** A model's settings but for its effort, as a key: a session is opened with them. */
const settingsKey = ({ options }: Models.ModelRef) =>
  JSON.stringify(
    Object.entries(Models.settingsOf(options) ?? {}).toSorted(([a], [b]) => a.localeCompare(b)),
  );

/** A tool set as an agent knows it: the tools' names, with what each takes. */
const shapeOf = ({ list }: Harness.ToolSet) =>
  JSON.stringify(list.map(({ name, inputSchema }) => [name, inputSchema]));

/**
 * A run's usage: its turns' last `usage` events, summed, but for the context window, which is as
 * its last turn, or a compaction since, left it.
 */
export const usageOf = (events: ReadonlyArray<Events.Stored>): Events.UsageTotals | undefined => {
  let totals: Events.UsageTotals | undefined;
  for (const { event } of events) {
    if (event.type === "compaction.completed" && typeof event["afterTokens"] === "number") {
      totals = Events.addUsage(totals, { contextUsed: event["afterTokens"] });
    }
    if (event.type !== "usage") {
      continue;
    }
    const usage = Schema.decodeUnknownOption(Harness.Usage)(event);
    if (Option.isSome(usage)) {
      totals = Events.addUsage(totals, usage.value);
    }
  }
  return totals;
};

/** What a tool call's events say it touches, changes and shows, as far as each is there. */
interface ToolDetails {
  readonly locations?: unknown;
  readonly content?: ReadonlyArray<Harness.ContentBlock>;
  readonly diffs?: ReadonlyArray<Harness.ToolDiff>;
}

/** An event's details, bounded: what cannot be read is left out. */
const detailsOf = (event: Events.Fields): ToolDetails => {
  const content = Option.getOrUndefined(decodeContent(event["content"]));
  const diffs = Option.getOrUndefined(decodeDiffs(event["diffs"]));
  return {
    ...(event["locations"] === undefined ? {} : { locations: event["locations"] }),
    ...(content === undefined ? {} : { content: Harness.boundedContent(content) }),
    ...(diffs === undefined ? {} : { diffs: Harness.boundedDiffs(diffs) }),
  };
};

/** A live event's item, for those that have one. */
const itemOf = (event: Events.Fields): string | undefined =>
  Predicate.isString(event["item"]) ? event["item"] : undefined;

/** What completes a live event's item in the store: its own `*.completed`. */
const COMPLETES: Readonly<Record<string, string>> = {
  "message.started": "message.completed",
  "message.delta": "message.completed",
  "reasoning.started": "reasoning.completed",
  "reasoning.delta": "reasoning.completed",
  "tool.updated": "tool.completed",
  "tool.output.delta": "tool.completed",
};

/**
 * A run's unfinished live events with one more: a delta that goes on from the one before it (of
 * its item, after the same stored event) is joined to it, and what a turn's usage says is added to
 * what it said before, as a report may have only what changed.
 */
const withUnfinished = (
  kept: ReadonlyArray<Events.Live>,
  live: Events.Live,
): Array<Events.Live> => {
  const { event } = live;
  if (event.type === "usage") {
    const before = kept.find((each) => each.event.type === "usage");
    return [
      ...kept.filter((each) => each !== before),
      { ...live, event: { ...before?.event, ...event } },
    ];
  }
  const last = kept.at(-1);
  const text = event["text"];
  const before = last?.event["text"];
  if (
    last !== undefined &&
    Harness.isDelta(event) &&
    last.event.type === event.type &&
    last.after === live.after &&
    itemOf(last.event) === itemOf(event) &&
    last.event["agent"] === event["agent"] &&
    Predicate.isString(text) &&
    Predicate.isString(before)
  ) {
    return [...kept.slice(0, -1), { ...last, event: { ...last.event, text: before + text } }];
  }
  return [...kept, live];
};

const TURN_ENDS: ReadonlySet<string> = new Set([
  "turn.completed",
  "turn.interrupted",
  "attempt.failed",
]);

/**
 * A run's unfinished live events without those the stored events finish: an item's, by its
 * completion, and all of them by the turn's end.
 */
const finishedBy = (
  kept: ReadonlyArray<Events.Live>,
  stored: ReadonlyArray<Events.Fields>,
): ReadonlyArray<Events.Live> => {
  if (stored.some(({ type }) => TURN_ENDS.has(type))) {
    return [];
  }
  const completed = new Set(
    stored.flatMap((event) => {
      const item = itemOf(event);
      return item === undefined ? [] : [`${event.type}\0${String(event["agent"])}\0${item}`];
    }),
  );
  if (completed.size === 0) {
    return kept;
  }
  return kept.filter(({ event }) => {
    const item = itemOf(event);
    const completes = COMPLETES[event.type];
    return (
      item === undefined ||
      completes === undefined ||
      !completed.has(`${completes}\0${String(event["agent"])}\0${item}`)
    );
  });
};

/** A tool call that has not ended, as its events so far told of it. */
interface OpenTool {
  tool?: string;
  input?: unknown;
  updated: boolean;
  details: ToolDetails;
  /** What it is, as last said: its item, title and kind, and whose it is. */
  told: Events.Fields;
  /** What it printed so far. */
  printed: string;
}

/** A tool call's `tool.completed` as the store keeps it, with what its updates said of it. */
const completedTool = (known: OpenTool | undefined, event: Events.Fields): Events.Fields => {
  const output = Harness.bounded(event["output"]);
  const { output: _output, locations: _places, content: _content, diffs: _diffs, ...rest } = event;
  return {
    ...rest,
    ...(known?.tool === undefined || rest["tool"] !== undefined ? {} : { tool: known.tool }),
    ...(known?.updated === true && known.input !== undefined ? { input: known.input } : {}),
    ...(output === undefined ? {} : { output }),
    ...known?.details,
    ...detailsOf(event),
  };
};

/**
 * What a run's events go through: the store, one event a transaction, by its rules (deltas only
 * live, a tool's updates folded into its `tool.completed`, a turn's last usage, inputs, outputs
 * and contents bounded), and the live bus. The live events of what the store has not completed
 * are kept for a timeline read meanwhile (`Runtime.unfinished`).
 */
const recorder = (rt: Omit<Runtime, "local">, run: Store.Run, fence: Fence) => {
  let usage: typeof Harness.Usage.Type | undefined;
  const tools = new Map<string, OpenTool>();
  // The run's last stored event, which a live one comes after.
  let after = run.gseq;
  // Fenced on the run's lease, and tried again while the store fails: an event is not dropped.
  const write = (events: ReadonlyArray<Events.Fields>) =>
    fence((tx) => Store.keyNotTaken(tx.append(Events.runStream(run.id), events))).pipe(
      Effect.tap((stored) =>
        Effect.sync(() => {
          after = Math.max(after, ...stored.map(({ gseq }) => gseq));
          const kept = rt.unfinished.get(run.id);
          if (kept !== undefined) {
            const left = finishedBy(kept, events);
            if (left.length === 0) {
              rt.unfinished.delete(run.id);
            } else if (left !== kept) {
              rt.unfinished.set(run.id, [...left]);
            }
          }
        }),
      ),
      Effect.asVoid,
      Effect.catch((error) => Effect.logWarning(`Nest: ${withCauses(error)}`)),
    );
  const publish = (event: Events.Fields) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const live: Events.Live = {
        live: true as const,
        at: new Date(now).toISOString(),
        project: run.project,
        thread: run.thread,
        run: run.id,
        after,
        event,
      };
      rt.unfinished.set(run.id, withUnfinished(rt.unfinished.get(run.id) ?? [], live));
      return PubSub.publish(rt.live, live);
    }).pipe(Effect.asVoid);
  const takeUsage = (): Array<Events.Fields> => {
    const taken = usage;
    usage = undefined;
    return taken === undefined ? [] : [taken];
  };
  /** The tool calls a turn that was cut off left open, as failed with what they had come to. */
  const takeTools = (): Array<Events.Fields> => {
    const open = [...tools.values()].map((known) =>
      completedTool(known, {
        ...known.told,
        type: "tool.completed",
        status: "failed",
        ...(known.printed === "" ? {} : { output: known.printed }),
      }),
    );
    tools.clear();
    return open;
  };
  const record = (event: Events.Fields): Effect.Effect<void> => {
    switch (event.type) {
      case "message.started":
      case "message.delta":
      case "reasoning.started":
      case "reasoning.delta":
        return publish(event);
      case "tool.output.delta": {
        const known = tools.get(String(event["item"]));
        if (known !== undefined) {
          known.printed += String(event["text"]);
        }
        return publish(event);
      }
      case "message.completed":
      case "reasoning.completed": {
        // Its first piece is not stored, so the whole says when it was: a steer, or a request, that
        // came while it was said is after it.
        const first = rt.unfinished
          .get(run.id)
          ?.find(
            (live) =>
              COMPLETES[live.event.type] === event.type &&
              live.event["item"] === event["item"] &&
              live.event["agent"] === event["agent"],
          );
        return write([first === undefined ? event : { ...event, startedAt: first.at }]);
      }
      case "usage": {
        const decoded = Schema.decodeUnknownOption(Harness.Usage)(event);
        if (Option.isSome(decoded)) {
          usage = usage === undefined ? decoded.value : { ...usage, ...decoded.value };
        }
        return publish(event);
      }
      case "tool.started": {
        const item = String(event["item"]);
        const input = Harness.bounded(event["input"]);
        const tool = event["tool"];
        const {
          input: _input,
          locations: _places,
          content: _content,
          diffs: _diffs,
          ...rest
        } = event;
        tools.set(item, {
          ...(typeof tool === "string" ? { tool } : {}),
          ...(input === undefined ? {} : { input }),
          updated: false,
          details: {},
          told: rest,
          printed: "",
        });
        return write([{ ...rest, ...(input === undefined ? {} : { input }), ...detailsOf(event) }]);
      }
      case "tool.updated": {
        const item = String(event["item"]);
        const known = tools.get(item);
        if (known === undefined) {
          return publish(event);
        }
        if (event["input"] !== undefined) {
          known.input = Harness.bounded(event["input"]);
          known.updated = true;
        }
        known.details = { ...known.details, ...detailsOf(event) };
        const { title, kind } = event;
        known.told = {
          ...known.told,
          ...(title === undefined ? {} : { title }),
          ...(kind === undefined ? {} : { kind }),
        };
        return publish(event);
      }
      case "tool.completed": {
        const item = String(event["item"]);
        const known = tools.get(item);
        tools.delete(item);
        return write([completedTool(known, event)]);
      }
      case "permission.requested": {
        // The policy read the whole input: what is kept of it is bounded.
        const asked = decodePermission(event);
        return write([
          Option.isNone(asked)
            ? event
            : { type: event.type, request: boundedRequest(asked.value.request) },
        ]);
      }
      case "compaction.completed": {
        // What the turn said of its window before no longer holds.
        const used = event["afterTokens"];
        if (usage !== undefined && typeof used === "number") {
          usage = { ...usage, contextUsed: used };
        }
        return write([event]);
      }
      case "turn.completed":
        return write([...takeUsage(), event]);
      case "turn.interrupted":
      case "attempt.failed":
        return write([...takeTools(), ...takeUsage(), event]);
      default:
        return write([event]);
    }
  };
  /** Ends the tool calls still open, for a turn that is stopped without an event of its own. */
  const endTools = Effect.suspend(() => {
    const open = takeTools();
    return open.length === 0 ? Effect.void : write(open);
  });
  return { record, endTools };
};

/** A permission request as it is kept: its input bounded. */
const boundedRequest = (request: Harness.PermissionRequest): Harness.PermissionRequest => {
  const { input: _input, ...rest } = request;
  const input = Harness.bounded(request.input);
  return { ...rest, ...(input === undefined ? {} : { input }) };
};

export interface ExecuteOptions {
  /** A turn of it was under way as its last worker stopped: it is told so. */
  readonly cutOff: boolean;
  /** Gets a worktree's id when it is kept for the run only. */
  readonly retained: { id: string | undefined };
  /** What the worker does when a write finds the run's lease another worker's. */
  readonly lost: Effect.Effect<void>;
}

/** What runs a run in the worker: sessions per thread, and the requests that wait for answers. */
export interface Executor {
  /**
   * Runs a run to its answer, or to a pause. Its harnesses are held for the caller's scope.
   */
  readonly execute: (
    run: Store.Run,
    options: ExecuteOptions,
  ) => Effect.Effect<Outcome, RunError, Scope.Scope>;
  /** Hands an answer from the store's feed to the turn that waits for it. */
  readonly resolved: (event: Events.Stored) => Effect.Effect<void>;
  /** A run's turn in progress here, when its session can take a message into it. */
  readonly steerTarget: (run: string) => Steers.Target | undefined;
  readonly closeThreads: (threads: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Closes the sessions open on a harness since replaced or removed that no run is using. */
  readonly closeRetired: Effect.Effect<void>;
  /** Closes the sessions no run has used for `sessionIdleMillis`. */
  readonly closeIdle: Effect.Effect<void>;
  /** When the next session is closed for that (epoch milliseconds); none is `undefined`. */
  readonly nextIdle: () => number | undefined;
  readonly interrupt: Runtime["local"]["interrupt"];
  readonly forkSession: Runtime["local"]["forkSession"];
  readonly compact: Runtime["local"]["compact"];
  /** Arms a wait on a run's turn in progress here, or adds to the one armed; false for no turn. */
  readonly armWait: Runtime["local"]["armWait"];
}

/** How long a harness has to say which of its plan's limits ran out. */
const LIMITS_TIMEOUT = "10 seconds";

/** How long a toolkit's tool waits for the store to say whether its run still runs. */
const SCOPE_TIMEOUT = "5 seconds";

/** Why a toolkit's tool is not called: the session has no run, or its run is not running. */
const NO_TURN = "No run is in progress in this session, so the tool was not called.";

export const make = Effect.fnUntraced(function* (
  rt: Omit<Runtime, "local">,
  /** Nest's runtime once it is made: what toolkits' tools run on. */
  full: () => Runtime,
  /** The worker's lease owner, which a run that waits gives its lease up as. */
  owner: string,
) {
  const host = yield* ToolHost.ToolHost;
  const failover = yield* Models.Failover;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const nestScope = yield* Effect.scope;
  const { store, config } = rt;

  /**
   * A usage limit with what is known of it: which window ran out and when it resets, by the error,
   * else by the turn's usage, else by the harness's plan, read now.
   */
  const limitedBy = Effect.fnUntraced(function* (
    model: Models.ModelRef,
    error: Harness.HarnessError,
    shown: Harness.UsageLimit | undefined,
  ) {
    let window = error.window ?? shown?.window;
    let resetsAt = error.resetsAt ?? shown?.resetsAt;
    if (window === undefined) {
      const read = yield* rt.limits
        .read(model.provider, { refresh: true })
        .pipe(Effect.timeout(LIMITS_TIMEOUT), Effect.option);
      const spent = Option.isSome(read)
        ? Limits.spentWindow(read.value.usage, model.model)
        : undefined;
      window = spent?.id;
      const reset = Date.parse(spent?.resetsAt ?? "") / 1000;
      resetsAt ??= Number.isNaN(reset) ? undefined : reset;
    }
    return new Harness.HarnessError({
      kind: error.kind,
      harness: error.harness,
      reason: error.reason,
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(window === undefined ? {} : { window }),
      ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
  });

  const live = new Map<string, LiveSession>();
  /** What each open request does with its answer, as the store's feed gives it. */
  const waiters = new Map<string, (response: unknown) => Effect.Effect<void>>();
  /** The threads a run is being executed on: their sessions are in use, between turns too. */
  const working = new Set<string>();
  /** The threads whose session is being compacted, copied or closed: a run waits for it. */
  const tending = new Map<string, Deferred.Deferred<void>>();
  /** How many sessions are being opened: they count among the open ones. */
  let opening = 0;
  /**
   * What ends the turn in progress of each run here, where it is: there only while a turn is in
   * progress. It records the request on the run first, unless it is `recorded` already.
   */
  const interrupts = new Map<
    string,
    (interrupt: Interrupt, recorded: boolean) => Effect.Effect<boolean>
  >();

  const isIdle = (thread: string) => !working.has(thread) && !tending.has(thread);
  const isLeftRunning = ({ session }: LiveSession) =>
    (session.background?.running().length ?? 0) > 0;
  /** When an idle session is closed: later, while its agent has something running. */
  const closesAt = (entry: LiveSession) =>
    entry.lastUsedAt +
    (isLeftRunning(entry)
      ? Math.max(MAX_BACKGROUND, config.sessionIdleMillis)
      : config.sessionIdleMillis);

  /** Does something with a thread's session while no run uses it: the next one waits for it. */
  const tend = <A, E, R>(thread: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const done = Deferred.makeUnsafe<void>();
        tending.set(thread, done);
        return done;
      }),
      () => effect,
      (done) =>
        Effect.suspend(() => {
          tending.delete(thread);
          return Deferred.succeed(done, undefined);
        }),
    );

  /** Has a thread for a run, once nothing else is done with its session. */
  const using = <A, E, R>(thread: string, effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) => {
      const take: Effect.Effect<void> = Effect.suspend(() => {
        const busy = tending.get(thread);
        if (busy !== undefined) {
          return Effect.andThen(restore(Deferred.await(busy)), take);
        }
        working.add(thread);
        return Effect.void;
      });
      return Effect.andThen(
        take,
        Effect.ensuring(
          restore(effect),
          Effect.sync(() => working.delete(thread)),
        ),
      );
    });

  const closeLive = (thread: string) =>
    Effect.suspend(() => {
      const current = live.get(thread);
      if (current === undefined) {
        return Effect.void;
      }
      live.delete(thread);
      return Scope.close(current.scope, Exit.void);
    });

  /** Closes threads' sessions, those still idle: a thread's next run waits for its own to go. */
  const closeAll = (threads: ReadonlyArray<string>) =>
    Effect.forEach(
      threads,
      (thread) =>
        Effect.suspend(() => (isIdle(thread) ? tend(thread, closeLive(thread)) : Effect.void)),
      { discard: true, concurrency: "unbounded" },
    );

  /** Closes the idle sessions on a harness since replaced or removed. */
  const closeRetired = Effect.suspend(() =>
    closeAll([...live].flatMap(([thread, { slot }]) => (slot.retired() ? [thread] : []))),
  );

  /** `tend`, after which a session whose harness was replaced meanwhile goes. */
  const tendOnly = <A, E, R>(thread: string, effect: Effect.Effect<A, E, R>) =>
    Effect.ensuring(tend(thread, effect), closeRetired);

  /**
   * Closes idle sessions, the least lately used first, until `room` more fit under
   * `maxLiveSessions`, as far as idle ones can go.
   */
  const trimTo = (room: number) =>
    Effect.suspend(() => {
      const over = live.size + opening + room - config.maxLiveSessions;
      if (over <= 0) {
        return Effect.void;
      }
      const idle = [...live]
        .filter(([thread]) => isIdle(thread))
        // One whose agent left something running goes last.
        .toSorted(
          ([, a], [, b]) =>
            Number(isLeftRunning(a)) - Number(isLeftRunning(b)) || a.lastUsedAt - b.lastUsedAt,
        )
        .slice(0, over);
      return closeAll(idle.map(([thread]) => thread));
    });

  /**
   * Asks a caller: a request in the store, answered from any process, and its answer as `read`
   * takes it, or `failed` when the request could not be stored.
   */
  const askCaller = <A>(
    run: Store.Run,
    fence: Fence,
    request: { readonly kind: Events.RequestKind; readonly payload: unknown },
    read: (response: unknown) => A,
    failed: (why: string) => A,
  ): Effect.Effect<A> =>
    Effect.suspend(() => {
      const id = Events.makeId("req");
      const decided = Deferred.makeUnsafe<A>();
      waiters.set(id, (response) => Effect.asVoid(Deferred.succeed(decided, read(response))));
      const opened = fence((tx) =>
        Store.keyNotTaken(
          tx
            .append(Events.runStream(run.id), [
              Events.encode({ type: "request.opened", request: id, ...request }),
            ])
            .pipe(Effect.andThen(Commands.onAsked(tx, run.id, id))),
        ),
      );
      const cancelled = fence((tx) =>
        Effect.gen(function* () {
          const found = yield* tx.requests.get(id);
          if (Option.isSome(found) && found.value.status === "open") {
            yield* Store.keyNotTaken(
              tx.append(Events.runStream(run.id), [
                Events.encode({ type: "request.cancelled", request: id, reason: "turn_ended" }),
              ]),
            );
          }
        }),
      ).pipe(Effect.ignore);
      return opened.pipe(
        Effect.andThen(Deferred.await(decided)),
        Effect.catch((error) =>
          Effect.succeed(failed(`The request could not be stored: ${error.message}`)),
        ),
        Effect.onInterrupt(() => cancelled),
        Effect.ensuring(Effect.sync(() => waiters.delete(id))),
        Metrics.request(request.kind),
        Tracing.withSpan("nest.request.wait", {
          "nest.request.id": id,
          "nest.request.kind": request.kind,
        }),
      );
    });

  const approve = (run: Store.Run, request: Harness.PermissionRequest, fence: Fence) => {
    // The caller decides on what the tool would be given, all of it: an input too large to read
    // is refused, never shown cut (the `permission.requested` event keeps a bounded copy).
    const size = (JSON.stringify(request.input) ?? "").length;
    if (size > MAX_APPROVAL_INPUT) {
      return Effect.succeed(
        reject(
          `The request's input is ${size} characters long, more than ${MAX_APPROVAL_INPUT} that can be shown for approval.`,
        ),
      );
    }
    return askCaller<Harness.Decision>(
      run,
      fence,
      { kind: "approval", payload: request },
      (response) =>
        Option.getOrElse(decodeDecision(response), () => reject("The answer was not a decision.")),
      reject,
    );
  };

  const question = (run: Store.Run, request: Harness.QuestionRequest, fence: Fence) =>
    askCaller<Harness.QuestionAnswer>(
      run,
      fence,
      { kind: "question", payload: request },
      (response) => Option.getOrElse(decodeQuestionAnswer(response), () => UNANSWERED),
      () => UNANSWERED,
    );

  const resolved = (stored: Events.Stored) =>
    Effect.suspend(() => {
      const event = decodeResolved(stored.event);
      if (Option.isNone(event)) {
        return Effect.void;
      }
      return waiters.get(event.value.request)?.(event.value.response) ?? Effect.void;
    });

  /**
   * The bytes of the attachments Nest keeps, for a session that takes attachments: whatever names
   * one by its id has what it is of instead. Each is read once, however often the message names
   * it, and the message holds no more than `Commands.MAX_ATTACHMENTS` of them, nor more than
   * `Commands.MAX_ATTACHMENT_BYTES` in all, every reference counted.
   */
  const withBytes = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<Harness.Attachment>,
  ): Effect.fn.Return<ReadonlyArray<Harness.Attachment>, string> {
    const tooMany = Commands.attachmentsProblem(attachments.length, 0);
    if (tooMany !== undefined) {
      return yield* Effect.fail(tooMany);
    }
    const read = new Map<string, Attachments.AttachmentBase64>();
    const given: Array<Harness.Attachment> = [];
    let bytes = 0;
    for (const attachment of attachments) {
      let one = attachment;
      if ("id" in attachment) {
        const kept =
          read.get(attachment.id) ??
          Option.getOrUndefined(
            yield* rt.attachments
              .readBase64(attachment.id)
              .pipe(Effect.mapError((error) => error.message)),
          );
        if (kept === undefined) {
          return yield* Effect.fail(`attachment ${attachment.id} is no longer there.`);
        }
        read.set(attachment.id, kept);
        const name = attachment.name ?? kept.meta.name;
        one = {
          data: kept.data,
          mediaType: attachment.mediaType ?? kept.meta.mediaType,
          ...(name === undefined ? {} : { name }),
        };
      }
      bytes += Commands.attachmentBytes(one);
      given.push(one);
      const tooLarge = Commands.attachmentsProblem(given.length, bytes);
      if (tooLarge !== undefined) {
        return yield* Effect.fail(tooLarge);
      }
    }
    return given;
  });

  /** The thread's workspace for the run: chosen, made or found again, recorded and set up. */
  const workspaceFor = Effect.fnUntraced(function* (
    spec: Presets.Named,
    run: Store.Run,
    thread: Store.Thread,
    data: unknown,
    retained: { id: string | undefined },
    fence: Fence,
  ) {
    const recordedRef = thread.workspace;
    const choice: Workspace.Choice | Events.WorkspaceChoice =
      run.workspace ??
      (recordedRef === undefined
        ? yield* Presets.workspaceOf(spec, data)
        : { worktree: recordedRef.id });
    // The preset's own options for its worktrees (`auth`, directories), whichever choice names one.
    const presetChoice = yield* Presets.workspaceOf(spec, data).pipe(
      Effect.orElseSucceed((): Workspace.Choice => "current"),
    );
    const presetOptions =
      typeof presetChoice === "object" && "kind" in presetChoice ? presetChoice : undefined;
    if (choice === "current" || (typeof choice === "object" && "path" in choice)) {
      if (run.ref !== undefined) {
        return yield* new InvalidDispatch({
          reason: "invalid_ref",
          preset: spec.name,
          issues: "a ref was given for a run that works in no worktree.",
        });
      }
      const where = choice === "current" ? config.root : path.resolve(config.root, choice.path);
      return Workspace.onHost(spawner, path, {
        id: undefined,
        kind: choice === "current" ? "current" : "path",
        path: where,
      });
    }
    const id =
      typeof choice === "object" && "worktree" in choice
        ? choice.worktree
        : yield* Commands.worktreeOf(store, thread);
    return yield* rt.worktrees.exclusively(id)(
      worktreeFor({ id, choice, presetOptions, spec, run, thread, retained, fence }),
    );
  });

  /** The worktree `id` for a run: one run at a time takes one, and none while it is cleaned. */
  const worktreeFor = Effect.fnUntraced(function* ({
    id,
    choice,
    presetOptions,
    spec,
    run,
    thread,
    retained,
    fence,
  }: {
    readonly id: string;
    readonly choice: Workspace.Choice | Events.WorkspaceChoice;
    readonly presetOptions: Workspace.WorktreeOptions | undefined;
    readonly spec: Presets.Named;
    readonly run: Store.Run;
    readonly thread: Store.Thread;
    readonly retained: { id: string | undefined };
    readonly fence: Fence;
  }) {
    const record = Option.getOrUndefined(yield* store.workspaces.get(id));
    const given = typeof choice === "object" && "kind" in choice ? choice : undefined;
    const named = { ...presetOptions, ...given };
    const { defaults } = config.worktrees;
    const about = {
      project: thread.project,
      repository: named.repository ?? record?.details["repository"],
    };
    const options: Omit<Workspace.WorktreeOptions, "kind"> = {
      ...(yield* Effect.try({
        try: () => (typeof defaults === "function" ? defaults(about) : defaults),
        catch: (cause) =>
          new InvalidDispatch({ reason: "invalid_workspace", preset: spec.name, cause }),
      })),
      ...named,
    };
    const access = accessOf(spec, run.permissions);
    // What an agent with less than full access started may be at a commit that agent made.
    const isCaused = run.ceiling !== undefined;
    const made = yield* rt.worktrees.acquire({
      id,
      root: config.root,
      options,
      details: record?.details,
      ref: run.ref,
      about: {
        id,
        thread: thread.id,
        project: thread.project,
        title: thread.title,
        slug: Workspace.slugOf(thread.title),
        message: run.input.kind === "message" ? run.input.text : "",
      },
      submodulesAllowed: !isCaused || access.network,
    });
    const setup = typeof options.setup === "string" ? { command: options.setup } : options.setup;
    // `pending` where what is in it is as the host gave it, which it is until an agent starts in it,
    // and `withheld` where it may be an agent's own.
    const setUpState = !made.fresh
      ? made.details["setup"]
      : setup === undefined && options.copy === undefined
        ? undefined
        : made.asGiven && !isCaused
          ? "pending"
          : "withheld";
    const isTrusted = setUpState === "pending" || access.level === "full" || setup?.always === true;
    const { setup: _setup, ...facts } = made.details;
    const detailsWith = (state: string | undefined) =>
      state === undefined ? facts : { ...facts, setup: state };
    const retain = record?.retain ?? options.retain ?? "thread";
    const now = yield* Clock.currentTimeMillis;
    const kept = {
      id,
      thread: record?.thread ?? thread.id,
      project: thread.project,
      kind: "worktree",
      path: made.path,
      retain,
      createdAt: record?.createdAt ?? new Date(now).toISOString(),
    };
    yield* fence((tx) =>
      Store.keyNotTaken(
        Effect.gen(function* () {
          yield* tx.workspaces.put({ ...kept, details: detailsWith(setUpState) });
          if (thread.workspace?.id !== id || thread.workspace.path !== made.path) {
            yield* tx.append(Events.threadStream(thread.id), [
              Events.encode({ type: "workspace.attached", id, kind: "worktree", path: made.path }),
            ]);
          }
        }),
      ),
    );
    if (retain === "run") {
      retained.id = id;
    }
    if (setUpState === "pending" || setUpState === "withheld") {
      // Still so in the store until it has been: a run that failed at it, or whose worker died,
      // leaves it to the next.
      const tell = (state: "started" | "succeeded" | "failed" | "skipped") =>
        fence((tx) =>
          Store.keyNotTaken(
            tx.append(Events.runStream(run.id), [{ type: "workspace.setup", id, state }]),
          ),
        );
      const runs = setup !== undefined && isTrusted;
      if (setup !== undefined) {
        yield* tell(runs ? "started" : "skipped");
      }
      if (setup !== undefined && !isTrusted) {
        yield* Effect.logWarning(
          `Nest: the setup of ${id} was skipped: an agent without full access may have committed what is in it. \`always: true\` runs it all the same.`,
        );
      }
      yield* rt.worktrees
        .setUp({
          id,
          made,
          copy: options.copy,
          setup: runs ? setup : undefined,
          env: { NEST_THREAD: thread.id, NEST_PROJECT: thread.project },
        })
        .pipe(Effect.tapError(() => (runs ? tell("failed") : Effect.void)));
      yield* fence((tx) =>
        tx.workspaces.put({ ...kept, details: detailsWith(runs ? "done" : "skipped") }),
      );
      if (runs) {
        yield* tell("succeeded");
      }
    }
    // Where the run's report counts its commits from: the worktree's commit when the run first
    // took it, kept on the run's stream so that a run picked up again counts from there too.
    const recorded = yield* store.page({ run: run.id, types: ["run.worktree"], limit: 1 });
    if (recorded.length === 0) {
      const sha = yield* rt.worktrees.head(id, made.path).pipe(Effect.orElseSucceed(() => ""));
      if (sha !== "") {
        yield* fence((tx) =>
          Store.keyNotTaken(
            tx.append(Events.runStream(run.id), [
              { type: "run.worktree", id, path: made.path, head: sha },
            ]),
          ),
        );
      }
    }
    return Workspace.onHost(spawner, path, { id, kind: "worktree", path: made.path });
  });

  /** What a run's session is opened with, but for the model. */
  interface Setup {
    readonly spec: Presets.Named;
    readonly run: Store.Run;
    readonly data: unknown;
    /** The run's own data, decoded. */
    readonly runData: unknown;
    readonly cwd: string;
    readonly workspace: Workspace.Workspace;
    readonly access: Harness.Access;
    readonly settings: Presets.SessionSettings;
    readonly kits: {
      readonly set: Harness.ToolSet | undefined;
      readonly key: string;
      readonly instructions: ReadonlyArray<string>;
    };
  }

  /**
   * A run's tools for a session: its preset's, its dispatch's and its toolkits', and the ones that
   * answer and report for the run. `current` is the session, once it is open.
   */
  const toolsFor = Effect.fnUntraced(function* (
    { spec, run, data, runData, workspace, kits }: Setup,
    native: boolean,
    activity: Activity,
    current: () => LiveSession | undefined,
  ) {
    const result = spec.result;
    const own_ = spec.tools(data);
    const problem = Tool.problemOf(own_);
    if (problem !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        preset: spec.name,
        issues: problem,
      });
    }
    const reportTool = Tool.make(Tool.REPORT_PROBLEM, {
      description: REPORT_PROBLEM_DESCRIPTION,
      input: ReportedProblem,
      run: ({ problem: reported, details }) => {
        const turn = current()?.turn;
        return turn === undefined
          ? Effect.succeed("No turn is running, so the problem was not recorded.")
          : Effect.as(
              turn.report(reported, details),
              "Recorded. Go on with your task as far as you can.",
            );
      },
    });
    const tools = spec.reportProblems ? [...own_, reportTool] : own_;
    const kitSet = kits.set;
    const clash = kitSet?.list.find((each) => tools.some((own) => own.name === each.name));
    if (clash !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        preset: spec.name,
        issues: `its tool ${clash.name} has the name of a toolkit's tool.`,
      });
    }

    // What a tool call knows: the turn it is part of, read when it is called.
    const context = Effect.sync(() => {
      const turn = current()?.turn;
      const origin = (turn?.run ?? run).origin;
      return Tool.ToolContext.of({
        preset: run.preset,
        project: run.project,
        thread: run.thread,
        run: (turn?.run ?? run).id,
        turn: turn?.index ?? 0,
        actor: origin.kind === "caller" ? origin.actor : undefined,
        data,
        // A session outlives the run it was opened for: the data is the turn's run's.
        runData: turn === undefined ? runData : turn.runData,
        workspace,
      });
    });
    const provide = <A, E>(effect: Effect.Effect<A, E, Tool.Services>) =>
      effect.pipe(
        Effect.provideServiceEffect(Tool.ToolContext, context),
        Effect.provideContext(rt.services),
      );
    const agentTools = ToolHost.toolSet(tools, provide);
    const kitNames = new Set(kitSet?.list.map((each) => each.name) ?? []);
    const own: ToolHost.ToolSet =
      kitSet === undefined
        ? agentTools
        : {
            list: [...agentTools.list, ...kitSet.list],
            call: (name, input) =>
              kitNames.has(name) ? kitSet.call(name, input) : agentTools.call(name, input),
          };
    const submit: ToolHost.ToolSet | undefined =
      result !== undefined && !native
        ? {
            list: [
              ...own.list,
              {
                name: Tool.SUBMIT_RESULT,
                description:
                  "Submit your final result. Call it once you are done; its arguments are your answer. If it returns errors, fix them and call it again.",
                inputSchema: Schemas.objectSchemaOf(result),
              },
            ],
            call: (name, input) =>
              name !== Tool.SUBMIT_RESULT
                ? own.call(name, input)
                : current()?.turn?.wait !== undefined
                  ? Effect.succeed({
                      text: `Refused: you wait for what you delegated. End your turn now: your next turn starts with what came of it, and you submit your result after them.`,
                      isError: true,
                    })
                  : result.decode(input).pipe(
                      Effect.map((value): Harness.Outcome => {
                        const turn = current()?.turn;
                        if (turn !== undefined) {
                          turn.submitted = Option.some(value);
                        }
                        return { text: "Result received. You are done.", isError: false };
                      }),
                      Effect.catch((error) =>
                        Effect.succeed({
                          text: `The result is not valid. Fix these and call ${Tool.SUBMIT_RESULT} again:\n${error}`,
                          isError: true,
                        }),
                      ),
                      Metrics.tool(name),
                      Tracing.toolSpan(name, input),
                    ),
          }
        : undefined;
    const untracked = submit ?? own;
    // In a turn the agent began by itself, a tool may be called before a run has taken the turn.
    const taken = Effect.suspend(() => {
      const entry = current();
      return entry === undefined || entry.turn !== undefined || !isLeftRunning(entry)
        ? Effect.void
        : Effect.sleep(20).pipe(
            Effect.repeat({ until: () => entry.turn !== undefined }),
            Effect.timeoutOption(ADOPT_WAIT),
            Effect.asVoid,
          );
    });
    return {
      /** The agent's own, by name: what its subagents have too. */
      own: own_.map((tool) => tool.name),
      // A call of one of Nest's tools is a wait that is not the harness's: the idle timer stops.
      set: {
        list: untracked.list,
        call: (name, input) =>
          busyWhile(
            activity,
            Effect.andThen(
              taken,
              // The harness calls it from a process, or a fiber, of its own.
              Effect.suspend(() => {
                const call = untracked.call(name, input);
                return current()?.turn?.traced(call) ?? call;
              }),
            ),
          ),
      } satisfies Harness.ToolSet,
    };
  });

  /** Puts an open session in the mode a run asks for; `false` when it cannot be. */
  const setMode = (entry: LiveSession, mode: string | undefined) => {
    if (entry.mode === mode) {
      return Effect.succeed(true);
    }
    const { session } = entry;
    // With no mode asked for, the harness's own is not known: a new session starts in it.
    if (
      mode === undefined ||
      session.capabilities.modes !== true ||
      session.setMode === undefined
    ) {
      return Effect.succeed(false);
    }
    return session.setMode(mode).pipe(
      Effect.map(() => {
        entry.mode = mode;
        return true;
      }),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(`Nest: the session's mode was not changed: ${withCauses(error)}`),
          false,
        ),
      ),
    );
  };

  /**
   * Puts an open session on another model or effort of its harness, in place, where its harness
   * can; `false` when it cannot be, and the session is opened again. The harness's default model
   * is not asked of a session on another (its name is not known), nor no effort of one that has
   * one (the harness's default for the model is not known either).
   */
  const setModel = (entry: LiveSession, model: Usable) => {
    const same = Models.sameModel(entry.model, model);
    const effort = Models.effortOf(model.options);
    const before = Models.effortOf(entry.model.options);
    if (settingsKey(entry.model) !== settingsKey(model)) {
      // Its other settings are given as it opens.
      return Effect.succeed(false);
    }
    if (same && before === effort) {
      return Effect.succeed(true);
    }
    const { session } = entry;
    if (
      session.setModel === undefined ||
      (!same && model.model === undefined) ||
      (effort === undefined && before !== undefined)
    ) {
      return Effect.succeed(false);
    }
    return session
      .setModel({
        ...(same || model.model === undefined ? {} : { model: model.model }),
        ...(effort === undefined ? {} : { effort }),
      })
      .pipe(
        Effect.map(() => {
          entry.model = model;
          return true;
        }),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning(
              `Nest: the session's model was not changed in place, so it is opened again: ${withCauses(error)}`,
            ),
            false,
          ),
        ),
      );
  };

  /**
   * Gives each turn a session's agent begins by itself a run of its thread, which takes it: it
   * goes on as the run before it. While another run of the thread is open, that one's next turn
   * takes it instead (`Harness.Background`).
   */
  const followOn = (thread: string, entry: LiveSession, background: Harness.Background) =>
    Effect.gen(function* () {
      const ended = yield* background.begun;
      const id = Events.makeRunId();
      const { inline } = entry;
      const written = yield* Effect.exit(
        store.transaction((tx) =>
          Effect.gen(function* () {
            yield* Store.holdsWorker(tx, owner);
            const now = Option.getOrUndefined(yield* tx.threads.get(thread));
            const open = yield* tx.runs.list({ thread, states: Commands.OPEN_STATES, limit: 1 });
            const last =
              now?.lastRun === undefined || now.deletedAt !== undefined || open.length > 0
                ? undefined
                : Option.getOrUndefined(yield* tx.runs.get(now.lastRun));
            if (last === undefined) {
              return false;
            }
            // Before the run is there to be taken.
            if (inline !== undefined) {
              rt.inline.set(id, inline);
            }
            yield* Commands.goOn(tx, last, {
              id,
              origin: {
                kind: "background",
                ownerRun: last.id,
                rootRun: last.rootRun,
                depth: last.depth,
              },
              input: { kind: "system", reason: "background", text: backgroundText(ended) },
            });
            return true;
          }),
        ),
      );
      if (Exit.isFailure(written) || !written.value) {
        rt.inline.delete(id);
      }
      yield* Effect.sleep(BACKGROUND_RETRY);
    }).pipe(Effect.forever);

  const sessionFor = Effect.fnUntraced(function* (
    setup: Setup,
    model: Usable,
    /** The harness's session on the thread to go on in, here or by its id. */
    resume: string | undefined,
  ) {
    const { spec, run, cwd, workspace, access, settings, kits } = setup;
    const harness = model.on.harness;
    const native = isNative(spec, harness);
    const existing = live.get(run.thread);
    if (
      existing !== undefined &&
      existing.session.isClosed?.() !== true &&
      existing.session.id === resume &&
      existing.kits === kits.key &&
      existing.slot === model.on.slot &&
      sameAccess(existing.access, access) &&
      existing.enforce === spec.enforce &&
      existing.cwd === cwd &&
      existing.workspace === workspace.path
    ) {
      // Its tools are this run's from now on: the dispatch's are new closures by the same names.
      const { set } = yield* toolsFor(setup, native, existing.activity, () => existing);
      if (
        existing.toolShape === shapeOf(set) &&
        (yield* setModel(existing, model)) &&
        (yield* setMode(existing, settings.mode))
      ) {
        yield* existing.toolSet.swap(set);
        return existing;
      }
    }
    yield* closeLive(run.thread);

    let entry: LiveSession | undefined;
    const activity: Activity = { last: 0, busy: 0, workflows: new Set(), since: 0, worked: 0 };
    const { own, set } = yield* toolsFor(setup, native, activity, () => entry);
    const toolSet = ToolHost.dynamicToolSet(set);
    const names = set.list.map((tool) => tool.name);
    const mcpNames = setup.settings.mcpServers.map((server) => server.name);
    const policy = accessPolicy(
      names,
      access,
      {
        cwd,
        roots: [cwd, workspace.path],
        skills: spec.skills,
      },
      mcpNames,
    );
    const instructions = [
      spec.instructions ?? "",
      spec.skills.length === 0 || harness.capabilities.nativeSkills
        ? undefined
        : Skills.listing(spec.skills),
      ...kits.instructions,
      spec.result !== undefined && !native ? RESULT_INSTRUCTIONS : undefined,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");

    yield* trimTo(1);
    const scope = yield* Scope.fork(nestScope);
    const modelOptions = Models.settingsOf(model.options);
    // The session outlives the run, and holds its harness until it closes.
    yield* Scope.provide(model.on.keep, scope);
    const open = harness
      .open({
        cwd,
        model: model.model,
        instructions,
        ...(settings.instructionsMode === undefined
          ? {}
          : { instructionsMode: settings.instructionsMode }),
        tools: toolSet,
        mountMcp:
          set.list.length > 0
            ? host.mount(
                harness.capabilities.quotesKeys === true ? ToolHost.unquoted(toolSet) : toolSet,
              )
            : Effect.succeed(undefined),
        ...(settings.mcpServers.length === 0 ? {} : { mcpServers: settings.mcpServers }),
        output:
          native && spec.result !== undefined ? Schemas.objectSchemaOf(spec.result) : undefined,
        resume,
        access,
        enforce: spec.enforce,
        // A subagent has the agent's own tools: not the ones that answer or report for the run,
        // nor its toolkits', which start runs.
        subagents: spec.subagents === true ? { tools: own } : spec.subagents,
        effort: Models.effortOf(model.options),
        ...(settings.mode === undefined ? {} : { mode: settings.mode }),
        ...(modelOptions === undefined ? {} : { modelOptions }),
        skills: spec.skills,
        // The turn's choice; between turns, the agent's access.
        permit: (request) =>
          entry?.turn === undefined ? Effect.succeed(policy(request)) : entry.turn.permit(request),
        // Only where a caller answers: with `auto` nobody may be there, and the turn would wait.
        ...(access.permissions === "ask"
          ? {
              ask: (request: Harness.QuestionRequest) =>
                entry?.turn === undefined ? Effect.succeed(UNANSWERED) : entry.turn.ask(request),
            }
          : {}),
      })
      .pipe(
        // A harness that never finishes starting fails the attempt, and the next model is tried.
        Effect.timeoutOrElse({
          duration:
            config.openTimeoutMillis > 0
              ? Duration.millis(config.openTimeoutMillis)
              : Duration.infinity,
          orElse: () =>
            Effect.fail(
              new Harness.HarnessError({
                kind: "timeout",
                harness: harness.label,
                reason: "no_answer",
                operation: "session/open",
                timeoutMillis: config.openTimeoutMillis,
              }),
            ),
        }),
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
    const opened = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        opening += 1;
      }),
      () => open,
      () =>
        Effect.sync(() => {
          opening -= 1;
        }),
    );

    entry = {
      model,
      slot: model.on.slot,
      said: undefined,
      access,
      policy,
      enforce: spec.enforce,
      cwd,
      workspace: workspace.path,
      session: opened,
      scope,
      native,
      tools: names,
      toolShape: shapeOf(set),
      toolSet,
      kits: kits.key,
      mode: settings.mode,
      fresh: true,
      turn: undefined,
      inline: undefined,
      activity,
      lastUsedAt: yield* Clock.currentTimeMillis,
    };
    live.set(run.thread, entry);
    model.on.slot.opened(run.thread, opened.id);
    // The answer of an agent with a typed result is the one it submitted: it does not go on.
    if (opened.background !== undefined && spec.result === undefined) {
      yield* Effect.forkIn(followOn(run.thread, entry, opened.background), scope);
    }
    return entry;
  });

  /**
   * A run's toolkits, served to its agent: each call reads the scope again from the session's
   * turn, and refuses once the run it is part of is no longer running.
   */
  const kitsFor = (
    { spec, run, data, runData, workspace, access, settings }: Omit<Setup, "cwd" | "kits">,
    turnIndex: number,
    /** What the worker does when a call finds the run's lease another worker's. */
    lost: Effect.Effect<void>,
  ): Setup["kits"] => {
    const switched = Delegation.toolkitsOf(spec, run);
    const toolkits = full().toolkits;
    const mounted = [...switched].flatMap(([name, kitOptions]) => {
      const kit = toolkits.get(name);
      return kit === undefined ? [] : [{ kit, options: kitOptions }];
    });
    const scopeFor = (
      current: Store.Run,
      index: number,
      currentData: unknown,
    ): Toolkit.AgentCaller => ({
      kind: "agent",
      project: current.project,
      preset: current.preset,
      thread: current.thread,
      run: current.id,
      turn: index,
      data,
      runData: currentData,
      workspace,
      access,
      rootRun: current.rootRun,
      depth: current.depth,
      limits: Delegation.limitsOf(current, switched.get(Delegation.DELEGATION)),
      dispatchedBy: current.origin.kind === "caller" ? current.origin.actor : undefined,
      actor: { kind: "agent", id: current.id, label: Presets.labelOf(current) },
    });
    const liveScope = Effect.gen(function* () {
      const turn = live.get(run.thread)?.turn;
      if (turn === undefined) {
        return yield* Effect.fail(NO_TURN);
      }
      // Tried again for a while: a store that does not answer once says nothing of the run.
      const [now, lease] = yield* Store.retryTransient(
        Effect.all([store.runs.get(turn.run.id), store.runs.lease(turn.run.id)]),
      ).pipe(
        Effect.timeout(SCOPE_TIMEOUT),
        Effect.mapError(
          () => "Refused: Nest's store did not answer, so the tool was not called. Try again.",
        ),
      );
      if (Option.isNone(now) || now.value.state !== "running") {
        return yield* Effect.fail(
          `Refused: run ${turn.run.id} is ${Option.isNone(now) ? "gone" : now.value.state}; its tools are called only while it runs.`,
        );
      }
      if (Option.isNone(lease) || lease.value.owner !== owner) {
        yield* lost;
        return yield* Effect.fail(`Refused: run ${turn.run.id} is no longer held by this worker.`);
      }
      return scopeFor(now.value, turn.index, turn.runData);
    });
    const firstScope = scopeFor(run, turnIndex, runData);
    const set =
      mounted.length === 0
        ? undefined
        : Toolkit.serve({ mounted, scope: firstScope, live: liveScope, rt: full() });
    return {
      set,
      // What a session is told once, as it opens. Not the context, which is each message's own,
      // nor the mode, which an open session may be able to change.
      key: JSON.stringify([
        set?.list.map((each) => each.name) ?? [],
        run.toolkits ?? {},
        spec.instructions ?? "",
        settings.instructionsMode ?? "append",
        settings.mcpServers,
        spec.skills,
        spec.subagents ?? null,
        // A harness that returns the result itself is given its schema as the session opens.
        spec.result === undefined ? null : Schemas.objectSchemaOf(spec.result),
      ]),
      instructions: mounted.flatMap(({ kit, options: kitOptions }) => {
        const text = kit.instructions(firstScope, kitOptions);
        return text === undefined || text === "" ? [] : [text];
      }),
    };
  };

  /**
   * Keeps the files of a run's workspace as they are, before or after it: noted on its thread's
   * stream, with where it was taken. Nest's own files (the store's database, its journal, the
   * attachments) are never in one, so a rollback never writes over them. A directory in no git
   * repository has nothing to keep them with, and one that could not be kept stops no run.
   */
  const checkpoint = (
    run: Store.Run,
    workspace: Workspace.Workspace,
    when: "before" | "after",
    fence: Fence,
  ) =>
    Effect.gen(function* () {
      const id = Events.makeId("cp");
      const dir = workspace.path;
      const root = yield* Workspace.repositoryRoot(dir);
      const { commit } = yield* Checkpoints.capture(dir, {
        id,
        message: `nest: ${when} ${run.id}`,
        excludePaths: ownedIn(root),
      });
      const repository = yield* repositoryOf(dir);
      yield* fence((tx) =>
        Store.keyNotTaken(
          tx.append(Events.threadStream(run.thread), [
            Events.encode({
              type: "checkpoint.captured",
              checkpoint: id,
              run: run.id,
              when,
              commit,
              ...(workspace.id === undefined ? {} : { workspace: workspace.id }),
              path: dir,
              ...(repository === undefined ? {} : { repository }),
            }),
          ]),
        ),
      );
    }).pipe(
      Effect.provideContext(rt.services),
      Effect.catch((error) =>
        (error._tag === "CheckpointError" && error.reason === "not_a_repo") ||
        error._tag === "WorkspaceError"
          ? Effect.logDebug(`Nest: no checkpoint ${when} ${run.id}: ${error.message}`)
          : Effect.logWarning(`Nest: no checkpoint ${when} ${run.id}: ${withCauses(error)}`),
      ),
    );

  /** Nest's own files that are in the repository `root`, from its root, as a capture leaves out. */
  const ownedIn = (root: string): ReadonlyArray<string> => {
    const real = realOf(root) ?? root;
    return config.ownedPaths.flatMap((owned) => {
      const relative = NodePath.relative(real, realOf(owned) ?? owned);
      return relative === "" || relative.startsWith("..") || NodePath.isAbsolute(relative)
        ? []
        : [relative.split(NodePath.sep).join("/")];
    });
  };

  const execute = Effect.fnUntraced(function* (
    run: Store.Run,
    options: ExecuteOptions,
    {
      stopping,
      ending,
    }: {
      /** Ends the run's turn in progress, and every later one of it, where it is. */
      readonly stopping: Deferred.Deferred<Interrupt>;
      /** What is done once the run has its answer, or has failed. */
      readonly ending: { after: Effect.Effect<void> };
    },
  ): Effect.fn.Return<Outcome, RunError, Scope.Scope> {
    const fence = fenceOf(store, owner, run.id, options.lost);
    const base = yield* Presets.needBase(rt, run);
    // The code its dispatch gave lives in the process that dispatched it.
    const inline = rt.inline.get(run.id);
    const code = [...(run.tools ?? []), ...(run.code ?? [])];
    if (code.length > 0 && inline === undefined) {
      return yield* new InvalidDispatch({
        reason: "code_gone",
        preset: base.name,
        issues: code.join(", "),
      });
    }
    const spec = Presets.effective(base, run, inline);
    const found = yield* store.threads.get(run.thread);
    if (Option.isNone(found)) {
      return yield* new ThreadError({ thread: run.thread, reason: "not_found" });
    }
    const thread = found.value;
    const data = yield* Presets.decodeData(spec, thread.id, thread.data);
    const runData = yield* Presets.decodeRunData(spec, run);
    const workspace = yield* workspaceFor(spec, run, thread, data, options.retained, fence);
    const cwd = path.resolve(workspace.path, run.cwd ?? ".");
    const ownEvents = yield* store.stream(Events.runStream(run.id));
    // A caller that may not raise access keeps the agent in its workspace: a symbolic link out of
    // it is followed before it is allowed.
    if (run.restrictCwd === true && !isInside(realOf(cwd), realOf(workspace.path))) {
      return yield* new InvalidDispatch({
        reason: "invalid_workspace",
        preset: spec.name,
        issues: `its cwd (${run.cwd ?? "."}) leads out of its workspace.`,
      });
    }
    // Every model would fail in it, each saying only that its process did not start.
    if (!existsSync(cwd)) {
      return yield* new Workspace.WorkspaceError({ workspace: cwd, reason: "no_directory" });
    }
    const timeoutMillis = run.turnTimeout ?? config.turnTimeoutMillis;
    const idleMillis = run.idleTimeout ?? spec.idleTimeout ?? config.idleTimeoutMillis;
    const settings = Presets.sessionSettingsOf(config.session, spec, run, data);
    // The input of its next turn: the children it waited for, once it has, else its message. A
    // turn that went on at once with its children's outcomes makes them the input a fallback
    // model is given.
    let nextInput = run.resumeInput ?? run.input;
    const events = recorder(rt, run, fence);
    // What a turn left unfinished goes with the run's work here, however it ends.
    yield* Effect.addFinalizer(() => Effect.sync(() => rt.unfinished.delete(run.id)));
    let turnIndex = ownEvents.filter(({ event }) => event.type === "turn.started").length;

    const models = run.models.map(Models.refOf);
    // The models whose harness holds the run's access; under `best`, every model, and the ones
    // that cannot hold it say so when they run. One whose harness is gone (removed since the
    // dispatch, or never this worker's) is skipped. The run keeps the harnesses it finds here to
    // its end, whatever replaces them.
    const access = accessOf(spec, run.permissions);
    const unheld = new Map<string, Access.Holding>();
    const skipped: Array<Models.Attempt> = [];
    const usable: Array<Usable> = [];
    yield* Effect.ignore(rt.providers.sync);
    for (const model of models) {
      const found = yield* Effect.result(rt.harnesses.use(model.provider));
      if (found._tag === "Failure") {
        skipped.push({
          model: Models.selectionOf(model),
          kind: "unknown_provider",
          reason: found.failure.message,
        });
        continue;
      }
      const on = found.success;
      const holding = holdingOf(on.harness, access);
      if (holding.held) {
        usable.push({ ...model, on });
      } else if (spec.enforce === "best") {
        unheld.set(Models.keyOf(model), holding);
        usable.push({ ...model, on });
      } else {
        skipped.push({
          model: Models.selectionOf(model),
          kind: "access",
          reason: Presets.unheldReason(model, access, holding),
        });
      }
    }
    for (const skip of skipped) {
      yield* events.record({
        type: "attempt.skipped",
        model: skip.model,
        kind: skip.kind,
        reason: skip.reason,
      });
    }
    if (usable.length === 0) {
      return yield* new Models.ModelsExhausted({ attempts: skipped });
    }

    const kits = kitsFor(
      { spec, run, data, runData, workspace, access, settings },
      turnIndex,
      options.lost,
    );
    const setup: Setup = { spec, run, data, runData, cwd, workspace, access, settings, kits };
    const isStopping = () => Deferred.isDoneUnsafe(stopping);
    const runCheck = (value: unknown, attempt: number, final: boolean) =>
      Effect.suspend(() =>
        spec.check === undefined
          ? Effect.succeed(Preset.accept())
          : spec.check(value, {
              preset: run.preset,
              project: run.project,
              thread: run.thread,
              run: run.id,
              data,
              runData,
              attempt,
              final,
              cwd,
              workspace,
            }),
      ).pipe(
        Effect.provideService(
          Tool.ToolContext,
          Tool.ToolContext.of({
            preset: run.preset,
            project: run.project,
            thread: run.thread,
            run: run.id,
            turn: Math.max(0, turnIndex - 1),
            actor: run.origin.kind === "caller" ? run.origin.actor : undefined,
            data,
            runData,
            workspace,
          }),
        ),
        Effect.provideContext(rt.services),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.fail(
                new NoResult({
                  ...definedOf({ preset: Presets.nameOf(run) }),
                  reason: "check_failed",
                  cause: Cause.squash(cause),
                }),
              ),
        ),
      );

    yield* Tracing.annotate({
      "nest.isolation": workspace.id === undefined ? "none" : "worktree",
      "nest.access": access.level,
    });
    const attempt = Effect.fn("nest.attempt")(
      function* (model: Usable) {
        yield* Tracing.annotate(Tracing.modelAttributes(model));
        // Read again for each attempt: after a failover it has this run's turns so far.
        const thread = Handoff.threadOf(store, run);
        // A session of the harness that had this one's name before is not gone on with.
        const last = yield* Handoff.heldBy(thread, model);
        const held =
          last !== undefined && model.on.slot.owns(run.thread, last.session) ? last : undefined;
        const entry = yield* sessionFor(setup, model, held?.session);
        const turn: LiveTurn = {
          run,
          runData,
          id: undefined,
          index: turnIndex,
          submitted: Option.none(),
          wait: undefined,
          fence,
          // Under `ask`, only Nest's own tools go without asking: another MCP server's are the
          // caller's to allow, as any tool of the harness's.
          permit: (request) =>
            run.permissions === "auto" || isOurs(entry.tools, request)
              ? Effect.succeed(entry.policy(request))
              : busyWhile(entry.activity, turn.traced(approve(run, request, fence))),
          ask: (request) => busyWhile(entry.activity, turn.traced(question(run, request, fence))),
          record: events.record,
          report: (problem, details) =>
            events.record(
              Events.encode({
                type: "problem.reported",
                problem,
                ...(details === undefined ? {} : { details }),
              }),
            ),
          traced: (effect) => effect,
        };
        const ours = (call: { readonly title: string; readonly tool?: string | undefined }) =>
          isOurs(entry.tools, call);
        /** The spans of the turn in progress. */
        let spans: Tracing.TurnSpans | undefined;
        /** What counts it. */
        let meter: Metrics.TurnMeter | undefined;
        /** A turn of the agent's as a span, which what it does is beneath. */
        const asChat = <E, R>(text: string, turned: Effect.Effect<Harness.Reply, E, R>) =>
          Effect.gen(function* () {
            meter = yield* Metrics.turnMeter(model, ours);
            spans = yield* Tracing.turnSpans(ours);
            turn.traced = yield* Tracing.within;
            yield* Tracing.asked(text);
            const reply = yield* meter.around(turned);
            yield* Tracing.answered(reply.text);
            return reply;
          }).pipe(
            Effect.ensuring(Effect.suspend(() => spans?.end ?? Effect.void)),
            Tracing.withSpan(`chat ${model.model ?? model.provider}`, {
              "gen_ai.operation.name": "chat",
              ...Tracing.modelAttributes(model),
              "nest.turn": turnIndex,
            }),
          );
        const firstInput = nextInput;
        const goesOn = !entry.fresh || entry.session.resumed;
        const told = yield* Handoff.tell(thread, model, firstInput, goesOn ? held : undefined);
        const unfinished = yield* Handoff.unfinished(thread, firstInput);
        const note =
          unfinished === undefined
            ? options.cutOff
              ? `${RESUMED_NOTE}\n\n`
              : ""
            : `${unfinishedNote(unfinished.model, unfinished.reason)}\n\n`;
        entry.fresh = false;
        entry.turn = turn;
        entry.inline = inline;
        // The turn its agent began by itself, for the run that was made to take it. With the
        // session gone since, the agent is told instead what its message says.
        let begun = run.origin.kind === "background" ? entry.session.background?.turn() : undefined;
        yield* events.record(
          Events.encode({
            type: "attempt.started",
            model: Models.selectionOf(model),
            session: entry.session.id,
            resumed: entry.session.resumed,
            preamble: told.handoff === undefined ? "none" : "history",
          }),
        );
        // On a session open since an earlier run, the harness says it again only once it changes.
        if (entry.said !== undefined) {
          yield* events.record({ type: "session.updated", ...entry.said });
        }
        // Both are stored before the prompt is sent: a worker that stops in between leaves a
        // session nothing shows to have heard it, which is not gone on with (`Handoff.heldBy`).
        if (told.handoff !== undefined) {
          yield* events.record(
            encodeHandoff({
              type: "context.handoff",
              model: Models.selectionOf(model),
              session: entry.session.id,
              ...told.handoff,
            }),
          );
        }
        const holding = unheld.get(Models.keyOf(model));
        if (holding !== undefined) {
          yield* events.record({
            type: "session.updated",
            notice: Presets.unheldReason(model, access, holding),
          });
        }
        // Of the harness the run holds: its name may be another's by now, or no one's.
        const { capabilities } = model.on.harness;
        if (spec.subagents === true && capabilities.subagents !== true) {
          yield* events.record({
            type: "session.updated",
            notice: `${Models.keyOf(model)} has no subagents Nest can allow: the agent runs without them.`,
          });
        }
        const does = entry.session.capabilities;
        if (settings.mcpServers.length > 0 && does.externalMcp !== true) {
          yield* events.record({
            type: "session.updated",
            notice: `${Models.keyOf(model)} cannot connect to other MCP servers: the agent runs without ${settings.mcpServers.map(({ name }) => name).join(", ")}.`,
          });
        }
        if (settings.mode !== undefined && does.modes !== true) {
          yield* events.record({
            type: "session.updated",
            notice: `${Models.keyOf(model)} has no modes: the agent does not run in "${settings.mode}".`,
          });
        }

        // The usage limit the harness showed in the turn's usage: the one that ran out, if one did.
        let limit: Harness.UsageLimit | undefined;
        /** How much context the model holds, as the harness told it in the turn. */
        let contextSize: number | undefined;
        let input: Events.TurnInput = firstInput;
        const activity = entry.activity;
        // The turn in progress, by its harness's id, and the last message said in it: what an
        // interrupt leaves of it.
        let current: string | undefined;
        let saying:
          | { readonly item: string; readonly text: string; readonly open: boolean }
          | undefined;
        // Where each delta's text starts in its item's: numbered here, whatever the harness says.
        const offsets = new Map<string, number>();
        const numbered = (event: Harness.SessionEvent): Harness.SessionEvent => {
          if (
            event.type !== "message.delta" &&
            event.type !== "reasoning.delta" &&
            event.type !== "tool.output.delta"
          ) {
            return event;
          }
          const key = `${event.type}:${event.item}`;
          const offset = offsets.get(key) ?? 0;
          offsets.set(key, offset + event.text.length);
          return { ...event, offset };
        };
        // Every event the harness sends is a word from it: the idle timer starts again.
        const observe = (given: Harness.SessionEvent) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            spans?.observe(given);
            meter?.observe(given);
            const event = numbered(given);
            activity.last = now;
            if (event.type === "workflow.updated") {
              noteWorkflow(activity, event, now);
            }
            if (event.type === "session.updated") {
              entry.said = Events.settingsAfter(entry.said, event);
            }
            if (event.type === "usage" && event.contextSize !== undefined) {
              contextSize = event.contextSize;
            }
            if (
              event.type === "usage" &&
              event.limit !== undefined &&
              (limit?.status !== "rejected" || event.limit.status === "rejected")
            ) {
              limit = event.limit;
            }
            if (
              (event.type === "message.delta" || event.type === "message.completed") &&
              event.agent === undefined
            ) {
              const before =
                event.type === "message.delta" && saying?.item === event.item ? saying.text : "";
              const open = event.type === "message.delta";
              saying = { item: event.item, text: `${before}${event.text}`, open };
            }
            if (event.type === "turn.started") {
              turn.id = event.turn;
              current = event.turn;
              turn.index = turnIndex;
              const index = turnIndex;
              turnIndex += 1;
              const { model: said, ...began } = event;
              return events.record(
                encodeTurnStarted({
                  ...began,
                  // As the provider calls the one it answers with, where it says.
                  model: {
                    ...Models.selectionOf(model),
                    ...(said === undefined ? {} : { model: said }),
                  },
                  index,
                  input,
                }),
              );
            }
            return events.record(event);
          });
        // Once the run is interrupted: the harness ends the turn by itself, where it can, or the
        // turn is stopped, which cancels it on the harness. What it said is its reply.
        // The whole handshake is bounded: a harness slow to take the ask holds the turn up no
        // longer than one that took it and goes on.
        const interrupted = Effect.gen(function* () {
          yield* Deferred.await(stopping);
          const ask = entry.session.interrupt;
          if (ask !== undefined) {
            yield* Effect.result(ask()).pipe(
              Effect.flatMap((asked) => (asked._tag === "Success" ? Effect.never : Effect.void)),
              Effect.timeoutOption(INTERRUPT_GRACE),
            );
          }
          return { text: saying?.text ?? "" } satisfies Harness.Reply;
        });
        // A message its harness did not complete: what was said is kept, for who reads the thread
        // and as what its session heard.
        const endSaying = Effect.suspend(() => {
          if (saying?.open !== true) {
            return Effect.void;
          }
          const { item, text } = saying;
          saying = { item, text, open: false };
          return events.record({ type: "message.completed", item, text });
        });
        const noteInterrupt = Effect.gen(function* () {
          const { by, reason } = yield* Deferred.await(stopping);
          yield* endSaying;
          const why = {
            ...(by === undefined ? {} : { by }),
            ...(reason === undefined ? {} : { reason }),
          };
          // Before the harness began its turn, `run.interrupt_requested` says it all.
          if (current !== undefined) {
            yield* events.record(
              Events.encode({ type: "turn.interrupted", turn: current, ...why }),
            );
          }
        });
        // A stopped turn (a cancel, the run's lease lost) keeps what its message said so far, and
        // what its open tool calls came to, for who reads the thread again: written briefly.
        const flush = Effect.andThen(endSaying, events.endTools).pipe(
          Effect.timeout(FLUSH_TIMEOUT),
          Effect.exit,
        );
        // Takes an interrupt while a turn is in progress, recorded on the run in its own fenced
        // transaction before the turn is told.
        const takeInterrupt = (interrupt: Interrupt, recorded: boolean) =>
          Effect.gen(function* () {
            if (Deferred.isDoneUnsafe(stopping)) {
              return true;
            }
            if (!recorded) {
              const written = yield* Effect.exit(
                fence((tx) =>
                  Store.keyNotTaken(
                    tx.append(Events.runStream(run.id), [
                      {
                        type: "run.interrupt_requested",
                        ...(interrupt.by === undefined ? {} : { by: interrupt.by }),
                        ...(interrupt.reason === undefined ? {} : { reason: interrupt.reason }),
                      },
                    ]),
                  ),
                ),
              );
              if (written._tag === "Failure") {
                return false;
              }
            }
            return yield* Deferred.succeed(stopping, interrupt);
          });
        const prompt = Effect.fnUntraced(function* (given: Events.TurnInput, prefix = "") {
          // The turn its agent began by itself is under way already.
          const spent = begun === undefined ? yield* Budget.spentBy(store, run.rootRun) : undefined;
          if (spent !== undefined) {
            return yield* spent;
          }
          input = given;
          current = undefined;
          saying = undefined;
          const native = entry.session.capabilities.attachments;
          const attachments = native
            ? yield* withBytes(History.attachmentsOf(given)).pipe(
                Effect.mapError(
                  (issues) =>
                    new InvalidDispatch({
                      reason: "invalid_attachments",
                      preset: spec.name,
                      issues,
                    }),
                ),
              )
            : [];
          if (isStopping()) {
            return { text: "" } satisfies Harness.Reply;
          }
          const reply: Harness.Reply = yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              interrupts.set(run.id, takeInterrupt);
            }),
            () => {
              const text = `${prefix}${History.textOf(given, !native)}`;
              return asChat(text, Effect.raceFirst(converse(text, attachments), interrupted));
            },
            () =>
              Effect.sync(() => {
                if (interrupts.get(run.id) === takeInterrupt) {
                  interrupts.delete(run.id);
                }
              }),
          ).pipe(
            Effect.onInterrupt(() => flush),
            Effect.catch((error) =>
              isStopping() && error.kind === "cancelled"
                ? Effect.succeed<Harness.Reply>({ text: saying?.text ?? "" })
                : Effect.fail(error),
            ),
          );
          if (isStopping()) {
            yield* noteInterrupt;
          }
          return reply;
        });

        // A turn that outlasts its time is interrupted, which cancels it on the harness. A
        // session that takes no attachments gets them as lines of the text.
        const converse = (text: string, attachments: ReadonlyArray<Harness.Attachment>) => {
          const events = begun ?? entry.session.prompt({ text, attachments });
          begun = undefined;
          const turned = Harness.runTurn(events, observe);
          // A turn whose harness goes quiet is stopped too, unless the idle time is 0.
          const watched = Effect.flatMap(Clock.currentTimeMillis, (now) => {
            activity.last = now;
            activity.workflows.clear();
            activity.worked = 0;
            return idleMillis > 0
              ? Effect.raceFirst(turned, idleWatch(activity, idleMillis, Models.keyOf(model)))
              : turned;
          });
          // Nest's own limit leaves out the time a workflow works; one the dispatch gave holds.
          const late =
            run.turnTimeout === undefined
              ? turnLimit(activity, timeoutMillis)
              : Effect.sleep(Duration.millis(timeoutMillis));
          return Effect.raceFirst(
            watched,
            Effect.flatMap(late, () =>
              Effect.fail(
                new Harness.HarnessError({
                  kind: "timeout",
                  harness: Models.keyOf(model),
                  reason: "timeout",
                  timeoutMillis,
                }),
              ),
            ),
          ).pipe(
            Effect.catch((error) =>
              Effect.flatMap(
                error.kind === "usage_limit"
                  ? limitedBy(model, error, limit)
                  : Effect.succeed(error),
                Effect.fail,
              ),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                contextSize === undefined || model.model === undefined
                  ? Effect.void
                  : rt.providers.noteContext(model, contextSize),
              ),
            ),
          );
        };

        // A turn, and while it ends with a wait armed, the turns after it: at once with the
        // children's outcomes when they have ended, else none (`undefined`): the run waits.
        const promptThrough = (given: Events.TurnInput, prefix = "") =>
          Effect.gen(function* () {
            let answered = yield* prompt(given, prefix);
            for (;;) {
              const armed = turn.wait;
              turn.wait = undefined;
              // An interrupted run does not wait for its children either: it ends with what it has.
              if (armed === undefined || isStopping()) {
                return answered;
              }
              const next = yield* fence((tx) =>
                Delegation.suspendOrContinue(tx, run.id, armed, owner),
              );
              if (next.kind === "suspended") {
                return undefined;
              }
              nextInput = next.input;
              answered = yield* prompt(next.input);
            }
          });
        const startedAt = yield* Clock.currentTimeMillis;
        // A harness's command (`/compact`) is one only at the very start of its message: neither
        // the time limit nor the context goes before it.
        const command = isSlashCommand(firstInput);
        // No limit to tell of: none at all, or one past the last date there is.
        const timeLimit = Number.isNaN(new Date(startedAt + timeoutMillis).getTime())
          ? ""
          : `${timeLimitLine(startedAt, timeoutMillis)}\n\n`;
        const first = yield* promptThrough(
          firstInput,
          command
            ? `${told.text}${note}`
            : `${timeLimit}${
                settings.context === undefined ? "" : `${contextBlock(settings.context)}\n\n`
              }${told.text}${note}`,
        );
        if (first === undefined) {
          yield* closeLive(run.thread);
          return { kind: "waiting" } satisfies Outcome;
        }
        let reply = first;
        const done = (output: unknown): Outcome => ({
          kind: "answered",
          text: reply.text,
          model: Models.selectionOf(model),
          output,
        });
        const schema = spec.result;
        if (schema === undefined) {
          return done(undefined);
        }
        const accept = (): Effect.Effect<
          Schemas.Decoded,
          { readonly reason: NoResult["reason"]; readonly issues?: string }
        > => {
          if (!entry.native) {
            return Option.match(turn.submitted, {
              onNone: () => Effect.fail({ reason: "not_submitted" as const }),
              onSome: Effect.succeed,
            });
          }
          return reply.output === undefined
            ? Effect.fail({ reason: "no_output" as const })
            : schema
                .decode(reply.output)
                .pipe(Effect.mapError((issues) => ({ reason: "invalid_output" as const, issues })));
        };
        // One loop for every reason to send a result back: none given, its schema, its check.
        const answers = spec.resultRetries + 1;
        for (let index = 1; ; index++) {
          // An interrupted run is not asked again.
          const final = index >= answers || isStopping();
          const got = yield* Effect.result(accept());
          let rejected: {
            readonly by: "missing" | "schema" | "check";
            readonly failures: ReadonlyArray<string>;
            readonly reason: NoResult["reason"];
            readonly tell: string;
          };
          if (got._tag === "Success") {
            const outcome = yield* runCheck(got.success.value, index, final);
            if (outcome._tag === "Accept") {
              if (outcome.value === undefined) {
                return done(got.success.json);
              }
              const json = yield* schema.toJson(outcome.value).pipe(
                Effect.mapError(
                  (issues) =>
                    new NoResult({
                      ...definedOf({ preset: Presets.nameOf(run) }),
                      reason: "check_failed",
                      cause: new Error(
                        `The check's corrected result does not match the schema:\n${issues}`,
                      ),
                    }),
                ),
              );
              return done(json);
            }
            rejected = {
              by: "check",
              failures: outcome.failures,
              reason: "rejected",
              tell: checkFailures(outcome.failures, entry.native),
            };
          } else {
            const { reason, issues } = got.failure;
            rejected =
              reason === "not_submitted"
                ? {
                    by: "missing",
                    failures: [`${Tool.SUBMIT_RESULT} was not called`],
                    reason,
                    tell: RESULT_REMINDER,
                  }
                : {
                    by: reason === "no_output" ? "missing" : "schema",
                    failures: [issues ?? "there is no result"],
                    reason,
                    tell: `Your result does not match the schema:\n${issues ?? "there is none"}\nAnswer again with a corrected result.`,
                  };
          }
          yield* events.record({
            type: "result.rejected",
            attempt: index,
            by: rejected.by,
            failures: rejected.failures,
          });
          if (final) {
            return yield* new NoResult({
              ...definedOf({ preset: Presets.nameOf(run) }),
              reason: rejected.reason,
              ...(rejected.reason === "rejected" ? { failures: rejected.failures } : {}),
              cause: new Error(
                `${rejected.failures.join("\n")}\nIts last message: ${reply.text.slice(0, 500) || "(none)"}`,
              ),
            });
          }
          turn.submitted = Option.none();
          const retried = yield* promptThrough({
            kind: "system",
            reason: "result_retry",
            text: rejected.tell,
          });
          if (retried === undefined) {
            yield* closeLive(run.thread);
            return { kind: "waiting" } satisfies Outcome;
          }
          reply = retried;
        }
      },
      // A session whose turn failed is not trusted with the next one.
      (effect, model) =>
        Effect.tapError(effect, (error) =>
          isHarnessError(error)
            ? closeLive(run.thread).pipe(
                Effect.andThen(
                  error.kind === "cancelled"
                    ? Effect.void
                    : events.record({
                        type: "attempt.failed",
                        model: Models.selectionOf(model),
                        error: {
                          kind: error.kind,
                          reason: error.reason,
                          message: error.message,
                          ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
                          ...(error.detail === undefined ? {} : { detail: error.detail }),
                        },
                      }),
                ),
              )
            : Effect.void,
        ),
      Effect.ensuring(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const current = live.get(run.thread);
          if (current !== undefined) {
            current.turn = undefined;
            current.lastUsedAt = now;
            if (current.session.isClosed?.() === true) {
              yield* closeLive(run.thread);
            }
          }
        }),
      ),
    );

    // With every model cooling after a usage limit, the run pauses until the first reset, as
    // long as its pauses stay within `maxPause`; past that, the models are tried anyway.
    const pausedFor = ownEvents.reduce((total, stored) => {
      const paused = decodePaused(stored.event);
      if (Option.isNone(paused) || paused.value.until === undefined) {
        return total;
      }
      return total + Math.max(0, Date.parse(paused.value.until) - Date.parse(stored.at));
    }, 0);
    const pauseFor = Effect.gen(function* () {
      const until = yield* failover.cooling(usable);
      if (until === undefined) {
        return undefined;
      }
      const wait = until - (yield* Clock.currentTimeMillis);
      return wait > 0 && pausedFor + wait <= (run.maxPause ?? config.maxPauseMillis)
        ? until
        : undefined;
    });
    const pausedAt = yield* pauseFor;
    if (pausedAt !== undefined) {
      return { kind: "paused", until: pausedAt } satisfies Outcome;
    }
    if (settings.checkpoints) {
      // One that goes on after a wait or its worker's end has its files from before already.
      if (turnIndex === 0) {
        yield* checkpoint(run, workspace, "before", fence);
      }
      ending.after = checkpoint(run, workspace, "after", fence);
    }
    // A toolkit's cleanup is the worker's, once the run has ended (a `run.release` row).
    const outcome = yield* Effect.result(failover.run(usable, attempt));
    if (outcome._tag === "Success") {
      return outcome.success;
    }
    if (outcome.failure._tag === "ModelsExhausted") {
      const until = yield* pauseFor;
      if (until !== undefined) {
        return { kind: "paused", until } satisfies Outcome;
      }
      if (skipped.length > 0) {
        return yield* new Models.ModelsExhausted({
          attempts: [...skipped, ...outcome.failure.attempts],
        });
      }
    }
    return yield* Effect.fail(outcome.failure);
  });

  const steerTarget = (run: string): Steers.Target | undefined => {
    const entry = [...live.values()].find((session) => session.turn?.run.id === run);
    const turn = entry?.turn;
    const session = entry?.session;
    const steer = session?.steer;
    if (
      entry === undefined ||
      turn?.id === undefined ||
      session?.capabilities.steer !== true ||
      steer === undefined
    ) {
      return undefined;
    }
    const id = turn.id;
    return {
      turn: id,
      send: (sent) =>
        Effect.suspend(() => {
          // The turn it was meant for ended before the harness was asked: it has not been sent.
          if (entry.turn !== turn || turn.id !== id) {
            return Effect.succeed("declined" as const);
          }
          const takes = session.capabilities.attachments;
          return withBytes(takes ? History.attachmentsOf(sent.input) : []).pipe(
            Effect.matchEffect({
              // The next message says what is missing.
              onFailure: () => Effect.succeed("declined" as const),
              onSuccess: (attachments) =>
                entry.turn !== turn || turn.id !== id
                  ? Effect.succeed("declined" as const)
                  : steer({ text: History.steerTextOf(sent, !takes), attachments }),
            }),
          );
        }),
    };
  };

  const closeIdle = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const due = [...live].filter(([thread, entry]) => isIdle(thread) && now >= closesAt(entry));
    // Apart from the caller, which a harness slow to stop must not hold up.
    if (config.sessionIdleMillis > 0 && due.length > 0) {
      yield* Effect.forkIn(closeAll(due.map(([thread]) => thread)), nestScope);
    }
  });

  const forkSession: Executor["forkSession"] = (from, to) =>
    Effect.suspend(() => {
      const entry = live.get(from);
      const session = entry?.session;
      if (
        entry === undefined ||
        !isIdle(from) ||
        session?.capabilities.fork !== true ||
        session.fork === undefined
      ) {
        return Effect.succeed(undefined);
      }
      return tendOnly(from, session.fork()).pipe(
        Effect.timeout(FORK_TIMEOUT),
        Effect.map(({ id }) => {
          entry.slot.opened(to, id);
          return { model: Models.selectionOf(entry.model), id, of: session.id };
        }),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning(
              `Nest: ${Models.keyOf(entry.model)} did not copy its session, so the copy of the thread is told it instead: ${withCauses(error)}`,
            ),
            undefined,
          ),
        ),
      );
    });

  /**
   * The thread's session as its last run left it, opened again when it was closed; none when
   * there is none to go on with. It is opened as that run had it, but for its dispatch's tools,
   * which are gone: no turn runs in it here, and a run that needs other ones opens its own.
   */
  const sessionOf = Effect.fnUntraced(function* (thread: Store.Thread) {
    const run = (yield* store.runs.list({ thread: thread.id, order: "desc" })).find(
      (each) => each.session !== undefined && !Store.isRolledBack(thread, each.id),
    );
    const spec = run === undefined ? undefined : Presets.of(rt, run);
    if (run?.model === undefined || spec === undefined) {
      return undefined;
    }
    const model = Models.refOf(run.model);
    const on = yield* rt.harnesses.use(model.provider);
    const held = yield* Handoff.heldBy(Handoff.threadOf(store, run), model);
    if (held === undefined || !on.slot.owns(thread.id, held.session)) {
      return undefined;
    }
    const { harness } = on;
    const open = live.get(thread.id);
    if (open?.session.id === held.session) {
      return { session: open.session, harness };
    }
    if (harness.capabilities.compaction === false) {
      return yield* new UnsupportedCapability({ harness: harness.label, capability: "compaction" });
    }
    const data = yield* Presets.decodeData(spec, thread.id, thread.data);
    const runData = yield* Presets.decodeRunData(spec, run);
    const place = yield* Presets.placeOf(spec, { root: config.root, path }, thread, run);
    if (place === undefined) {
      return undefined;
    }
    const workspace = Workspace.onHost(spawner, path, place);
    const access = accessOf(spec, run.permissions);
    const settings = Presets.sessionSettingsOf(config.session, spec, run, data);
    const opened = yield* sessionFor(
      {
        spec,
        run,
        data,
        runData,
        cwd: path.resolve(place.path, run.cwd ?? "."),
        workspace,
        access,
        settings,
        kits: kitsFor({ spec, run, data, runData, workspace, access, settings }, 0, Effect.void),
      },
      { ...model, on },
      held.session,
    );
    if (opened.session.resumed) {
      return { session: opened.session, harness };
    }
    // Its harness no longer has the session, and gave a new one: there is nothing in it.
    yield* closeLive(thread.id);
    return undefined;
  });

  const compact: Executor["compact"] = Effect.fn("Nest.compact")(
    function* (id, instructions, request) {
      const thread = Option.getOrUndefined(yield* store.threads.get(id));
      if (thread === undefined || thread.deletedAt !== undefined) {
        return yield* new ThreadError({
          thread: id,
          reason: thread === undefined ? "not_found" : "deleted",
        });
      }
      // Another process's request is answered by the worker, fenced on its lease (`Worker`).
      const compacted = (result: Harness.CompactionResult) =>
        request !== undefined
          ? Effect.void
          : Store.retryTransient(
              Store.keyNotTaken(
                store.transaction((tx) =>
                  tx.append(Events.threadStream(id), [
                    Events.encode({ type: "compaction.completed", ...result }),
                  ]),
                ),
              ),
            );
      const work = Effect.gen(function* () {
        const held = yield* sessionOf(thread);
        if (held === undefined) {
          return {};
        }
        const { session, harness } = held;
        if (session.capabilities.compaction !== true || session.compact === undefined) {
          return yield* new UnsupportedCapability({
            harness: harness.label,
            capability: "compaction",
          });
        }
        const result = yield* session
          .compact(instructions === undefined ? undefined : { instructions })
          .pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(config.turnTimeoutMillis),
              orElse: () =>
                Effect.fail(
                  new Harness.HarnessError({
                    kind: "timeout",
                    harness: harness.label,
                    reason: "timeout",
                    timeoutMillis: config.turnTimeoutMillis,
                  }),
                ),
            }),
            // As after a turn that failed: the next run opens it again.
            Effect.tapError(() => closeLive(id)),
          );
        const now = yield* Clock.currentTimeMillis;
        const entry = live.get(id);
        if (entry !== undefined) {
          entry.lastUsedAt = now;
        }
        yield* compacted(result);
        return result;
      });
      if (!isIdle(id)) {
        return yield* new ThreadError({ thread: id, reason: "busy" });
      }
      return yield* tendOnly(id, Effect.scoped(work));
    },
  );

  return {
    execute: (run, options) =>
      Effect.suspend(() => {
        const stopping = Deferred.makeUnsafe<Interrupt>();
        const ending = { after: Effect.void };
        return using(
          run.thread,
          execute(run, options, { stopping, ending }).pipe(
            Effect.tap((outcome) =>
              outcome.kind === "answered" ? Effect.suspend(() => ending.after) : Effect.void,
            ),
            Effect.tapError(() => Effect.suspend(() => ending.after)),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              interrupts.delete(run.id);
              // Its session is idle now: those over `maxLiveSessions` go, apart from the run,
              // which a harness slow to stop must not hold up.
              return Effect.asVoid(Effect.forkIn(trimTo(0), nestScope));
            }),
          ),
        );
      }),
    resolved,
    interrupt: (run, interrupt, recorded = false) =>
      Effect.suspend(() => {
        const take = interrupts.get(run);
        return take === undefined ? Effect.succeed(false) : take(interrupt, recorded);
      }),
    forkSession,
    compact,
    closeIdle,
    nextIdle: () => {
      const idle = [...live].filter(([thread]) => isIdle(thread));
      return config.sessionIdleMillis === 0 || idle.length === 0
        ? undefined
        : Math.min(...idle.map(([, entry]) => closesAt(entry)));
    },
    steerTarget,
    closeThreads: (threads) => Effect.forEach(threads, closeLive, { discard: true }),
    closeRetired,
    armWait: Effect.fnUntraced(function* (run, index, asked) {
      const entry = [...live.values()].find((session) => session.turn?.run.id === run);
      const turn = entry?.turn;
      if (turn === undefined || turn.index !== index) {
        return false;
      }
      const armed = turn.wait;
      const wait =
        armed === undefined
          ? asked
          : { ...armed, targets: [...new Set([...armed.targets, ...asked.targets])] };
      // Reserve the turn against concurrent tool calls. Acknowledge only after the commit.
      turn.wait = wait;
      return yield* turn
        .fence((tx) => {
          const now = turn.wait;
          // A retry may find another attempt on the same run lease.
          if (entry?.turn !== turn || turn.index !== index || now === undefined) {
            return Effect.succeed(false);
          }
          // As it is now, with what a call beside this one added to it.
          return Store.keyNotTaken(
            tx.append(Events.runStream(run), [{ type: "run.wait_armed", ...now }]),
          ).pipe(Effect.as(true));
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (turn.wait === wait) {
                turn.wait = armed;
              }
            }),
          ),
        );
    }),
  } satisfies Executor;
});
