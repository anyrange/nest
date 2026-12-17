// Nest runs agents: a dispatch becomes a queued run of a thread, the store's worker runs it on the
// first model of the agent's list that can answer, and its answer is the agent's result. The
// store keeps everything: the events, the threads, runs and requests they fold into, and the
// work the worker has to do. This module is the service; the work is in `Commands`, `Queries`,
// `Worker` and `Attempt`.
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import * as Agent from "./Agent.ts";
import * as Agents from "./Agents.ts";
import type * as Auth from "./Auth.ts";
import * as Catalog from "./Catalog.ts";
import * as Commands from "./Commands.ts";
import { InvalidOptions, UnknownRun } from "./Errors.ts";
import type {
  DispatchError,
  InvalidDispatch,
  ScheduleError,
  RunError,
  ThreadError,
  UnknownHarness,
  UnknownRequest,
  WorkerUnavailable,
} from "./Errors.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Harnesses from "./Harnesses.ts";
import * as Failover from "./Failover.ts";
import type * as Models from "./Models.ts";
import { accessOf } from "./Policy.ts";
import * as Queries from "./Queries.ts";
import type { Runtime, Services } from "./Runtime.ts";
import * as Schedules from "./Schedules.ts";
import * as SignIns from "./SignIns.ts";
import * as Storage from "./Storage.ts";
import * as Store from "./Store.ts";
import * as ToolHost from "./ToolHost.ts";
import * as Toolkit from "./Toolkit.ts";
import * as Toolkits from "./Toolkits.ts";
import * as Worker from "./Worker.ts";
import * as Workspace from "./Workspace.ts";

export type { DispatchOptions, SteerOptions } from "./Commands.ts";
export type {
  EventsFilter,
  RunResult,
  RunsListOptions,
  ThreadDetail,
  ThreadsListOptions,
  TranscriptEntry,
} from "./Queries.ts";
export type { Role } from "./Worker.ts";
export type {
  Changes as ScheduleChanges,
  CreateOptions as ScheduleOptions,
  ListOptions as SchedulesListOptions,
} from "./Schedules.ts";
export type { Services } from "./Runtime.ts";

/**
 * Everything Nest runs with, as values: Nest reads no file of a project. `nest/project` reads a
 * project's directory (`nest.config.ts`, `agents/`) into these.
 */
export interface Options {
  /**
   * The agents, each with a name: presets a dispatch names. A dispatch that names none runs
   * Nest's own agent, `default`, unless one is given that name.
   */
  readonly agents?: ReadonlyArray<Agent.Any>;
  /**
   * The harnesses models run on, by the name models use: `claude/claude-sonnet-5-5` runs on `claude`. Each
   * is built when first needed. `false` leaves out one a caller of this layer gave by default
   * (`nest` gives Claude Code, Codex and Pi). Their order is the order a dispatch that names no
   * model looks for an available one in. `Nest.harnesses` changes them while Nest runs.
   */
  readonly harnesses?: Harnesses.Given;
  /**
   * The models of every agent that names none, in the order they are tried. They go before the
   * saved default (`Nest.defaultModel`). Default: that one, else the default model of the first
   * harness the catalog finds available.
   */
  readonly models?: ReadonlyArray<Models.Entry>;
  /**
   * Where the store is: `memory()` from `nest/storage/memory` (the default) or `sqlite(file)`
   * from `nest/storage/sqlite`, which a worker and its clients share.
   */
  readonly storage?: Storage.Storage;
  /** Nest's own directory: the `current` workspace. Default: the process's. */
  readonly cwd?: string;
  /** The project a dispatch is in when it names none. Default `default`. */
  readonly project?: string;
  /** Who this Nest acts as, where a call names no one. Default `{ kind: "system", id: "nest" }`. */
  readonly actor?: Events.Actor;
  /**
   * Whether this Nest runs runs. `auto` (the default): it is the store's worker when no other
   * process is, and a client otherwise, which takes over when the worker's lease runs out.
   * `worker`: it must be (it fails to start while another process is). `client`: never; it
   * writes commands for the worker and reads the store.
   */
  readonly role?: Worker.Role;
  /** How long the worker's lease, and each run's, lasts unless renewed. Default 30 seconds. */
  readonly lease?: Duration.Input;
  /** How long a model that hit its usage limit is skipped when its harness gave no reset time. */
  readonly cooldownMillis?: number;
  /**
   * How long a run may wait in all, paused, for a usage limit to reset when every model of its
   * list is cooling. Default 6 hours; 0 never waits.
   */
  readonly maxPause?: Duration.Input;
  /** How long one turn may take. Default 30 minutes. */
  readonly turnTimeout?: Duration.Input;
  /**
   * How long a turn may go without a word from its harness (a message, a tool call, usage)
   * before the attempt fails (`HarnessError` `idle`) and the next model is tried. Time waiting
   * for an approval or inside one of Nest's tools does not count. Default 10 minutes; 0 never.
   */
  readonly idleTimeout?: Duration.Input;
  /**
   * The most runs that work at the same time, in the store's worker: a whole number, 1 or more.
   * One over it stays `queued` and starts, in dispatch order, as places free up. A run that is
   * `paused` or `waiting_children` holds no place, and gets the next one before any queued run
   * once it goes on. Default: no limit.
   */
  readonly maxConcurrentRuns?: number;
  /**
   * The host's own toolkits, beside the built-in `orchestration` and `schedules`: agents and
   * dispatches switch them on by name (`toolkits: { browser: {...} }`).
   */
  readonly toolkits?: ReadonlyArray<Toolkit.Handle>;
}

