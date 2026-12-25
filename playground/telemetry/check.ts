// Asks the stack for what the scenarios should have left in it, and says what is missing: that the
// traces are whole, the metrics have their names, and every panel of the dashboard has an answer.
//
//   node main.ts --for 40 && node check.ts
import { readFile } from "node:fs/promises";

import { z } from "zod";

const TEMPO = "http://127.0.0.1:3200";
const PROMETHEUS = "http://127.0.0.1:9090";
const LOKI = "http://127.0.0.1:3100";
const GRAFANA = "http://127.0.0.1:3001";

const ask = async <A>(url: string, init?: RequestInit): Promise<A> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`${response.status} from ${url}: ${(await response.text()).slice(0, 300)}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as each server's API says; a check that reads it wrong fails
  return (await response.json()) as A;
};

let failed = 0;
const check = async (what: string, ask_: () => Promise<string>) => {
  try {
    console.log(`ok    ${what}: ${await ask_()}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
function expect(holds: boolean, otherwise: string): asserts holds {
  if (!holds) {
    throw new Error(otherwise);
  }
}

// --- Tempo ---------------------------------------------------------------------------------------

interface Found {
  readonly traces?: ReadonlyArray<{ readonly traceID: string }>;
}
interface Attribute {
  readonly key: string;
  readonly value: { readonly stringValue?: string };
}
interface Trace {
  readonly trace: {
    readonly resourceSpans: ReadonlyArray<{
      readonly resource: { readonly attributes: ReadonlyArray<Attribute> };
      readonly scopeSpans: ReadonlyArray<{
        readonly spans: ReadonlyArray<{
          readonly name: string;
          readonly spanId: string;
          readonly parentSpanId?: string;
          readonly attributes?: ReadonlyArray<Attribute>;
        }>;
      }>;
    }>;
  };
}

const search = async (query: string) => {
  const since = Math.floor(Date.now() / 1000) - 3600;
  const url = `${TEMPO}/api/search?${new URLSearchParams({ q: query, limit: "20", start: String(since), end: String(since + 3660) }).toString()}`;
  return (await ask<Found>(url)).traces ?? [];
};

const valueOf = (attributes: ReadonlyArray<Attribute> | undefined, key: string) =>
  attributes?.find((each) => each.key === key)?.value.stringValue;

/** The spans of a trace, each with the service it is of. */
const spansOf = async (id: string) => {
  const { trace } = await ask<Trace>(`${TEMPO}/api/v2/traces/${id}`);
  return trace.resourceSpans.flatMap(({ resource, scopeSpans }) =>
    scopeSpans.flatMap(({ spans }) =>
      spans.map((span) => ({ ...span, service: valueOf(resource.attributes, "service.name") })),
    ),
  );
};

await check("a delegation is one whole trace over two providers", async () => {
  const [found] = await search(
    '{ name = "nest.delegate" } && { name = "nest.wait" } && { name = "nest.run" && span.nest.preset = "lead" }',
  );
  expect(found !== undefined, "no such trace");
  const spans = await spansOf(found.traceID);
  const ids = new Set(spans.map(({ spanId }) => spanId));
  const roots = spans.filter(({ parentSpanId }) => !ids.has(parentSpanId ?? ""));
  expect(roots.length === 1, `${roots.length} at the top: ${roots.map(({ name }) => name).join()}`);
  const providers = new Set(
    spans.flatMap(({ attributes }) => valueOf(attributes, "gen_ai.provider.name") ?? []),
  );
  expect(providers.size === 2, `providers: ${[...providers].join()}`);
  return `${spans.length} spans, ${[...providers].join(" and ")}`;
});

for (const [what, query] of [
  [
    "a failover",
    '{ name = "nest.attempt" && status = error } && { name = "nest.attempt" && status != error }',
  ],
  [
    "a run that failed",
    '{ name = "nest.run" && span.nest.run.state = "failed" && status = error }',
  ],
  ["a cancelled run", '{ name = "nest.run" && span.nest.run.state = "cancelled" }'],
  ["a tool that failed", '{ name = "execute_tool search_docs" && status = error }'],
  ["an approval", '{ name = "nest.request.wait" && duration > 200ms }'],
  ["a job's step", '{ name = "nest.job.step" }'],
  [
    "the shop's request, with the run it caused",
    '{ resource.service.name = "shop" } >> { resource.service.name = "nest" && span.gen_ai.operation.name = "chat" }',
  ],
] as const) {
  await check(what, async () => {
    const found = await search(query);
    expect(found.length > 0, `nothing for ${query}`);
    return `${found.length} traces`;
  });
}

