// What Nest counts, for a dashboard or an alert: OpenTelemetry's metrics for `gen_ai`, and Nest's
// own beside them. They are Effect's `Metric`s, which cost next to nothing where nobody reads them;
// a host exports them with Effect's `OtlpMetrics` or `PrometheusMetrics`, or keeps them in Nest
// (`nest/observability`). A `Recorder` in context is told of each too: a meter of the host's own.
//
// An attribute here is one of few: a provider, a model, a tool, a preset. Never a run, a thread or
// what an error said, each of which would be a series of its own.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import type * as Store from "./Store.ts";
import { Recorder } from "./Observability.ts";
import type { Instrument } from "./Observability.ts";
import * as UsageReport from "./UsageReport.ts";

type Labels = Readonly<Record<string, string>>;

/** OpenTelemetry's bounds, in seconds, and on from them: an agent's turn may take an hour. */
const SECONDS = [
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92, 163.84,
  327.68, 655.36, 1310.72, 3600, 14_400,
];
const TOKENS = [
  1, 4, 16, 64, 256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304, 16_777_216,
  67_108_864,
];

/** One of Effect's metrics, and what another is told of it by. */
interface Measure {
  readonly metric: Metric.Metric<number, unknown>;
  readonly instrument: Instrument;
}

const measure = (instrument: Instrument): Measure => {
  const { name, kind, description, unit, boundaries = [] } = instrument;
  // Effect's exporters have a unit's name where OpenTelemetry has its sign.
  const options = { description, attributes: { unit: unit === "s" ? "seconds" : unit } };
  return {
    instrument,
    metric:
      kind === "histogram"
        ? Metric.histogram(name, { ...options, boundaries })
        : kind === "gauge"
          ? Metric.gauge(name, options)
          : Metric.counter(name, { ...options, incremental: true }),
  };
};

/** How long a turn (`chat`) and a tool's call (`execute_tool`) took. */
const operations = measure({
  name: "gen_ai.client.operation.duration",
  kind: "histogram",
  unit: "s",
  description: "How long a turn of a model, or a call of a tool, took",
  boundaries: SECONDS,
});
/** By `gen_ai.token.type`: `input` and `output`, which hold the cached and the reasoning ones. */
const tokens = measure({
  name: "gen_ai.client.token.usage",
  kind: "histogram",
  unit: "{token}",
  description: "Tokens a turn used",
  boundaries: TOKENS,
});
const costs = measure({
  name: "nest.cost",
  kind: "counter",
  unit: "{USD}",
  description: "What turns cost, in US dollars, where the harness says",
});
const runs = measure({
  name: "nest.runs",
  kind: "counter",
  unit: "{run}",
  description: "Runs that ended, by how",
});
const runDuration = measure({
  name: "nest.run.duration",
  kind: "histogram",
  unit: "s",
  description: "How long a run took from its start to its end, with all it waited",
  boundaries: SECONDS,
});
const queueDuration = measure({
  name: "nest.run.queue.duration",
  kind: "histogram",
  unit: "s",
  description: "How long a run waited to be started",
  boundaries: SECONDS,
});
const running = measure({
  name: "nest.runs.running",
  kind: "gauge",
  unit: "{run}",
  description: "Runs this process works on now",
});
const requestDuration = measure({
  name: "nest.request.duration",
  kind: "histogram",
  unit: "s",
  description: "How long an approval or a question waited for its answer",
  boundaries: SECONDS,
});
const failovers = measure({
  name: "nest.failovers",
  kind: "counter",
  unit: "{attempt}",
  description: "Models that failed in a way another is tried after, or that were passed over",
});

const addUnsafe = (
  { metric, instrument }: Measure,
  labels: Labels,
  value: number,
  context: Context.Context<never>,
): void => {
  Metric.withAttributes(metric, labels).updateUnsafe(value, context);
  Context.get(context, Recorder)?.(instrument, value, labels);
};

const add = (measured: Measure, labels: Labels, value: number): Effect.Effect<void> =>
  Effect.contextWith((context: Context.Context<never>) =>
    Effect.sync(() => {
      addUnsafe(measured, labels, value, context);
    }),
  );

const modelLabels = (model: Models.ModelRef | Models.ModelSelection): Labels => ({
  "gen_ai.provider.name": model.provider,
  "gen_ai.request.model": model.model ?? Models.DEFAULT,
});

/** What an error is, where it has a name; never what it says. */
const typeOf = (error: unknown): string =>
  Predicate.hasProperty(error, "kind") && typeof error.kind === "string"
    ? error.kind
    : Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
      ? error._tag
      : "error";

const errorLabels = (exit: Exit.Exit<unknown, unknown>): Labels =>
  Exit.isSuccess(exit)
    ? {}
    : {
        "error.type": Exit.hasInterrupts(exit)
          ? "interrupted"
          : typeOf(Option.getOrUndefined(Exit.findErrorOption(exit))),
      };

/** Seconds from one time of the clock to another. */
const secondsOf = (nanos: bigint): number => Math.max(0, Number(nanos)) / 1e9;
const secondsBetween = (from: string, to: number): number =>
  Math.max(0, to - Date.parse(from)) / 1000;

