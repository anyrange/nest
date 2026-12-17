// How the worker runs a run: its workspace, its thread's history, a session on the first model of
// its list that can answer (sessions are kept per thread between runs), each turn's events
// written to the store as they come, the result taken and checked, and a pause when every model
// is cooling after a usage limit. What it returns is the answer, or the time to resume at; the
// worker settles the run.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Access from "./Access.ts";
import * as Agent from "./Agent.ts";
import * as Agents from "./Agents.ts";
import * as Delegation from "./Delegation.ts";
import { withCauses } from "./errorText.ts";
import { InvalidDispatch, NoResult, ThreadError, UnknownAgent } from "./Errors.ts";
import type { RunError } from "./Errors.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import * as Handoff from "./Handoff.ts";
import * as History from "./History.ts";
import * as Models from "./Models.ts";
import { accessOf, accessPolicy, holdingOf, isOurs } from "./Policy.ts";
import type { ArmedWait, Runtime } from "./Runtime.ts";
import * as Schemas from "./Schemas.ts";
import * as Skills from "./Skills.ts";
import type * as Steers from "./Steers.ts";
import * as Store from "./Store.ts";
import * as Tool from "./Tool.ts";
import * as Toolkit from "./Toolkit.ts";
import * as ToolHost from "./ToolHost.ts";
import * as Workspace from "./Workspace.ts";

// Harnesses list MCP tools under their own names, such as `mcp__nest__submit_result`.
const RESULT_INSTRUCTIONS = `When you are done, call the \`${Tool.SUBMIT_RESULT}\` tool (listed as \`mcp__nest__${Tool.SUBMIT_RESULT}\` or \`nest/${Tool.SUBMIT_RESULT}\` on some harnesses) with your result. That call is your answer: what you write after it is not read. If it answers with errors, correct them and call it again.`;

const RESULT_REMINDER = `You ended your turn without calling the \`${Tool.SUBMIT_RESULT}\` tool, so your answer was not received. Call it now with your result: it is Nest's MCP tool, listed as \`mcp__nest__${Tool.SUBMIT_RESULT}\` on some harnesses.`;

