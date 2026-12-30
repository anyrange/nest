// What Nest's modules share once it has started: its configuration, its presets and providers, the
// store, the bus of live events, and what the worker of this process does for the rest
// (stopping a run it runs, closing a thread's session). A record, not a service: the
// modules take it as an argument.
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as PubSub from "effect/PubSub";
import type * as HttpClient from "effect/http/HttpClient";

import type * as Presets from "./Presets.ts";
import type * as Attachments from "./Attachments.ts";
import type * as Catalog from "./Catalog.ts";
import type { CompactError } from "./Errors.ts";
import type * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import type * as Limits from "./Limits.ts";
import type * as Machines from "./Machines.ts";
import type * as Models from "./Models.ts";
import type * as Providers from "./Providers.ts";
import type * as Store from "./Store.ts";
import type * as Timeline from "./Timeline.ts";
import type * as Toolkit from "./Toolkit.ts";
import type * as Tracing from "./Tracing.ts";
import type * as Cleanup from "./Cleanup.ts";
import type * as Workspace from "./Workspace.ts";

/** The services Nest runs harnesses and tools with. */
export type Services = Harness.Services | HttpClient.HttpClient;

export interface Config {
  /** Nest's own directory: the `current` workspace, and where relative paths are from. */
  readonly root: string;
  /** The project a dispatch is in when it names none. */
  readonly project: string;
  /** Who this Nest acts as, where a call names no one. */
  readonly actor: Events.Actor;
  readonly model: Models.Choice | undefined;
  readonly turnTimeoutMillis: number;
  /** How long a turn may go without a harness event; 0 never. */
  readonly idleTimeoutMillis: number;
  /** How long a harness may take to open a session; 0 as long as it takes. */
  readonly openTimeoutMillis: number;
  /**
   * The files and directories Nest keeps its own state in (the store's database and its journal,
   * the attachments' directory), absolute: a checkpoint never holds them, so a rollback never
   * writes over them.
   */
  readonly ownedPaths: ReadonlyArray<string>;
  readonly maxPauseMillis: number;
  /** How long the worker's lease, and each of its runs', lasts unless renewed. */
  readonly leaseMillis: number;
  /** The most runs the worker works at once; `Infinity` for no limit. */
  readonly maxConcurrentRuns: number;
  /** The most runs of each group the worker works at once, by the group's name. */
  readonly concurrency: ReadonlyMap<string, number>;
  /** How long a session no run uses stays open; 0 until something else closes it. */
  readonly sessionIdleMillis: number;
  /** The most sessions open at once, as far as idle ones can be closed; `Infinity` for any. */
  readonly maxLiveSessions: number;
  /** What every run's session is given, beneath its preset's and its dispatch's. */
  readonly session: Presets.SessionDefaults;
  /** The options every worktree has, and which are cleaned. */
  readonly worktrees: Cleanup.Options;
  /** Whether spans hold what was said. */
  readonly captureContent: Tracing.CaptureContent;
}

/** A cancel: who, why, and the run that replaced it for a supersede. */
export interface Cancel {
  readonly by: Events.Actor | undefined;
  readonly reason: string | undefined;
  readonly supersededBy: string | undefined;
}

/** An interrupt of a run's turn: who, and why. */
export interface Interrupt {
  readonly by: Events.Actor | undefined;
  readonly reason: string | undefined;
}

/** A wait `delegate` armed on a turn, for the turn's end. */
export type ArmedWait = Omit<typeof Events.WaitArmed.Type, "type">;

