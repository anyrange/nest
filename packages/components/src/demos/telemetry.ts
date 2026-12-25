// What an agent system reports, made up for the demos: a run that fails over from one model to
// another, waits three hours for an approval and hands a part to a child; a workflow still going;
// a trace of thousands; and the logs, issues and latencies around them.
import type { Facet } from "@/components/nestcn/span-explorer";
import type { Issue } from "@/components/nestcn/issues-list";
import type { Latency } from "@/components/nestcn/latency-heatmap";
import type { OutlierFactor } from "@/components/nestcn/outliers";
import type { ServiceEdge, ServiceNode } from "@/components/nestcn/service-map";
import type { Log, SpanDetail } from "@/lib/telemetry";

const MS = 1_000_000n;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const now = Date.now();
export const nanos = (ms: number): string => String(BigInt(Math.round(ms * 1000)) * 1000n);

/** The same numbers each time, from 0 to 1. */
const numbers = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
};

interface Sketch extends Partial<
  Omit<SpanDetail, "startNs" | "durationNs" | "spanId" | "parentSpanId">
> {
  readonly id: string;
  readonly in?: string;
  readonly name: string;
  /** Seconds from the start of the trace. */
  readonly from: number;
  readonly to?: number;
}

const build = (
  traceId: string,
  start: number,
  sketches: ReadonlyArray<Sketch>,
): ReadonlyArray<SpanDetail> =>
  sketches.map(({ id, in: parent, from, to, ...rest }) => ({
    traceId,
    spanId: `${traceId.slice(0, 8)}${id}`,
    ...(parent === undefined ? {} : { parentSpanId: `${traceId.slice(0, 8)}${parent}` }),
    service: "nest",
    status: "ok",
    startNs: nanos(start + from * 1000),
    ...(to === undefined ? {} : { durationNs: Math.round((to - from) * 1e9) }),
    attributes: {
      "gen_ai.conversation.id": "thr_8Qm2vXk4",
      "nest.project": "storefront",
      "nest.run.id": rest.run ?? "run_01JG4T9R",
      ...(rest.operation === undefined ? {} : { "gen_ai.operation.name": rest.operation }),
      ...(rest.model === undefined ? {} : { "gen_ai.request.model": rest.model }),
      ...(rest.provider === undefined ? {} : { "gen_ai.provider.name": rest.provider }),
      ...(rest.tool === undefined ? {} : { "gen_ai.tool.name": rest.tool }),
      ...rest.attributes,
    },
    resource: {
      "service.name": rest.service ?? "nest",
      "service.version": "0.14.2",
      "host.name": "build-box",
      "process.runtime.name": "nodejs",
    },
    events: [],
    links: [],
    ...Object.fromEntries(
      Object.entries(rest).filter(([key]) => key !== "attributes" && key !== "resource"),
    ),
    name: rest.name,
  }));

const opus = { operation: "chat", provider: "claude", model: "claude-opus-5-5" };
const astra = { operation: "chat", provider: "codex", model: "gpt-6.3-astra" };
const haiku = { operation: "chat", provider: "claude", model: "claude-haiku-5-5" };
const agent = { operation: "invoke_agent" };
const uses = (tool: string) => ({ name: "execute_tool", operation: "execute_tool", tool });
const spends = (inputTokens: number, outputTokens: number, cost: number, cached = 0.8) => ({
  inputTokens,
  outputTokens,
  cachedTokens: Math.round(inputTokens * cached),
  cost,
});

const REFUSED = "429 rate_limit_error: This request would exceed your account's rate limit";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const start = now - 3.6 * HOUR;
/** The approval came after three hours and two minutes. */
const back = 41.9 + 10_920;