/** What the agent is told when its check rejected its result. */
const checkFailures = (failures: ReadonlyArray<string>, native: boolean) =>
  `Your result was checked, and these need fixing:\n${failures.map((failure) => `- ${failure}`).join("\n")}\n${native ? "Answer again with the whole corrected result." : `Call \`${Tool.SUBMIT_RESULT}\` again with the whole corrected result.`}`;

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
export const timeLimitLine = (startedAt: number, limitMillis: number): string =>
  `You have ${inWords(limitMillis)} for this message: it started at ${new Date(startedAt).toISOString()}, and the turn is stopped at ${new Date(startedAt + limitMillis).toISOString()}.`;

/** Before the message of a run picked up after its worker died in the middle of its turn. */
const RESUMED_NOTE =
  "Your answer to the message below was cut off: the process running you stopped. Answer it again from the start; anything you did before may already show in the workspace.";

/** Before the message of a turn whose model failed in the middle of it, for whichever goes on. */
const unfinishedNote = (model: string, reason: string) =>
  `The message below was being answered by ${model}, which did not finish: ${reason} Go on from what it did: that may already show in the workspace.`;

const isHarnessError = Schema.is(Harness.HarnessError);
const decodeDecision = Schema.decodeUnknownOption(Harness.Decision);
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

/** What a run came to in the worker: an answer, or a pause until a limit resets. */
export type Outcome =
  | {
      readonly kind: "answered";
      readonly text: string;
      readonly model: string;
      /** The typed result's JSON, for an agent with one. */
      readonly output: unknown;
    }
  | { readonly kind: "paused"; readonly until: number }
  /** It gave up its session to wait for runs it started: `run.waiting` is written. */
  | { readonly kind: "waiting" };

/** The turn a session is in, for the run it is part of. */
interface LiveTurn {
  readonly run: Store.Run;
  /** The harness's id of the turn in progress, from its `turn.started`: what a steer names. */
  id: string | undefined;
  /** The run's turn, from 0. */
  index: number;
  /** The result `submit_result` took. */
  submitted: Option.Option<Schemas.Decoded>;
  /** The wait `wait_children` armed, for the turn's end. */
  wait: ArmedWait | undefined;
  readonly fence: Fence;
  readonly permit: Harness.SessionOptions["permit"];
  readonly report: (problem: string, details: string | undefined) => Effect.Effect<void>;
  /** Stores one of the run's events, fenced on its lease. */
  readonly record: (event: Events.Fields) => Effect.Effect<void>;
}

/**
 * When a session's harness last said anything, and how many waits it is in that are not its own
 * (an approval, one of Nest's tools): the idle timer counts neither.
 */
interface Activity {
  last: number;
  busy: number;
}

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
      const quiet = activity.busy > 0 ? 0 : now - activity.last;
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
  readonly model: string;
  /** The harness it is open on: one since replaced is not the next run's. */
  readonly slot: Harnesses.Slot;
  readonly effort: string | undefined;
  readonly access: Harness.Access;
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
  /** Its toolkits' tools and the dispatch's toolkit options, as a key: another run reuses it only with the same. */
  readonly kits: string;
  /** Whether no message has been sent in it yet. */
  fresh: boolean;
  turn: LiveTurn | undefined;
  /** When its harness last said anything: the idle timer's. */
  readonly activity: Activity;
}

const sameAccess = (a: Harness.Access, b: Harness.Access) =>
  a.level === b.level &&
  a.permissions === b.permissions &&
  a.network === b.network &&
  a.shell === b.shell;

const sum = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : a + b;

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "reasoningTokens",
  "totalTokens",
] as const;

/** A run's usage: its turns' last `usage` events, summed. */
export const usageOf = (events: ReadonlyArray<Events.Stored>): Events.UsageTotals | undefined => {
  let totals: { -readonly [K in keyof Events.UsageTotals]: Events.UsageTotals[K] } | undefined;
  for (const { event } of events) {
    if (event.type !== "usage") {
      continue;
    }
    const usage = Schema.decodeUnknownOption(Harness.Usage)(event);
    if (Option.isNone(usage)) {
      continue;
    }
    const next: { -readonly [K in keyof Events.UsageTotals]: Events.UsageTotals[K] } = {};
    for (const key of USAGE_KEYS) {
      const value = sum(totals?.[key], usage.value[key]);
      if (value !== undefined) {
        next[key] = value;
      }
    }
    const cost = usage.value.cost;
    const total =
      cost === undefined
        ? totals?.cost
        : totals?.cost === undefined
          ? cost
          : { amount: totals.cost.amount + cost.amount, currency: totals.cost.currency };
    if (total !== undefined) {
      next.cost = total;
    }
    totals = next;
  }
  return totals;
};

/** The events of a turn the store does not keep: they only show text as it comes. */
const LIVE_ONLY = new Set([
  "message.started",
  "message.delta",
  "reasoning.started",
  "reasoning.delta",
]);

/**
 * What a run's events go through: the store, one event a transaction, by its rules (deltas only
 * live, a tool's updates folded into its `tool.completed`, a turn's last usage, inputs and outputs
 * bounded), and the live bus.
 */
const recorder = (rt: Omit<Runtime, "local">, run: Store.Run, fence: Fence) => {
  let usage: typeof Harness.Usage.Type | undefined;
  const tools = new Map<string, { tool?: string; input?: unknown; updated: boolean }>();
  // The run's last stored event, which a live one comes after.
  let after = run.gseq;
  // Fenced on the run's lease, and tried again while the store fails: an event is not dropped.
  const write = (events: ReadonlyArray<Events.Fields>) =>
    fence((tx) => Store.keyNotTaken(tx.append(Events.runStream(run.id), events))).pipe(
      Effect.tap((stored) =>
        Effect.sync(() => {
          after = Math.max(after, ...stored.map(({ gseq }) => gseq));
        }),
      ),
      Effect.asVoid,
      Effect.catch((error) => Effect.logWarning(`Nest: ${withCauses(error)}`)),
    );
  const publish = (event: Events.Fields) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      PubSub.publish(rt.live, {
        live: true as const,
        at: new Date(now).toISOString(),
        project: run.project,
        thread: run.thread,
        run: run.id,
        after,
        event,
      }),
    ).pipe(Effect.asVoid);
  const takeUsage = (): Array<Events.Fields> => {
    const taken = usage;
    usage = undefined;
    return taken === undefined ? [] : [taken];
  };
  const record = (event: Events.Fields): Effect.Effect<void> => {
    switch (event.type) {
      case "message.started":
      case "message.delta":
      case "reasoning.started":
      case "reasoning.delta":
        return publish(event);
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
        tools.set(item, {
          ...(typeof tool === "string" ? { tool } : {}),
          ...(input === undefined ? {} : { input }),
          updated: false,
        });
        const { input: _input, ...rest } = event;
        return write([{ ...rest, ...(input === undefined ? {} : { input }) }]);
      }
      case "tool.updated": {
        const item = String(event["item"]);
        const known = tools.get(item) ?? { updated: false };
        if (event["input"] !== undefined) {
          known.input = Harness.bounded(event["input"]);
          known.updated = true;
        }
        tools.set(item, known);
        return publish(event);
      }
      case "tool.completed": {
        const item = String(event["item"]);
        const known = tools.get(item);
        tools.delete(item);
        const output = Harness.bounded(event["output"]);
        const { output: _output, ...rest } = event;
        return write([
          {
            ...rest,
            ...(known?.tool === undefined || rest["tool"] !== undefined
              ? {}
              : { tool: known.tool }),
            ...(known?.updated === true && known.input !== undefined ? { input: known.input } : {}),
            ...(output === undefined ? {} : { output }),
          },
        ]);
      }
      case "turn.completed":
      case "attempt.failed":
        return write([...takeUsage(), event]);
      default:
        return write([event]);
    }
  };
  return { record, isLiveOnly: (type: string) => LIVE_ONLY.has(type) };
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
   * Runs a run to its answer, or to a pause. `retained` gets a worktree's id when it is kept for
   * the run only. The run's harnesses are held for the caller's scope.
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
  /** Arms a wait on a run's turn in progress here; false when there is none, or one is armed. */
  readonly armWait: Runtime["local"]["armWait"];
}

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

  const live = new Map<string, LiveSession>();
  const waiters = new Map<string, Deferred.Deferred<Harness.Decision>>();
  /** The threads a run is being executed on: their sessions are in use, between turns too. */
  const working = new Set<string>();

  const closeLive = (thread: string) =>
    Effect.suspend(() => {
      const current = live.get(thread);
      if (current === undefined) {
        return Effect.void;
      }
      live.delete(thread);
      return Scope.close(current.scope, Exit.void);
    });

  /** Asks a caller: a request in the store, answered from any process. */
  const ask = (
    run: Store.Run,
    request: Harness.PermissionRequest,
    fence: Fence,
  ): Effect.Effect<Harness.Decision> =>
    Effect.suspend(() => {
      const id = Events.makeId("req");
      const decided = Deferred.makeUnsafe<Harness.Decision>();
      waiters.set(id, decided);
      const opened = fence((tx) =>
        Store.keyNotTaken(
          tx.append(Events.runStream(run.id), [
            Events.encode({
              type: "request.opened",
              request: id,
              kind: "approval",
              payload: request,
            }),
          ]),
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
          Effect.succeed<Harness.Decision>({
            outcome: "reject",
            reason: `The request could not be stored: ${error.message}`,
          }),
        ),
        Effect.onInterrupt(() => cancelled),
        Effect.ensuring(Effect.sync(() => waiters.delete(id))),
      );
    });

  const resolved = (stored: Events.Stored) =>
    Effect.suspend(() => {
      const event = decodeResolved(stored.event);
      if (Option.isNone(event)) {
        return Effect.void;
      }
      const waiting = waiters.get(event.value.request);
      if (waiting === undefined) {
        return Effect.void;
      }
      const decision = Option.getOrElse(
        decodeDecision(event.value.response),
        (): Harness.Decision => ({ outcome: "reject", reason: "The answer was not a decision." }),
      );
      return Deferred.succeed(waiting, decision).pipe(Effect.asVoid);
    });

  /** The thread's workspace for the run: chosen, made or found again, and recorded. */
  const workspaceFor = Effect.fnUntraced(function* (
    agent: Agents.Named,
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
        ? yield* Agents.workspaceOf(agent, data)
        : { worktree: recordedRef.id });
    // The agent's own options for its worktrees (`auth`, directories), whichever choice names one.
    const agentChoice = yield* Agents.workspaceOf(agent, data).pipe(
      Effect.orElseSucceed((): Workspace.Choice => "current"),
    );
    const agentOptions =
      typeof agentChoice === "object" && "kind" in agentChoice ? agentChoice : undefined;
    if (choice === "current" || (typeof choice === "object" && "path" in choice)) {
      if (run.ref !== undefined) {
        return yield* new InvalidDispatch({
          reason: "invalid_ref",
          agent: agent.name,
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
        : Workspace.idOf(agent.name, thread.id);
    const record = Option.getOrUndefined(yield* store.workspaces.get(id));
    const given = typeof choice === "object" && "kind" in choice ? choice : undefined;
    const options: Omit<Workspace.WorktreeOptions, "kind"> = {
      ...agentOptions,
      ...given,
    };
    const made = yield* rt.worktrees.acquire({
      id,
      root: config.root,
      options,
      details: record?.details,
      ref: run.ref,
    });
    const retain = record?.retain ?? options.retain ?? "thread";
    const now = yield* Clock.currentTimeMillis;
    yield* fence((tx) =>
      Store.keyNotTaken(
        Effect.gen(function* () {
          yield* tx.workspaces.put({
            id,
            thread: record?.thread ?? thread.id,
            project: thread.project,
            agent: record?.agent ?? agent.name,
            kind: "worktree",
            path: made.path,
            retain,
            details: { ...made.details },
            createdAt: record?.createdAt ?? new Date(now).toISOString(),
          });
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
    // Where the run's report counts its commits from: the worktree's commit when the run first
    // took it, kept on the run's stream so that a run picked up again counts from there too.
    const recorded = (yield* store.stream(Events.runStream(run.id))).some(
      ({ event }) => event.type === "run.worktree",
    );
    if (!recorded) {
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

  const sessionFor = Effect.fnUntraced(function* (
    agent: Agents.Named,
    run: Store.Run,
    data: unknown,
    model: Usable,
    cwd: string,
    workspace: Workspace.Workspace,
    /** The harness's session on the thread to go on in, here or by its id. */
    resume: string | undefined,
    access: Harness.Access,
    kits: {
      readonly set: Harness.ToolSet | undefined;
      readonly key: string;
      readonly instructions: ReadonlyArray<string>;
    },
  ) {
    const existing = live.get(run.thread);
    if (
      existing !== undefined &&
      existing.session.id === resume &&
      existing.kits === kits.key &&
      existing.model === model.ref &&
      existing.slot === model.on.slot &&
      existing.effort === model.effort &&
      sameAccess(existing.access, access) &&
      existing.enforce === agent.enforce &&
      existing.cwd === cwd &&
      existing.workspace === workspace.path
    ) {
      return existing;
    }
    yield* closeLive(run.thread);

    const harness = model.on.harness;
    const result = agent.result;
    const native = harness.capabilities.structuredOutput && result !== undefined;
    const submits = result !== undefined && !native;
    const own_ = agent.tools(data);
    const problem = Tool.problemOf(own_);
    if (problem !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        agent: agent.name,
        issues: problem,
      });
    }
    let entry: LiveSession | undefined;
    const reportTool = Tool.make(Tool.REPORT_PROBLEM, {
      description: REPORT_PROBLEM_DESCRIPTION,
      input: Schema.Struct({
        problem: Schema.String.check(Schema.isMinLength(1)),
        details: Schema.optional(Schema.String),
      }),
      run: ({ problem: reported, details }) =>
        entry?.turn === undefined
          ? Effect.succeed("No turn is running, so the problem was not recorded.")
          : Effect.as(
              entry.turn.report(reported, details),
              "Recorded. Go on with your task as far as you can.",
            ),
    });
    const tools = agent.reportProblems ? [...own_, reportTool] : own_;
    const kitSet = kits.set;
    const clash = kitSet?.list.find((each) => tools.some((own) => own.name === each.name));
    if (clash !== undefined) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        agent: agent.name,
        issues: `its tool ${clash.name} has the name of a toolkit's tool.`,
      });
    }

    const scope = yield* Scope.fork(nestScope);
    // The session outlives the run, and holds its harness until it closes.
    yield* Scope.provide(model.on.keep, scope);
    // What a tool call knows: the turn it is part of, read when it is called.
    const context = Effect.sync(() => {
      const turn = entry?.turn;
      const origin = (turn?.run ?? run).origin;
      return Tool.ToolContext.of({
        agent: agent.name,
        project: run.project,
        thread: run.thread,
        run: (turn?.run ?? run).id,
        turn: turn?.index ?? 0,
        actor: origin.kind === "caller" ? origin.actor : undefined,
        data,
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
      submits && result !== undefined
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
                : entry?.turn?.wait !== undefined
                  ? Effect.succeed({
                      text: `Refused: you armed a wait with wait_children. End your turn now: your next turn starts with your children's outcomes, and you submit your result after them.`,
                      isError: true,
                    })
                  : result.decode(input).pipe(
                      Effect.map((value) => {
                        if (entry?.turn !== undefined) {
                          entry.turn.submitted = Option.some(value);
                        }
                        return { text: "Result received. You are done.", isError: false };
                      }),
                      Effect.catch((error) =>
                        Effect.succeed({
                          text: `The result is not valid. Fix these and call ${Tool.SUBMIT_RESULT} again:\n${error}`,
                          isError: true,
                        }),
                      ),
                    ),
          }
        : undefined;
    const untracked = submit ?? own;
    // A call of one of Nest's tools is a wait that is not the harness's: the idle timer stops.
    const activity: Activity = { last: 0, busy: 0 };
    const set: Harness.ToolSet = {
      list: untracked.list,
      call: (name, input) => busyWhile(activity, untracked.call(name, input)),
    };
    const names = set.list.map((tool) => tool.name);
    const policy = accessPolicy(names, access, {
      cwd,
      roots: [cwd, workspace.path],
      skills: agent.skills,
    });
    const instructions = [
      agent.instructions ?? "",
      agent.skills.length === 0 || harness.capabilities.nativeSkills
        ? undefined
        : Skills.listing(agent.skills),
      ...kits.instructions,
      submits ? RESULT_INSTRUCTIONS : undefined,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");

    const opened = yield* harness
      .open({
        cwd,
        model: model.model,
        instructions,
        tools: set,
        mountMcp: set.list.length > 0 ? host.mount(set) : Effect.succeed(undefined),
        output: native && result !== undefined ? result.jsonSchema : undefined,
        resume,
        access,
        enforce: agent.enforce,
        // A subagent has the agent's own tools: not the ones that answer or report for the run,
        // nor its toolkits', which start runs.
        subagents:
          agent.subagents === true ? { tools: own_.map((tool) => tool.name) } : agent.subagents,
        effort: model.effort,
        skills: agent.skills,
        // The turn's choice; between turns, the agent's access.
        permit: (request) =>
          entry?.turn === undefined ? Effect.succeed(policy(request)) : entry.turn.permit(request),
      })
      .pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );

    entry = {
      model: model.ref,
      slot: model.on.slot,
      effort: model.effort,
      access,
      enforce: agent.enforce,
      cwd,
      workspace: workspace.path,
      session: opened,
      scope,
      native,
      tools: names,
      kits: kits.key,
      fresh: true,
      turn: undefined,
      activity,
    };
    live.set(run.thread, entry);
    model.on.slot.opened(run.thread, opened.id);
    return entry;
  });

  const execute = Effect.fnUntraced(function* (
    run: Store.Run,
    options: ExecuteOptions,
  ): Effect.fn.Return<Outcome, RunError, Scope.Scope> {
    const fence: Fence = (f) =>
      Store.retryTransient(
        store.transaction((tx) =>
          Effect.flatMap(tx.runs.lease(run.id), (lease) =>
            Option.isSome(lease) && lease.value.owner === owner
              ? Effect.map(f(tx), Option.some)
              : Effect.succeed(Option.none()),
          ),
        ),
      ).pipe(
        Effect.flatMap((written) =>
          Option.isSome(written)
            ? Effect.succeed(written.value)
            : Effect.andThen(options.lost, Effect.interrupt),
        ),
      );
    const given = rt.agents.get(run.agent);
    if (given === undefined) {
      return yield* new UnknownAgent({ agent: run.agent, known: [...rt.agents.keys()] });
    }
    // The tools its dispatch gave live in the process that dispatched it.
    const dispatchTools = rt.dispatchTools.get(run.id) ?? [];
    if ((run.tools ?? []).length > dispatchTools.length) {
      return yield* new InvalidDispatch({
        reason: "invalid_tools",
        agent: run.agent,
        issues: `its dispatch gave it tools (${(run.tools ?? []).join(", ")}) in a process that is no longer its worker.`,
      });
    }
    const effective = Agents.effective(given, run);
    const agent: Agents.Named =
      dispatchTools.length === 0
        ? effective
        : { ...effective, tools: (data) => [...effective.tools(data), ...dispatchTools] };
    const found = yield* store.threads.get(run.thread);
    if (Option.isNone(found)) {
      return yield* new ThreadError({ thread: run.thread, reason: "not_found" });
    }
    const thread = found.value;
    const data = yield* Agents.decodeData(agent, thread.id, thread.data);
    const workspace = yield* workspaceFor(agent, run, thread, data, options.retained, fence);
    const cwd = path.resolve(workspace.path, run.cwd ?? ".");
    const timeoutMillis = run.turnTimeout ?? config.turnTimeoutMillis;
    const idleMillis = run.idleTimeout ?? agent.idleTimeout ?? config.idleTimeoutMillis;
    const ownEvents = yield* store.stream(Events.runStream(run.id));
    // The input of its next turn: the children it waited for, once it has, else its message. A
    // turn that went on at once with its children's outcomes makes them the input a fallback
    // model is given.
    let nextInput = run.resumeInput ?? run.input;
    const cutOff = options.cutOff;
    const events = recorder(rt, run, fence);
    let turnIndex = ownEvents.filter(({ event }) => event.type === "turn.started").length;

    const models = yield* Agents.parseModels(agent.name, run.models);
    // The models whose harness holds the run's access; under `best`, every model, and the ones
    // that cannot hold it say so when they run. One whose harness is gone (removed since the
    // dispatch, or never this worker's) is skipped. The run keeps the harnesses it finds here to
    // its end, whatever replaces them.
    const access = accessOf(agent, run.permissions);
    const unheld = new Map<string, Access.Holding>();
    const skipped: Array<Models.Attempt> = [];
    const usable: Array<Usable> = [];
    for (const model of models) {
      const found = yield* Effect.result(rt.harnesses.use(model.harness));
      if (found._tag === "Failure") {
        skipped.push({
          model: model.ref,
          kind: "unknown_harness",
          reason: found.failure.message,
        });
        continue;
      }
      const on = found.success;
      const holding = holdingOf(on.harness, access);
      if (holding.held) {
        usable.push({ ...model, on });
      } else if (agent.enforce === "best") {
        unheld.set(model.ref, holding);
        usable.push({ ...model, on });
      } else {
        skipped.push({
          model: model.ref,
          kind: "access",
          reason: Agents.unheldReason(model, access, holding),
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

    const actorOf = run.origin.kind === "caller" ? run.origin.actor : undefined;

    // Its toolkits, served to the agent: each call reads the scope again from the session's
    // turn, and refuses once the run it is part of is no longer running.
    const switched = Delegation.toolkitsOf(agent, run);
    const toolkits = full().toolkits;
    const mounted = [...switched].flatMap(([name, kitOptions]) => {
      const kit = toolkits.get(name);
      return kit === undefined ? [] : [{ kit, options: kitOptions }];
    });
    const scopeFor = (current: Store.Run, index: number): Toolkit.AgentCaller => ({
      kind: "agent",
      project: current.project,
      agent: agent.name,
      thread: current.thread,
      run: current.id,
      turn: index,
      data,
      workspace,
      access,
      rootRun: current.rootRun,
      depth: current.depth,
      limits: Delegation.limitsOf(current, switched.get(Delegation.ORCHESTRATION)),
      actor: { kind: "agent", id: current.id, label: agent.name },
    });
    const liveScope = Effect.gen(function* () {
      const turn = live.get(run.thread)?.turn;
      if (turn === undefined) {
        return yield* Effect.fail(NO_TURN);
      }
      const [now, lease] = yield* Effect.all([
        store.runs.get(turn.run.id).pipe(Effect.orElseSucceed(() => Option.none<Store.Run>())),
        store.runs.lease(turn.run.id).pipe(Effect.orElseSucceed(() => Option.none())),
      ]);
      if (Option.isNone(now) || now.value.state !== "running") {
        return yield* Effect.fail(
          `Refused: run ${turn.run.id} is ${Option.isNone(now) ? "gone" : now.value.state}; its tools are called only while it runs.`,
        );
      }
      if (Option.isNone(lease) || lease.value.owner !== owner) {
        yield* options.lost;
        return yield* Effect.fail(`Refused: run ${turn.run.id} is no longer held by this worker.`);
      }
      return scopeFor(now.value, turn.index);
    });
    const firstScope = scopeFor(run, turnIndex);
    const kitSet =
      mounted.length === 0
        ? undefined
        : Toolkit.serve({ mounted, scope: firstScope, live: liveScope, rt: full() });
    const kits = {
      set: kitSet,
      key: JSON.stringify([
        kitSet?.list.map((each) => each.name) ?? [],
        run.toolkits ?? {},
        agent.instructions ?? "",
        run.tools ?? [],
      ]),
      instructions: mounted.flatMap(({ kit, options: kitOptions }) => {
        const text = kit.instructions(firstScope, kitOptions);
        return text === undefined || text === "" ? [] : [text];
      }),
    };
    const runCheck = (value: unknown, attempt: number, final: boolean) =>
      Effect.suspend(() =>
        agent.check === undefined
          ? Effect.succeed(Agent.accept())
          : agent.check(value, {
              agent: agent.name,
              project: run.project,
              thread: run.thread,
              run: run.id,
              data,
              attempt,
              final,
              cwd,
              workspace,
            }),
      ).pipe(
        Effect.provideService(
          Tool.ToolContext,
          Tool.ToolContext.of({
            agent: agent.name,
            project: run.project,
            thread: run.thread,
            run: run.id,
            turn: Math.max(0, turnIndex - 1),
            actor: actorOf,
            data,
            workspace,
          }),
        ),
        Effect.provideContext(rt.services),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.fail(
                new NoResult({
                  agent: agent.name,
                  reason: "check_failed",
                  cause: Cause.squash(cause),
                }),
              ),
        ),
      );

    const attempt = Effect.fn("Nest.attempt")(
      function* (model: Usable) {
        // Read again for each attempt: after a failover it has this run's turns so far.
        const thread = Handoff.threadOf(store, run);
        // A session of the harness that had this one's name before is not gone on with.
        const last = yield* Handoff.heldBy(thread, model);
        const held =
          last !== undefined && model.on.slot.owns(run.thread, last.session) ? last : undefined;
        const entry = yield* sessionFor(
          agent,
          run,
          data,
          model,
          cwd,
          workspace,
          held?.session,
          access,
          kits,
        );
        const policy = accessPolicy(entry.tools, access, {
          cwd,
          roots: [cwd, workspace.path],
          skills: agent.skills,
        });
        const turn: LiveTurn = {
          run,
          id: undefined,
          index: turnIndex,
          submitted: Option.none(),
          wait: undefined,
          fence,
          permit: (request) =>
            run.permissions === "auto" || isOurs(entry.tools, request)
              ? Effect.succeed(policy(request))
              : busyWhile(entry.activity, ask(run, request, fence)),
          record: events.record,
          report: (problem, details) =>
            events.record(
              Events.encode({
                type: "problem.reported",
                problem,
                ...(details === undefined ? {} : { details }),
              }),
            ),
        };
        const firstInput = nextInput;
        const goesOn = !entry.fresh || entry.session.resumed;
        const told = yield* Handoff.tell(thread, model, firstInput, goesOn ? held : undefined);
        const unfinished = yield* Handoff.unfinished(thread, firstInput);
        const note =
          unfinished === undefined
            ? cutOff
              ? `${RESUMED_NOTE}\n\n`
              : ""
            : `${unfinishedNote(unfinished.model, unfinished.reason)}\n\n`;
        entry.fresh = false;
        entry.turn = turn;
        yield* events.record(
          Events.encode({
            type: "attempt.started",
            model: model.ref,
            session: entry.session.id,
            resumed: entry.session.resumed,
            preamble: told.handoff === undefined ? "none" : "history",
          }),
        );
        // Both are stored before the prompt is sent: a worker that stops in between leaves a
        // session nothing shows to have heard it, which is not gone on with (`Handoff.heldBy`).
        if (told.handoff !== undefined) {
          yield* events.record(
            encodeHandoff({
              type: "context.handoff",
              model: model.ref,
              session: entry.session.id,
              ...told.handoff,
            }),
          );
        }
        const holding = unheld.get(model.ref);
        if (holding !== undefined) {
          yield* events.record({
            type: "session.updated",
            notice: `${model.ref} cannot hold access ${Access.describe(access)}${holding.note === undefined ? "" : `: ${holding.note}`}`,
          });
        }
        // Of the harness the run holds: its name may be another's by now, or no one's.
        const { capabilities } = model.on.harness;
        if (agent.subagents === true && capabilities.subagents !== true) {
          yield* events.record({
            type: "session.updated",
            notice: `${model.ref} has no subagents Nest can allow: the agent runs without them.`,
          });
        }

        // The reset time of a usage limit, where the harness showed it in the turn's usage.
        let resetsAt: number | undefined;
        let input: Events.TurnInput = firstInput;
        const activity = entry.activity;
        // Every event the harness sends is a word from it: the idle timer starts again.
        const observe = (event: Harness.SessionEvent) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            activity.last = now;
            if (event.type === "usage" && event.limit?.resetsAt !== undefined) {
              resetsAt = event.limit.resetsAt;
            }
            if (event.type === "turn.started") {
              turn.id = event.turn;
              turn.index = turnIndex;
              const index = turnIndex;
              turnIndex += 1;
              return events.record(encodeTurnStarted({ ...event, index, input }));
            }
            return events.record(event);
          });
        // A turn that outlasts its time is interrupted, which cancels it on the harness. A
        // session that takes no attachments gets them as lines of the text.
        const prompt = (given: Events.TurnInput, prefix = "") => {
          input = given;
          const attachments = History.attachmentsOf(given);
          const native = entry.session.capabilities.attachments;
          const text = `${prefix}${History.textOf(given, !native)}`;
          const turned = Harness.runTurn(
            entry.session.prompt({ text, attachments: native ? attachments : [] }),
            observe,
          );
          // A turn whose harness goes quiet is stopped too, unless the idle time is 0.
          return Effect.flatMap(Clock.currentTimeMillis, (now) => {
            activity.last = now;
            return idleMillis > 0
              ? Effect.raceFirst(turned, idleWatch(activity, idleMillis, model.ref))
              : turned;
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(timeoutMillis),
              orElse: () =>
                Effect.fail(
                  new Harness.HarnessError({
                    kind: "timeout",
                    harness: model.ref,
                    reason: "timeout",
                    timeoutMillis,
                  }),
                ),
            }),
            Effect.mapError((error) =>
              error.kind === "usage_limit" && error.resetsAt === undefined && resetsAt !== undefined
                ? new Harness.HarnessError({
                    kind: error.kind,
                    harness: error.harness,
                    reason: error.reason,
                    resetsAt,
                    ...(error.cause === undefined ? {} : { cause: error.cause }),
                  })
                : error,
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
              if (armed === undefined) {
                return answered;
              }
              turn.wait = undefined;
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
        const first = yield* promptThrough(
          firstInput,
          `${timeLimitLine(startedAt, timeoutMillis)}\n\n${told.text}${note}`,
        );
        if (first === undefined) {
          yield* closeLive(run.thread);
          return { kind: "waiting" } satisfies Outcome;
        }
        let reply = first;
        const done = (decoded: Schemas.Decoded): Outcome => ({
          kind: "answered",
          text: reply.text,
          model: model.ref,
          output: decoded.json,
        });
        const schema = agent.result;
        if (schema === undefined) {
          return {
            kind: "answered",
            text: reply.text,
            model: model.ref,
            output: undefined,
          } satisfies Outcome;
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
        const answers = agent.resultRetries + 1;
        for (let index = 1; ; index++) {
          const final = index >= answers;
          const got = yield* Effect.result(accept());
          let rejected: {
            readonly by: "missing" | "schema" | "check";
            readonly failures: ReadonlyArray<string>;
            readonly reason: NoResult["reason"];
            readonly tell: string;
          };
          if (got._tag === "Success") {
            if (agent.check === undefined) {
              return done(got.success);
            }
            const outcome = yield* runCheck(got.success.value, index, final);
            if (outcome._tag === "Accept") {
              if (outcome.value === undefined) {
                return done(got.success);
              }
              const corrected = outcome.value;
              const json = yield* schema.toJson(corrected).pipe(
                Effect.mapError(
                  (issues) =>
                    new NoResult({
                      agent: agent.name,
                      reason: "check_failed",
                      cause: new Error(
                        `The check's corrected result does not match the schema:\n${issues}`,
                      ),
                    }),
                ),
              );
              return done({ value: corrected, json });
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
              agent: agent.name,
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
                        model: model.ref,
                        error: { kind: error.kind, reason: error.reason, message: error.message },
                      }),
                ),
              )
            : Effect.void,
        ),
      Effect.ensuring(
        Effect.sync(() => {
          const current = live.get(run.thread);
          if (current !== undefined) {
            current.turn = undefined;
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
      return wait > 0 && pausedFor + wait <= config.maxPauseMillis ? until : undefined;
    });
    const pausedAt = yield* pauseFor;
    if (pausedAt !== undefined) {
      return { kind: "paused", until: pausedAt } satisfies Outcome;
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
      send: (input) =>
        Effect.suspend(() => {
          // The turn it was meant for ended before the harness was asked: it has not been sent.
          if (entry.turn !== turn || turn.id !== id) {
            return Effect.succeed("declined" as const);
          }
          return steer({
            text: History.textOf(input, !session.capabilities.attachments),
            attachments: session.capabilities.attachments ? History.attachmentsOf(input) : [],
          });
        }),
    };
  };

  return {
    execute: (run, options) =>
      Effect.acquireUseRelease(
        Effect.sync(() => working.add(run.thread)),
        () => execute(run, options),
        () => Effect.sync(() => working.delete(run.thread)),
      ),
    resolved,
    steerTarget,
    closeThreads: (threads) => Effect.forEach(threads, closeLive, { discard: true }),
    closeRetired: Effect.suspend(() =>
      Effect.forEach(
        [...live].filter(([thread, session]) => session.slot.retired() && !working.has(thread)),
        ([thread]) => closeLive(thread),
        { discard: true, concurrency: "unbounded" },
      ),
    ),
    armWait: Effect.fnUntraced(function* (run, index, wait) {
      const entry = [...live.values()].find((session) => session.turn?.run.id === run);
      const turn = entry?.turn;
      if (turn === undefined || turn.index !== index || turn.wait !== undefined) {
        return false;
      }
      // Reserve the turn against concurrent tool calls. Acknowledge only after the commit.
      turn.wait = wait;
      return yield* turn
        .fence((tx) => {
          // A retry may find another attempt on the same run lease.
          if (entry?.turn !== turn || turn.index !== index || turn.wait !== wait) {
            return Effect.succeed(false);
          }
          return Store.keyNotTaken(
            tx.append(Events.runStream(run), [{ type: "run.wait_armed", ...wait }]),
          ).pipe(Effect.as(true));
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (turn.wait === wait) {
                turn.wait = undefined;
              }
            }),
          ),
        );
    }),
  } satisfies Executor;
});
