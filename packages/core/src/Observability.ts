// Where a Nest's telemetry goes: a value given to Nest as `observability`, as a store is given as
// `storage`. A `store` keeps it, of the Nest and of what sends it some, to be read there; an
// `exporter` tells another of it. The core has this contract and no more: they are
// `nest/observability`, and `nest/otlp` and `nest/opentelemetry`, which nothing here loads.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Tracer from "effect/Tracer";
import type * as HttpRouter from "effect/http/HttpRouter";

import type * as Toolkit from "./Toolkit.ts";
import type * as Tracing from "./Tracing.ts";

const TypeId = "~nest/Observability";

export interface Observability {
  readonly [TypeId]: typeof TypeId;
}

/** What a store of telemetry is read and written by, beside the Nest it is of. */
export interface Kept {
  /** `/otlp/v1/*`, which others send theirs to. */
  readonly ingestRoutes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** `/telemetry/*`, which it is read by. */
  readonly routes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** What an agent reads it with. */
  readonly toolkit: Toolkit.Handle;
  /** The files it is in, as absolute paths. */
  readonly ownedPaths: ReadonlyArray<string>;
}

/** What Nest has of its telemetry once it is open. */
export interface Opened {
  /** Takes the spans, logs and metrics made with it in context. */
  readonly local: Layer.Layer<never>;
  /** For a store. */
  readonly kept?: Kept;
  /** The span the host is in as it calls Nest, where it is one Nest's own tracer has not made. */
  readonly active?: () => Tracer.AnySpan | undefined;
}

/** Something Nest counts, by OpenTelemetry's names for it. */
export interface Instrument {
  readonly name: string;
  readonly kind: "counter" | "gauge" | "histogram";
  readonly unit: string;
  readonly description: string;
  /** Of a histogram. */
  readonly boundaries?: ReadonlyArray<number>;
}

/** What is told of each value Nest counts, beside Effect's own metrics: nothing, unless given. */
export const Recorder = Context.Reference<
  | ((instrument: Instrument, value: number, attributes: Readonly<Record<string, string>>) => void)
  | undefined
>("nest/Observability/Recorder", { defaultValue: () => undefined });

/** `Opened.active` of the Nest in context. */
export const Active = Context.Reference<() => Tracer.AnySpan | undefined>(
  "nest/Observability/Active",
  { defaultValue: () => () => undefined },
);

export type Kind = "store" | "exporter";

/** The Nest it is opened for. */
export interface Host {
  /** Where its store lets what is beside it be kept; none where it has no place for that. */
  readonly directory: string | undefined;
  /** Whether the Nest's store goes with the process. */
  readonly ephemeral: boolean;
  /** What of a conversation it keeps, for what others send as well. */
  readonly captureContent: Tracing.CaptureContent;
}

export type Backend = (host: Host) => Effect.Effect<Opened, Error, Scope.Scope>;

/**
 * Where a value holds what opens it: a key of the whole process, as one may hold two copies of this
 * package (a bundler's layers, another package's own), and the one may be given the other's values.
 * The number goes up when `Made` changes.
 */
const MadeId: unique symbol = Symbol.for("nest/Observability/v1");

interface Made {
  readonly kind: Kind;
  readonly backend: Backend;
}

interface Holder extends Observability {
  readonly [MadeId]: Made;
}

export const make = (kind: Kind, backend: Backend): Observability => {
  const observability: Holder = { [TypeId]: TypeId, [MadeId]: { kind, backend } };
  return observability;
};

const isHolder = (value: Observability): value is Holder => MadeId in value;

/** What a value `make` gave is, and what opens it; `undefined` for any other. */
export const backendOf = (observability: Observability): Made | undefined =>
  isHolder(observability) ? observability[MadeId] : undefined;

/** One value, a list of them, or none, as a list. */
export const listOf = (
  given: Observability | ReadonlyArray<Observability> | undefined,
): ReadonlyArray<Observability> => (given === undefined ? [] : TypeId in given ? [given] : given);

/** The telemetry of the Nest in context, for the routes: none where it keeps none. */
export class Telemetry extends Context.Service<Telemetry, Kept>()("nest/Observability") {}
