// Nest runs agents: a dispatch becomes a queued run of a thread, the store's worker runs it on the
// first model of its list that can answer, and what the agent answers is the run's result. The
// store keeps everything: the events, the threads, runs and requests they fold into, and the
// work the worker has to do. This module is the service; the work is in `Commands`, `Queries`,
// `Worker` and `Attempt`.

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import type * as Preset from "./Preset.ts";
import * as Presets from "./Presets.ts";
import * as Attachments from "./Attachments.ts";
import type * as Auth from "./Auth.ts";
import * as Catalog from "./Catalog.ts";
import * as Cleanup from "./Cleanup.ts";
import * as Changes from "./Changes.ts";
import type * as Checkpoints from "./Checkpoints.ts";
import * as Commands from "./Commands.ts";
import * as Cooldowns from "./Cooldowns.ts";
import type { EnvironmentDetails } from "./Environment.ts";
import { PROTOCOL } from "./Environment.ts";
import { InvalidOptions, UnknownRun } from "./Errors.ts";
import type {
  CompactError,
  DispatchError,
  InvalidAnswer,
  InvalidDispatch,
  FollowError,
  ScheduleError,
  SignalError,
  RunError,
  ThreadError,
  UnknownProvider,
  UnknownRequest,
  WorkerUnavailable,
} from "./Errors.ts";
import * as Elsewhere from "./Elsewhere.ts";
import { withCauses } from "./errorText.ts";
import * as Events from "./Events.ts";
import * as Harness from "./Harness.ts";
import * as Harnesses from "./Harnesses.ts";
import * as Failover from "./Failover.ts";
import * as Installs from "./Installs.ts";
import * as Lineups from "./Lineups.ts";
import * as Limits from "./Limits.ts";
import type * as Models from "./Models.ts";
import type * as Records from "./Records.ts";
import type * as ProviderRecord from "./ProviderRecord.ts";
import * as Machines from "./Machines.ts";
import * as Observability from "./Observability.ts";
import * as Providers from "./Providers.ts";
import * as ProvidersPage from "./ProvidersPage.ts";
import * as Queries from "./Queries.ts";
import type { Runtime, Services } from "./Runtime.ts";
import type * as Schemas from "./Schemas.ts";
import * as Schedules from "./Schedules.ts";
import * as Following from "./Following.ts";
import * as SignIns from "./SignIns.ts";
import * as Storage from "./Storage.ts";
import { memory } from "./storage/memory.ts";
import * as Store from "./Store.ts";
import * as Threads from "./Threads.ts";
import type * as Timeline from "./Timeline.ts";
import * as Settings from "./Settings.ts";
import * as Tokens from "./Tokens.ts";
import * as ToolHost from "./ToolHost.ts";
import * as Toolkit from "./Toolkit.ts";
import * as Toolkits from "./Toolkits.ts";
import type * as Tracing from "./Tracing.ts";
import * as Usage from "./Usage.ts";
import * as Worker from "./Worker.ts";
import * as Workspace from "./Workspace.ts";

export type { DispatchOptions, PlainDispatchOptions, SteerOptions } from "./Commands.ts";
export type {
  EventsFilter,
  RunResult,
  RunsListOptions,
  ThreadDetail,
  ThreadsListOptions,
  TimelineOptions,
  TranscriptEntry,
} from "./Queries.ts";
export type { Role } from "./Worker.ts";
export type {
  Changes as ScheduleChanges,
  CreateOptions as ScheduleOptions,
  ListOptions as SchedulesListOptions,
} from "./Schedules.ts";
export type { CompactOptions, ForkOptions, RollbackOptions, RolledBack } from "./Threads.ts";
export type { CreateOptions as FollowOptions, SignalOptions } from "./Following.ts";
export type { Services } from "./Runtime.ts";

/** Why what a thread or a run changed cannot be told. */
export type DiffError =
  | Checkpoints.CheckpointError
  | InvalidDispatch
  | Store.StoreError
  | ThreadError
  | Workspace.WorkspaceError;

/**
 * Everything Nest runs with, as values: Nest reads no file of a project. `nest/project` reads a
 * project's directory (`nest.config.ts`, `presets/`) into these.
 */
export interface Options {
  /**
   * Presets with names (`definePreset`), which a dispatch, a schedule or an agent's toolkit may then
   * name. None is needed: a dispatch says itself what it runs with, or gives a preset by its value.
   */
  readonly presets?: ReadonlyArray<Preset.Any>;
  /** Jobs (`defineJob`), each with a name: work of the host's own code, dispatched by it. */
  readonly jobs?: ReadonlyArray<Preset.Any>;
  /**
   * The providers models run on, each by the name a model selection has as its `provider`:
   * `{ provider: "claude", model: "claude-sonnet-5-6" }` runs on `claude`. Each is built when first
   * needed. `false` leaves out one a caller of this layer gave by default (`nest` gives Claude Code,
   * Codex, Antigravity and Pi). Their order is the order a dispatch that names no model looks for an
   * available one in. `Nest.harnesses` changes them while Nest runs.
   */
  readonly providers?: Harnesses.Given;
  /**
   * The kinds of provider a person may add more of (`Nest.providers`), by the name each is saved
   * with: how one is made of a command, a home and variables. A built-in provider of a kind's name
   * may be set up as one too. `nest` gives `claude`, `codex`, `antigravity`,
   * `pi` and `acp`.
   */
  readonly providerKinds?: Readonly<Record<string, Providers.KindDefinition>>;
  /**
   * Where the secrets of providers are kept: the system's keychain, a secret manager. The store
   * has a reference to each alone. Without it, a provider's secret may be a variable of Nest's own
   * environment (`{ secret: "env:NAME" }`).
   */
  readonly secrets?: Providers.PlainSecrets | Providers.Secrets;
  /**
   * More ways to reach other machines (`nest.machines`), by name, beside `url`: `ssh` of
   * `nest/remote/ssh` is one.
   */
  readonly machineKinds?: Readonly<Record<string, Machines.MachineKind>> | undefined;
  /** Where a person may add agents from (`Nest.providers.registry`). `false` for nowhere. */
  readonly providerRegistry?: Providers.Registry | false;
  /**
   * What a dispatch that names no model runs on, nor its preset: a model, several, tried in order,
   * or a saved list (`Nest.models`) as `{ list }`. It goes before the saved list `default`. Default:
   * that one, else the default model of the first provider the catalog finds available.
   */
  readonly model?: Models.Choice;
  /**
   * Where the store is: `memory()` from `nest/storage/memory` (the default), `sqlite(file)`
   * from `nest/storage/sqlite`, which a worker and its clients share, or an adapter of your own
   * (`Storage.defineStorage`). A layer of the `Store` service is taken too.
   */
  readonly storage?: Storage.StorageAdapter | Layer.Layer<Store.Store, Store.StoreError>;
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
   * How long a harness may take to open a session (start its process, sign in, load the
   * session) before the attempt fails (`HarnessError` `timeout`, `no_answer` of `session/open`)
   * and the next model is tried. Default 90 seconds; 0 as long as it takes.
   */
  readonly openTimeout?: Duration.Input;
  /**
   * The most runs that work at the same time, in the store's worker: a whole number, 1 or more.
   * One over it stays `queued` and starts, in dispatch order, as places free up. A run that is
   * `paused`, `waiting_children` or `waiting` holds no place, and gets the next one before any
   * queued run once it goes on. Default: no limit.
   */
  readonly maxConcurrentRuns?: number;
  /**
   * The most runs of a kind that work at the same time, by a name for the kind: `{ render: 4 }`. A
   * preset or a dispatch says which it is of (`concurrency: "render"`). One over it stays `queued`,
   * as with `maxConcurrentRuns`, and takes none of its places meanwhile.
   */
  readonly concurrency?: Readonly<Record<string, number>>;
  /**
   * How long a harness's session that no run uses stays open, its process with it: the thread's
   * next run opens it again. Default 5 minutes; 0 keeps each open until Nest stops.
   */
  readonly sessionIdleTimeout?: Duration.Input;
  /**
   * The most sessions open at once, a whole number, 1 or more: one more closes the idle one least
   * lately used. One a run works in is never closed, so more runs than this have more. Default 32.
   */
  readonly maxLiveSessions?: number;
  /**
   * Where what messages carry is kept (`Nest.attachments`): a store of them, or a directory, from `cwd`
   * when relative, outside any workspace an agent may write to. Default: beside a SQLite store's
   * file (`nest.db-attachments`), and in memory for one in memory.
   */
  readonly attachments?: Attachments.Attachments | Storage.AttachmentStorage | string;
  /** The mode every session works in, as its provider names its modes, unless the run names one. */
  readonly mode?: string;
  /** What every agent is told with each message, before its own `context`. */
  readonly context?: string;
  /**
   * What instructions do to a provider's own system prompt, where neither the preset nor the
   * dispatch says: `append` (the default) adds to it, `replace` takes its place.
   */
  readonly instructionsMode?: Preset.InstructionsMode;
  /** MCP servers for every session: a preset's or a dispatch's of the same name replaces it. */
  readonly mcpServers?: ReadonlyArray<Harness.McpServerConfig>;
  /**
   * Whether the files of a run's workspace, in a git repository, are kept before and after it, to
   * go back to (`threads.rollback`) and to see what it changed (`runs.diff`). Default `false`.
   */
  readonly checkpoints?: boolean;
  /**
   * What holds for every worktree Nest makes: `defaults`, the options one has where its preset and
   * its dispatch say nothing (`setup`, `copy`, `branch`), and `cleanup`, which of them give their
   * disk space back.
   */
  readonly worktrees?: Cleanup.Options;
  /**
   * Where the telemetry of this Nest goes. `observability()` of `nest/observability` keeps it, and
   * that of what sends it some over OTLP, to look at and to ask: its routes are among Nest's own.
   * `otlp()` of `nest/otlp` sends it to a collector, and `opentelemetry()` of `nest/opentelemetry`
   * tells the SDK the host has. A list has a store and one of the two. Default: none is kept, and
   * spans go to the `Tracer` in context.
   */
  readonly observability?: Observability.Observability | ReadonlyArray<Observability.Observability>;
  /**
   * Whether spans hold what was said: messages, and what tools were given and answered. `redacted`
   * takes out what looks like a credential, `full` nothing. Default `none`.
   */
  readonly captureContent?: Tracing.CaptureContent;
  /**
   * The host's own toolkits, beside the built-in `delegation` and `schedules`: presets and
   * dispatches switch them on by name (`toolkits: { ...browser.on({...}) }`).
   */
  readonly toolkits?: ReadonlyArray<Toolkit.Handle>;
}