// --- Prometheus ----------------------------------------------------------------------------------

interface Vector {
  readonly data: {
    readonly result: ReadonlyArray<{
      readonly metric: Readonly<Record<string, string>>;
      readonly value: readonly [number, string];
    }>;
  };
}
const prometheus = async (query: string) =>
  (await ask<Vector>(`${PROMETHEUS}/api/v1/query?${new URLSearchParams({ query }).toString()}`))
    .data.result;

for (const [metric, labels] of [
  ["nest_runs_total", ["nest_project", "nest_run_state"]],
  ["nest_cost_total", ["gen_ai_provider_name", "gen_ai_request_model"]],
  ["nest_failovers_total", ["nest_failover_reason"]],
  ["nest_runs_running", []],
  ["nest_run_duration_seconds_count", ["nest_run_state"]],
  ["nest_run_queue_duration_seconds_count", ["nest_project"]],
  ["nest_request_duration_seconds_count", ["nest_request_kind"]],
  ["gen_ai_client_operation_duration_seconds_count", ["gen_ai_operation_name"]],
  ["gen_ai_client_token_usage_sum", ["gen_ai_token_type"]],
  ["traces_service_graph_request_total", ["client", "server"]],
] as const) {
  await check(metric, async () => {
    const series = await prometheus(metric);
    expect(series.length > 0, "no series");
    const lacks = labels.filter((label) => series.every(({ metric: of }) => !(label in of)));
    expect(lacks.length === 0, `without ${lacks.join()}: ${JSON.stringify(series[0]?.metric)}`);
    return `${series.length} series`;
  });
}

// --- Loki ----------------------------------------------------------------------------------------

await check("logs that name their trace", async () => {
  const query = '{service_name="shop"} | trace_id != ""';
  const { data } = await ask<{ readonly data: { readonly result: ReadonlyArray<unknown> } }>(
    `${LOKI}/loki/api/v1/query_range?${new URLSearchParams({ query, since: "1h" }).toString()}`,
  );
  expect(data.result.length > 0, "none");
  return `${data.result.length} streams`;
});

// --- Grafana -------------------------------------------------------------------------------------

for (const uid of ["prometheus", "tempo", "loki"]) {
  await check(`Grafana reaches ${uid}`, async () => {
    const { status } = await ask<{ readonly status: string }>(
      `${GRAFANA}/api/datasources/uid/${uid}/health`,
    );
    expect(status === "OK", status);
    return status;
  });
}

const dashboard = z
  .object({
    panels: z.array(
      z.object({
        title: z.string(),
        targets: z.array(z.looseObject({ expr: z.string().optional() })),
      }),
    ),
  })
  .parse(
    JSON.parse(await readFile(new URL("grafana/dashboards/nest.json", import.meta.url), "utf8")),
  );
await check("Grafana has the dashboard", async () => {
  const { dashboard: has } = await ask<{ readonly dashboard: { readonly title: string } }>(
    `${GRAFANA}/api/dashboards/uid/nest`,
  );
  return has.title;
});

for (const { title, targets } of dashboard.panels) {
  await check(`panel "${title}"`, async () => {
    const queries = targets.map((target) => ({
      ...target,
      ...(target.expr === undefined ? {} : { expr: target.expr.replaceAll("$project", ".*") }),
      intervalMs: 15_000,
      maxDataPoints: 200,
    }));
    const { results } = await ask<{
      readonly results: Readonly<
        Record<
          string,
          {
            readonly error?: string;
            readonly frames?: ReadonlyArray<{
              readonly data: { readonly values: ReadonlyArray<ReadonlyArray<unknown>> };
            }>;
          }
        >
      >;
    }>(`${GRAFANA}/api/ds/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queries, from: "now-15m", to: "now" }),
    });
    const counts = Object.entries(results).map(([ref, { error, frames }]) => {
      expect(error === undefined, `${ref}: ${error}`);
      const rows = (frames ?? []).filter(({ data }) =>
        (data.values.at(-1) ?? []).some((value) => value !== null),
      );
      expect(rows.length > 0, `${ref} has no data`);
      return rows.length;
    });
    return `${counts.join(" + ")} series`;
  });
}

console.log(failed === 0 ? "\nAll is there." : `\n${failed} missing.`);
process.exitCode = failed === 0 ? 0 : 1;
