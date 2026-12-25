import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { IssuesList } from "../src/components/nestcn/issues-list.tsx";
import { LatencyHeatmap } from "../src/components/nestcn/latency-heatmap.tsx";
import { ListState } from "../src/components/nestcn/list-state.tsx";
import { ServiceMap } from "../src/components/nestcn/service-map.tsx";
import { SpanDetails } from "../src/components/nestcn/span-details.tsx";
import { TraceWaterfall } from "../src/components/nestcn/trace-waterfall.tsx";
import { edges, issues, large, latency, nodes, trace } from "../src/demos/telemetry.ts";
import {
  atLeast,
  compareNs,
  formatNs,
  msBetween,
  spanKind,
  spanLabel,
} from "../src/lib/telemetry.ts";
import type { Span } from "../src/lib/telemetry.ts";
import { axisOf, findBreaks, layoutTrace, totalOf } from "../src/lib/trace-layout.ts";

const BEGAN = 1_766_700_000_000_000_000n;

/** A span by its seconds from the start of the trace. */
const span = (spanId: string, from: number, to?: number, rest: Partial<Span> = {}): Span => ({
  traceId: "t",
  spanId,
  name: "work",
  service: "nest",
  status: "ok",
  startNs: String(BEGAN + BigInt(Math.round(from * 1e9))),
  ...(to === undefined ? {} : { durationNs: Math.round((to - from) * 1e9) }),
  ...rest,
});

const outline = (spans: ReadonlyArray<Span>) =>
  layoutTrace(spans).rows.map((row) => `${"-".repeat(row.depth)}${row.span.spanId}+${row.inside}`);

describe("telemetry", () => {
  it("reads times a number cannot hold", () => {
    expect(msBetween("1766700000000000001", "1766700000000500001")).toBe(0.5);
    expect(["3", "20", "1766700000000000002", "1766700000000000001"].toSorted(compareNs)).toEqual([
      "3",
      "20",
      "1766700000000000001",
      "1766700000000000002",
    ]);
  });

  it("writes durations from nanoseconds up", () => {
    expect([640, 85_000, 999_900, 4_200_000, 42e6, 9e9, 10_920e9].map(formatNs)).toEqual([
      "640ns",
      "85µs",
      "1ms",
      "4.2ms",
      "42ms",
      "9s",
      "3h 2m",
    ]);
  });

  it("tells what a span is of from its operation, or from its name", () => {
    const kinds = [
      { name: "chat", operation: "chat" },
      { name: "anything", operation: "execute_tool" },
      { name: "nest.attempt" },
      { name: "nest.request.wait" },
      { name: "nest.workflow.phase" },
      { name: "GET /runs" },
    ].map(spanKind);
    expect(kinds).toEqual(["model", "tool", "run", "wait", "step", "other"]);
    expect(spanLabel({ name: "execute_tool", operation: "execute_tool", tool: "Bash" })).toBe(
      "Bash",
    );
    expect(atLeast("fatal", "error")).toBe(true);
    expect(atLeast("info", "warn")).toBe(false);
  });
});