/** Every option there is, for `layer` to refuse any other. */
const OPTIONS = {
  presets: true,
  jobs: true,
  providers: true,
  providerKinds: true,
  secrets: true,
  machineKinds: true,
  providerRegistry: true,
  model: true,
  storage: true,
  cwd: true,
  project: true,
  actor: true,
  role: true,
  lease: true,
  cooldownMillis: true,
  maxPause: true,
  turnTimeout: true,
  idleTimeout: true,
  openTimeout: true,
  maxConcurrentRuns: true,
  concurrency: true,
  sessionIdleTimeout: true,
  maxLiveSessions: true,
  attachments: true,
  mode: true,
  context: true,
  instructionsMode: true,
  mcpServers: true,
  checkpoints: true,
  worktrees: true,
  observability: true,
  captureContent: true,
  toolkits: true,
} as const satisfies Record<keyof Options, true>;

/**
 * What came of `run.steer`, with the steer's id:
 *
 * - `accepted`: added to the turn in progress (the run's events have a `turn.steered`).
 * - `queued`: no turn took it, so it is the thread's next message, as `run`: once, whoever
 *   retries.
 * - `not_taken`: no turn took it, and it was sent with `queue: false`: nothing came of it. `reason`
 *   says why: `no_turn`, `run_ended`, `declined` (by its harness), or `not_taken` (by no worker).
 * - `uncertain`: it was handed to the harness, and whether the turn took it is not known (its
 *   worker died, or the harness did not answer). It was not sent again: look at the run, then
 *   decide.
 * - `cancelled`: the run was cancelled, or its thread deleted, before it was handed over.
 */
export type SteerOutcome =
  | { readonly outcome: "accepted"; readonly steer: string }
  | { readonly outcome: "queued"; readonly steer: string; readonly run: Run }
  | { readonly outcome: "not_taken"; readonly steer: string; readonly reason: string }
  | { readonly outcome: "uncertain"; readonly steer: string }
  | { readonly outcome: "cancelled"; readonly steer: string };

export interface Run<A = unknown> {
  readonly id: string;
  /** The preset it runs with, or the job it is, by its name; neither where it was given none. */
  readonly preset?: string | undefined;
  readonly job?: string | undefined;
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
  /**
   * Ends the turn in progress where it is, from any process, and waits for the run to end: with
   * what its agent had said so far (`succeeded`; one that owes a typed result it has not given
   * fails with `NoResult`). The runs it started go on, and the thread's next message goes on in
   * the same session. `false` when there was no turn to end: a run that is queued, paused,
   * waiting for its children or ended, or a job's, is left as it is.
   */
  readonly interrupt: (options?: {
    readonly actor?: Events.Actor;
    readonly reason?: string;
  }) => Effect.Effect<boolean, Store.StoreError | UnknownRun>;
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
    /** Answers one, from any process: an approval with a decision, a question with answers. */
    readonly answer: (
      request: string,
      answer: Harness.RequestAnswer,
      options?: { readonly actor?: Events.Actor },
    ) => Effect.Effect<void, InvalidAnswer | UnknownRequest | Store.StoreError>;
  };
}

/** What a dispatch takes and gives: its result is what its own `result` says, else its preset's. */
export interface Dispatch<E, R = never> {
  <A, D, I, X, const S extends Schemas.Result | undefined = undefined>(
    preset: Preset.Preset<A, D, I, X>,
    options: Commands.DispatchOptions<I, X, S, Preset.ResultOf<S, A>>,
  ): Effect.Effect<Run<Preset.ResultOf<S, A>>, E, R>;
  <const S extends Schemas.Result | undefined = undefined>(
    preset: string | undefined,
    options: Commands.DispatchOptions<unknown, unknown, S, Preset.ResultOf<S, unknown>>,
  ): Effect.Effect<Run<Preset.ResultOf<S, unknown>>, E, R>;
  <const S extends Schemas.Result | undefined = undefined>(
    options: Commands.DispatchOptions<unknown, unknown, S, Preset.ResultOf<S>>,
  ): Effect.Effect<Run<Preset.ResultOf<S>>, E, R>;
}

/** What `run` takes and gives: a dispatch, waited for. */
export interface RunToEnd<E, R = never> {
  <A, D, I, X, const S extends Schemas.Result | undefined = undefined>(
    preset: Preset.Preset<A, D, I, X>,
    options: Commands.DispatchOptions<I, X, S, Preset.ResultOf<S, A>>,
  ): Effect.Effect<Queries.RunResult<Preset.ResultOf<S, A>>, E, R>;
  <const S extends Schemas.Result | undefined = undefined>(
    preset: string | undefined,
    options: Commands.DispatchOptions<unknown, unknown, S, Preset.ResultOf<S, unknown>>,
  ): Effect.Effect<Queries.RunResult<Preset.ResultOf<S, unknown>>, E, R>;
  <const S extends Schemas.Result | undefined = undefined>(
    options: Commands.DispatchOptions<unknown, unknown, S, Preset.ResultOf<S>>,
  ): Effect.Effect<Queries.RunResult<Preset.ResultOf<S>>, E, R>;
}

