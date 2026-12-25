// Telemetry in memory, gone when Nest closes: the SQLite store on a database with no file, so that
// both answer alike.
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import { TelemetryStore } from "../TelemetryStore.ts";
import type { TelemetryError } from "../TelemetryStore.ts";
import * as Sqlite from "./sqlite.ts";

export const open: Effect.Effect<TelemetryStore["Service"], TelemetryError, Scope.Scope> =
  Sqlite.open({ filename: ":memory:" });

export const layer: Layer.Layer<TelemetryStore, TelemetryError> = Layer.effect(
  TelemetryStore,
  open,
);
