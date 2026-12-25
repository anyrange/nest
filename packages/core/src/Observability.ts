// Where a Nest's telemetry goes: a value given to Nest as `observability`, as a store is given as
// `storage`. A `store` keeps it, of the Nest and of what sends it some, to be read there; an
// `exporter` sends it on. The core has this contract and no more: they are `nest/observability` and
// `nest/otlp`, which nothing here loads.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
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
  /** `/console/*`, the page a person reads it on. It is told nothing: it asks `/telemetry`. */
  readonly page: Layer.Layer<never, never, HttpRouter.HttpRouter>;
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
}

export type Kind = "store" | "exporter";

/** The Nest it is opened for. */
export interface Host {
  /** Where its store's file is; none for one in memory. */
  readonly directory: string | undefined;
  /** What of a conversation it keeps, for what others send as well. */
  readonly captureContent: Tracing.CaptureContent;
}

export type Backend = (host: Host) => Effect.Effect<Opened, Error, Scope.Scope>;

interface Made {
  readonly kind: Kind;
  readonly backend: Backend;
}

const backends = new WeakMap<object, Made>();

export const make = (kind: Kind, backend: Backend): Observability => {
  const observability: Observability = { [TypeId]: TypeId };
  backends.set(observability, { kind, backend });
  return observability;
};

/** What a value `make` gave is, and what opens it; `undefined` for any other. */
export const backendOf = (observability: Observability): Made | undefined =>
  backends.get(observability);

/** One value, a list of them, or none, as a list. */
export const listOf = (
  given: Observability | ReadonlyArray<Observability> | undefined,
): ReadonlyArray<Observability> => (given === undefined ? [] : TypeId in given ? [given] : given);

/** The telemetry of the Nest in context, for the routes: none where it keeps none. */
export class Telemetry extends Context.Service<Telemetry, Kept>()("nest/Observability") {}
