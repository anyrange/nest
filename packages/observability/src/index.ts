// `@nest/observability`: OpenTelemetry's traces, logs and metrics, taken in, kept and answered by
// Nest itself. `open` gives the pieces a Nest is wired with: what this process tells of itself, the
// routes others send to and those a console asks, and the toolkit agents read it with.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import type * as HttpRouter from "effect/http/HttpRouter";

import { withCauses } from "@nest/core/errorText";
import type * as Toolkit from "@nest/core/Toolkit";

import * as Http from "./Http.ts";
import * as Ingest from "./Ingest.ts";
import * as LocalSink from "./LocalSink.ts";
import * as Scrub from "./Scrub.ts";
import * as Memory from "./storage/memory.ts";
import * as Sqlite from "./storage/sqlite.ts";
import type { TelemetryError, TelemetryStore } from "./TelemetryStore.ts";
import * as Tools from "./Toolkit.ts";

export * as Ingest from "./Ingest.ts";
export * as Schemas from "./Schemas.ts";
export * as TelemetryStore from "./TelemetryStore.ts";

export interface Options {
  /** The SQLite file it is kept in. Default: where Nest's own store is, or in memory with it. */
  readonly file?: string;
  /** How long it is kept. Default: 14 days. */
  readonly retention?: Duration.Input;
  /**
   * What was said to models and by them, and to tools: `none` (the default) leaves out the
   * attributes OpenTelemetry and the AI SDK have for it, whoever sent them. Credentials are taken
   * out of what is kept, whichever this is.
   */
  readonly captureContent?: Ingest.CaptureContent;
  /** The share of traces kept, 0 to 1. One with an error is kept where it comes with it. */
  readonly sample?: number;
  /** Leaves a record out: `true` for one not to keep. It is asked once credentials are out. */
  readonly drop?: (record: Ingest.Record) => boolean;
  /** Patterns of more that must not be kept, such as an email's. */
  readonly scrub?: ReadonlyArray<RegExp>;
  /** The most records that wait to be written. Default: 20,000. */
  readonly maxQueue?: number;
}

export interface Opened {
  readonly store: TelemetryStore["Service"];
  /**
   * This process's own spans, logs and metrics, into the store: a tracer, a logger beside those
   * there are, and a reader of Effect's metrics. Its own work is not traced.
   */
  readonly local: Layer.Layer<never>;
  /** `POST /otlp/v1/{traces,logs,metrics}`, unguarded. */
  readonly ingestRoutes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** `/telemetry/*`, unguarded. */
  readonly routes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** The read-only toolkit `observability`. */
  readonly toolkit: Toolkit.Toolkit;
  /** Writes all that waits. */
  readonly flush: Effect.Effect<void>;
}

const RETENTION = Duration.days(14);
const MAX_QUEUE = 20_000;
/** How often what is too old is deleted. */
const PRUNED = Duration.minutes(10);
/** The most of each signal kept in memory, whatever its age. */
const IN_MEMORY = 100_000;

/** Opens the store and starts what writes to it and prunes it, until the scope closes. */
export const open: (
  options: Options & { readonly file?: string | undefined; readonly service?: string },
) => Effect.Effect<Opened, TelemetryError, Scope.Scope> = Effect.fnUntraced(function* (options) {
  const { file } = options;
  const retention = Duration.fromInputUnsafe(options.retention ?? RETENTION);
  const store = yield* file === undefined ? Memory.open : Sqlite.open({ filename: file });
  const ingest = yield* Ingest.make({
    store,
    scrubber: Scrub.make(options.scrub),
    captureContent: options.captureContent ?? "none",
    sample: options.sample ?? 1,
    drop: options.drop,
    maxQueue: options.maxQueue ?? MAX_QUEUE,
  });

  const prune = Effect.gen(function* () {
    const now = yield* Ingest.now;
    yield* store.prune({
      before: now - BigInt(Math.round(Duration.toMillis(retention))) * 1_000_000n,
      keep: file === undefined ? IN_MEMORY : undefined,
    });
  }).pipe(
    // It is tried again at the next.
    Effect.catch((error) =>
      Effect.logWarning(`Nest: old telemetry was not deleted: ${withCauses(error)}`),
    ),
    Effect.withTracerEnabled(false),
  );
  yield* Effect.forkScoped(Effect.repeat(prune, Schedule.spaced(PRUNED)));

  const http: Http.Options = { store, ingest, retentionDays: Duration.toDays(retention) };
  return {
    store,
    local: LocalSink.layer(ingest, options.service ?? "nest"),
    ingestRoutes: Http.ingestRoutes(http),
    routes: Http.routes(http),
    toolkit: Tools.make(store, ingest),
    flush: ingest.flush,
  };
});