/**
 * What came of `run.steer`, with the steer's id:
 *
 * - `accepted`: added to the turn in progress (the run's events have a `turn.steered`).
 * - `queued`: no turn took it, so it is the thread's next message, as `run`: once, whoever
 *   retries.
 * - `uncertain`: it was handed to the harness, and whether the turn took it is not known (its
 *   worker died, or the harness did not answer). It was not sent again: look at the run, then
 *   decide.
 * - `cancelled`: the run was cancelled, or its thread deleted, before it was handed over.
 */
export type SteerOutcome =
  | { readonly outcome: "accepted"; readonly steer: string }
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Run }
  | { readonly outcome: "uncertain"; readonly steer: string }
  | { readonly outcome: "cancelled"; readonly steer: string };

export interface Run<A = unknown> {
  readonly id: string;
  readonly agent: string;
  readonly project: string;
  readonly thread: string;
  /**
   * Adds a message to the run's turn in progress, from any process: the store's worker hands it
   * to the turn (`accepted`), and where no turn takes it, it is the thread's next message
   * (`queued`), with all the run was held to. Waits for what came of it. With an
   * `idempotencyKey`, asking again is the same steer.
   */
  readonly steer: (
    text: string,
    options?: Commands.SteerOptions,
  ) => Effect.Effect<SteerOutcome, DispatchError>;
  /** Succeeds when the agent has answered, whichever process ran it. */
  readonly await: Effect.Effect<Queries.RunResult<A>, RunError>;
  /** The result once there is one. */
  readonly poll: Effect.Effect<
    Option.Option<Exit.Exit<Queries.RunResult<A>, RunError>>,
    Store.StoreError
  >;
  /** Stops the run, from any process: it ends cancelled. */
  readonly cancel: (options?: {
    readonly actor?: Events.Actor;
    readonly reason?: string;
  }) => Effect.Effect<void, Store.StoreError | UnknownRun>;
  /** The run as the store has it now. */
  readonly status: Effect.Effect<Store.Run, Store.StoreError | UnknownRun>;
  /**
   * Its events: those stored (after `after`, a `gseq`), the live deltas while this process
   * works it, and each new one, until the one that settles it.
   */
  readonly events: (options?: {
    readonly after?: number;
  }) => Stream.Stream<Events.FeedEvent, Store.StoreError | UnknownRun>;
  readonly requests: {
    /** Its requests waiting for an answer. */
    readonly pending: Effect.Effect<ReadonlyArray<Store.Request>, Store.StoreError>;
    /** Answers one, from any process. */
    readonly answer: (
      request: string,
      decision: Harness.Decision,
      options?: { readonly actor?: Events.Actor },
    ) => Effect.Effect<void, UnknownRequest | Store.StoreError>;
  };
}