export const trace = build(TRACE, start, [
  { id: "req", name: "POST /threads/:id/runs", from: 0, to: 0.042, service: "storefront-api" },
  { id: "sql", in: "req", name: "INSERT runs", from: 0.011, to: 0.0138, service: "postgres" },
  {
    id: "run",
    in: "req",
    name: "nest.run",
    ...agent,
    model: "claude-opus-5-5",
    from: 0.05,
    to: 41.9,
  },
  {
    id: "at1",
    in: "run",
    name: "nest.attempt",
    ...agent,
    model: "claude-opus-5-5",
    from: 0.06,
    to: 9.4,
    status: "error",
    statusMessage: REFUSED,
  },
  { id: "c1", in: "at1", name: "chat", ...opus, from: 0.1, to: 6.2, ...spends(18_240, 412, 0.061) },
  { id: "t1", in: "at1", ...uses("Read"), from: 6.28, to: 6.294 },
  { id: "t2", in: "at1", ...uses("Grep"), from: 6.28, to: 6.41 },
  {
    id: "c2",
    in: "at1",
    name: "chat",
    ...opus,
    from: 6.5,
    to: 9.38,
    status: "error",
    statusMessage: REFUSED,
    attributes: {
      "error.type": "RateLimitError",
      "http.response.status_code": 429,
      "gen_ai.request.max_tokens": 32_000,
      "gen_ai.input.messages": JSON.stringify([
        { role: "user", content: "The coupon is taken off twice when the cart is reloaded." },
        { role: "assistant", content: "I will look at how the total is worked out." },
      ]),
    },
    events: [
      {
        name: "gen_ai.request.retry",
        timeNs: nanos(start + 7900),
        attributes: { attempt: 2, "retry.after_ms": 1200 },
      },
      {
        name: "exception",
        timeNs: nanos(start + 9378),
        attributes: {
          "exception.type": "RateLimitError",
          "exception.message": REFUSED,
          "exception.stacktrace": `RateLimitError: ${REFUSED}
    at ClaudeSession.prompt (/srv/storefront/node_modules/nest/dist/provider-acp/Session.js:214:13)
    at Attempt.run (/srv/storefront/node_modules/nest/dist/core/Worker.js:482:21)
    at async fixCoupon (/srv/storefront/src/jobs/fix-coupon.ts:41:18)
    at async dispatch (/srv/storefront/src/server.ts:88:3)`,
        },
      },
    ],
    links: [
      {
        traceId: "a81c03f95d7e4b0c9a2f6e1d3b5c7f90",
        spanId: "a81c03f9limit",
        attributes: { "link.reason": "the limit was first met here" },
      },
    ],
  },
  {
    id: "at2",
    in: "run",
    name: "nest.attempt",
    ...agent,
    model: "gpt-6.3-astra",
    from: 9.5,
    to: 41.8,
  },
  {
    id: "c3",
    in: "at2",
    name: "chat",
    ...astra,
    from: 9.6,
    to: 18.2,
    ...spends(21_900, 890, 0.044),
  },
  {
    id: "t3",
    in: "at2",
    ...uses("Bash"),
    from: 18.3,
    to: 26,
    status: "error",
    statusMessage: "pnpm test exited with 1: 2 of 118 tests failed",
  },
  {
    id: "c4",
    in: "at2",
    name: "chat",
    ...astra,
    from: 26.1,
    to: 33,
    ...spends(34_100, 1240, 0.071),
  },
  {
    id: "t4",
    in: "at2",
    ...uses("mcp__nest__delegate_to_subagent_and_wait"),
    from: 33.1,
    to: 33.6,
  },
  { id: "dl", in: "t4", name: "nest.delegate", from: 33.15, to: 33.5 },
  {
    id: "c5",
    in: "at2",
    name: "chat",
    ...astra,
    from: 33.7,
    to: 41.7,
    ...spends(36_020, 610, 0.052),
  },
  {
    id: "kid",
    in: "dl",
    name: "nest.run",
    ...agent,
    model: "claude-haiku-5-5",
    from: 33.6,
    to: 94.2,
    run: "run_01JG4TB7",
    service: "nest@mac-mini",
  },
  {
    id: "k1",
    in: "kid",
    name: "chat",
    ...haiku,
    from: 33.8,
    to: 52,
    run: "run_01JG4TB7",
    service: "nest@mac-mini",
    ...spends(12_400, 2100, 0.009),
  },
  {
    id: "k2",
    in: "kid",
    ...uses("Write"),
    from: 52.1,
    to: 52.13,
    run: "run_01JG4TB7",
    service: "nest@mac-mini",
  },
  {
    id: "k3",
    in: "kid",
    ...uses("Bash"),
    from: 52.2,
    to: 81.4,
    run: "run_01JG4TB7",
    service: "nest@mac-mini",
  },
  {
    id: "k4",
    in: "kid",
    name: "chat",
    ...haiku,
    from: 81.5,
    to: 94.1,
    run: "run_01JG4TB7",
    service: "nest@mac-mini",
    ...spends(15_800, 980, 0.007),
  },
  {
    id: "wait",
    in: "req",
    name: "nest.request.wait",
    from: 41.9,
    to: back,
    attributes: { "nest.request.kind": "approval" },
  },
  {
    id: "run2",
    in: "req",
    name: "nest.run",
    ...agent,
    model: "gpt-6.3-astra",
    from: back,
    to: back + 47.6,
    user: "user_maya",
  },
  { id: "d1", in: "run2", ...uses("Edit"), from: back + 0.1, to: back + 0.16 },
  { id: "d2", in: "run2", ...uses("Bash"), from: back + 0.3, to: back + 24.8 },
  {
    id: "d3",
    in: "run2",
    name: "chat",
    ...astra,
    from: back + 25,
    to: back + 47.5,
    ...spends(41_300, 1820, 0.083),
  },
  {
    id: "lost",
    in: "gone",
    name: "webhook.deliver",
    from: back + 47.7,
    to: back + 48.02,
    service: "notifier",
  },
]);

