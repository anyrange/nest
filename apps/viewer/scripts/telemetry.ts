// What an agent system reports, made up, as OpenTelemetry's exporters send it: two weeks of runs
// of three projects, half an hour in which a provider refused some, a run that failed over, waited
// for an approval and had a child on another machine, and the logs and metrics beside them.
import { createHash } from "node:crypto";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Value = string | number | boolean;
type Attributes = { readonly [key: string]: Value | undefined };

/** The same numbers each time, from 0 to 1. */
const numbers = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
};

const idOf = (text: string, length: 16 | 32) =>
  createHash("sha256").update(text).digest("hex").slice(0, length);
const nanos = (ms: number) => String(BigInt(Math.round(ms * 1000)) * 1000n);

const valueOf = (value: Value) =>
  typeof value === "string"
    ? { stringValue: value }
    : typeof value === "boolean"
      ? { boolValue: value }
      : Number.isInteger(value)
        ? { intValue: String(value) }
        : { doubleValue: value };
const entriesOf = (attributes: Attributes) =>
  Object.entries(attributes).flatMap(([key, value]) =>
    value === undefined ? [] : [{ key, value: valueOf(value) }],
  );

interface SpanSketch {
  readonly id: string;
  readonly in?: string | undefined;
  readonly name: string;
  readonly service?: string;
  /** Milliseconds since the epoch. */
  readonly from: number;
  readonly to: number;
  readonly attributes?: Attributes;
  readonly error?: { readonly type: string; readonly message: string; readonly stack?: string };
  readonly links?: ReadonlyArray<{ readonly trace: string; readonly span: string }>;
}
interface LogSketch {
  readonly at: number;
  readonly severity: number;
  readonly service?: string;
  readonly body: string;
  readonly trace?: string;
  readonly span?: string;
  readonly attributes?: Attributes;
}

const resourceOf = (service: string) => ({
  attributes: entriesOf({
    "service.name": service,
    "service.version": "0.14.2",
    "host.name": service === "nest@mac-mini" ? "mac-mini" : "build-box",
  }),
});

const grouped = <Item extends { readonly service?: string }, Out>(
  items: ReadonlyArray<Item>,
  write: (service: string, items: ReadonlyArray<Item>) => Out,
) =>
  [...new Set(items.map(({ service = "nest" }) => service))].map((name) =>
    write(
      name,
      items.filter(({ service = "nest" }) => service === name),
    ),
  );

const spansBody = (spans: ReadonlyArray<SpanSketch & { readonly trace: string }>) => ({
  resourceSpans: grouped(spans, (service, of) => ({
    resource: resourceOf(service),
    scopeSpans: [
      {
        scope: { name: "nest" },
        spans: of.map(
          ({ trace, id, in: parent, name, from, to, attributes, error, links = [] }) => ({
            traceId: idOf(trace, 32),
            spanId: idOf(`${trace} ${id}`, 16),
            ...(parent === undefined ? {} : { parentSpanId: idOf(`${trace} ${parent}`, 16) }),
            name,
            kind: 1,
            startTimeUnixNano: nanos(from),
            endTimeUnixNano: nanos(to),
            attributes: entriesOf({ ...attributes, "error.type": error?.type }),
            status: error === undefined ? { code: 1 } : { code: 2, message: error.message },
            events:
              error?.stack === undefined
                ? []
                : [
                    {
                      name: "exception",
                      timeUnixNano: nanos(to),
                      attributes: entriesOf({
                        "exception.type": error.type,
                        "exception.message": error.message,
                        "exception.stacktrace": `${error.type}: ${error.message}\n${error.stack}`,
                      }),
                    },
                  ],
            links: links.map((link) => ({
              traceId: idOf(link.trace, 32),
              spanId: idOf(`${link.trace} ${link.span}`, 16),
            })),
          }),
        ),
      },
    ],
  })),
});