export class Nest extends Context.Service<
  Nest,
  {
    /** Nest's own directory: the `current` workspace. */
    readonly cwd: string;
    /** The project a dispatch is in when it names none. */
    readonly project: string;
    /** The presets and jobs, by name. */
    readonly presets: ReadonlyMap<string, Presets.Named>;
    /**
     * What its providers are and can run, without a model turn: each with whether it is
     * installed and signed in (and why not), its version, its models with their settings and
     * defaults, its default model, and the access it holds. A provider is asked the first time,
     * and again after a while or with `refresh`. Never fails.
     */
    readonly catalog: (
      options?: Catalog.ListOptions,
    ) => Effect.Effect<ReadonlyArray<Catalog.Entry>>;
    /**
     * The model a dispatch runs on when neither it, its preset nor Nest's options name one. The
     * store keeps it, so every process on the store has the same one. It is the first of the saved
     * list `default` (`models`): saving one here makes that list of it alone.
     */
    readonly defaultModel: {
      /** The one saved; none when none is. */
      readonly get: Effect.Effect<Option.Option<Models.ModelSelection>, Store.StoreError>;
      /** Saves one, checked against the catalog as a dispatch's is; gives it by its id there. */
      readonly set: (
        model: Models.ModelSelection,
      ) => Effect.Effect<Models.ModelSelection, InvalidDispatch | Store.StoreError>;
      /** Forgets it. */
      readonly clear: Effect.Effect<void, Store.StoreError>;
    };
    /**
     * Lists of models saved by a name of the host's (`router`, `reviewer`), each tried in order.
     * Whatever takes a model takes such a list as `{ list: name }`: a dispatch, a preset, a schedule,
     * Nest's options; it is read as the run is dispatched. A name no one has saved says nothing: the next
     * that would be asked is. `default` is what a dispatch that names no model runs on.
     */
    readonly models: {
      /** Every saved list, by its name. */
      readonly list: Effect.Effect<
        Readonly<Record<string, ReadonlyArray<Models.ModelSelection>>>,
        Store.StoreError
      >;
      readonly get: (
        name: string,
      ) => Effect.Effect<Option.Option<ReadonlyArray<Models.ModelSelection>>, Store.StoreError>;
      /**
       * Saves a list, each model checked against the catalog as a dispatch's is; gives it by the
       * ids there. A model that goes later is passed over while another is left.
       */
      readonly set: (
        name: string,
        models: ReadonlyArray<Models.ModelSelection>,
      ) => Effect.Effect<ReadonlyArray<Models.ModelSelection>, InvalidDispatch | Store.StoreError>;
      readonly remove: (name: string) => Effect.Effect<void, Store.StoreError>;
      /** The models a person marked, without settings, for a picker to put first. */
      readonly favorites: Effect.Effect<ReadonlyArray<Models.ModelSelection>, Store.StoreError>;
      readonly setFavorites: (
        models: ReadonlyArray<Models.ModelSelection>,
      ) => Effect.Effect<ReadonlyArray<Models.ModelSelection>, InvalidDispatch | Store.StoreError>;
    };
    /**
     * What is passed over after a usage limit: a model, or, for a limit of the whole account, every
     * model of its provider. A run whose every model waits is paused until the first is ready.
     */
    readonly cooldowns: {
      readonly list: Effect.Effect<ReadonlyArray<Cooldowns.Cooldown>, Store.StoreError>;
      /**
       * Tries a model again now, every one of a provider (with no `model`), or all of them, and has
       * the runs that waited for them go on. Gives how many cooldowns it ended.
       */
      readonly clear: (target?: Cooldowns.Target) => Effect.Effect<number, Store.StoreError>;
    };
    readonly usage: {
      /**
       * How much of its plan each provider has used, as read in the last minute, or now with
       * `refresh`. Never fails: one that cannot say says why.
       */
      readonly limits: (options?: Limits.Options) => Effect.Effect<ReadonlyArray<Limits.Limits>>;
      /** What the runs used, summed by model, provider, preset, project, thread or day. */
      readonly totals: (
        options?: Usage.TotalsOptions,
      ) => Effect.Effect<Usage.Totals, InvalidOptions | Store.StoreError>;
      /**
       * What models cost, where someone said: it goes before what their provider tells, in the
       * totals of the runs before too.
       */
      readonly prices: Effect.Effect<ReadonlyArray<Usage.Priced & Usage.Price>, Store.StoreError>;
      readonly setPrice: (
        model: Usage.Priced,
        price: Usage.Price,
      ) => Effect.Effect<void, InvalidOptions | Store.StoreError>;
      readonly clearPrice: (model: Usage.Priced) => Effect.Effect<void, Store.StoreError>;
    };
    /**
     * Which of the things a settings page shows changed, as they do: the saved lists, the
     * providers, the cooldowns and the prices by any process on the store, the catalog and the plans' limits by
     * this one. It says what to read again, and does not end.
     */
    readonly changes: Stream.Stream<Changes.Change, Store.StoreError>;
    /**
     * The harnesses, changed while Nest runs. A run in progress finishes on the harnesses it
     * started with; one that was replaced or removed stops when the last run and session on it
     * have ended. This process's alone: the runs run on the worker's. `providers` has those a
     * person sets up, which the store keeps for every process.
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
      ) => Effect.Effect<void, InvalidOptions | Store.StoreError>;
      /**
       * Removes a harness, as `false` in the options leaves out a built-in one. A run that names
       * it and has not started goes to its next model, or fails (`ModelsExhausted`, with an
       * attempt of kind `unknown_provider`).
       */
      readonly remove: (name: string) => Effect.Effect<void, UnknownProvider | Store.StoreError>;
    };
    /**
     * The harnesses as a person sets them up, kept in the store: more of a kind (`claude-work`),
     * how each runs (its command, home, variables), which are off, their order, and what of their
     * models a picker shows. Every process on the store has them by its next dispatch or run.
     * What the host gave in code stays beneath: what is set here goes over it.
     */
    readonly providers: {
      /** The kinds there may be more of, with the settings each takes. */
      readonly kinds: ReadonlyArray<ProviderRecord.Kind>;
      /** Every one, in order, those switched off too. The catalog has how each is. */
      readonly list: Effect.Effect<ReadonlyArray<ProviderRecord.Provider>, Store.StoreError>;
      /** Adds one, by the name models will use: `add("claude-work", { kind: "claude", home })`. */
      readonly add: (
        id: string,
        settings: ProviderRecord.Added,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /**
       * Changes the settings given, `null` taking one away. A run in progress finishes as it
       * started; the next one has the change.
       */
      readonly update: (
        id: string,
        changes: ProviderRecord.Changes,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /** Removes one that was added; any other is as the host gave it again. */
      readonly remove: (
        id: string,
      ) => Effect.Effect<void, Providers.ProviderError | Store.StoreError>;
      readonly enable: (
        id: string,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /** Switches one off: nothing runs on it, and the catalog leaves it out. */
      readonly disable: (
        id: string,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /** Their order: what lists them has it, and a dispatch with no model looks in it. */
      readonly reorder: (ids: ReadonlyArray<string>) => Effect.Effect<void, Store.StoreError>;
      /**
       * Starts one anew, with its secrets read again, and asks it what it is: its catalog entry,
       * or none for one that is off or cannot be made (`Provider.problem`).
       */
      readonly check: (
        id: string,
      ) => Effect.Effect<Option.Option<Catalog.Entry>, Providers.ProviderError | Store.StoreError>;
      /**
       * Installs a provider's program where it is not there, as its maker says to, and otherwise
       * brings it to its newest version, by what installed it. Then every provider on it is asked
       * anew.
       */
      readonly install: (
        id: string,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /** The agents there are to add: by default the official registry of those that speak ACP. */
      readonly registry: Effect.Effect<
        ReadonlyArray<ProviderRecord.ListedAgent>,
        Providers.ProviderError
      >;
      /** Adds one of them, by its id there, at the version there; `install` brings it to a newer. */
      readonly addFromRegistry: (
        agent: string,
      ) => Effect.Effect<ProviderRecord.Provider, Providers.ProviderError | Store.StoreError>;
      /**
       * What a settings page of providers shows, whole: each with how it is, its account, its
       * plan's limits, its models and its sign-in, and the lists of models. `changes` says when to
       * read it again: `limits` older than a minute are given as they are, and read meanwhile.
       */
      readonly page: Effect.Effect<ProvidersPage.Page, Store.StoreError>;
      /** Makes a change such a page asks for, and gives the page as it then is. */
      readonly save: (
        change: ProvidersPage.Change,
      ) => Effect.Effect<
        ProvidersPage.Page,
        | Providers.ProviderError
        | Auth.AuthError
        | UnknownProvider
        | InvalidDispatch
        | Store.StoreError
      >;
    };
    /**
     * What a client over HTTP is told of this Nest (`GET /environment`): its id, which the store
     * keeps, the version of its routes, its presets and project, its role and its last event.
     */
    readonly environment: Effect.Effect<EnvironmentDetails, Store.StoreError>;
    /**
     * The bearer tokens of clients of its HTTP routes, beside the host's own (`http.token`): one
     * for each, so that one can be revoked and the others go on. The store keeps their hashes.
     */
    readonly tokens: {
      /**
       * Makes one: `token` is given this once. `label` says whose it is, `access` what it lets its
       * holder do, and `machines` which other machines it reaches through this Nest.
       */
      readonly create: (
        options: Tokens.CreateOptions,
      ) => Effect.Effect<Tokens.CreatedToken, Store.StoreError | Machines.MachineError>;
      /** Those not revoked, oldest first, without the tokens. */
      readonly list: Effect.Effect<ReadonlyArray<Tokens.TokenInfo>, Store.StoreError>;
      /**
       * Revokes one by its id: its next request is refused, and its event feeds end within
       * seconds. Whether there was one.
       */
      readonly revoke: (id: string) => Effect.Effect<boolean, Store.StoreError>;
      /** Whose token it is, for a host's own routes; none for one revoked or never made. */
      readonly verify: (
        token: string,
      ) => Effect.Effect<Option.Option<Tokens.TokenInfo>, Store.StoreError>;
    };
    /**
     * The other machines this Nest reaches, each with a Nest of its own, so that a client need
     * reach this one alone. The store keeps how, and never a secret.
     */
    readonly machines: Machines.Internal;
    /** Whether this process is the store's worker now, or a client of it. */
    readonly role: Effect.Effect<"worker" | "client">;
    /**
     * Sends a message, and an agent works on it: on a thread (by `thread` or `key`) or a new one,
     * with the options given, over a preset's where one is given.
     */
    readonly dispatch: Dispatch<DispatchError>;
    /** `dispatch`, waited for: what the run came to, or why it did not succeed. */
    readonly run: RunToEnd<DispatchError | RunError>;
    readonly runs: {
      /** A run to wait for, follow, steer and cancel, by its id; none for no such run. */
      readonly handle: (id: string) => Effect.Effect<Option.Option<Run>, Store.StoreError>;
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
      /**
       * What a run changed in its files: from the checkpoint before it to the one after it. Where
       * none were kept, from the commit its worktree was at, to the one the thread's next run
       * found, or to now; and in no worktree, what is not committed now. `fromRef` and `toRef`
       * may be checkpoints' ids.
       */
      readonly diff: (
        id: string,
        options?: Workspace.DiffOptions,
      ) => Effect.Effect<Workspace.DiffResult, DiffError | UnknownRun>;
    };
    /**
     * Says that something happened outside Nest (a pull request was merged, a deploy ended): the
     * jobs of the project that wait for a signal of this name (`job.wait`) go on, and the follows
     * that wait for it hear it. Any process may send one.
     */
    readonly signal: (
      name: string,
      options?: Following.SignalOptions,
    ) => Effect.Effect<Store.Signal, SignalError | Store.StoreError>;
    /** "When this is over, tell that thread": once, by a message of its own. */
    readonly follows: {
      /** Waits for runs to end, threads to go quiet and signals to come, and tells a thread. */
      readonly create: (
        options: Following.CreateOptions,
      ) => Effect.Effect<Store.Follow, FollowError | Store.StoreError>;
      /** The follows, oldest first; one that ended is kept a week. */
      readonly list: (
        options?: Store.FollowFilter,
      ) => Effect.Effect<ReadonlyArray<Store.Follow>, Store.StoreError>;
      readonly read: (id: string) => Effect.Effect<Option.Option<Store.Follow>, Store.StoreError>;
      /** Ends one that has not told its thread: it tells nobody. */
      readonly cancel: (
        id: string,
        options?: { readonly reason?: string | undefined },
      ) => Effect.Effect<Store.Follow, FollowError | Store.StoreError>;
    };
    readonly schedules: {
      /**
       * Schedules a message: once `at`, `every` so long, or by a `cron` expression;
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
       * whose runs would do more than their preset's own access.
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
    };
    /**
     * Nest's tools for a caller outside any run (an MCP client, a host's code): every toolkit's
     * client tools, as `nest/mcp` serves them. `project` limits the caller to one project.
     */
    readonly tools: (caller: {
      readonly actor: Events.Actor;
      readonly project?: string;
      /**
       * Whether the caller may ask for more access than a preset's own, or `permissions:
       * "auto"` where it asks. Default `true`.
       */
      readonly raiseAccess?: boolean;
    }) => Harness.ToolSet;
    readonly threads: {
      /**
       * Sends a thread its next message: a dispatch on it. With no option it goes on as it last
       * did; one given is this run's, and those after it. Its preset, where it has one, may owe a
       * result: `output` is typed where `result` says of what.
       */
      readonly send: <const S extends Schemas.Result | undefined = undefined>(
        id: string,
        options: Omit<
          Commands.DispatchOptions<unknown, unknown, S, Preset.ResultOf<S, unknown>>,
          "key" | "project" | "thread"
        >,
      ) => Effect.Effect<Run<Preset.ResultOf<S, unknown>>, DispatchError>;
      /** The threads, most recently changed first; archived ones only with `archived: true`. */
      readonly list: (
        options?: Queries.ThreadsListOptions,
      ) => Effect.Effect<ReadonlyArray<Store.Thread>, Store.StoreError>;
      /** A thread with its runs and its transcript; none for no such thread. */
      readonly read: (
        id: string,
      ) => Effect.Effect<Option.Option<Queries.ThreadDetail>, Store.StoreError>;
      /**
       * A thread as a chat shows it: each run with its message, what its agent said, its tools,
       * plans, requests and subagents, without the runs rolled back. With `limit`, the newest
       * runs; `nextCursor` as `beforeRun` gives the ones before. `Timeline.applyEvent` keeps it
       * current with `events({ thread, after })`.
       */
      readonly timeline: (
        id: string,
        options?: Queries.TimelineOptions,
      ) => Effect.Effect<Timeline.ThreadTimeline, Store.StoreError | ThreadError>;
      /**
       * Makes a thread that goes on as this one was after a run (`fromRun`, by default the last
       * that ended), with the same data and workspace. Its first run goes on in the
       * harness's own copy of the session, where there is one, and is told what was said where
       * there is none.
       */
      readonly fork: (
        id: string,
        options?: Threads.ForkOptions,
      ) => Effect.Effect<Store.Thread, Store.StoreError | ThreadError | UnknownRun>;
      /**
       * Has the harness make the context of the thread's session smaller, between its runs, and
       * gives what it says of it: `{}` when there is no session to compact. Fails with
       * `UnsupportedCapability` where its harness cannot.
       */
      readonly compact: (
        id: string,
        options?: Threads.CompactOptions,
      ) => Effect.Effect<Harness.CompactionResult, CompactError>;
      /**
       * Takes the thread back to where it was after a run (`toRun`) or at a `checkpoint`; with
       * neither, before its last run. The runs since stay in the store, and are no longer part of
       * the conversation: the next run begins a new session, told what came before them. The
       * files of its workspace go back too, where a checkpoint was kept. Refuses while a run has
       * not ended, and to overwrite files no checkpoint has, unless `force`.
       */
      readonly rollback: (
        id: string,
        options?: Threads.RollbackOptions,
      ) => Effect.Effect<
        Threads.RolledBack,
        Checkpoints.CheckpointError | DispatchError | UnknownRun
      >;
      /**
       * What the thread changed in its files since it began, by its first checkpoint or the
       * commit its worktree began at; with neither, what is not committed now.
       */
      readonly diff: (
        id: string,
        options?: Workspace.DiffOptions,
      ) => Effect.Effect<Workspace.DiffResult, DiffError>;
      /** Gives it another title. */
      readonly rename: (
        id: string,
        title: string,
        options?: { readonly actor?: Events.Actor },
      ) => Effect.Effect<void, Store.StoreError | ThreadError>;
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
      /**
       * Answers one, from any process: an approval with a `Decision`, a question with a
       * `QuestionAnswer`. Fails with `InvalidAnswer` for one its request does not take.
       */
      readonly answer: (
        request: string,
        answer: Harness.RequestAnswer,
        options?: { readonly actor?: Events.Actor },
      ) => Effect.Effect<void, InvalidAnswer | UnknownRequest | Store.StoreError>;
    };
    /**
     * The bytes messages carry: kept here under an id, which a dispatch's or a steer's
     * `attachments` then name (`{ id }`). A harness that takes attachments is given the bytes.
     */
    readonly attachments: Pick<Attachments.Attachments, "get" | "list" | "meta" | "put" | "remove">;
    /**
     * Every event that matches, in order, then each new one: the store's, and the live deltas of
     * the runs this process works. It does not end.
     */
    readonly events: (
      filter?: Queries.EventsFilter,
    ) => Stream.Stream<Events.FeedEvent, Store.StoreError>;
    /**
     * The `gseq` of the last event the store has now (0 for none): give it as `events`' `after`
     * to read from here on, or ask `events` for `after: "now"`.
     */
    readonly eventsHead: Effect.Effect<number, Store.StoreError>;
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
      /**
       * Gives the disk space of worktrees no one needs back, by `rules` (default: `worktrees.cleanup`
       * of Nest's options): those idle for a while, of archived threads, or whose work was merged.
       * Never one in use, nor one with work that would be lost. Its commits stay on its branch, and
       * its thread's next run has it made again.
       */
      readonly clean: (
        rules?: Cleanup.Rules,
      ) => Effect.Effect<Records.Cleaned, InvalidOptions | Store.StoreError>;
      /** What changed in a worktree: by default, what is not committed. */
      readonly diff: (
        id: string,
        options?: Workspace.DiffOptions,
      ) => Effect.Effect<
        Workspace.DiffResult,
        Checkpoints.CheckpointError | Workspace.WorkspaceError | Store.StoreError
      >;
    };
    /**
     * Signing the providers in and out, each by its name and by its own program, which keeps the
     * credentials: Nest passes a code or a key on, and stores and logs none. One sign-in at a
     * time for each provider, by any client of this process. When it has ended, and after a
     * sign-out, the provider is started anew for the next run, and the catalog asks it again; a
     * run in progress finishes as it was signed in.
     */
    readonly auth: {
      /**
       * Where its sign-in is, its methods, and whether it can be signed out. `methods` is empty
       * where Nest cannot sign it in. The catalog says whether it is signed in.
       */
      readonly state: (provider: string) => Effect.Effect<Auth.State, UnknownProvider>;
      /** The state now, then each new one. It ends when the provider is removed. */
      readonly watch: (provider: string) => Stream.Stream<Auth.State, UnknownProvider>;
      /**
       * Starts a sign-in, by `method` (default: the first), and gives its state at once. For a
       * person whose browser is on this machine, `browser: "local"` needs no code to be pasted.
       */
      readonly signIn: (
        provider: string,
        options?: Auth.SignInOptions,
      ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
      /** Answers what the sign-in asks (`interaction`). */
      readonly respond: (
        provider: string,
        answer: Auth.Answer,
      ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
      /** Stops the sign-in under way, if there is one; with `flow`, only that one. */
      readonly cancel: (
        provider: string,
        options?: { readonly flow?: string | undefined },
      ) => Effect.Effect<Auth.State, UnknownProvider>;
      /** Signs it out, on this machine, for every program that shares its sign-in. */
      readonly signOut: (
        provider: string,
      ) => Effect.Effect<Auth.State, UnknownProvider | Auth.AuthError>;
    };
    /** The usage of the plan a provider is signed in with, by its name. */
    readonly planUsage: (provider: string) => Effect.Effect<Harness.PlanUsage, UnknownProvider>;
  }
>()("nest/Nest") {}

const dispatchIn = Effect.fnUntraced(function* (
  first: Preset.Any | string | undefined | Commands.DispatchOptions,
  second?: Commands.DispatchOptions,
) {
  const nest = yield* Nest;
  const [preset, options] = Commands.argumentsOf(first, second);
  return yield* preset === undefined || typeof preset === "string"
    ? nest.dispatch(preset, options)
    : nest.dispatch(preset, options);
});

/** Dispatches with the `Nest` in context. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads, whose result is the schema's that decodes it.
export const dispatch = dispatchIn as Dispatch<DispatchError, Nest>;

const runIn = (
  first: Preset.Any | string | undefined | Commands.DispatchOptions,
  second?: Commands.DispatchOptions,
) => Effect.flatMap(dispatchIn(first, second), (started) => started.await);

/** Dispatches and waits for the answer. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads, as `dispatch` has.
export const run = runIn as RunToEnd<DispatchError | RunError, Nest>;

const DEFAULT_TURN_TIMEOUT = Duration.minutes(30);
const DEFAULT_IDLE_TIMEOUT = Duration.minutes(10);
const DEFAULT_OPEN_TIMEOUT = Duration.seconds(90);
const DEFAULT_MAX_PAUSE = Duration.hours(6);
const DEFAULT_LEASE = Duration.seconds(30);
const DEFAULT_SESSION_IDLE = Duration.minutes(5);
const DEFAULT_MAX_SESSIONS = 32;
/** How long the page of providers waits for one to say what it is. */
const PAGE_WAIT = Duration.seconds(2);
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const millis = (input: Duration.Input) => Duration.toMillis(Duration.fromInputUnsafe(input));

/** The handle of a run, over the store. `asked` reads its result, where its dispatch here said how. */
const handleOf = (rt: Runtime, run: Store.Run, asked?: Schemas.Codec): Run => {
  const id = run.id;
  const status = Effect.flatMap(rt.store.runs.get(id), (found) =>
    Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail(new UnknownRun({ run: id })),
  );
  return {
    id,
    ...(run.preset === undefined ? {} : { preset: run.preset }),
    ...(run.job === undefined ? {} : { job: run.job }),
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
      return yield* Effect.flatten(Queries.exitOf(rt, settled, asked));
    }),
    poll: Effect.gen(function* () {
      const now = yield* rt.store.runs.get(id);
      if (Option.isNone(now) || !Events.isSettled(now.value.state)) {
        return Option.none();
      }
      return Option.some(yield* Queries.exitOf(rt, now.value, asked));
    }),
    cancel: (options = {}) => Commands.cancel(rt, id, options),
    interrupt: (options = {}) => Commands.interrupt(rt, id, options),
    status,
    events: (options = {}) => Queries.follow(rt, id, options),
    requests: {
      pending: rt.store.requests.list({ run: id, status: "open" }),
      answer: (request, answer, options = {}) =>
        Commands.answer(rt, request, answer, { ...options, run: id }),
    },
  };
};

const make = Effect.fnUntraced(function* (
  options: Options,
  root: string,
  presets: ReadonlyMap<string, Presets.Named>,
  definitions: ReadonlyMap<string, Harness.Definition>,
  toolkits: ReadonlyMap<string, Toolkit.Kit<Runtime>>,
  attachments: Attachments.Attachments,
  /** The files of its telemetry, which are Nest's own too. */
  telemetryPaths: ReadonlyArray<string> = [],
) {
  const store = yield* Store.Store;
  const path = yield* Path.Path;
  // Not the span Nest was made in: what is run with them later is of another.
  const services = Context.omit(Tracer.ParentSpan)(yield* Effect.context<Services>());
  const scope = yield* Effect.scope;
  const harnesses = yield* Harnesses.make(definitions);
  const told = yield* PubSub.unbounded<Changes.Kind>();
  const tell = (kind: Changes.Kind) => () => {
    PubSub.publishUnsafe(told, kind);
  };
  // Has what holds a harness that went let go of it: nothing does before Nest has started.
  let afterChange: ((id: string, connection: boolean) => Effect.Effect<void>) | undefined;
  const providers = yield* Providers.make({
    harnesses,
    store,
    given: definitions,
    kinds: options.providerKinds ?? {},
    secrets: options.secrets,
    onChanged: (id, connection) =>
      Effect.suspend(() => afterChange?.(id, connection) ?? Effect.void),
  });
  const synced = Effect.ignore(providers.sync);
  const asked = Catalog.make(harnesses, { onRead: tell("catalog") });
  const catalog = Catalog.Catalog.of({
    list: (listOptions) =>
      Effect.map(Effect.andThen(synced, asked.list(listOptions)), (entries) =>
        entries.map(providers.overlay),
      ),
    get: (name, getOptions) =>
      Effect.map(Effect.andThen(synced, asked.get(name, getOptions)), (entry) =>
        entry === undefined ? undefined : providers.overlay(entry),
      ),
  });
  const plans = yield* Limits.make(harnesses, tell("limits"));
  const labelled = (one: Limits.Limits): Limits.Limits => ({
    ...one,
    label: providers.labelOf(one.provider) ?? one.label,
  });
  const limits: Limits.Service = {
    last: plans.last,
    list: (listOptions) =>
      Effect.map(Effect.andThen(synced, plans.list(listOptions)), (all) => all.map(labelled)),
    read: (name, readOptions) =>
      Effect.map(Effect.andThen(synced, plans.read(name, readOptions)), labelled),
  };
  const live = yield* PubSub.unbounded<Events.Live>();
  const worktrees = yield* Workspace.makeWorktrees;
  /** The store's id, made the first time it is asked for, by whichever process that is. */
  const identity = Effect.gen(function* () {
    const known = yield* Settings.get(store, "environment", Schema.String);
    if (Option.isSome(known)) {
      return known.value;
    }
    return yield* store.transaction((tx) =>
      Effect.gen(function* () {
        const meanwhile = yield* Settings.get(tx, "environment", Schema.String);
        if (Option.isSome(meanwhile)) {
          return meanwhile.value;
        }
        const fresh = Events.makeId("env");
        yield* tx.settings.set("environment", fresh);
        return fresh;
      }),
    );
  });

  const machines = yield* Machines.make({
    store,
    secrets: options.secrets,
    kinds: options.machineKinds,
    identity,
  });
  // The worker needs the runtime it is part of, for toolkits' tools: given once it is made.
  let made: Runtime | undefined;
  const full = (): Runtime => {
    if (made === undefined) {
      throw new Error("Nest's runtime is not made yet.");
    }
    return made;
  };
  const base: Omit<Runtime, "local"> = {
    machines,
    toolkits,
    config: {
      root,
      project: options.project ?? Events.DEFAULT_PROJECT,
      actor: options.actor ?? { kind: "system", id: "nest" },
      model: options.model,
      turnTimeoutMillis: millis(options.turnTimeout ?? DEFAULT_TURN_TIMEOUT),
      idleTimeoutMillis: millis(options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT),
      openTimeoutMillis: millis(options.openTimeout ?? DEFAULT_OPEN_TIMEOUT),
      ownedPaths: [
        ...new Set([
          ...(options.storage !== undefined && isAdapter(options.storage)
            ? (options.storage.paths ?? [])
            : []),
          ...telemetryPaths,
        ]),
        ...(typeof options.attachments === "string"
          ? [path.resolve(root, options.attachments)]
          : []),
      ],
      maxPauseMillis: millis(options.maxPause ?? DEFAULT_MAX_PAUSE),
      leaseMillis: millis(options.lease ?? DEFAULT_LEASE),
      maxConcurrentRuns: options.maxConcurrentRuns ?? Number.POSITIVE_INFINITY,
      concurrency: new Map(Object.entries(options.concurrency ?? {})),
      sessionIdleMillis: millis(options.sessionIdleTimeout ?? DEFAULT_SESSION_IDLE),
      maxLiveSessions: options.maxLiveSessions ?? DEFAULT_MAX_SESSIONS,
      session: {
        mode: options.mode,
        instructionsMode: options.instructionsMode,
        context: options.context,
        mcpServers: options.mcpServers ?? [],
        checkpoints: options.checkpoints ?? false,
      },
      worktrees: options.worktrees ?? {},
      captureContent: options.captureContent ?? "none",
    },
    presets: Elsewhere.reaching(presets, full),
    harnesses,
    providers,
    catalog,
    limits,
    inline: new Map(),
    kept: new Map(),
    store,
    attachments,
    live,
    unfinished: new Map(),
    folded: new Map(),
    worktrees,
    services,
  };
  const worker = yield* Worker.make(base, options.role ?? "auto", full);
  const local = worker.local;
  const rt: Runtime = { ...base, local };
  made = rt;
  yield* worker.start;
  const { cleanup } = rt.config.worktrees;
  if (cleanup !== undefined && options.role !== "client") {
    yield* Effect.forkIn(Cleanup.watch(rt, cleanup), scope);
  }
  const signIns = yield* SignIns.make(harnesses, {
    onState: tell("auth"),
    // The idle sessions on the one before close, so that it can stop; and what was used up was
    // the account's it was signed in with.
    onRenewed: (name) =>
      Effect.andThen(
        local.closeRetired,
        Effect.ignore(Cooldowns.clear(rt, { provider: name })),
      ).pipe(
        Effect.andThen(Effect.sync(tell("catalog"))),
        Effect.andThen(Effect.sync(tell("limits"))),
      ),
  });
  // After a change of the harnesses: what is left on the one that went ends with it.
  const closeRetired = Effect.andThen(signIns.closeRetired, local.closeRetired).pipe(
    Effect.andThen(Effect.sync(tell("catalog"))),
  );
  afterChange = (id, connection) =>
    Effect.andThen(
      closeRetired,
      connection ? Effect.ignore(Cooldowns.clear(rt, { provider: id })) : Effect.void,
    );
  const setEnabled = (id: string, enabled: boolean) => providers.update(id, { enabled });
  const check = (id: string) =>
    Effect.andThen(providers.restart(id), catalog.get(id, { refresh: true }));
  const installs = yield* Installs.make({
    providers,
    kinds: options.providerKinds ?? {},
    registry: options.providerRegistry === false ? undefined : options.providerRegistry,
    check,
    onRead: tell("catalog"),
  });
  const removeProvider = Effect.fnUntraced(function* (id: string) {
    const before = (yield* providers.list).find((each) => each.id === id);
    yield* providers.remove(id);
    if (before !== undefined) {
      yield* installs.forget(before);
    }
  });
  /**
   * What a provider says, if it does in time. One that takes long is asked on, and does not keep
   * the others from being shown: `catalog` and `auth` are told of when it answers.
   */
  const inTime = <A, E>(ask: Effect.Effect<A, E>): Effect.Effect<Option.Option<A>> =>
    Effect.forkIn(Effect.option(ask), scope).pipe(
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption(PAGE_WAIT),
      Effect.map(Option.flatten),
    );
  const page = Effect.gen(function* () {
    const all = yield* providers.list;
    const on = all.filter(({ enabled, problem }) => enabled && problem === undefined);
    const [answers, states] = yield* Effect.all(
      [
        Effect.forEach(
          on,
          ({ id }) => Effect.map(inTime(catalog.get(id)), (entry) => [id, entry] as const),
          { concurrency: "unbounded" },
        ),
        Effect.forEach(on, ({ id }) => inTime(signIns.state(id)), {
          concurrency: "unbounded",
        }),
      ],
      { concurrency: "unbounded" },
    );
    const entries = answers.flatMap(([, entry]) =>
      Option.isSome(entry) && entry.value !== undefined ? [entry.value] : [],
    );
    return ProvidersPage.pageOf({
      providers: all,
      asking: new Set(answers.flatMap(([id, entry]) => (Option.isNone(entry) ? [id] : []))),
      kinds: providers.kinds,
      catalog: entries,
      plans: new Map(
        on.flatMap(({ id }) => {
          const usage = limits.last(id)?.usage;
          return usage?.available === true && usage.plan !== undefined
            ? [[id, usage.plan] as const]
            : [];
        }),
      ),
      signIns: states.flatMap(Option.toArray),
      installs: new Map(
        yield* Effect.forEach(all.filter(installs.canInstall), (provider) =>
          Effect.gen(function* () {
            const entry = entries.find(({ name }) => name === provider.id);
            const update = yield* installs.update(provider, entry);
            const due = update !== undefined || entry?.unavailable?.reason === "not_installed";
            const command = due ? yield* installs.manual(provider) : undefined;
            return [provider.id, { update, command }] as const;
          }),
        ),
      ),
      lineups: yield* Lineups.all(store),
      favorites: yield* Lineups.favorites(store),
      cooldowns: yield* Cooldowns.list(rt),
    });
  });
  const save = Effect.fn("Nest.providers.save")(function* (change: ProvidersPage.Change) {
    yield* synced;
    switch (change.type) {
      case "add":
        yield* providers.add(change.id, change.settings);
        break;
      case "add-from-registry":
        yield* installs.addFromRegistry(change.agent);
        break;
      case "install":
        yield* installs.install(change.id);
        break;
      case "update":
        yield* providers.update(change.id, change.changes);
        break;
      case "remove":
        yield* removeProvider(change.id);
        break;
      case "order":
        yield* providers.reorder(change.ids);
        break;
      case "check":
        yield* change.id === undefined
          ? Effect.all([catalog.list({ refresh: true }), limits.list({ refresh: true })], {
              concurrency: "unbounded",
            })
          : check(change.id);
        break;
      case "lineup":
        yield* change.models.length === 0
          ? store.transaction((tx) => Lineups.clear(tx, change.name))
          : Commands.setModels(rt, change.name, change.models);
        break;
      case "favorites":
        yield* Commands.setFavorites(rt, change.models);
        break;
      case "retry":
        yield* Cooldowns.clear(rt, change);
        break;
      case "sign-in":
        yield* signIns.signIn(change.id, { method: change.method, browser: change.browser });
        break;
      case "answer":
        yield* signIns.respond(change.id, change);
        break;
      case "cancel":
        yield* signIns.cancel(change.id);
        break;
      case "sign-out":
        yield* signIns.signOut(change.id);
        break;
    }
    return yield* page;
  });
  const handle = (found: Store.Run) => handleOf(rt, found);
  const dispatchWith = (
    first: Preset.Any | string | undefined | Commands.DispatchOptions,
    second?: Commands.DispatchOptions,
  ) => {
    const [preset, dispatchOptions] = Commands.argumentsOf(first, second);
    return Effect.map(Commands.dispatch(rt, preset, dispatchOptions), (dispatched) =>
      handleOf(rt, dispatched.run, dispatched.result),
    );
  };

  const role = Effect.sync(() => (local.isWorker() ? "worker" : "client"));
  return Nest.of({
    cwd: root,
    project: rt.config.project,
    // One a dispatch gives by its value is Nest's from then on.
    presets: rt.presets,
    catalog: (catalogOptions) => catalog.list(catalogOptions),
    defaultModel: {
      get: Lineups.defaultModel(store),
      set: (model) => Commands.setDefaultModel(rt, model),
      clear: store.transaction((tx) => Lineups.clear(tx, Lineups.DEFAULT)),
    },
    models: {
      list: Lineups.all(store),
      get: (name) => Lineups.read(store, name),
      set: (name, models) => Commands.setModels(rt, name, models),
      remove: (name) => store.transaction((tx) => Lineups.clear(tx, name)),
      favorites: Lineups.favorites(store),
      setFavorites: (models) => Commands.setFavorites(rt, models),
    },
    cooldowns: {
      list: Cooldowns.list(rt),
      clear: (target) => Cooldowns.clear(rt, target),
    },
    usage: {
      limits: (limitsOptions) => limits.list(limitsOptions),
      totals: (totalsOptions) => Usage.totals(rt, totalsOptions),
      prices: Usage.prices(rt),
      setPrice: (model, price) => Usage.setPrice(rt, model, price),
      clearPrice: (model) => Usage.clearPrice(rt, model),
    },
    changes: Changes.stream(store, told),
    harnesses: {
      names: Effect.andThen(synced, Effect.sync(harnesses.names)),
      set: providers.setBase,
      remove: providers.removeBase,
    },
    providers: {
      kinds: providers.kinds,
      list: providers.list,
      add: providers.add,
      update: providers.update,
      remove: removeProvider,
      enable: (id) => setEnabled(id, true),
      disable: (id) => setEnabled(id, false),
      reorder: providers.reorder,
      check: (id) => Effect.map(check(id), Option.fromUndefinedOr),
      install: installs.install,
      registry: installs.registry,
      addFromRegistry: installs.addFromRegistry,
      page,
      save,
    },
    auth: {
      state: (name) => Effect.andThen(synced, signIns.state(name)),
      watch: (name) => Stream.unwrap(Effect.as(synced, signIns.watch(name))),
      signIn: (name, signInOptions) => Effect.andThen(synced, signIns.signIn(name, signInOptions)),
      respond: signIns.respond,
      cancel: signIns.cancel,
      signOut: (name) => Effect.andThen(synced, signIns.signOut(name)),
    },
    environment: Effect.gen(function* () {
      return {
        id: yield* identity,
        protocol: PROTOCOL,
        project: rt.config.project,
        presets: [...rt.presets.keys()],
        role: yield* role,
        head: yield* store.head,
      } satisfies EnvironmentDetails;
    }),
    tokens: {
      create: Effect.fnUntraced(function* (tokenOptions: Tokens.CreateOptions) {
        const named = tokenOptions.machines;
        if (named === undefined || named === "all") {
          return yield* Tokens.create(store, tokenOptions);
        }
        // By id, so that another machine that gets the name is not reached with it.
        const ids = yield* Effect.forEach(named, (name) =>
          Effect.flatMap(machines.read(name), (found) =>
            Option.isSome(found)
              ? Effect.succeed(found.value.id)
              : Effect.fail(
                  new Machines.MachineError({
                    reason: "not_found",
                    machine: name,
                    detail: `There is no machine ${name}.`,
                  }),
                ),
          ),
        );
        return yield* Tokens.create(store, { ...tokenOptions, machines: ids });
      }),
      list: Tokens.list(store),
      revoke: (id) => Tokens.revoke(store, id),
      verify: (token) => Tokens.verify(store, token),
    },
    machines,
    role,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads: a result's type is of the schema that decodes it.
    dispatch: dispatchWith as Nest["Service"]["dispatch"],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one implementation of the overloads.
    run: ((first: Parameters<typeof dispatchWith>[0], second?: Commands.DispatchOptions) =>
      Effect.flatMap(
        dispatchWith(first, second),
        (started) => started.await,
      )) as Nest["Service"]["run"],
    runs: {
      handle: (id) => Effect.map(store.runs.get(id), Option.map(handle)),
      read: (id) => store.runs.get(id),
      events: (id, eventsOptions = {}) =>
        store.stream(Events.runStream(id), {
          ...eventsOptions,
          ...(eventsOptions.limit === undefined
            ? {}
            : { limit: Queries.countOf(eventsOptions.limit) }),
        }),
      follow: (id, followOptions = {}) => Queries.follow(rt, id, followOptions),
      list: (listOptions) => Queries.listRuns(rt, listOptions),
      children: (id) => store.runs.list({ parentRun: id }),
      diff: (id, diffOptions) => Threads.diffRun(rt, id, diffOptions),
    },
    signal: (name, signalOptions) => Following.signal(rt, name, signalOptions),
    follows: {
      create: (followOptions) => Following.create(rt, followOptions),
      list: (listOptions) => store.follows.list(listOptions),
      read: (id) => store.follows.get(id),
      cancel: (id, cancelOptions) => Following.cancel(rt, id, cancelOptions),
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
    },
    tools: (caller) => Toolkits.forClient(rt, { ...caller, kind: "client" }),
    threads: {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its result is decoded with the schema its type is of.
      send: ((id: string, sendOptions: Commands.DispatchOptions) =>
        dispatchWith({ ...sendOptions, thread: id })) as Nest["Service"]["threads"]["send"],
      list: (listOptions) => Queries.listThreads(rt, listOptions),
      read: (id) => Queries.readThread(rt, id),
      timeline: (id, timelineOptions) => Queries.timeline(rt, id, timelineOptions),
      fork: (id, forkOptions) => Threads.fork(rt, id, forkOptions),
      compact: (id, compactOptions) => Threads.compact(rt, id, compactOptions),
      rollback: (id, rollbackOptions) => Threads.rollback(rt, id, rollbackOptions),
      diff: (id, diffOptions) => Threads.diffThread(rt, id, diffOptions),
      rename: (id, title, renameOptions) => Commands.rename(rt, id, title, renameOptions),
      archive: (id, archiveOptions) => Commands.setArchived(rt, id, true, archiveOptions),
      unarchive: (id, archiveOptions) => Commands.setArchived(rt, id, false, archiveOptions),
      remove: (id, removeOptions) => Threads.remove(rt, id, removeOptions),
    },
    steers: {
      read: (id) => store.steers.get(id),
      list: (filter) => store.steers.list(filter),
    },
    requests: {
      list: (filter = {}) => store.requests.list({ ...filter, status: "open" }),
      answer: (request, answer, answerOptions) =>
        Commands.answer(rt, request, answer, answerOptions),
    },
    attachments,
    events: (filter) => Queries.events(rt, filter),
    eventsHead: store.head,
    readEvents: (filter = {}) =>
      store.page({
        ...filter,
        limit: Math.min(Math.max(Queries.countOf(filter.limit ?? 100), 1), 1000),
      }),
    export: (target) => Queries.exportEvents(rt, target),
    workspaces: {
      list: (filter = {}) => store.workspaces.list(filter),
      remove: (id, removeOptions) => Commands.removeWorkspace(rt, id, removeOptions),
      clean: (rules = rt.config.worktrees.cleanup ?? {}) => {
        const problem = Cleanup.problemOf(rules);
        return problem === undefined
          ? Cleanup.clean(rt, rules)
          : Effect.fail(new InvalidOptions({ reason: "bad_limit", name: "idle", problem }));
      },
      diff: (id, diffOptions) => Threads.diffWorkspace(rt, id, diffOptions),
    },
    planUsage: (name) =>
      Effect.andThen(synced, harnesses.use(name)).pipe(
        Effect.flatMap(
          ({ harness }) =>
            harness.planUsage ??
            Harness.noPlanUsage("unsupported", `${harness.label} cannot tell its plan's usage.`),
        ),
        Effect.scoped,
      ),
  });
});

/**
 * The toolkits by name, built-in and the host's (each host one's services built from its layer,
 * in Nest's scope), and every preset's toolkit options checked against them.
 */
const toolkitsOf = (
  given: ReadonlyArray<Toolkit.Handle>,
  presets: ReadonlyMap<string, Presets.Named>,
): Effect.Effect<
  ReadonlyMap<string, Toolkit.Kit<Runtime>>,
  InvalidOptions,
  Scope.Scope | Services
> =>
  Effect.gen(function* () {
    const platform = yield* Effect.context<Services>();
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
      kits.set(toolkit.name, Toolkit.kitOf<Runtime>(toolkit, Context.merge(platform, services)));
    }
    const clash = Toolkit.clashOf([...kits.values()]);
    if (clash !== undefined) {
      return yield* new InvalidOptions({ reason: "bad_toolkit", problem: clash });
    }
    for (const preset of presets.values()) {
      const problem = Presets.toolkitsProblem(kits, presets, preset);
      if (problem !== undefined) {
        return yield* new InvalidOptions({ reason: "bad_toolkit", preset: preset.name, problem });
      }
    }
    return kits;
  });

/** What keeps a Nest's store: an adapter, or an Effect program's own layer of the store. */
const isAdapter = (storage: NonNullable<Options["storage"]>): storage is Storage.StorageAdapter =>
  !Layer.isLayer(storage);

/** Where attachments are kept, of what a Nest or its storage says: in memory, where neither does. */
const attachmentsOf = (
  given: Options["attachments"] | "memory",
  inRoot: (directory: string) => string,
): Attachments.Attachments =>
  given === undefined || given === "memory"
    ? Attachments.memory()
    : typeof given === "string"
      ? Attachments.directory(inRoot(given))
      : "readBase64" in given
        ? given
        : Attachments.over(given);

const badObservability = (problem: string) =>
  new InvalidOptions({ reason: "bad_observability", problem });
/**
 * Opens where a Nest's telemetry goes. A store is given the exporter's tracer as the one of its
 * host, and tells it of every span: both have them by the same ids.
 */
const telemetryOf = Effect.fnUntraced(function* ({
  captureContent,
  observability,
  storage,
}: Options) {
  const made: { [K in Observability.Kind]?: Observability.Backend } = {};
  for (const one of Observability.listOf(observability)) {
    const found = Observability.backendOf(one);
    if (found === undefined) {
      return yield* badObservability(
        "make it with observability() of nest/observability, otlp() of nest/otlp or opentelemetry() of nest/opentelemetry.",
      );
    }
    if (made[found.kind] !== undefined) {
      return yield* badObservability(`it takes one ${found.kind}, and has two.`);
    }
    made[found.kind] = found.backend;
  }
  const adapter = storage !== undefined && isAdapter(storage) ? storage : undefined;
  const host: Observability.Host = {
    directory: adapter?.directory,
    ephemeral: adapter === undefined || adapter.ephemeral === true,
    captureContent: captureContent ?? "none",
  };
  const openOne = (backend: Observability.Backend) =>
    backend(host).pipe(
      Effect.mapError((error) => badObservability(`it could not be opened: ${withCauses(error)}`)),
    );
  const exporter = made.exporter === undefined ? undefined : yield* openOne(made.exporter);
  const store = made.store === undefined ? undefined : yield* openOne(made.store);
  const kept = store?.kept;
  return {
    kept,
    local: Layer.mergeAll(
      store?.local ?? Layer.empty,
      kept === undefined ? Layer.empty : Layer.succeed(Observability.Telemetry, kept),
      exporter?.active === undefined
        ? Layer.empty
        : Layer.succeed(Observability.Active, exporter.active),
    ).pipe(Layer.provideMerge(exporter?.local ?? Layer.empty)),
  };
});

/**
 * Nest on the values it is given: its presets, jobs, providers, model and storage. It needs the
 * platform's services and an HTTP client, which `NodeServices` and `FetchHttpClient` give.
 */
export const layer = (
  options: Options = {},
): Layer.Layer<Nest, InvalidOptions | WorkerUnavailable | Store.StoreError, Services> =>
  Layer.unwrap(
    Effect.gen(function* () {
      // One that is misspelt, or gone, would leave its default on: every built-in provider, say.
      const unknown = Object.entries(options).find(
        ([name, value]) => value !== undefined && !Object.hasOwn(OPTIONS, name),
      );
      if (unknown !== undefined) {
        return yield* new InvalidOptions({
          reason: "unknown_option",
          name: unknown[0],
          problem: Object.keys(OPTIONS).join(", "),
        });
      }
      const path = yield* Path.Path;
      const root = path.resolve(options.cwd ?? ".");
      const presets = yield* Presets.check(
        [...(options.presets ?? []), ...(options.jobs ?? [])],
        root,
      );
      const definitions = yield* Harnesses.check(options.providers);
      const storage = options.storage ?? memory();
      const notStorage = isAdapter(storage) ? Storage.problemOf(storage) : undefined;
      if (notStorage !== undefined) {
        return yield* new InvalidOptions({ reason: "not_a_storage", problem: notStorage });
      }
      if (options.project !== undefined && !PROJECT.test(options.project)) {
        return yield* new InvalidOptions({ reason: "bad_project", name: options.project });
      }
      for (const name of ["maxConcurrentRuns", "maxLiveSessions"] as const) {
        const limit = options[name];
        if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
          return yield* new InvalidOptions({ reason: "bad_limit", name });
        }
      }
      const groups = options.concurrency ?? {};
      const notCount = Object.entries(groups).find(
        ([group, most]) => group.trim() === "" || !(Number.isInteger(most) && most >= 1),
      );
      if (notCount !== undefined) {
        return yield* new InvalidOptions({
          reason: "bad_limit",
          name: `concurrency "${notCount[0]}"`,
          problem: "is a group's name, and a whole number, 1 or more.",
        });
      }
      const ungrouped = [...presets.values()].find(
        ({ concurrency }) => concurrency !== undefined && !Object.hasOwn(groups, concurrency),
      );
      if (ungrouped !== undefined) {
        return yield* new InvalidOptions({
          reason: "bad_limit",
          name: `Preset ${ungrouped.name}'s concurrency "${ungrouped.concurrency}"`,
          problem: "is no group of Nest's concurrency.",
        });
      }
      const lease = options.lease === undefined ? DEFAULT_LEASE : options.lease;
      if (!(millis(lease) > 0 && Number.isFinite(millis(lease)))) {
        return yield* new InvalidOptions({
          reason: "bad_limit",
          name: "lease",
          problem: "is a length of time, more than 0 and not without end.",
        });
      }
      if (options.cooldownMillis !== undefined && !(options.cooldownMillis >= 0)) {
        return yield* new InvalidOptions({
          reason: "bad_limit",
          name: "cooldownMillis",
          problem: "is a number of milliseconds, 0 or more.",
        });
      }
      const rules = Cleanup.problemOf(options.worktrees?.cleanup ?? {});
      if (rules !== undefined) {
        return yield* new InvalidOptions({
          reason: "bad_limit",
          name: "worktrees.cleanup.idle",
          problem: rules,
        });
      }
      const servers = Presets.mcpServersProblem(options.mcpServers ?? []);
      if (servers !== undefined) {
        return yield* new InvalidOptions({ reason: "bad_mcp_servers", problem: servers });
      }
      const adapter = isAdapter(storage) ? storage : undefined;
      const attachments = attachmentsOf(options.attachments ?? adapter?.attachments, (dir) =>
        path.resolve(root, dir),
      );
      const backend = isAdapter(storage) ? Store.layer(storage) : storage;
      const telemetry = yield* telemetryOf({ ...options, storage });
      const toolkits = yield* toolkitsOf(
        [
          ...(options.toolkits ?? []),
          ...(telemetry.kept === undefined ? [] : [telemetry.kept.toolkit]),
        ],
        presets,
      );
      const made = Layer.effect(
        Nest,
        make(
          options,
          root,
          presets,
          definitions,
          toolkits,
          attachments,
          telemetry.kept?.ownedPaths,
        ),
      ).pipe(
        Layer.provide([ToolHost.layer, Failover.layer(options.cooldownMillis)]),
        Layer.provide(backend),
      );
      // What is done with the Nest is told with what it does itself: the host's own spans too.
      return made.pipe(Layer.provideMerge(telemetry.local));
    }),
  );
