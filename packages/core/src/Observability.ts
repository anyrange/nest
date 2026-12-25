// The telemetry a Nest keeps of itself and of what sends it some: a value given to Nest as
// `observability`, as a store is given as `storage`. The core has this contract and no more: what
// keeps it is `nest/observability`, which nothing here loads.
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

/** What Nest has of its telemetry once it is open. */
export interface Opened {
  /** Has the spans, logs and metrics made with it in context kept. */
  readonly local: Layer.Layer<never>;
  /** `/otlp/v1/*`, which others send theirs to. */
  readonly ingestRoutes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** `/telemetry/*`, which it is read by. */
  readonly routes: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** What an agent reads it with. */
  readonly toolkit: Toolkit.Handle;
  /** The files it is in, as absolute paths. */
  readonly ownedPaths: ReadonlyArray<string>;
}

/** The Nest it is opened for. */
export interface Host {
  /** Where its store's file is; none for one in memory. */
  readonly directory: string | undefined;
  /** What of a conversation it keeps, for what others send as well. */
  readonly captureContent: Tracing.CaptureContent;
}

export type Backend = (host: Host) => Effect.Effect<Opened, Error, Scope.Scope>;

const backends = new WeakMap<object, Backend>();

export const make = (backend: Backend): Observability => {
  const observability: Observability = { [TypeId]: TypeId };
  backends.set(observability, backend);
  return observability;
};

/** What opens a value `make` gave; `undefined` for any other. */
export const backendOf = (observability: Observability): Backend | undefined =>
  backends.get(observability);

/** The telemetry of the Nest in context, for the routes: none where it keeps none. */
export class Telemetry extends Context.Service<Telemetry, Opened>()("nest/Observability") {}