export class Nest extends Context.Service<
  Nest,
  {
    /** Nest's own directory: the `current` workspace. */
    readonly cwd: string;
    /** The project a dispatch is in when it names none. */
    readonly project: string;
    /** The agents, by name. */
    readonly agents: ReadonlyMap<string, Agent.Spec>;
    /**
     * What its harnesses are and can run, without a model turn: each with whether it is
     * installed and signed in (and why not), its version, its models with their settings and
     * defaults, its default model, and the access it holds. A harness is asked the first time,
     * and again after a while or with `refresh`. Never fails.
     */
    readonly catalog: (
      options?: Catalog.ListOptions,
    ) => Effect.Effect<ReadonlyArray<Catalog.Entry>>;
    /**
     * The model a dispatch runs on when neither it, its agent nor Nest's options name one. The
     * store keeps it, so every process on the store has the same one.
     */
    readonly defaultModel: {
      /** The one saved; none when none is. */
      readonly get: Effect.Effect<Option.Option<Store.DefaultModel>, Store.StoreError>;
      /** Saves one, checked against the catalog as a dispatch's is; gives it by its id there. */
      readonly set: (
        model: string,
        options?: Models.Options,
      ) => Effect.Effect<Store.DefaultModel, InvalidDispatch | Store.StoreError>;
      /** Forgets it. */
      readonly clear: Effect.Effect<void, Store.StoreError>;
    };
    /**
     * The harnesses, changed while Nest runs. A run in progress finishes on the harnesses it
     * started with; one that was replaced or removed stops when the last run and session on it
     * have ended. This process's alone: the runs run on the worker's.
     */
    readonly harnesses: {
      /** Their names, in order: those given, then the built-in ones. */
      readonly names: Effect.Effect<ReadonlyArray<string>>;
      /**
       * Adds a harness, after the others given, or replaces the one of its name, which keeps its
       * place. Every call is a replacement, with the same definition too: the next run starts the
       * new one. A replaced harness is discovered again.
       */
      readonly set: (
        name: string,
        definition: Harness.Definition,
      ) => Effect.Effect<void, InvalidOptions>;
      /**
       * Removes a harness, as `false` in the options leaves out a built-in one. A run that names
       * it and has not started goes to its next model, or fails (`ModelsExhausted`, with an
       * attempt of kind `unknown_harness`).
       */
      readonly remove: (name: string) => Effect.Effect<void, UnknownHarness>;
    };
    /** Whether this process is the store's worker now, or a client of it. */
    readonly role: Effect.Effect<"worker" | "client">;
    /**
     * Sends an agent a message: on a thread (by `thread` or `key`) or a new one. With no agent,
     * Nest's own (`default`) runs it, with the dispatch's instructions.
     */
    readonly dispatch: {
      <A, D, I>(
        agent: Agent.Agent<A, D, I>,
        options: Commands.DispatchOptions<I>,
      ): Effect.Effect<Run<A>, DispatchError>;
      (agent: string, options: Commands.DispatchOptions): Effect.Effect<Run, DispatchError>;
      (options: Commands.DispatchOptions): Effect.Effect<Run, DispatchError>;
    };
    /** A run by its id, from any process; none for no such run. */
    readonly run: (id: string) => Effect.Effect<Option.Option<Run>, Store.StoreError>;
    readonly runs: {
      /** A run as the store has it now; none for no such run. */
      readonly read: (id: string) => Effect.Effect<Option.Option<Store.Run>, Store.StoreError>;
      /** A run's stored events, oldest first: those after `after` (a `seq`), at most `limit`. */
      readonly events: (
        id: string,
        options?: { readonly after?: number; readonly limit?: number },
      ) => Effect.Effect<ReadonlyArray<Events.Stored>, Store.StoreError>;
      /** A run's events as they come, until the one that settles it (`Run.events`). */
      readonly follow: (
        id: string,
        options?: { readonly after?: number },
      ) => Stream.Stream<Events.FeedEvent, Store.StoreError | UnknownRun>;
      /** Runs, newest first: with `parentRun`, a run's children; with `rootRun`, its tree. */
      readonly list: (
        options?: Queries.RunsListOptions,
      ) => Effect.Effect<ReadonlyArray<Store.Run>, Store.StoreError>;
      /** The runs a run started, oldest first. */
      readonly children: (id: string) => Effect.Effect<ReadonlyArray<Store.Run>, Store.StoreError>;
    };
    readonly schedules: {
      /**
       * Schedules a message to an agent: once `at`, `every` so long, or by a `cron` expression;
       * on a thread that is there, one of its own, or a new one each time (`context`). The
       * store's worker fires it, whichever process made it.
       */
      readonly create: (
        options: Schedules.CreateOptions,
      ) => Effect.Effect<Store.Schedule, DispatchError | ScheduleError>;
      /** The schedules, oldest first. */
      readonly list: (
        options?: Schedules.ListOptions,
      ) => Effect.Effect<ReadonlyArray<Store.Schedule>, Store.StoreError>;
      /** A schedule by its id; none when there is none. */
      readonly read: (id: string) => Effect.Effect<Option.Option<Store.Schedule>, Store.StoreError>;
      /**
       * Changes what is given, `null` taking a setting away. `raiseAccess: false` refuses one
       * whose runs would do more than their agent's own access.
       */
      readonly update: (
        id: string,
        changes: Schedules.Changes,
        options?: { readonly raiseAccess?: boolean | undefined },
      ) => Effect.Effect<Store.Schedule, DispatchError | ScheduleError>;
      /** Stops it until it is resumed, with what it had waiting; a run under way goes on. */
      readonly pause: (
        id: string,
      ) => Effect.Effect<Store.Schedule, Store.StoreError | ScheduleError>;
      /** Starts one that stopped again, whatever stopped it. */
      readonly resume: (
        id: string,
      ) => Effect.Effect<Store.Schedule, Store.StoreError | ScheduleError>;
      /** Runs it once now, beside its own times: the execution, which the worker starts. */
      readonly trigger: (
        id: string,
        options?: { readonly actor?: Events.Actor | undefined },
      ) => Effect.Effect<Store.ScheduleExecution, Store.StoreError | ScheduleError>;
      /** Its executions, the latest first: 50 of them, or `limit`. */
      readonly history: (
        id: string,
        options?: { readonly limit?: number | undefined },
      ) => Effect.Effect<ReadonlyArray<Store.ScheduleExecution>, Store.StoreError | ScheduleError>;
      /** Deletes it and its history. */
      readonly remove: (id: string) => Effect.Effect<void, Store.StoreError | ScheduleError>;
      /** `resume` and `pause`, by their first names. */
      readonly enable: (
        id: string,
      ) => Effect.Effect<Store.Schedule, Store.StoreError | ScheduleError>;
      readonly disable: (
        id: string,
      ) => Effect.Effect<Store.Schedule, Store.StoreError | ScheduleError>;
    };
    /**
     * Nest's tools for a caller outside any run (an MCP client, a host's code): every toolkit's
     * client tools, as `nest/mcp` serves them. `project` limits the caller to one project.
     */
    readonly tools: (caller: {
      readonly actor: Events.Actor;
      readonly project?: string;
      /**
       * Whether the caller may ask for more access than an agent's own, or `permissions:
       * "auto"` where it asks. Default `true`.
       */
      readonly raiseAccess?: boolean;
    }) => Harness.ToolSet;
    readonly threads: {
      /** The threads, most recently changed first; archived ones only with `archived: true`. */
      readonly list: (
        options?: Queries.ThreadsListOptions,
      ) => Effect.Effect<ReadonlyArray<Store.Thread>, Store.StoreError>;
      /** A thread with its runs and its transcript; none for no such thread. */
      readonly read: (
        id: string,
      ) => Effect.Effect<Option.Option<Queries.ThreadDetail>, Store.StoreError>;
      readonly archive: (
        id: string,
        options?: { readonly actor?: Events.Actor },
      ) => Effect.Effect<void, Store.StoreError | ThreadError>;
      readonly unarchive: (
        id: string,
        options?: { readonly actor?: Events.Actor },
      ) => Effect.Effect<void, Store.StoreError | ThreadError>;
      /**
       * Deletes a thread: its key is free again, and its worktree goes when no other thread works
       * in it; its events stay. Refuses while it has runs that have not ended, unless `force`.
       */
      readonly remove: (
        id: string,
        options?: { readonly force?: boolean; readonly actor?: Events.Actor },
      ) => Effect.Effect<
        void,
        Store.StoreError | ThreadError | UnknownRun | Workspace.WorkspaceError
      >;
    };
    readonly steers: {
      /** A steer (`run.steer`) as the store has it now; none for no such steer. */
      readonly read: (id: string) => Effect.Effect<Option.Option<Store.Steer>, Store.StoreError>;
      /** The steers of a run, a thread or a project, oldest first. */
      readonly list: (
        filter?: Store.SteerFilter,
      ) => Effect.Effect<ReadonlyArray<Store.Steer>, Store.StoreError>;
    };
    readonly requests: {
      /** The requests waiting for an answer, oldest first. */
      readonly list: (filter?: {
        readonly project?: string;
        readonly thread?: string;
        readonly run?: string;
      }) => Effect.Effect<ReadonlyArray<Store.Request>, Store.StoreError>;
      /** Answers one, from any process. */
      readonly answer: (
        request: string,
        decision: Harness.Decision,
        options?: { readonly actor?: Events.Actor },
      ) => Effect.Effect<void, UnknownRequest | Store.StoreError>;
    };
    /**
     * Every event that matches, in order, then each new one: the store's, and the live deltas of
     * the runs this process works. It does not end.
     */
    readonly events: (
      filter?: Queries.EventsFilter,
    ) => Stream.Stream<Events.FeedEvent, Store.StoreError>;
    /**
     * The stored events that match, as the store has them now, in order: after `after` (a
     * `gseq`), at most `limit` (default 100, at most 1000). Give the last `gseq` to page on.
     */
    readonly readEvents: (
      filter?: Store.EventFilter & { readonly limit?: number | undefined },
    ) => Effect.Effect<ReadonlyArray<Events.Stored>, Store.StoreError>;
    /** A thread's events (its own and its runs') or a run's, as the store has them now. */
    readonly export: (
      target: { readonly thread: string } | { readonly run: string },
    ) => Effect.Effect<ReadonlyArray<Events.Stored>, Store.StoreError | UnknownRun>;
    readonly workspaces: {
      /** The worktrees Nest made and has not removed. */
      readonly list: (filter?: {
        readonly project?: string;
        readonly thread?: string;
      }) => Effect.Effect<ReadonlyArray<Store.WorkspaceRecord>, Store.StoreError>;
      /**
       * Removes a worktree for good. Refuses while a run in it has not ended, and uncommitted
       * work, unless `force`.
       */
      readonly remove: (
        id: string,
        options?: { readonly force?: boolean },
      ) => Effect.Effect<void, Workspace.WorkspaceError | Store.StoreError>;
    };
    /**
     * Signing the harnesses in and out, each by its name and by its own program, which keeps the
     * credentials: Nest passes a code or a key on, and stores and logs none. One sign-in at a
     * time for each harness, by any client of this process. When it has ended, and after a
     * sign-out, the harness is started anew for the next run, and the catalog asks it again; a
     * run in progress finishes as it was signed in.
     */
    readonly auth: {
      /**
       * Where its sign-in is, its methods, and whether it can be signed out. `methods` is empty
       * where Nest cannot sign it in. The catalog says whether it is signed in.
       */
      readonly state: (harness: string) => Effect.Effect<Auth.State, UnknownHarness>;
      /** The state now, then each new one. It ends when the harness is removed. */
      readonly watch: (harness: string) => Stream.Stream<Auth.State, UnknownHarness>;
      /**
       * Starts a sign-in, by `method` (default: the first), and gives its state at once. For a
       * person whose browser is on this machine, `browser: "local"` needs no code to be pasted.
       */
      readonly signIn: (
        harness: string,
        options?: Auth.SignInOptions,
      ) => Effect.Effect<Auth.State, UnknownHarness | Auth.AuthError>;
      /** Answers what the sign-in asks (`interaction`). */
      readonly respond: (
        harness: string,
        answer: Auth.Answer,
      ) => Effect.Effect<Auth.State, UnknownHarness | Auth.AuthError>;
      /** Stops the sign-in under way, if there is one; with `flow`, only that one. */
      readonly cancel: (
        harness: string,
        options?: { readonly flow?: string | undefined },
      ) => Effect.Effect<Auth.State, UnknownHarness>;
      /** Signs it out, on this machine, for every program that shares its sign-in. */
      readonly signOut: (
        harness: string,
      ) => Effect.Effect<Auth.State, UnknownHarness | Auth.AuthError>;
    };
    /** The usage of the plan a harness is signed in with, by its name. */
    readonly planUsage: (harness: string) => Effect.Effect<Harness.PlanUsage, UnknownHarness>;
  }
