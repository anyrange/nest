// What Nest counts, for a dashboard or an alert: OpenTelemetry's metrics for `gen_ai`, and Nest's
// own beside them. They are Effect's `Metric`s, which cost next to nothing where nobody reads them;
// a host exports them with Effect's `OtlpMetrics` or `PrometheusMetrics`, or keeps them in Nest
// (`nest/observability`).
//
// An attribute here is one of few: a provider, a model, a tool, a preset. Never a run, a thread or
// what an error said, each of which would be a series of its own.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type * as Harness from "./Harness.ts";
import * as Models from "./Models.ts";
import type * as Store from "./Store.ts";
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

/** How long a turn (`chat`) and a tool's call (`execute_tool`) took. */
const operations = Metric.histogram("gen_ai.client.operation.duration", {
  description: "How long a turn of a model, or a call of a tool, took",
  attributes: { unit: "seconds" },
  boundaries: SECONDS,
});
/** By `gen_ai.token.type`: `input` and `output`, which hold the cached and the reasoning ones. */
const tokens = Metric.histogram("gen_ai.client.token.usage", {
  description: "Tokens a turn used",
  attributes: { unit: "{token}" },
  boundaries: TOKENS,
});
const costs = Metric.counter("nest.cost", {
  description: "What turns cost, in US dollars, where the harness says",
  attributes: { unit: "{USD}" },
  incremental: true,
});
const runs = Metric.counter("nest.runs", {
  description: "Runs that ended, by how",
  attributes: { unit: "{run}" },
  incremental: true,
});
const runDuration = Metric.histogram("nest.run.duration", {
  description: "How long a run took from its start to its end, with all it waited",
  attributes: { unit: "seconds" },
  boundaries: SECONDS,
});
const queueDuration = Metric.histogram("nest.run.queue.duration", {
  description: "How long a run waited to be started",
  attributes: { unit: "seconds" },
  boundaries: SECONDS,
});
const running = Metric.gauge("nest.runs.running", {
  description: "Runs this process works on now",
  attributes: { unit: "{run}" },
});
const requestDuration = Metric.histogram("nest.request.duration", {
  description: "How long an approval or a question waited for its answer",
  attributes: { unit: "seconds" },
  boundaries: SECONDS,
});
const failovers = Metric.counter("nest.failovers", {
  description: "Models that failed in a way another is tried after, or that were passed over",
  attributes: { unit: "{attempt}" },
  incremental: true,
});

const add = <I, S>(metric: Metric.Metric<I, S>, labels: Labels, value: I): Effect.Effect<void> =>
  Metric.update(Metric.withAttributes(metric, labels), value);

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
  <B>(metric: Metric.Metric<number, unknown>, labels: (exit: Exit.Exit<B, unknown>) => Labels) =>
  <A extends B, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Clock.currentTimeNanos, (from) =>
      Effect.onExit(effect, (exit) =>
        Effect.flatMap(Clock.currentTimeNanos, (to) =>
          add(metric, labels(exit), secondsOf(to - from)),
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
            Metric.withAttributes(
              operations,
              toolLabels(call.name, event.status === "failed"),
            ).updateUnsafe(took, context);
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
export const runsRunning = (count: number): Effect.Effect<void> => Metric.update(running, count);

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
