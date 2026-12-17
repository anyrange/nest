// What Nest's modules share once it has started: its configuration, its agents and harnesses, the
// store, the bus of live events, and what the worker of this process does for the rest
// (stopping a run it runs, closing a thread's session). A record, not a service: the
// modules take it as an argument.
import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as PubSub from "effect/PubSub";
import type * as HttpClient from "effect/http/HttpClient";

import type * as Agents from "./Agents.ts";
import type * as Catalog from "./Catalog.ts";
import type * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import type * as Harnesses from "./Harnesses.ts";
import type * as Models from "./Models.ts";
import type * as Store from "./Store.ts";
import type * as Tool from "./Tool.ts";
import type * as Toolkit from "./Toolkit.ts";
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
  readonly models: ReadonlyArray<Models.Entry> | undefined;
  readonly turnTimeoutMillis: number;
  /** How long a turn may go without a harness event; 0 never. */
  readonly idleTimeoutMillis: number;
  readonly maxPauseMillis: number;
  /** How long the worker's lease, and each of its runs', lasts unless renewed. */
  readonly leaseMillis: number;
  /** The most runs the worker works at once; `Infinity` for no limit. */
  readonly maxConcurrentRuns: number;
}

/** A cancel: who, why, and the run that replaced it for a supersede. */
export interface Cancel {
  readonly by: Events.Actor | undefined;
  readonly reason: string | undefined;
  readonly supersededBy: string | undefined;
}

/** A wait `wait_children` armed on a turn, for the turn's end. */
export type ArmedWait = Omit<typeof Events.WaitArmed.Type, "type">;

/** What the worker of this process does for the rest of it; nothing in a client. */
export interface Local {
  /** This process's name as a lease owner: what its writes for a run are fenced on. */
  readonly owner: string;
  /** Has the worker look at the store again now: a schedule was made or changed here. */
  readonly wake: () => void;
  /** Stops a run this process runs, settling it cancelled; false when it runs none such. */
  readonly stop: (run: string, cancel: Cancel) => Effect.Effect<boolean>;
  /** Closes the sessions of threads, before their workspace goes. */
  readonly closeThreads: (threads: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Closes the idle sessions on harnesses since replaced or removed, which then stop. */
  readonly closeRetired: Effect.Effect<void>;
  /** Whether this process is the worker now. */
  readonly isWorker: () => boolean;
  /**
   * Arms a wait on a run's turn in progress, in this process: `false` when it runs no such turn.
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
  readonly agents: ReadonlyMap<string, Agents.Named>;
  /** The harnesses, by name, each built on first use; they may change while Nest runs. */
  readonly harnesses: Harnesses.Harnesses;
  /** What the harnesses are and run: asked when something needs it, and kept a while. */
  readonly catalog: Catalog.Catalog["Service"];
  /**
   * Tools dispatches in this process gave their runs, by run: they live here, and only a run
   * this process works has them.
   */
  readonly dispatchTools: Map<string, ReadonlyArray<Tool.Tool>>;
  /** The toolkits, built-in and the host's, by name. */
  readonly toolkits: ReadonlyMap<string, Toolkit.Kit<Runtime>>;
  readonly store: Store.Store["Service"];
  /** The live events of this process's runs: deltas the store does not keep. */
  readonly live: PubSub.PubSub<Events.Live>;
  readonly worktrees: Workspace.Worktrees;
  readonly local: Local;
  readonly services: Context.Context<Services>;
}