>()("nest/Nest") {}

/** The agent and options of a dispatch's arguments: `(agent, options)`, or `(options)`. */
export const argumentsOf = (
  first: Agent.Any | string | Commands.DispatchOptions,
  second: Commands.DispatchOptions | undefined,
): readonly [Agent.Any | string | undefined, Commands.DispatchOptions] =>
  typeof first === "string" || Agent.isAgent(first)
    ? [first, second ?? { message: "" }]
    : [undefined, first];

/** Dispatches with the `Nest` in context. */
export const dispatch: {
  <A, D, I>(
    agent: Agent.Agent<A, D, I>,
    options: Commands.DispatchOptions<I>,
  ): Effect.Effect<Run<A>, DispatchError, Nest>;
  (agent: string, options: Commands.DispatchOptions): Effect.Effect<Run, DispatchError, Nest>;
  (options: Commands.DispatchOptions): Effect.Effect<Run, DispatchError, Nest>;
} = Effect.fnUntraced(function* (
  first: Agent.Any | string | Commands.DispatchOptions,
  second?: Commands.DispatchOptions,
) {
  const nest = yield* Nest;
  const [agent, options] = argumentsOf(first, second);
  return yield* agent === undefined
    ? nest.dispatch(options)
    : typeof agent === "string"
      ? nest.dispatch(agent, options)
      : nest.dispatch(agent, options);
});

