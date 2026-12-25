// The one way in, for what comes over HTTP and what this process tells of itself: a bounded queue,
// and one fiber that takes from it in batches, scrubs, drops and samples, gives each record its
// columns and its fingerprint, writes the batch in one transaction, and tells who follows.
//
// A request that does not fit is refused whole, and its sender tries again. This process's own
// spans and logs never wait and are never refused: the oldest give way, and are counted. Each has a
// queue of its own, so that neither takes the other's place.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { withCauses } from "@nest/core/errorText";

import * as Fingerprint from "./Fingerprint.ts";
import { columnsOf, ERROR } from "./Records.ts";
import type { Entry, TelemetryRecord } from "./Records.ts";
import type { Attributes } from "./Schemas.ts";
import type { Scrubber } from "./Scrub.ts";
import type { TelemetryError, TelemetryStore, Written } from "./TelemetryStore.ts";

export type { TelemetryRecord as Record } from "./Records.ts";

/** What of a conversation with a model is kept: the core's `captureContent`. */
export type CaptureContent = "none" | "redacted" | "full";

export interface Options {
  readonly store: TelemetryStore["Service"];
  readonly scrubber: Scrubber;
  /** `none` leaves out what was said to a model and by it, whoever sent it. */
  readonly captureContent: CaptureContent;
  /** The share of traces kept, from 0 to 1. */
  readonly sample: number;
  readonly drop?: ((record: TelemetryRecord) => boolean) | undefined;
  /** The most records that wait, of each queue. */
  readonly maxQueue: number;
}

export interface Ingest {
  /** Takes all of them, or none where they do not fit. */
  readonly offer: (records: ReadonlyArray<TelemetryRecord>) => boolean;
  /** Takes one of this process's own. It is made as it is written, off the caller's path. */
  readonly tell: (make: () => TelemetryRecord | undefined) => void;
  /** Writes all that waits now. */
  readonly flush: Effect.Effect<void>;
  /** What is written from now on, as it is. A reader that is slow misses the oldest. */
  readonly live: Stream.Stream<Written>;
  readonly queued: () => number;
  readonly dropped: () => number;
  readonly maxQueue: number;
}

const BATCH = 512;
const PAUSE = Duration.millis(200);
/** How long closing waits to write the last of it. */
const LAST = Duration.seconds(10);
const FOLLOWED = 4096;
const RETRY = Duration.millis(500);

/** What was said to a model and by it, by the names OpenTelemetry and the AI SDK have for it. */
const CONTENT = new Set([
  "ai.prompt",
  "ai.prompt.messages",
  "ai.response.object",
  "ai.response.reasoning",
  "ai.response.text",
  "ai.response.toolCalls",
  "ai.toolCall.args",
  "ai.toolCall.result",
  "ai.value",
  "ai.values",
  "gen_ai.completion",
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.prompt",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
]);

const withoutContent = (attributes: Attributes): Attributes =>
  Object.keys(attributes).some((key) => CONTENT.has(key))
    ? Object.fromEntries(Object.entries(attributes).filter(([key]) => !CONTENT.has(key)))
    : attributes;

/** OpenTelemetry's events of a message, or of a whole call, whose body is what was said. */
const SAID = /^gen_ai\.(?:.+\.message|choice|client\.inference\.operation\.details)$/;

const contentless = (record: TelemetryRecord): TelemetryRecord => {
  const attributes = withoutContent(record.attributes);
  if (record.signal === "log") {
    const event = attributes["event.name"];
    return {
      ...record,
      attributes,
      body: typeof event === "string" && SAID.test(event) ? event : record.body,
    };
  }
  return record.signal === "span"
    ? {
        ...record,
        attributes,
        events: record.events.map((event) => ({
          ...event,
          attributes: withoutContent(event.attributes),
        })),
      }
    : { ...record, attributes };
};

/**
 * Whether a trace is of the share that is kept: by the end of its id, as OpenTelemetry's own
 * sampler, so that each of its spans is told the same wherever it is asked.
 */
const isSampled = (traceId: string, share: number): boolean =>
  share >= 1 || (share > 0 && Number.parseInt(traceId.slice(-14, -1), 16) >= (1 - share) * 2 ** 52);

const hasError = (record: TelemetryRecord): boolean =>
  record.signal === "span"
    ? record.status === "error"
    : record.signal === "log" && record.severity >= ERROR;

const traceOf = (record: TelemetryRecord): string | undefined =>
  record.signal === "metric" ? undefined : record.traceId;

/**
 * A request a server took, by its method and its route, as OpenTelemetry names it: some name it by
 * the method alone, as the route is not known when it begins.
 */
const named = (record: TelemetryRecord): TelemetryRecord => {
  if (record.signal !== "span" || record.kind !== "server" || !/^[A-Z]+$/.test(record.name)) {
    return record;
  }
  const route = record.attributes["http.route"];
  return typeof route === "string" && route !== ""
    ? { ...record, name: `${record.name} ${route}` }
    : record;
};

const entryOf = (given: TelemetryRecord): Entry => {
  const record = named(given);
  const columns = columnsOf(record.attributes, record.resource);
  switch (record.signal) {
    case "span": {
      const error = Fingerprint.ofSpan(record, columns.service);
      return { record, columns, ...(error === undefined ? {} : { error }) };
    }
    case "log": {
      const error = Fingerprint.ofLog(record, columns.service);
      return { record, columns, ...(error === undefined ? {} : { error }) };
    }
    case "metric": {
      return { record, columns };
    }
  }
};