const WORKFLOW = "9c1d7a42e0b84f6fb7a3d5e8c2f41b06";
const began = now - 214_000;
const reviewers = ["security", "correctness", "performance", "test-coverage-and-flaky-tests"];

/** A workflow in its second phase: four children at once, two of them not done. */
export const workflow = build(WORKFLOW, began, [
  { id: "wf", name: "nest.run", ...agent, from: 0 },
  { id: "s0", in: "wf", name: "nest.job.step prepare worktree", from: 0.2, to: 7.4 },
  { id: "p1", in: "wf", name: "nest.workflow.phase Review", from: 7.5, to: 121 },
  ...reviewers.flatMap((name, index): ReadonlyArray<Sketch> => {
    const at = 7.6 + index * 0.4;
    const long = [84, 113, 62, 97][index] ?? 60;
    return [
      {
        id: `r${index}`,
        in: "p1",
        name: `review ${name}`,
        ...agent,
        model: "claude-opus-5-5",
        from: at,
        to: at + long,
      },
      {
        id: `r${index}a`,
        in: `r${index}`,
        name: "chat",
        ...opus,
        from: at + 0.2,
        to: at + long * 0.4,
        ...spends(48_000 + index * 7100, 1900, 0.21),
      },
      {
        id: `r${index}b`,
        in: `r${index}`,
        ...uses(index === 1 ? "Bash" : "Grep"),
        from: at + long * 0.4,
        to: at + long * 0.55,
      },
      {
        id: `r${index}c`,
        in: `r${index}`,
        name: "chat",
        ...opus,
        from: at + long * 0.56,
        to: at + long,
        ...spends(61_000, 2400, 0.26),
      },
    ];
  }),
  { id: "p2", in: "wf", name: "nest.workflow.phase Verify", from: 121.2 },
  { id: "v1", in: "p2", name: "verify 7 findings", ...agent, model: "gpt-6.3-astra", from: 121.4 },
  {
    id: "v1a",
    in: "v1",
    name: "chat",
    ...astra,
    from: 121.6,
    to: 166,
    ...spends(72_000, 3100, 0.18),
  },
  { id: "v1b", in: "v1", ...uses("Bash"), from: 166.2 },
  { id: "v2", in: "p2", name: "nest.request.wait", from: 170 },
]);

/** A long trace: a backfill of a few hundred runs. */
export const large = (() => {
  const next = numbers(7);
  const sketches: Array<Sketch> = [
    { id: "all", name: "nest.job.step backfill summaries", from: 0, to: 900 },
  ];
  for (let run = 0; run < 600; run++) {
    const at = (run / 600) * 880 + next() * 2;
    let end = at;
    for (let turn = 0; turn < 3; turn++) {
      const middle = end + 0.4 + next() * 5;
      const failed = next() > 0.985;
      sketches.push(
        {
          id: `r${run}c${turn}`,
          in: `r${run}`,
          name: "chat",
          ...haiku,
          from: end,
          to: middle,
          ...spends(4000 + Math.round(next() * 9000), 300, 0.002),
        },
        {
          id: `r${run}t${turn}`,
          in: `r${run}`,
          ...uses(next() > 0.5 ? "Read" : "Bash"),
          from: middle,
          to: middle + next() * 1.5,
          ...(failed ? { status: "error", statusMessage: "ENOENT: no such file" } : {}),
        },
      );
      end = middle + 1.6;
    }
    sketches.push({
      id: `r${run}`,
      in: "all",
      name: "nest.run",
      ...agent,
      model: "claude-haiku-5-5",
      from: at,
      to: end,
    });
  }
  return build("d2719c0fe1aa4bb38d6c55e07f9b1234", now - 2 * HOUR, sketches);
})();