describe("a trace's layout", () => {
  it("sets each span under its parent, and one whose parent is missing at the top", () => {
    const spans = [
      span("lost", 5, 6, { parentSpanId: "gone" }),
      span("b", 2, 3, { parentSpanId: "root" }),
      span("a1", 1.1, 1.2, { parentSpanId: "a" }),
      span("root", 0, 4),
      span("a", 1, 2, { parentSpanId: "root" }),
    ];
    expect(outline(spans)).toEqual(["root+3", "-a+1", "--a1+0", "-b+0", "lost+0"]);
    expect(layoutTrace(spans).rows.map(({ orphan }) => orphan)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it("shows spans that are each other's parents, and ends in a chain of thousands", () => {
    expect(
      outline([span("a", 0, 1, { parentSpanId: "b" }), span("b", 0.5, 1, { parentSpanId: "a" })]),
    ).toEqual(["a+1", "-b+0"]);
    const chain = Array.from({ length: 20_000 }, (_, index) =>
      span(String(index), index / 1000, 30, index === 0 ? {} : { parentSpanId: String(index - 1) }),
    );
    expect(layoutTrace(chain).rows[0]?.inside).toBe(19_999);
  });

  it("ends a span still going where the trace does for now", () => {
    const now = String(BEGAN + 9_000_000_000n);
    const { rows, total } = layoutTrace([span("a", 0, 2), span("b", 1)], now);
    expect([total, rows[1]?.end]).toEqual([9000, 9000]);
  });

  it("does not count twice what a run repeats of its calls", () => {
    const { rows } = layoutTrace([
      span("run", 0, 9, { cost: 3 }),
      span("one", 1, 2, { parentSpanId: "run", cost: 1 }),
      span("two", 2, 3, { parentSpanId: "run", cost: 2 }),
      span("alone", 3, 4, { cost: 5 }),
    ]);
    expect(totalOf(rows, ({ cost }) => cost)).toBe(8);
  });

  it("cuts an idle stretch short, and keeps the rest in proportion", () => {
    const layout = layoutTrace([
      span("run", 0, 10_820),
      span("one", 0, 10, { parentSpanId: "run" }),
      span("nest.request.wait", 10, 10_810, { parentSpanId: "run", name: "nest.request.wait" }),
      span("two", 10_810, 10_820, { parentSpanId: "run" }),
    ]);
    const breaks = findBreaks(layout);
    expect(breaks).toEqual([{ from: 10_000, to: 10_810_000 }]);
    const { at, ticks } = axisOf(layout.total, breaks, 6);
    expect(at(0)).toBe(0);
    expect(at(layout.total)).toBeCloseTo(1);
    expect(at(10_000)).toBeCloseTo(1 - at(10_810_000));
    expect(at(10_810_000) - at(10_000)).toBeLessThan(0.1);
    expect(ticks.some(({ resumed, since }) => resumed && since === 5000)).toBe(true);
    // With nothing cut the wait takes nearly all of it.
    expect(axisOf(layout.total, [], 6).at(10_000)).toBeLessThan(0.001);
  });

  it("leaves a trace that is busy throughout as it is", () => {
    expect(findBreaks(layoutTrace([span("a", 0, 4), span("b", 5, 9)]))).toEqual([]);
    expect(findBreaks(layoutTrace([]))).toEqual([]);
  });
});

const only = (status: string) =>
  html(
    <IssuesList
      issues={issues.filter((issue) => issue.status === status)}
      onResolve={() => {}}
      onReopen={() => {}}
    />,
  );

describe("the components", () => {
  it("draw a trace of thousands as the few rows in view", () => {
    const page = html(<TraceWaterfall spans={large} />);
    expect(large.length).toBeGreaterThan(4000);
    expect(page).toContain(`aria-rowcount="${large.length}"`);
    expect(page.match(/role="row"/g)?.length).toBeLessThan(80);
  });

  it("say what went wrong in a span, with its stack", () => {
    const failed = trace.find(({ events }) => events.some(({ name }) => name === "exception"));
    expect(failed).toBeDefined();
    const page = failed === undefined ? "" : html(<SpanDetails span={failed} />);
    expect(page).toContain("RateLimitError: 429");
    expect(page).toContain("fix-coupon.ts:41:18");
  });

  it("offer to reopen an issue that is settled, and to resolve one that is not", () => {
    expect(only("resolved")).toContain('aria-label="Reopen"');
    expect(only("resolved")).not.toContain('aria-label="Resolve"');
    expect(only("open")).toContain('aria-label="Resolve"');
  });

  it("say that there is nothing, and draw no axis for it", () => {
    expect(html(<LatencyHeatmap latency={{ ...latency, buckets: [] }} />)).toContain(
      "No spans in this time.",
    );
    expect(html(<TraceWaterfall spans={[]} />)).toContain("No spans in this trace.");
    expect(html(<ListState count={3} empty="None" />)).toBe("");
  });

  it("place every node of a map, one that calls back too", () => {
    const [first] = edges;
    const back = first === undefined ? [] : [{ ...first, from: first.to, to: first.from }];
    const page = html(<ServiceMap nodes={nodes} edges={[...edges, ...back]} />);
    expect(page.match(/<button/g)?.length).toBe(nodes.length);
    expect(page).not.toContain("NaN");
  });
});