const logsBody = (logs: ReadonlyArray<LogSketch>) => ({
  resourceLogs: grouped(logs, (service, of) => ({
    resource: resourceOf(service),
    scopeLogs: [
      {
        scope: { name: "nest" },
        logRecords: of.map(({ at, severity, body, trace, span, attributes = {} }) => ({
          timeUnixNano: nanos(at),
          severityNumber: severity,
          body: { stringValue: body },
          attributes: entriesOf(attributes),
          ...(trace === undefined ? {} : { traceId: idOf(trace, 32) }),
          ...(trace === undefined || span === undefined
            ? {}
            : { spanId: idOf(`${trace} ${span}`, 16) }),
        })),
      },
    ],
  })),
});

const MODELS = [
  { provider: "claude", model: "claude-opus-5-5", input: 5, output: 25, pace: 9 },
  { provider: "codex", model: "gpt-6.3-astra", input: 2.5, output: 15, pace: 7 },
  { provider: "claude", model: "claude-haiku-5-5", input: 1, output: 5, pace: 2.6 },
  { provider: "antigravity", model: "gemini-4-carbon-preview", input: 1.5, output: 10, pace: 5 },
] as const;
const PROJECTS = [
  { project: "storefront", model: 0, person: "user_maya" },
  { project: "nest", model: 1, person: "user_ivo" },
  { project: "support-inbox", model: 2, person: "user_sam" },
  { project: "design-system", model: 3, person: "user_noor" },
] as const;
const TOOLS = [
  ["Read", 0.014],
  ["Bash", 6],
  ["Grep", 0.09],
  ["Edit", 0.05],
  ["Read", 0.02],
  ["WebFetch", 1.4],
  ["mcp__linear__create_issue", 0.8],
] as const;

const REFUSED = {
  type: "RateLimitError",
  message: "429 rate_limit_error: This request would exceed your account's rate limit",
  stack: `    at ClaudeSession.prompt (/srv/storefront/node_modules/nest/dist/provider-acp/Session.js:214:13)
    at Attempt.run (/srv/storefront/node_modules/nest/dist/core/Worker.js:482:21)
    at async fixCoupon (/srv/storefront/src/jobs/fix-coupon.ts:41:18)
    at async dispatch (/srv/storefront/src/server.ts:88:3)`,
};
const UNFIT = {
  type: "ToolCallInputValidationError",
  message:
    'mcp__linear__create_issue was called with an input that does not match its schema: "teamId" is required',
  stack: `    at Tool.decode (/srv/nest/core/Tool.ts:212:9)
    at Object.createIssue (/srv/storefront/src/tools/linear.ts:33:11)`,
};
const FAILED = { type: "CommandFailed", message: "pnpm test exited with 1: 2 of 118 tests failed" };

const agent = (project: string, run: string, more: Attributes = {}): Attributes => ({
  "nest.project": project,
  "nest.run.id": run,
  ...more,
});

