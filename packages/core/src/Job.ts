// A job is an agent whose work is the host's own code instead of a model's: dispatched, scheduled,
// cancelled and read as any agent is, with a run and a thread of its own. Its code is written in
// steps, each with a name. What a step came to is kept with the run, so a job whose process stopped
// is started again from its top and given what its finished steps came to, instead of doing them
// again; and one that waits, for an agent it started, a person's answer or a time, is let go of
// until then. `Jobs.ts` runs them.
import * as Predicate from "effect/Predicate";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Agent from "./Agent.ts";
import type { DispatchOptions } from "./Commands.ts";
import type { JobError } from "./Errors.ts";
import type * as Events from "./Events.ts";
import type * as Harness from "./Harness.ts";
import type { Services } from "./Runtime.ts";
import type * as Schemas from "./Schemas.ts";

export { JobError } from "./Errors.ts";
export type { Services } from "./Runtime.ts";

/** What a step's work is given. */
export interface StepContext {
  /** Which time the step is begun, from 1: a later one follows a process that stopped in it. */
  readonly attempt: number;
  /** Says how far it is, in its own words, to who watches the run now. It is not kept. */
  readonly progress: (message: string) => Effect.Effect<void>;
}

export interface StepOptions {
  /**
   * What happens to a step whose process stopped in the middle of it: `resume` (the default) does
   * it again, `report` fails it with a `JobError` (`interrupted`), for work that must not be done
   * twice, such as publishing. The job may catch it, and ask a person.
   */
  readonly onInterrupted?: Agent.OnInterrupted;
  /**
   * How often it is begun at most, its process stopping in the middle of it each time, before it
   * fails: a step that takes its process down with it is not done for ever. Default 5.
   */
  readonly attempts?: number;
}

/** What a job starts an agent with: a dispatch's options, but for those that are the job's. */
export type AgentOptions<D = unknown, E = unknown> = Omit<
  DispatchOptions<D, E>,
  "actor" | "budget" | "idempotency" | "idempotencyKey" | "supersede" | "tools"
>;

/** What an agent a job started came to. */
export interface AgentResult<A = unknown> {
  /** The typed result, or the final message for an agent without one. */
  readonly output: A;
  readonly text: string;
  readonly run: string;
  /** Its thread: given as `thread`, a later `job.agent` goes on in it. */
  readonly thread: string;
  /** For one in a worktree: the worktree's id, its commits, and what it left uncommitted. */
  readonly worktree?: Events.WorktreeReport | undefined;
}

/** What a job asks a person: one request, with its questions answered together. */
export interface Ask {
  readonly title?: string;
  /** Each with an `id` of its own, by which its answer is given. */
  readonly questions: ReadonlyArray<Harness.QuestionItem>;
  /** How long to wait for an answer. Default: as long as it takes. */
  readonly timeout?: Duration.Input;
}

/** What came of a job's question. */
export type Answer =
  | {
      readonly status: "answered";
      /** By each question's `id`: an option's `id` or a text, or a list for `multiSelect`. */
      readonly answers: Harness.QuestionAnswer["answers"];
      /** Who answered. */
      readonly by?: Events.Actor | undefined;
    }
  | {
      /** They would not answer; `answers` has what there was. */
      readonly status: "declined";
      readonly answers: Harness.QuestionAnswer["answers"];
      readonly by?: Events.Actor | undefined;
    }
  /** Nobody answered within `timeout`. */
  | { readonly status: "timed_out" };

/** What `wait` waits for. */
export interface Wait {
  /** The signal's name, as `nest.signal` is given it. */
  readonly signal: string;
  /** How long to wait for it. Default: as long as it takes. */
  readonly timeout?: Duration.Input;
}

/** What came of a wait for a signal. */
export type Received =
  | {
      readonly status: "received";
      readonly payload?: unknown;
      readonly id: string;
      /** When it was sent (ISO). */
      readonly at: string;
    }
  /** None came within `timeout`. */
  | { readonly status: "timed_out" };

/** What a job knows of its run: the same in both shapes. */
export interface JobFacts<D = unknown, E = unknown> {
  /** The job's name. */
  readonly name: string;
  readonly project: string;
  readonly thread: string;
  readonly run: string;
  /** The thread's creation data. */
  readonly data: D;
  /** The run's own data. */
  readonly runData: E;
  /** The dispatch's message. */
  readonly message: string;
  /** Who dispatched it, where the dispatch said. */
  readonly actor: Events.Actor | undefined;
}

/**
 * What a job's code is given. Each step has a name, its own in the job, by which what it came to
 * is found when the code is started again from its top: a step in a loop has its index in it.
 */