export const logs: ReadonlyArray<Log> = (
  [
    [
      2.1,
      "info",
      "nest",
      "Run run_01JG4TZD finished in 1m 48s",
      { "nest.run.id": "run_01JG4TZD", "nest.run.state": "completed", "gen_ai.usage.cost": 0.42 },
    ],
    [
      9.4,
      "error",
      "storefront-api",
      "Could not deliver webhook run.completed to https://hooks.storefront.dev/nest after 5 attempts: connect ETIMEDOUT 10.4.0.12:443",
      {
        "webhook.id": "wh_71",
        attempts: 5,
        "error.type": "ETIMEDOUT",
        "http.request.headers": {
          "content-type": "application/json",
          "x-nest-signature": "[redacted]",
        },
      },
    ],
    [
      9.8,
      "debug",
      "nest",
      "Lease of run_01JG4TZD let go by worker build-box:3",
      { worker: "build-box:3" },
    ],
    [
      31,
      "warn",
      "nest",
      "Failing over from claude/claude-opus-5-5 to codex/gpt-6.3-astra: 429 rate_limit_error",
      { "nest.attempt": 2, "nest.failover.reason": "limit" },
    ],
    [
      31.2,
      "error",
      "nest",
      "RateLimitError: This request would exceed your account's rate limit",
      { "exception.type": "RateLimitError", "http.response.status_code": 429 },
    ],
    [
      58,
      "info",
      "nest",
      "Approval asked: Bash(pnpm db:migrate --env production)",
      { "nest.request.kind": "approval", "nest.request.id": "req_5Vn" },
    ],
    [
      64,
      "info",
      "nest@mac-mini",
      "Child run run_01JG4TB7 started on mac-mini",
      { "nest.run.parent": "run_01JG4T9R" },
    ],
    [71.5, "trace", "nest", "poll commands: 0 rows", {}],
    [
      122,
      "fatal",
      "worker",
      "Worker exited: the store's file is locked by another process\n  at open (/srv/nest/core/storage/sqlite.ts:88:11)\n  at Worker.start (/srv/nest/core/Worker.ts:41:5)",
      { "process.exit.code": 1 },
    ],
    [4210, "info", "nest", "Worker started, 3 runs taken up again", { runs: 3 }],
    [95_000, "warn", "notifier", "Slack answered slowly (4.2s)", { "http.duration_ms": 4212 }],
  ] as const
).map(([ago, severity, service, body, attributes], index) => ({
  id: 4100 - index,
  timeNs: nanos(now - ago * 1000),
  severity,
  service,
  body,
  attributes,
  ...(service === "worker" || severity === "trace" ? {} : { traceId: TRACE, spanId: "4bf92f35c2" }),
}));

const trendOf = (seed: number, shape: (index: number) => number) => {
  const next = numbers(seed);
  return Array.from({ length: 24 }, (_, index) => ({
    startNs: nanos(now - (24 - index) * HOUR),
    count: Math.max(0, Math.round(shape(index) * (0.6 + next() * 0.8))),
  }));
};