/** What the worker of this process does for the rest of it; nothing in a client. */
export interface Local {
  /** This process's name as a lease owner: what its writes for a run are fenced on. */
  readonly owner: string;
  /** Has the worker look at the store again now: a schedule was made or changed here. */
  readonly wake: () => void;
  /**
   * Stops a run this process runs, settling it cancelled; false when it runs none such, or had
   * just paused it or left it waiting, which is then still to be cancelled in the store.
   */
  readonly stop: (run: string, cancel: Cancel) => Effect.Effect<boolean>;
  /**
   * Ends the turn in progress of a run this process runs, where it is: the run then ends with
   * what it has. False when it has no such turn. The turn records the request
   * (`run.interrupt_requested`) first, unless it is `recorded` already (asked through the outbox).
   */
  readonly interrupt: (
    run: string,
    interrupt: Interrupt,
    recorded?: boolean,
  ) => Effect.Effect<boolean>;
  /**
   * Copies the session of the thread `from` on its harness, as it is now, for the thread `to`:
   * the copy's model and id, and the id of the session it is `of`. `undefined` when the thread
   * has none open between turns, or its harness cannot.
   */
  readonly forkSession: (
    from: string,
    to: string,
  ) => Effect.Effect<
    { readonly model: Models.ModelSelection; readonly id: string; readonly of: string } | undefined
  >;
  /**
   * Compacts the context of a thread's session between its turns, opening it again when it was
   * closed. Nothing comes of it for a thread with no session to go on in. `request` is the one of
   * another process it answers: the worker then writes its event, fenced on its lease; without
   * one, `compaction.completed` is written here.
   */
  readonly compact: (
    thread: string,
    instructions: string | undefined,
    request?: string,
  ) => Effect.Effect<Harness.CompactionResult, CompactError>;
  /** Closes the sessions of threads, before their workspace goes. */
  readonly closeThreads: (threads: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Closes the idle sessions on harnesses since replaced or removed, which then stop. */
  readonly closeRetired: Effect.Effect<void>;
  /** Whether this process is the worker now. */
  readonly isWorker: () => boolean;
  /**
   * Arms a wait on a run's turn in progress, in this process: `false` when it runs no such turn.
   * One armed in the turn already waits for these runs too.
   * At the turn's end the run waits for the wait's runs, or goes on at once when they have ended.
   */
  readonly armWait: (
    run: string,
    turn: number,
    wait: ArmedWait,
  ) => Effect.Effect<boolean, Store.StoreError>;
}

export interface Runtime {
  readonly config: Config;
  /**
   * The presets and jobs, by name. A preset with a name that a dispatch in this process gives by its
   * value is one from then on.
   */
  readonly presets: Map<string, Presets.Named>;
  /** The harnesses, by name, each built on first use; they may change while Nest runs. */
  readonly harnesses: Harnesses.Harnesses;
  /** The harnesses as people set them up, which the store keeps. */
  readonly providers: Providers.Service;
  /** What the harnesses are and run: asked when something needs it, and kept a while. */
  readonly catalog: Catalog.Catalog["Service"];
  /** How much of their plans is used: asked when something needs it, and kept a minute. */
  readonly limits: Limits.Service;
  /**
   * The code dispatches in this process gave their runs, by run: it lives here, and only a run this
   * process works has it.
   */
  readonly inline: Map<string, Presets.Inline>;
  /** That of the last runs that ended, for what goes on from them: a child's end, a question. */
  readonly kept: Map<string, Presets.Inline>;
  /** The toolkits, built-in and the host's, by name. */
  readonly toolkits: ReadonlyMap<string, Toolkit.Kit<Runtime>>;
  /** The other machines this Nest reaches. */
  readonly machines: Machines.Service;
  readonly store: Store.Store["Service"];
  /** What messages carry, by id. */
  readonly attachments: Attachments.Attachments;
  /** The live events of this process's runs: deltas the store does not keep. */
  readonly live: PubSub.PubSub<Events.Live>;
  /**
   * The live events of each run this process works whose item the store has not yet completed
   * (a message, reasoning, a tool call's output) and its turn's usage so far, by run: what a
   * timeline read meanwhile folds in (`Queries.timeline`). A run's go when its turn ends.
   */
  readonly unfinished: Map<string, Array<Events.Live>>;
  /**
   * Ended runs as timelines had them, by run, the ones read longest ago first: what a timeline
   * takes instead of reading and folding their events again. `key` is what else they depend on.
   */
  readonly folded: Map<string, { readonly key: string; readonly fold: Timeline.FoldedRun }>;
  readonly worktrees: Workspace.Worktrees;
  readonly local: Local;
  readonly services: Context.Context<Services>;
}
