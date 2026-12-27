// `nest/observability`: OpenTelemetry kept by Nest itself, with nothing else to run. Given to a
// Nest, it keeps the traces, logs and metrics of its runs and of the host around it, takes in what
// other programs send by OTLP, puts errors together as issues, and answers for all of it over HTTP
// and to agents (the toolkit `observability`).
//
// ```ts
// import { createNest, sqlite } from "nest";
// import { observability } from "nest/observability";
//
// const nest = createNest({ storage: sqlite("nest.db"), observability: observability() });
// ```
//
// Nothing of it loads in a Nest without it. What reads it from elsewhere, and in a browser, is
// `nest/observability/remote`.
import { join, resolve } from "node:path";

import * as Effect from "effect/Effect";

import { make } from "@nest/core/Observability";
import type { Observability } from "@nest/core/Observability";
import { open } from "@nest/observability";
import type { Options } from "@nest/observability";

export type { Observability } from "@nest/core/Observability";
export type { Record as TelemetryRecord } from "@nest/observability/Ingest";

export type ObservabilityOptions = Options;

/** The names of the options, for one that is misspelt to be refused. */
const OPTIONS = {
  file: true,
  retentionDays: true,
  service: true,
  sample: true,
  drop: true,
  scrub: true,
  maxQueue: true,
} satisfies Record<keyof ObservabilityOptions, true>;

/** The files SQLite keeps beside a database. */
const BESIDE = ["", "-wal", "-shm"];

/** Telemetry for `createNest({ observability })`, or `Nest.layer`'s. */
export const observability = (options: ObservabilityOptions = {}): Observability => {
  const unknown = Object.keys(options).find((name) => !Object.hasOwn(OPTIONS, name));
  if (unknown !== undefined) {
    throw new TypeError(
      `observability() has no option ${unknown}: it takes ${Object.keys(OPTIONS).join(", ")}.`,
    );
  }
  return make("store", ({ captureContent, directory, ephemeral }) => {
    const given =
      options.file ?? (directory === undefined ? undefined : join(directory, "telemetry.db"));
    if (given === undefined && !ephemeral) {
      return Effect.fail(
        new Error(
          'this Nest\'s storage has no directory to keep telemetry in: say where, as in observability({ file: "telemetry.db" }).',
        ),
      );
    }
    const file = given === undefined ? undefined : resolve(given);
    return Effect.map(open({ ...options, file, captureContent }), ({ local, ...kept }) => ({
      local,
      kept: {
        ...kept,
        ownedPaths: file === undefined ? [] : BESIDE.map((suffix) => `${file}${suffix}`),
      },
    }));
  });
};