/** A run at a time: attempts, calls of its model, tools between them, and its logs. */
const runOf = (index: number, at: number, slow: boolean) => {
  const next = numbers(index * 7919 + 13);
  const pick = Math.floor(next() ** 1.6 * PROJECTS.length);
  const { project, model: usual, person } = PROJECTS[pick] ?? PROJECTS[0];
  const { provider, model, input, output, pace } = MODELS[next() > 0.85 ? 1 : usual] ?? MODELS[0];
  const trace = `run ${index}`;
  const run = `run_01JG${idOf(trace, 16).slice(0, 8).toUpperCase()}`;
  const of = agent(project, run, {
    "gen_ai.conversation.id": `thr_${idOf(`${project} ${Math.floor(index / 5)}`, 16).slice(0, 8)}`,
  });
  const entry = next() > 0.8 ? "slack-bot" : "storefront-api";
  const spans: Array<SpanSketch> = [];
  const logs: Array<LogSketch> = [];
  let clock = at + 60;
  let failed: SpanSketch["error"];
  const turns = 2 + Math.floor(next() * 4);
  for (let turn = 0; turn < turns; turn++) {
    const refused = slow && provider === "claude" && next() > 0.72;
    const spread = Math.exp((next() + next() + next() - 1.5) * 1.3);
    const took = pace * SECOND * spread * (slow && provider === "claude" ? 5 : 1);
    const tokens = Math.round(6000 + next() * 38_000 + turn * 7000);
    const said = Math.round(200 + next() * 2400);
    spans.push({
      id: `c${turn}`,
      in: "attempt",
      name: "chat",
      from: clock,
      to: clock + took,
      attributes: {
        ...of,
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": provider,
        "gen_ai.request.model": model,
        "nest.model.options.effort": next() > 0.6 ? "high" : "medium",
        ...(refused
          ? { "http.response.status_code": 429 }
          : {
              "gen_ai.usage.input_tokens": tokens,
              "gen_ai.usage.output_tokens": said,
              "gen_ai.usage.cached_tokens": Math.round(tokens * (0.55 + next() * 0.4)),
              "gen_ai.usage.cost": Number(
                ((tokens * input * 0.35 + said * output) / 1e6).toFixed(5),
              ),
            }),
      },
      ...(refused ? { error: REFUSED } : {}),
    });
    clock += took + 20;
    if (refused) {
      failed = REFUSED;
      logs.push({
        at: clock,
        severity: 17,
        body: `RateLimitError: ${REFUSED.message}`,
        trace,
        span: `c${turn}`,
        attributes: { ...of, "exception.type": "RateLimitError", "http.response.status_code": 429 },
      });
      break;
    }
    const [tool, length] = TOOLS[Math.floor(next() * TOOLS.length)] ?? TOOLS[0];
    const lasts = length * SECOND * (0.5 + next() * 1.6);
    const error =
      tool === "mcp__linear__create_issue" && next() > 0.75
        ? UNFIT
        : tool === "Bash" && next() > 0.9
          ? FAILED
          : undefined;
    spans.push({
      id: `t${turn}`,
      in: "attempt",
      name: "execute_tool",
      from: clock,
      to: clock + lasts,
      attributes: { ...of, "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool },
      ...(error === undefined ? {} : { error }),
    });
    clock += lasts + 15;
  }
  const invoked = { ...of, "gen_ai.operation.name": "invoke_agent", "gen_ai.request.model": model };
  const over =
    failed === undefined ? {} : { error: { type: failed.type, message: failed.message } };
  spans.push(
    {
      id: "attempt",
      in: "run",
      name: "nest.attempt",
      from: at + 50,
      to: clock,
      attributes: invoked,
      ...over,
    },
    {
      id: "run",
      in: "request",
      name: "nest.run",
      from: at + 40,
      to: clock + 10,
      attributes: { ...invoked, "user.id": person },
      ...over,
    },
    {
      id: "request",
      name: "POST /threads/:id/runs",
      service: entry,
      from: at,
      to: at + 30 + next() * 40,
    },
  );
  logs.push({
    at: clock + 10,
    severity: failed === undefined ? 9 : 13,
    body:
      failed === undefined
        ? `Run ${run} finished in ${Math.round((clock - at) / SECOND)}s`
        : `Run ${run} stopped: every model was refused`,
    trace,
    span: "run",
    attributes: of,
  });
  return { trace, spans: spans.map((span) => ({ ...span, trace })), logs };
};

const chat = (which: 0 | 1 | 2, tokens: number, said: number): Attributes => {
  const { provider, model, input, output } = MODELS[which];
  return {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": provider,
    "gen_ai.request.model": model,
    "gen_ai.usage.input_tokens": tokens,
    "gen_ai.usage.output_tokens": said,
    "gen_ai.usage.cached_tokens": Math.round(tokens * 0.8),
    "gen_ai.usage.cost": Number(((tokens * input * 0.35 + said * output) / 1e6).toFixed(5)),
  };
};

const invoke = (model: string) => ({
  "gen_ai.operation.name": "invoke_agent",
  "gen_ai.request.model": model,
});

const uses = (tool: string) => ({
  "gen_ai.operation.name": "execute_tool",
  "gen_ai.tool.name": tool,
});

/** The one worth opening: it ended a few minutes ago. */
const special = (now: number) => {
  const trace = "special";
  const start = now - 3.2 * HOUR;
  const back = 3.1 * HOUR - 60 * SECOND;
  const of = agent("storefront", "run_01JG4T9R", { "gen_ai.conversation.id": "thr_8Qm2vXk4" });
  const kid = agent("storefront", "run_01JG4TB7", {
    "gen_ai.conversation.id": "thr_child31",
    "nest.run.parent": "run_01JG4T9R",
  });
  const over = { type: REFUSED.type, message: REFUSED.message };
  const rows: ReadonlyArray<
    readonly [id: string, parent: string, name: string, from: number, to: number, said: Attributes]
  > = [
    ["at2", "run", "nest.attempt", 9.5, 41.8, { ...of, ...invoke("gpt-6.3-astra") }],
    ["c1", "at1", "chat", 0.1, 6.2, { ...of, ...chat(0, 18_240, 412) }],
    ["t1", "at1", "execute_tool", 6.28, 6.294, { ...of, ...uses("Read") }],
    ["t2", "at1", "execute_tool", 6.28, 6.41, { ...of, ...uses("Grep") }],
    ["c3", "at2", "chat", 9.6, 18.2, { ...of, ...chat(1, 21_900, 890) }],
    ["c4", "at2", "chat", 26.1, 33, { ...of, ...chat(1, 34_100, 1240) }],
    [
      "t4",
      "at2",
      "execute_tool",
      33.1,
      33.6,
      { ...of, ...uses("mcp__nest__delegate_to_subagent_and_wait") },
    ],
    ["dl", "t4", "nest.delegate", 33.15, 33.5, of],
    ["c5", "at2", "chat", 33.7, 41.7, { ...of, ...chat(1, 36_020, 610) }],
    [
      "wait",
      "request",
      "nest.request.wait",
      41.9,
      back / SECOND,
      { ...of, "nest.request.kind": "approval" },
    ],
    [
      "run2",
      "request",
      "nest.run",
      back / SECOND,
      back / SECOND + 47.6,
      { ...of, ...invoke("gpt-6.3-astra"), "user.id": "user_maya" },
    ],
    [
      "d1",
      "run2",
      "execute_tool",
      back / SECOND + 0.1,
      back / SECOND + 0.16,
      { ...of, ...uses("Edit") },
    ],
    [
      "d2",
      "run2",
      "execute_tool",
      back / SECOND + 0.3,
      back / SECOND + 24.8,
      { ...of, ...uses("Bash") },
    ],
    [
      "d3",
      "run2",
      "chat",
      back / SECOND + 25,
      back / SECOND + 47.5,
      { ...of, ...chat(1, 41_300, 1820) },
    ],
  ];
  const kids: typeof rows = [
    ["kid", "dl", "nest.run", 33.6, 94.2, { ...kid, ...invoke("claude-haiku-5-5") }],
    ["k1", "kid", "chat", 33.8, 52, { ...kid, ...chat(2, 12_400, 2100) }],
    ["k2", "kid", "execute_tool", 52.1, 52.13, { ...kid, ...uses("Write") }],
    ["k3", "kid", "execute_tool", 52.2, 81.4, { ...kid, ...uses("Bash") }],
    ["k4", "kid", "chat", 81.5, 94.1, { ...kid, ...chat(2, 15_800, 980) }],
  ];
  const placed = (list: typeof rows, service: string): ReadonlyArray<SpanSketch> =>
    list.map(([id, parent, name, from, to, attributes]) => ({
      id,
      in: parent,
      name,
      service,
      from: start + from * SECOND,
      to: start + to * SECOND,
      attributes,
    }));
  const spans: ReadonlyArray<SpanSketch> = [
    {
      id: "request",
      name: "POST /threads/:id/runs",
      service: "storefront-api",
      from: start,
      to: start + 42,
    },
    {
      id: "run",
      in: "request",
      name: "nest.run",
      from: start + 50,
      to: start + 41.9 * SECOND,
      attributes: { ...of, ...invoke("claude-opus-5-5"), "user.id": "user_maya" },
    },
    {
      id: "at1",
      in: "run",
      name: "nest.attempt",
      from: start + 60,
      to: start + 9.4 * SECOND,
      attributes: { ...of, ...invoke("claude-opus-5-5") },
      error: over,
    },
    {
      id: "c2",
      in: "at1",
      name: "chat",
      from: start + 6.5 * SECOND,
      to: start + 9.38 * SECOND,
      attributes: {
        ...of,
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": "claude",
        "gen_ai.request.model": "claude-opus-5-5",
        "gen_ai.request.max_tokens": 32_000,
        "http.response.status_code": 429,
        "gen_ai.input.messages": JSON.stringify([
          { role: "user", content: "The coupon is taken off twice when the cart is reloaded." },
          { role: "assistant", content: "I will look at how the total is worked out." },
        ]),
      },
      error: REFUSED,
      links: [{ trace: "run 3", span: "c0" }],
    },
    {
      id: "t3",
      in: "at2",
      name: "execute_tool",
      from: start + 18.3 * SECOND,
      to: start + 26 * SECOND,
      attributes: { ...of, ...uses("Bash") },
      error: FAILED,
    },
    ...placed(rows, "nest"),
    ...placed(kids, "nest@mac-mini"),
  ];
  const log = (
    at: number,
    severity: number,
    span: string,
    body: string,
    attributes: Attributes = {},
    service = "nest",
  ): LogSketch => ({
    at: start + at * SECOND,
    severity,
    body,
    span,
    trace,
    service,
    attributes: { ...of, ...attributes },
  });
  return {
    spans: spans.map((span) => ({ ...span, trace })),
    logs: [
      log(9.38, 17, "c2", `RateLimitError: ${REFUSED.message}`, {
        "http.response.status_code": 429,
      }),
      log(9.41, 13, "run", "Failing over from claude/claude-opus-5-5 to codex/gpt-6.3-astra", {
        "nest.attempt": 2,
      }),
      log(33.6, 9, "kid", "Child run run_01JG4TB7 started on mac-mini", {}, "nest@mac-mini"),
      log(41.9, 9, "wait", "Approval asked: Bash(pnpm db:migrate --env production)", {
        "nest.request.kind": "approval",
      }),
      log(back / SECOND, 9, "wait", "Approved by user_maya after 3h 5m"),
      log(back / SECOND + 47.6, 9, "run2", "Run run_01JG4T9R finished"),
    ],
  };
};

const LOCKED = {
  type: "SqliteError",
  message: "database is locked",
  stack: `    at open (/srv/nest/core/storage/sqlite.ts:88:11)
    at Worker.start (/srv/nest/core/Worker.ts:41:5)`,
};

export interface Body {
  readonly signal: "traces" | "logs" | "metrics";
  readonly body: unknown;
}

/** One run now, as it ends: for a page that follows. */
export const runNow = (index: number, now: number): ReadonlyArray<Body> => {
  const { spans, logs } = runOf(index, now - 40 * SECOND, false);
  return [
    { signal: "traces", body: spansBody(spans) },
    { signal: "logs", body: logsBody(logs) },
  ];
};

const day = (at: number) => 1 + Math.sin(((at % DAY) / DAY) * 2 * Math.PI);

const point = (at: number, attributes: Attributes = {}) => ({
  timeUnixNano: nanos(at),
  attributes: entriesOf(attributes),
});

const metricsBody = (now: number) => {
  const next = numbers(5);
  const steps = Array.from({ length: 400 }, (_, index) => now - (400 - index) * 4 * MINUTE);
  const counted = (attributes: Attributes, pace: number) => {
    let sum = 0;
    return steps.map((at) => {
      sum += Math.round(next() * pace * day(at));
      return { ...point(at, attributes), asInt: String(sum) };
    });
  };
  const total = { aggregationTemporality: 2, isMonotonic: true };
  return {
    resourceMetrics: [
      {
        resource: resourceOf("nest"),
        scopeMetrics: [
          {
            scope: { name: "nest" },
            metrics: [
              {
                name: "nest.runs.active",
                unit: "{run}",
                gauge: {
                  dataPoints: steps.map((at) => ({
                    ...point(at),
                    asInt: String(Math.round(day(at) * 4 + next() * 3)),
                  })),
                },
              },
              {
                name: "nest.runs.ended",
                unit: "{run}",
                sum: {
                  ...total,
                  dataPoints: ["succeeded", "failed", "cancelled"].flatMap((state, index) =>
                    counted({ state }, [9, 1.4, 0.8][index] ?? 1),
                  ),
                },
              },
              {
                name: "process.memory.usage",
                unit: "By",
                gauge: {
                  dataPoints: steps.map((at, index) => ({
                    ...point(at),
                    asDouble: (180 + (index % 90) * 1.7 + next() * 12) * 1024 * 1024,
                  })),
                },
              },
              {
                name: "gen_ai.client.operation.duration",
                unit: "s",
                histogram: {
                  aggregationTemporality: 1,
                  dataPoints: MODELS.flatMap(({ model, pace }) =>
                    steps.map((at) => {
                      const count = 1 + Math.round(next() * 9 * day(at));
                      return {
                        ...point(at, { "gen_ai.request.model": model }),
                        count: String(count),
                        sum: count * pace * (0.7 + next() * 0.6),
                        explicitBounds: [1, 5, 20],
                        bucketCounts: ["0", String(count), "0", "0"],
                      };
                    }),
                  ),
                },
              },
              {
                name: "nest.store.write.duration",
                unit: "ms",
                histogram: {
                  aggregationTemporality: 1,
                  dataPoints: steps.map((at) => {
                    const count = 20 + Math.round(next() * 40);
                    return {
                      ...point(at),
                      count: String(count),
                      sum: count * (1.4 + next() * 2.2),
                    };
                  }),
                },
              },
            ],
          },
        ],
      },
    ],
  };
};

/** All of it, in bodies an exporter would send. */
export const everything = (now: number): ReadonlyArray<Body> => {
  const next = numbers(42);
  const runs = Array.from({ length: 1400 }, (_, index) => {
    // The later, the more of them; and none of one night.
    const ago = 90 * SECOND + next() ** 2.4 * 13.5 * DAY;
    const at = now - (ago > 8 * HOUR && ago < 9 * HOUR ? ago + 1.5 * HOUR : ago);
    return runOf(index, at, ago > 2 * HOUR && ago < 2.7 * HOUR);
  });
  const one = special(now);
  const extra: ReadonlyArray<LogSketch> = [
    ...[2, 7, 31, 220, 4100].map((ago) => ({
      at: now - ago * MINUTE,
      severity: 21,
      service: "worker",
      body: "Worker exited: the store's file is locked by another process",
      attributes: {
        "exception.type": LOCKED.type,
        "exception.message": LOCKED.message,
        "exception.stacktrace": `${LOCKED.type}: ${LOCKED.message}\n${LOCKED.stack}`,
      },
    })),
    ...Array.from({ length: 60 }, (_, index) => ({
      at: now - index * 7 * MINUTE,
      severity: index % 9 === 0 ? 13 : 5,
      service: index % 9 === 0 ? "notifier" : "nest",
      body: index % 9 === 0 ? "Slack answered slowly (4.2s)" : `Polled commands: ${index % 4} rows`,
      attributes: { "http.duration_ms": 4212 - index },
    })),
  ];
  const spans = [...one.spans, ...runs.flatMap((run) => run.spans)];
  const logs = [...one.logs, ...extra, ...runs.flatMap((run) => run.logs)];
  const SIZE = 2000;
  const parts = <A>(items: ReadonlyArray<A>) =>
    Array.from({ length: Math.ceil(items.length / SIZE) }, (_, index) =>
      items.slice(index * SIZE, (index + 1) * SIZE),
    );
  return [
    ...parts(spans).map((part): Body => ({ signal: "traces", body: spansBody(part) })),
    ...parts(logs).map((part): Body => ({ signal: "logs", body: logsBody(part) })),
    { signal: "metrics", body: metricsBody(now) },
  ];
};