/** Dispatches and waits for the answer. */
export const run: {
  <A, D, I>(
    agent: Agent.Agent<A, D, I>,
    options: Commands.DispatchOptions<I>,
  ): Effect.Effect<Queries.RunResult<A>, DispatchError | RunError, Nest>;
  (
    agent: string,
    options: Commands.DispatchOptions,
  ): Effect.Effect<Queries.RunResult, DispatchError | RunError, Nest>;
  (
    options: Commands.DispatchOptions,
  ): Effect.Effect<Queries.RunResult, DispatchError | RunError, Nest>;
} = (first: Agent.Any | string | Commands.DispatchOptions, second?: Commands.DispatchOptions) =>
  Effect.flatMap(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads
    (dispatch as (a: unknown, b?: unknown) => Effect.Effect<Run, DispatchError, Nest>)(
      first,
      second,
    ),
    (started) => started.await,
  );

const DEFAULT_TURN_TIMEOUT = Duration.minutes(30);
const DEFAULT_IDLE_TIMEOUT = Duration.minutes(10);
const DEFAULT_MAX_PAUSE = Duration.hours(6);
const DEFAULT_LEASE = Duration.seconds(30);
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const millis = (input: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(input));

/** The handle of a run, over the store. */
const handleOf = (rt: Runtime, run: Store.Run): Run => {
  const id = run.id;
  const status = Effect.flatMap(rt.store.runs.get(id), (found) =>
    Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail(new UnknownRun({ run: id })),
  );
  return {
    id,
    agent: run.agent,
    project: run.project,
    thread: run.thread,
    steer: (text, options = {}) =>
      Effect.map(Commands.steer(rt, run, text, options), (steered) =>
        steered.outcome === "queued" ? { ...steered, run: handleOf(rt, steered.run) } : steered,
      ),
    await: Effect.gen(function* () {
      const settled = yield* Queries.settledRun(rt, id).pipe(
        Effect.catchTag("UnknownRun", (error) => Effect.die(error)),
      );
      return yield* Effect.flatten(Queries.exitOf(rt, settled));
    }),
    poll: Effect.gen(function* () {
      const now = yield* rt.store.runs.get(id);
      if (Option.isNone(now) || !Events.isSettled(now.value.state)) {
        return Option.none();
      }
      return Option.some(yield* Queries.exitOf(rt, now.value));
    }),
    cancel: (options = {}) => Commands.cancel(rt, id, options),
    status,
    events: (options = {}) => Queries.follow(rt, id, options),
    requests: {
      pending: rt.store.requests.list({ run: id, status: "open" }),
      answer: (request, decision, options = {}) =>
        Commands.answer(rt, request, decision, { ...options, run: id }),
    },
  };
};