export const issues: ReadonlyArray<Issue> = [
  {
    id: "f1",
    status: "open",
    type: "RateLimitError",
    message: "This request would exceed your account's rate limit",
    service: "nest",
    culprit: "fixCoupon (src/jobs/fix-coupon.ts:41)",
    count: 1284,
    users: 37,
    runs: 212,
    firstSeenNs: nanos(now - 9 * 24 * HOUR),
    lastSeenNs: nanos(now - 40_000),
    trend: trendOf(3, (index) => (index > 17 ? 60 : 8)),
  },
  {
    id: "f2",
    status: "regressed",
    type: "SqliteError",
    message: "database is locked",
    service: "worker",
    culprit: "Worker.start (core/Worker.ts:41)",
    count: 18,
    users: 1,
    runs: 9,
    firstSeenNs: nanos(now - 31 * 24 * HOUR),
    lastSeenNs: nanos(now - 2 * MINUTE),
    trend: trendOf(5, (index) => (index > 21 ? 6 : 0)),
  },
  {
    id: "f3",
    status: "open",
    type: "ToolCallInputValidationError",
    message:
      'mcp__linear__create_issue was called with an input that does not match its schema: "teamId" is required, and "priority" is not one of 0, 1, 2, 3, 4',
    service: "nest@mac-mini",
    count: 46,
    users: 12,
    runs: 31,
    firstSeenNs: nanos(now - 26 * HOUR),
    lastSeenNs: nanos(now - 52 * MINUTE),
    trend: trendOf(8, () => 2.4),
  },
  {
    id: "f4",
    status: "resolved",
    type: "TypeError",
    message: "Cannot read properties of undefined (reading 'total')",
    service: "storefront-api",
    culprit: "cartTotal (src/cart/total.ts:17)",
    count: 203,
    users: 88,
    runs: 0,
    firstSeenNs: nanos(now - 6 * 24 * HOUR),
    lastSeenNs: nanos(now - 30 * HOUR),
    trend: trendOf(11, (index) => (index < 5 ? 9 : 0)),
  },
  {
    id: "f5",
    status: "ignored",
    type: "AbortError",
    message: "The operation was aborted",
    service: "storefront-api",
    count: 1,
    users: 1,
    firstSeenNs: nanos(now - 4 * 24 * HOUR),
    lastSeenNs: nanos(now - 4 * 24 * HOUR),
  },
];

/** Six hours of chat calls, with half an hour in which a provider was slow and refused some. */
export const latency: Latency = (() => {
  const next = numbers(21);
  const step = 6 * MINUTE;
  const first = Math.floor((now - 6 * HOUR) / step) * step;
  const bounds = Array.from({ length: 24 }, (_, index) => Math.round(5e7 * 1.42 ** index));
  return {
    bucketNs: Number(BigInt(step) * MS),
    bounds,
    buckets: Array.from({ length: 60 }, (_, column) => {
      const slow = column >= 38 && column < 44;
      // Nothing ran for a while.
      const calls =
        column >= 12 && column < 15 ? 0 : Math.round(60 + 50 * Math.sin(column / 9) + next() * 30);
      const lengths = Array.from({ length: calls }, () => {
        const spread = Math.exp((next() + next() + next() - 1.5) * 1.5);
        const long = slow && next() > 0.45;
        return (long ? 34e9 : next() > 0.7 ? 6.5e9 : 1.3e9) * spread;
      }).toSorted((one, other) => one - other);
      const at = (share: number) => Math.round(lengths[Math.floor(lengths.length * share)] ?? 0);
      const rowOf = (ns: number) => {
        const row = bounds.findIndex((bound) => ns <= bound);
        return row === -1 ? bounds.length : row;
      };
      return {
        startNs: nanos(first + column * step),
        count: calls,
        errors: slow ? Math.round(6 + next() * 14) : next() > 0.88 ? 1 : 0,
        p50: at(0.5),
        p95: at(0.95),
        p99: at(0.99),
        cells: [...bounds, Infinity].map(
          (_, row) => lengths.filter((ns) => rowOf(ns) === row).length,
        ),
      };
    }),
  };
})();

const factor = (
  key: string,
  value: string,
  selectedShare: number,
  baselineShare: number,
): OutlierFactor => ({
  key,
  value,
  selectedShare,
  baselineShare,
  selected: Math.round(selectedShare * 184),
  baseline: Math.round(baselineShare * 3900),
});

export const outliers: ReadonlyArray<OutlierFactor> = [
  factor("gen_ai.request.model", "claude-opus-5-5", 0.97, 0.41),
  factor("http.response.status_code", "429", 0.52, 0.004),
  factor("nest.machine", "build-box", 0.88, 0.55),
  factor("nest.project", "storefront", 0.71, 0.4),
  factor("nest.model.options.effort", "xhigh", 0.38, 0.11),
  factor("service.version", "0.14.2-canary.20261226.4+storefront", 0.31, 0.09),
  factor("user.id", "user_maya", 0.24, 0.07),
  factor("nest.isolation", "worktree", 0.66, 0.52),
  factor("nest.preset", "reviewer", 0.18, 0.1),
  factor("gen_ai.tool.name", "Bash", 0.09, 0.06),
];

