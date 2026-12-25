// `nest/otlp`: a Nest's traces, metrics and logs, sent to an OpenTelemetry collector, or to any
// backend that takes OTLP over HTTP (Grafana, Honeycomb, Datadog, another Nest's `/otlp`).
//
// ```ts
// import { createNest } from "nest";
// import { otlp } from "nest/otlp";
//
// const nest = createNest({ observability: otlp({ url: "http://localhost:4318" }) });
// ```
//
// With nothing said it is as OpenTelemetry's own environment variables have it
// (`OTEL_EXPORTER_OTLP_ENDPOINT` and the rest). A host in Effect that has an exporter of its own
// has no use for it: Nest tells the `Tracer` in context.
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Otlp from "effect/observability/Otlp";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";

import { make } from "@nest/core/Observability";
import type { Observability } from "@nest/core/Observability";

export type { Observability } from "@nest/core/Observability";

/** Each is over the environment variable it names. */
export interface OtlpOptions {
  /**
   * Where the collector is: `/v1/traces`, `/v1/metrics` and `/v1/logs` are beneath it
   * (`OTEL_EXPORTER_OTLP_ENDPOINT`). Default: `http://localhost:4318`.
   */
  readonly url?: string;
  /** Sent with each request, such as what signs it in (`OTEL_EXPORTER_OTLP_HEADERS`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** What this process goes by (`OTEL_SERVICE_NAME`). Default: `nest`. */
  readonly service?: string;
  /** More of what it is, such as `deployment.environment.name` (`OTEL_RESOURCE_ATTRIBUTES`). */
  readonly attributes?: Readonly<Record<string, string>>;
  /** Default: `protobuf` (`OTEL_EXPORTER_OTLP_PROTOCOL`). */
  readonly protocol?: "protobuf" | "json";
}

type Env = Readonly<Record<string, string | undefined>>;

/** The names of the options, for one that is misspelt to be refused. */
const OPTIONS = {
  url: true,
  headers: true,
  service: true,
  attributes: true,
  protocol: true,
} satisfies Record<keyof OtlpOptions, true>;

const SIGNALS = ["TRACES", "METRICS", "LOGS"] as const;
const ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT";
const endpointOf = (signal: (typeof SIGNALS)[number]) => `OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`;

/** Whether the environment says where to send telemetry, and does not say not to. */
export const isConfigured = (env: Env = process.env): boolean =>
  env["OTEL_SDK_DISABLED"]?.toLowerCase() !== "true" &&
  [ENDPOINT, ...SIGNALS.map(endpointOf)].some((name) => (env[name] ?? "") !== "");

/** A record as those variables hold one. */
const listed = (record: Readonly<Record<string, string>>): string =>
  Object.entries(record)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join(",");

/** The environment with the options over it, and OpenTelemetry's defaults beneath. */
const settingsOf = (options: OtlpOptions, env: Env): Record<string, string> => {
  const given: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("OTEL_") && value !== undefined && value.trim() !== "") {
      given[name] = value;
    }
  }
  const { url, headers, service, attributes } = options;
  if (url !== undefined) {
    for (const signal of SIGNALS) {
      delete given[endpointOf(signal)];
    }
    given[ENDPOINT] = url;
  } else if (![ENDPOINT, ...SIGNALS.map(endpointOf)].some((name) => name in given)) {
    given[ENDPOINT] = "http://localhost:4318";
  }
  if (headers !== undefined) {
    for (const signal of SIGNALS) {
      delete given[`OTEL_EXPORTER_OTLP_${signal}_HEADERS`];
    }
    given["OTEL_EXPORTER_OTLP_HEADERS"] = listed(headers);
  }
  const resource = [given["OTEL_RESOURCE_ATTRIBUTES"], listed(attributes ?? {})]
    .filter((each) => each !== undefined && each !== "")
    .join(",");
  if (resource !== "") {
    given["OTEL_RESOURCE_ATTRIBUTES"] = resource;
  }
  if (service !== undefined) {
    given["OTEL_SERVICE_NAME"] = service;
  } else if (!/(?:^|,)\s*service\.name=/.test(resource)) {
    given["OTEL_SERVICE_NAME"] ??= "nest";
  }
  for (const signal of SIGNALS) {
    given[`OTEL_${signal}_EXPORTER`] ??= "otlp";
  }
  return given;
};

/** What is wrong with them, if something is. */
const problemOf = (settings: Readonly<Record<string, string>>, protocol: string) => {
  for (const name of [ENDPOINT, ...SIGNALS.map(endpointOf)]) {
    const url = settings[name];
    if (url !== undefined && !(URL.canParse(url) && /^https?:/.test(url))) {
      return `${name} must be an http or https URL, not ${url}`;
    }
  }
  return protocol === "protobuf" || protocol === "json"
    ? undefined
    : `OTEL_EXPORTER_OTLP_PROTOCOL must be http/protobuf or http/json, not ${protocol}: a collector takes both on port 4318`;
};

/** An exporter for `createNest({ observability })`, or `Nest.layer`'s, beside a store or alone. */
export const otlp = (options: OtlpOptions = {}): Observability => {
  const unknown = Object.keys(options).find((name) => !Object.hasOwn(OPTIONS, name));
  if (unknown !== undefined) {
    throw new TypeError(
      `otlp() has no option ${unknown}: it takes ${Object.keys(OPTIONS).join(", ")}.`,
    );
  }
  return make("exporter", () =>
    Effect.suspend(() => {
      const settings = settingsOf(options, process.env);
      const protocol =
        options.protocol ??
        (settings["OTEL_EXPORTER_OTLP_PROTOCOL"] ?? "protobuf").replace(/^http\//, "");
      const problem = problemOf(settings, protocol);
      if (problem !== undefined) {
        return Effect.fail(new Error(problem));
      }
      return Effect.succeed({
        local: Otlp.layerFromConfig({ loggerMergeWithExisting: true }).pipe(
          Layer.provide([
            protocol === "json" ? OtlpSerialization.layerJson : OtlpSerialization.layerProtobuf,
            FetchHttpClient.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: settings })),
          ]),
        ),
      });
    }),
  );
};