const make = Effect.fnUntraced(function* (
  options: Options,
  root: string,
  agents: ReadonlyMap<string, Agents.Named>,
  definitions: ReadonlyMap<string, Harness.Definition>,
  toolkits: ReadonlyMap<string, Toolkit.Kit<Runtime>>,
) {
  const store = yield* Store.Store;
  const services = yield* Effect.context<Services>();
  const harnesses = yield* Harnesses.make(definitions);
  const catalog = Catalog.make(harnesses);
  const live = yield* PubSub.unbounded<Events.Live>();
  const worktrees = yield* Workspace.makeWorktrees;
  const base: Omit<Runtime, "local"> = {
    toolkits,
    config: {
      root,
      project: options.project ?? Events.DEFAULT_PROJECT,
      actor: options.actor ?? { kind: "system", id: "nest" },
      models: options.models,
      turnTimeoutMillis: millis(options.turnTimeout ?? DEFAULT_TURN_TIMEOUT),
      idleTimeoutMillis: millis(options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT),
      maxPauseMillis: millis(options.maxPause ?? DEFAULT_MAX_PAUSE),
      leaseMillis: millis(options.lease ?? DEFAULT_LEASE),
      maxConcurrentRuns: options.maxConcurrentRuns ?? Number.POSITIVE_INFINITY,
    },
    agents,
    harnesses,
    catalog,
    dispatchTools: new Map(),
    store,
    live,
    worktrees,
    services,
  };
  // The worker needs the runtime it is part of, for toolkits' tools: given once it is made.
  let made: Runtime | undefined;
  const full = (): Runtime => {
    if (made === undefined) {
      throw new Error("Nest's runtime is not made yet.");
    }
    return made;
  };
  const worker = yield* Worker.make(base, options.role ?? "auto", full);
  const local = worker.local;
  const rt: Runtime = { ...base, local };
  made = rt;
  yield* worker.start;
  // A harness started anew: the idle sessions on the one before close, so that it can stop.
  const signIns = yield* SignIns.make(harnesses, { onRenewed: local.closeRetired });
  // After a change of the harnesses: what is left on the one that went ends with it.
  const closeRetired = Effect.andThen(signIns.closeRetired, local.closeRetired);
  const handle = (found: Store.Run) => handleOf(rt, found);
  const dispatchWith = (
    first: Agent.Any | string | Commands.DispatchOptions,
    second?: Commands.DispatchOptions,
  ) => {
    const [agent, dispatchOptions] = argumentsOf(first, second);
    return Effect.map(Commands.dispatch(rt, agent, dispatchOptions), (dispatched) =>
      handle(dispatched.run),
    );
  };

  return Nest.of({
    cwd: root,
    project: rt.config.project,
    agents,
    catalog: (catalogOptions) => catalog.list(catalogOptions),
    defaultModel: {
      get: store.defaultModel.get,
      set: (model, modelOptions) => Commands.setDefaultModel(rt, model, modelOptions),
      clear: store.transaction((tx) => tx.defaultModel.clear),
    },
    harnesses: {
      names: Effect.sync(harnesses.names),
      // The idle sessions and the sign-in on the one that went end with it, so that it can stop.
      set: (name, definition) =>
        Effect.uninterruptible(Effect.andThen(harnesses.set(name, definition), closeRetired)),
      remove: (name) =>
        Effect.uninterruptible(Effect.andThen(harnesses.remove(name), closeRetired)),
    },
    auth: {
      state: signIns.state,
      watch: signIns.watch,
      signIn: signIns.signIn,
      respond: signIns.respond,
      cancel: signIns.cancel,
      signOut: signIns.signOut,
    },
    role: Effect.sync(() => (local.isWorker() ? "worker" : "client")),
    dispatch: dispatchWith as Nest["Service"]["dispatch"],
    run: (id) => Effect.map(store.runs.get(id), Option.map(handle)),
    runs: {
      read: (id) => store.runs.get(id),
      events: (id, eventsOptions = {}) => store.stream(Events.runStream(id), eventsOptions),
      follow: (id, followOptions = {}) => Queries.follow(rt, id, followOptions),
      list: (listOptions) => Queries.listRuns(rt, listOptions),
      children: (id) => store.runs.list({ parentRun: id }),
    },
    schedules: {
      create: (scheduleOptions) => Schedules.create(rt, scheduleOptions),
      list: (listOptions) => Schedules.list(rt, listOptions),
      read: (id) => store.schedules.get(id),
      update: (id, changes, updateOptions) => Schedules.update(rt, id, changes, updateOptions),
      pause: (id) => Schedules.pause(rt, id),
      resume: (id) => Schedules.resume(rt, id),
      trigger: (id, triggerOptions) => Schedules.trigger(rt, id, triggerOptions),
      history: (id, historyOptions) => Schedules.history(rt, id, historyOptions),
      remove: (id) => Schedules.remove(rt, id),
      enable: (id) => Schedules.resume(rt, id),
      disable: (id) => Schedules.pause(rt, id),
    },
    tools: (caller) =>
      Toolkits.forClient(rt, {
        kind: "client",
        actor: caller.actor,
        ...(caller.project === undefined ? {} : { project: caller.project }),
        ...(caller.raiseAccess === undefined ? {} : { raiseAccess: caller.raiseAccess }),
      }),
    threads: {
      list: (listOptions) => Queries.listThreads(rt, listOptions),
      read: (id) => Queries.readThread(rt, id),
      archive: (id, archiveOptions) => Commands.setArchived(rt, id, true, archiveOptions),
      unarchive: (id, archiveOptions) => Commands.setArchived(rt, id, false, archiveOptions),
      remove: (id, removeOptions) => Commands.removeThread(rt, id, removeOptions),
    },
    steers: {
      read: (id) => store.steers.get(id),
      list: (filter) => store.steers.list(filter),
    },
    requests: {
      list: (filter = {}) => store.requests.list({ ...filter, status: "open" }),
      answer: (request, decision, answerOptions) =>
        Commands.answer(rt, request, decision, answerOptions),
    },
    events: (filter) => Queries.events(rt, filter),
    readEvents: (filter = {}) =>
      store.page({ ...filter, limit: Math.min(Math.max(filter.limit ?? 100, 1), 1000) }),
    export: (target) => Queries.exportEvents(rt, target),
    workspaces: {
      list: (filter = {}) => store.workspaces.list(filter),
      remove: (id, removeOptions) => Commands.removeWorkspace(rt, id, removeOptions),
    },
    planUsage: (name) =>
      harnesses.use(name).pipe(
        Effect.flatMap(
          ({ harness }) =>
            harness.planUsage ??
            Harness.noPlanUsage("unsupported", `${harness.label} cannot tell its plan's usage.`),
        ),
        Effect.scoped,
      ),
  });
});