/** Runs an effect, and records how long it took by what it came to. */
const timed =
  <B>(measured: Measure, labels: (exit: Exit.Exit<B, unknown>) => Labels) =>
  <A extends B, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Clock.currentTimeNanos, (from) =>
      Effect.onExit(effect, (exit) =>
        Effect.flatMap(Clock.currentTimeNanos, (to) =>
          add(measured, labels(exit), secondsOf(to - from)),
        ),
      ),
    );

export interface TurnMeter {
  readonly observe: (event: Harness.SessionEvent) => void;
  /** The turn itself, whose time and usage are counted as it ends, however it does. */
  readonly around: <A, E, R>(turned: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * Counts a turn of `model`: its time, its tokens and cost, and the calls of the harness's own
 * tools. `isOurs` is of Nest's tools, which are counted where Nest answers them.
 */
export const turnMeter = (
  model: Models.ModelRef,
  isOurs: (call: { readonly title: string; readonly tool?: string | undefined }) => boolean,
): Effect.Effect<TurnMeter> =>
  Effect.gen(function* () {
    const context = yield* Effect.context();
    const clock = yield* Clock.Clock;
    const labels = { "gen_ai.operation.name": "chat", ...modelLabels(model) };
    const open = new Map<string, { readonly name: string; readonly at: bigint }>();
    let usage: Partial<typeof Harness.Usage.Type> = {};
    const used = Effect.suspend(() => {
      const { outputTokens: output, cost } = usage;
      const ofType = (type: string, count: number | undefined) =>
        count === undefined
          ? Effect.void
          : add(tokens, { ...labels, "gen_ai.token.type": type }, count);
      return Effect.all(
        [
          ofType("input", UsageReport.allInputOf(usage)),
          ofType("output", output),
          cost?.currency === "USD" ? add(costs, modelLabels(model), cost.amount) : Effect.void,
        ],
        { discard: true },
      );
    });
    return {
      observe: (event) => {
        if (event.type === "usage") {
          // A turn's later usage replaces what it had.
          usage = { ...usage, ...event };
        } else if (event.type === "tool.started" && !isOurs(event)) {
          const name = event.tool ?? event.kind;
          open.set(event.item, { name, at: clock.currentTimeNanosUnsafe() });
        } else if (event.type === "tool.completed") {
          const call = open.get(event.item);
          if (call !== undefined) {
            open.delete(event.item);
            const took = secondsOf(clock.currentTimeNanosUnsafe() - call.at);
            addUnsafe(operations, toolLabels(call.name, event.status === "failed"), took, context);
          }
        }
      },
      around: (turned) =>
        Effect.ensuring(
          timed(operations, (exit) => ({ ...labels, ...errorLabels(exit) }))(turned),
          used,
        ),
    };
  });

const toolLabels = (tool: string, failed: boolean): Labels => ({
  "gen_ai.operation.name": "execute_tool",
  "gen_ai.tool.name": tool,
  ...(failed ? { "error.type": "tool_error" } : {}),
});

/** Counts a call of one of Nest's own tools. */
export const tool =
  (name: string) =>
  <E, R>(answer: Effect.Effect<Harness.Outcome, E, R>): Effect.Effect<Harness.Outcome, E, R> =>
    timed<Harness.Outcome>(operations, (exit) =>
      toolLabels(name, Exit.isFailure(exit) || exit.value.isError),
    )(answer);

const runLabels = (run: Store.Run): Labels => ({
  "nest.project": run.project,
  ...(run.preset === undefined ? {} : { "nest.preset": run.preset }),
  ...(run.job === undefined ? {} : { "nest.job": run.job }),
});

/** A run a worker took, for the first time where it had not begun. */
export const runStarted = (run: Store.Run): Effect.Effect<void> =>
  run.startedAt === undefined
    ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
        add(queueDuration, runLabels(run), secondsBetween(run.createdAt, now)),
      )
    : Effect.void;

/** A run that ended, as the store has it. */
export const runEnded = (run: Store.Run): Effect.Effect<void> => {
  const labels = { ...runLabels(run), "nest.run.state": run.state };
  const from = run.startedAt ?? run.createdAt;
  return Effect.andThen(
    add(
      runs,
      { ...labels, ...(run.state === "failed" ? { "error.type": typeOf(run.error) } : {}) },
      1,
    ),
    add(runDuration, labels, secondsBetween(from, Date.parse(run.endedAt ?? run.updatedAt))),
  );
};

/** How many runs this process works on. */
export const runsRunning = (count: number): Effect.Effect<void> => add(running, {}, count);

/** Times an approval, or a question, that holds a turn up. */
export const request = (kind: string) =>
  timed(requestDuration, () => ({ "nest.request.kind": kind }));

/** The same of one that was waited for with no process held: `since` is when it was asked. */
export const requestSince = (kind: string, since: number): Effect.Effect<void> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    add(requestDuration, { "nest.request.kind": kind }, Math.max(0, now - since) / 1000),
  );

/** A model that was not the one to answer: `kind` is why, as `Models.Attempt` has it. */
export const failover = (attempt: Models.Attempt): Effect.Effect<void> =>
  add(failovers, { ...modelLabels(attempt.model), "nest.failover.reason": attempt.kind }, 1);