export const facets: ReadonlyArray<Facet> = [
  {
    key: "service",
    label: "Service",
    values: [
      { value: "nest", count: 18_402 },
      { value: "nest@mac-mini", count: 4110 },
      { value: "storefront-api", count: 2904 },
      { value: "postgres", count: 1211 },
    ],
  },
  {
    key: "operation",
    label: "Operation",
    values: [
      { value: "execute_tool", count: 11_820 },
      { value: "chat", count: 7204 },
      { value: "invoke_agent", count: 1902 },
    ],
  },
  {
    key: "status",
    label: "Status",
    values: [
      { value: "ok", count: 25_871 },
      { value: "error", count: 756 },
    ],
  },
  {
    key: "model",
    label: "Model",
    values: [
      { value: "claude-opus-5-5", count: 3120 },
      { value: "gpt-6.3-astra", count: 2408 },
      { value: "claude-haiku-5-5", count: 1304 },
      { value: "gemini-4-carbon-preview-2026-11", count: 372 },
    ],
  },
  {
    key: "tool",
    label: "Tool",
    values: [
      "Read",
      "Bash",
      "Grep",
      "Edit",
      "Write",
      "WebFetch",
      "mcp__linear__create_issue",
      "mcp__nest__delegate_to_subagent_and_wait",
    ].map((value, index) => ({ value, count: Math.round(5200 / (index + 1) ** 1.6) })),
  },
];

/** The latest first, as a list has them. */
export const recent = [...workflow, ...trace].toSorted((left, right) =>
  left.startNs < right.startNs ? 1 : -1,
);

export const nodes: ReadonlyArray<ServiceNode> = [
  { id: "api", kind: "service", label: "storefront-api", calls: 2904, errors: 6, p95: 4.8e7 },
  { id: "slack", kind: "service", label: "slack-bot", calls: 318, errors: 0, p95: 9.1e7 },
  { id: "nest", kind: "service", label: "nest", calls: 3222, errors: 12, p95: 9.4e10 },
  { id: "mini", kind: "service", label: "nest@mac-mini", calls: 611, errors: 1, p95: 7.2e10 },
  { id: "opus", kind: "model", label: "claude-opus-5-5", calls: 3120, errors: 212, p95: 2.9e10 },
  { id: "astra", kind: "model", label: "gpt-6.3-astra", calls: 2408, errors: 9, p95: 1.8e10 },
  { id: "haiku", kind: "model", label: "claude-haiku-5-5", calls: 1304, errors: 0, p95: 6.1e9 },
  { id: "bash", kind: "tool", label: "Bash", calls: 1715, errors: 140, p95: 3.1e10 },
  { id: "read", kind: "tool", label: "Read", calls: 5200, errors: 11, p95: 1.4e7 },
  {
    id: "linear",
    kind: "tool",
    label: "mcp__linear__create_issue",
    calls: 187,
    errors: 46,
    p95: 1.2e9,
  },
];

const edge = (
  from: string,
  to: string,
  calls: number,
  errors: number,
  p95: number,
): ServiceEdge => ({
  from,
  to,
  calls,
  errors,
  p95,
});

export const edges: ReadonlyArray<ServiceEdge> = [
  edge("api", "nest", 2904, 6, 9.4e10),
  edge("slack", "nest", 318, 0, 8.8e10),
  edge("nest", "mini", 611, 1, 7.2e10),
  edge("nest", "opus", 3120, 212, 2.9e10),
  edge("nest", "astra", 2408, 9, 1.8e10),
  edge("nest", "bash", 1100, 120, 3.1e10),
  edge("nest", "read", 4300, 9, 1.4e7),
  edge("nest", "linear", 187, 46, 1.2e9),
  edge("mini", "haiku", 1304, 0, 6.1e9),
  edge("mini", "bash", 615, 20, 2.2e10),
  edge("mini", "read", 900, 2, 1.2e7),
];