/** What a toolkit's option check knows of the agent that switches it on, and the others. */
const checkContext = (
  agents: ReadonlyMap<string, Agents.Named>,
  agent: string,
): Toolkit.CheckContext => ({
  agent,
  agents: new Set(agents.keys()),
  access: (name) => {
    const named = agents.get(name);
    return named === undefined ? undefined : accessOf(named, named.permissions);
  },
});

/**
 * The toolkits by name, built-in and the host's (each host one's services built from its layer,
 * in Nest's scope), and every agent's toolkit options checked against them.
 */
const toolkitsOf = (
  given: ReadonlyArray<Toolkit.Handle>,
  agents: ReadonlyMap<string, Agents.Named>,
): Effect.Effect<
  ReadonlyMap<string, Toolkit.Kit<Runtime>>,
  InvalidOptions,
  Scope.Scope | Services
> =>
  Effect.gen(function* () {
    const kits = new Map<string, Toolkit.Kit<Runtime>>(
      Toolkits.builtins.map((kit) => [kit.name, kit]),
    );
    for (const toolkit of given) {
      if (!Toolkit.isToolkit(toolkit)) {
        return yield* new InvalidOptions({
          reason: "bad_toolkit",
          problem: "it is not a toolkit: make one with defineToolkit, or Toolkit.make.",
        });
      }
      if (kits.has(toolkit.name)) {
        return yield* new InvalidOptions({
          reason: "bad_toolkit",
          name: toolkit.name,
          problem: "another toolkit has its name.",
        });
      }
      const services =
        toolkit.layer === undefined
          ? Context.empty()
          : yield* Layer.build(toolkit.layer).pipe(
              Effect.mapError(
                (error) =>
                  new InvalidOptions({
                    reason: "bad_toolkit",
                    name: toolkit.name,
                    problem: `its services could not be built: ${String(error)}`,
                  }),
              ),
            );
      kits.set(toolkit.name, Toolkit.kitOf<Runtime>(toolkit, services));
    }
    const clash = Toolkit.clashOf([...kits.values()]);
    if (clash !== undefined) {
      return yield* new InvalidOptions({ reason: "bad_toolkit", problem: clash });
    }
    for (const agent of agents.values()) {
      for (const [name, raw] of Object.entries(agent.toolkits)) {
        const kit = kits.get(name);
        const problem =
          kit === undefined
            ? `it has toolkit ${name}, which Nest does not have; toolkits: ${[...kits.keys()].join(", ")}.`
            : raw === false || raw === undefined
              ? undefined
              : kit.check(raw === true ? {} : raw, checkContext(agents, agent.name));
        if (problem !== undefined) {
          return yield* new InvalidOptions({
            reason: "bad_toolkit",
            agent: agent.name,
            name,
            problem: kit === undefined ? problem : `toolkit ${name}: ${problem}`,
          });
        }
      }
    }
    return kits;
  });