export const make: (options: Options) => Effect.Effect<Ingest, never, Scope.Scope> =
  Effect.fnUntraced(function* (options: Options) {
    const { store, scrubber, sample, maxQueue } = options;
    const followers = yield* PubSub.sliding<Written>(FOLLOWED);
    const waiting = yield* Latch.make(false);
    const full = yield* Latch.make(false);
    const writing = yield* Semaphore.make(1);

    let sent: Array<TelemetryRecord> = [];
    let told: Array<() => TelemetryRecord | undefined> = [];
    /** How many at the head of `told` gave way: the array is cut now and then, not at each. */
    let given = 0;
    /** What was taken and is not written yet: it stays here if the writing is cut short. */
    let pending: ReadonlyArray<Entry> = [];
    let dropped = 0;
    let dropFails = false;

    const queued = () => pending.length + sent.length + told.length - given;

    const wake = () => {
      waiting.openUnsafe();
      if (queued() >= BATCH) {
        full.openUnsafe();
      }
    };

    /** The next records to write, those sent first. */
    const take = (): ReadonlyArray<TelemetryRecord> => {
      const from = sent.slice(0, BATCH);
      sent = sent.slice(from.length);
      const makes = told.slice(given, given + BATCH - from.length);
      told = told.slice(given + makes.length);
      given = 0;
      const own = makes.flatMap((make) => {
        try {
          return make() ?? [];
        } catch {
          // A span whose attribute throws as it is read is no reason to lose the others.
          dropped += 1;
          return [];
        }
      });
      return [...from, ...own];
    };

    const isDropped = (record: TelemetryRecord): boolean => {
      if (options.drop === undefined) {
        return false;
      }
      try {
        return options.drop(record);
      } catch {
        dropFails = true;
        return false;
      }
    };

    const prepare = (records: ReadonlyArray<TelemetryRecord>): ReadonlyArray<Entry> => {
      const failedTraces = new Set(
        sample >= 1 ? [] : records.flatMap((each) => (hasError(each) ? (traceOf(each) ?? []) : [])),
      );
      return records.flatMap((record) => {
        const traceId = traceOf(record);
        if (traceId !== undefined && !isSampled(traceId, sample) && !failedTraces.has(traceId)) {
          return [];
        }
        const clean = scrubber.record(
          options.captureContent === "none" ? contentless(record) : record,
        );
        return isDropped(clean) ? [] : [entryOf(clean)];
      });
    };

    /** Why the last of a batch that could not be written was not. */
    let lost: { readonly count: number; readonly error: TelemetryError } | undefined;

    /** Writes a batch, waiting for as long as another process holds the lock. */
    const write = (batch: ReadonlyArray<Entry>): Effect.Effect<ReadonlyArray<Written>> =>
      store.insert(batch).pipe(
        Effect.catch((error) => {
          if (error.reason === "busy") {
            return Effect.flatMap(Effect.sleep(RETRY), () => write(batch));
          }
          if (batch.length > 1) {
            // One of them may be to blame: each by itself, so that it alone is lost.
            return Effect.map(
              Effect.forEach(batch, (entry) => write([entry])),
              (each) => each.flat(),
            );
          }
          dropped += 1;
          lost = { count: (lost?.count ?? 0) + 1, error };
          return Effect.succeed([]);
        }),
      );

    const writeNext = Effect.gen(function* () {
      if (pending.length === 0) {
        pending = prepare(take());
      }
      if (dropFails) {
        dropFails = false;
        yield* Effect.logWarning("Nest: observability's `drop` threw: its record was kept.");
      }
      if (pending.length > 0) {
        const written = yield* Effect.map(write(pending), (each) => {
          pending = [];
          return each;
        });
        yield* PubSub.publishAll(followers, written);
      }
      // Once for a batch: a full disk would say it for every record.
      if (lost !== undefined) {
        const { count, error } = lost;
        lost = undefined;
        yield* Effect.logWarning(
          `Nest: ${count} telemetry records were not written: ${withCauses(error)}`,
        );
      }
    });

    /** Until nothing waits, of what there was when it began and what came since. */
    const flush = writing
      .withPermits(1)(
        Effect.whileLoop({
          while: () => queued() > 0,
          body: () => Effect.andThen(writeNext, Effect.yieldNow),
          step: () => {},
        }),
      )
      .pipe(Effect.withTracerEnabled(false));

    const loop = Effect.gen(function* () {
      yield* waiting.await;
      // A little more may come: a batch costs about what one record does.
      yield* Effect.raceFirst(full.await, Effect.sleep(PAUSE));
      yield* waiting.close;
      yield* full.close;
      yield* flush;
    });

    yield* Effect.addFinalizer(() =>
      flush.pipe(
        Effect.timeoutOrElse({
          duration: LAST,
          orElse: () =>
            Effect.logWarning(`Nest: ${queued()} telemetry records were not written in time.`),
        }),
      ),
    );
    yield* Effect.forkScoped(Effect.withTracerEnabled(Effect.forever(loop), false));

    return {
      maxQueue,
      offer: (records) => {
        if (sent.length + records.length > maxQueue) {
          return false;
        }
        sent = [...sent, ...records];
        wake();
        return true;
      },
      tell: (make) => {
        told.push(make);
        if (told.length - given > maxQueue) {
          given += 1;
          dropped += 1;
          if (given >= maxQueue) {
            told = told.slice(given);
            given = 0;
          }
        }
        wake();
      },
      flush,
      live: Stream.fromPubSub(followers),
      queued,
      dropped: () => dropped,
    };
  });

/** Now, in nanoseconds since the epoch. */
export const now: Effect.Effect<bigint> = Clock.currentTimeNanos;