export interface JobContext<D = unknown, E = unknown> extends JobFacts<D, E> {
  /**
   * Does something once, and keeps what it gave, which is JSON. Everything with an effect outside
   * the job belongs in one.
   */
  readonly step: <A, X>(
    name: string,
    work: Effect.Effect<A, X, Services> | ((step: StepContext) => Effect.Effect<A, X, Services>),
    options?: StepOptions,
  ) => Effect.Effect<A, JobError>;
  /**
   * Starts an agent, or another job, as a child of this run, and waits for what it comes to. One
   * that does not succeed fails the step.
   */
  readonly agent: {
    <A, D2, I, E2>(
      name: string,
      agent: Agent.Agent<A, D2, I, E2>,
      options: AgentOptions<I, E2>,
    ): Effect.Effect<AgentResult<A>, JobError>;
    (name: string, agent: string, options: AgentOptions): Effect.Effect<AgentResult, JobError>;
  };
  /**
   * Asks a person, and waits for the answer: a request of kind `question`, answered as any is
   * (`nest.requests`). Its payload has the step's name as its `id`.
   */
  readonly ask: (name: string, ask: Ask) => Effect.Effect<Answer, JobError>;
  /** Waits so long from now, or until a time. */
  readonly sleep: (name: string, until: Duration.Input | Date) => Effect.Effect<void, JobError>;
  /**
   * Waits for a signal of the run's project (`nest.signal`): the first of its name sent since the
   * run was dispatched, or since the last one the job took.
   */
  readonly wait: (name: string, wait: Wait) => Effect.Effect<Received, JobError>;
}

/** A job's code: what it gives is the run's result. */
export type Body<D = unknown, E = unknown, A = unknown> = (
  job: JobContext<D, E>,
) => Effect.Effect<A, unknown, Services>;

type DataOf<D> = [D] extends [undefined] ? undefined : Schemas.TypeOf<D>;
type InputOf<D> = [D] extends [undefined] ? undefined : Schemas.InputOf<D>;

export interface Options<D extends Schemas.Any | undefined, E extends Schemas.Any | undefined, A> {
  /** Its name, among the agents': lowercase letters, digits, `-` and `_`. */
  readonly name?: string;
  /** Shown where agents are listed, and to an agent that may start it. */
  readonly description?: string;
  /** The threads' creation data. */
  readonly data?: D;
  /** A run's own data. A dispatch gives it, unless the schema takes nothing for it. */
  readonly runData?: E;
  /**
   * The work. What it gives, which is JSON, is the run's `output`. It is started again from its
   * top after each wait and each stop of the process, so what it does outside a step is done again.
   */
  readonly run: Body<DataOf<D>, DataOf<E>, A>;
}

/** A job's result is whatever JSON its code gave. */
const anyJson: Schemas.Codec = {
  schema: Schema.Unknown,
  jsonSchema: {},
  outputJsonSchema: {},
  decode: (json) => Effect.succeed({ value: json, json }),
  toJson: Effect.succeed,
};

/**
 * Defines a job, which goes with the agents Nest is given:
 *
 * ```ts
 * const produce = Job.make({
 *   name: "produce",
 *   runData: Schema.Struct({ piece: Schema.String }),
 *   run: (job) =>
 *     Effect.gen(function* () {
 *       const script = yield* job.agent("write", writer, { message: job.runData.piece });
 *       const video = yield* job.step("render", render(script.output));
 *       const { status } = yield* job.ask("review", { questions: [approve(video)] });
 *       return { video, status };
 *     }),
 * });
 * ```
 */
export const make = <
  A,
  D extends Schemas.Any | undefined = undefined,
  E extends Schemas.Any | undefined = undefined,
>(
  options: Options<D, E, A>,
): Agent.Agent<A, DataOf<D>, InputOf<D>, InputOf<E>> => {
  const { name, description, data, runData, run } = options;
  const agent = Agent.make<undefined, D, E>({
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(data === undefined ? {} : { data }),
    ...(runData === undefined ? {} : { runData }),
    // No harness runs it. What its own agents may do is theirs, under what the run was given.
    access: "none",
    onInterrupted: "resume",
  });
  return Agent.withJob<Agent.Agent<A, DataOf<D>, InputOf<D>, InputOf<E>>>(agent, run, anyJson);
};

/** Whether an agent is a job. */
export const isJob = (agent: Agent.Any): boolean => Agent.specOf(agent).job !== undefined;

/** What keeps a value from being kept as JSON, and where in it; `undefined` for one that can be. */
export const jsonProblem = (value: unknown, path = "it"): string | undefined => {
  switch (typeof value) {
    case "undefined":
    case "string":
    case "boolean":
      return undefined;
    case "number":
      return Number.isFinite(value) ? undefined : `${path} is ${value}, which JSON has not`;
    case "object":
      break;
    default:
      return `${path} is a ${typeof value}, which JSON has not`;
  }
  if (value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return firstProblem(
      value.map((each, index) =>
        each === undefined
          ? `${path}[${index}] is undefined, which JSON has not in a list`
          : jsonProblem(each, `${path}[${index}]`),
      ),
    );
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    const made = Predicate.hasProperty(value, "constructor") ? value.constructor : undefined;
    return `${path} is a ${typeof made === "function" ? made.name : "class instance"}: give what of it is plain JSON`;
  }
  return firstProblem(
    Object.entries(value).map(([key, each]) => jsonProblem(each, `${path}.${key}`)),
  );
};

const firstProblem = (problems: ReadonlyArray<string | undefined>): string | undefined =>
  problems.find((problem) => problem !== undefined);
