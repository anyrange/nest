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
import * as Page from "./Page.ts";
import * as Memory from "./storage/memory.ts";
import * as Sqlite from "./storage/sqlite.ts";
import { TelemetryError } from "./TelemetryStore.ts";
import type { TelemetryStore } from "./TelemetryStore.ts";
import * as Tools from "./Toolkit.ts";

export * as Ingest from "./Ingest.ts";
export * as Schemas from "./Schemas.ts";
export * as TelemetryStore from "./TelemetryStore.ts";

export interface Options {
  /** The SQLite file it is kept in. Default: where Nest's own store is, or in memory with it. */
  readonly file?: string;
  /** How many days it is kept. Default: 14. */
  readonly retentionDays?: number;
  /** What this process goes by in it, as OpenTelemetry's `service.name`. Default: `nest`. */
  readonly service?: string;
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
  /** `/console/*`: the page that reads it, which needs no guard. */
  readonly page: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** The read-only toolkit `observability`. */
  readonly toolkit: Toolkit.Toolkit;
  /** Writes all that waits. */
  readonly flush: Effect.Effect<void>;
}

const RETENTION_DAYS = 14;
const MAX_QUEUE = 20_000;
/** How often what is too old is deleted. */
const PRUNED = Duration.minutes(10);
/** The most of each signal kept in memory, whatever its age. */
const IN_MEMORY = 100_000;

export interface OpenOptions extends Omit<Options, "file"> {
  /** None for one in memory. */
  readonly file?: string | undefined;
  /**
   * What was said to models and by them, and to tools: `none` (the default) keeps none of it,
   * whoever sent it. Credentials are taken out of what is kept, whichever this is.
   */
  readonly captureContent?: Ingest.CaptureContent;
}

/** What is wrong with the options, if something is. */
const problemOf = ({ retentionDays, sample, maxQueue }: OpenOptions): string | undefined =>
  retentionDays !== undefined && !(retentionDays > 0 && Number.isFinite(retentionDays))
    ? `retentionDays must be more than 0, not ${retentionDays}.`
    : sample !== undefined && !(sample >= 0 && sample <= 1)
      ? `sample must be from 0 to 1, not ${sample}.`
      : maxQueue !== undefined && !(Number.isInteger(maxQueue) && maxQueue > 0)
        ? `maxQueue must be a whole number over 0, not ${maxQueue}.`
        : undefined;

/** Opens the store and starts what writes to it and prunes it, until the scope closes. */
export const open: (options: OpenOptions) => Effect.Effect<Opened, TelemetryError, Scope.Scope> =
  Effect.fnUntraced(function* (options) {
    const { file } = options;
    const problem = problemOf(options);
    if (problem !== undefined) {
      return yield* new TelemetryError({ operation: "open", reason: "invalid", detail: problem });
    }
    const retentionDays = options.retentionDays ?? RETENTION_DAYS;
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
        before: now - BigInt(Math.round(retentionDays * 86_400_000)) * 1_000_000n,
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

    const http: Http.Options = { store, ingest, retentionDays };
    return {
      store,
      local: LocalSink.layer(ingest, options.service ?? "nest"),
      ingestRoutes: Http.ingestRoutes(http),
      routes: Http.routes(http),
      page: Page.routes,
      toolkit: Tools.make(store, ingest),
      flush: ingest.flush,
    };
  });