/**
 * Nest on the values it is given: its agents, harnesses, models and storage. It needs the
 * platform's services and an HTTP client, which `NodeServices` and `FetchHttpClient` give.
 */
export const layer = (
  options: Options = {},
): Layer.Layer<Nest, InvalidOptions | WorkerUnavailable | Store.StoreError, Services> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = path.resolve(options.cwd ?? ".");
      const agents = yield* Agents.check(options.agents ?? [], root);
      const definitions = yield* Harnesses.check(options.harnesses);
      const storage = options.storage;
      if (storage !== undefined && !Storage.isStorage(storage)) {
        return yield* new InvalidOptions({ reason: "not_a_storage" });
      }
      if (options.project !== undefined && !PROJECT.test(options.project)) {
        return yield* new InvalidOptions({ reason: "bad_project", name: options.project });
      }
      const limit = options.maxConcurrentRuns;
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
        return yield* new InvalidOptions({ reason: "bad_limit", name: "maxConcurrentRuns" });
      }
      const backend =
        (storage === undefined ? undefined : Storage.backendOf(storage)) ?? Store.layerMemory();
      const toolkits = yield* toolkitsOf(options.toolkits ?? [], agents);
      return Layer.effect(Nest, make(options, root, agents, definitions, toolkits)).pipe(
        Layer.provide([
          ToolHost.layer,
          Failover.layer(
            options.cooldownMillis === undefined ? {} : { cooldownMillis: options.cooldownMillis },
          ),
        ]),
        Layer.provide(backend),
      );
    }),
  );
