import { describe, expect, it } from "vite-plus/test";

import { formatValue, scaleOf, timesOf } from "../src/MetricChart.tsx";
import { boundsOf, DEFAULT_RANGE, fromFields, labelOf, readRange, toField } from "../src/range.ts";

const now = Date.parse("2026-12-26T12:34:56.000Z");

describe("the range", () => {
  it("keeps a length as a length, so that it goes on with the time", () => {
    const range = readRange("7d", "2026-12-01T00:00:00Z");
    expect(range).toEqual({ from: "7d" });
    expect(boundsOf(range, now)).toEqual({ start: now - 7 * 86_400_000, end: now });
  });

  it("falls back to a day on one that cannot be", () => {
    for (const [from, to] of [
      [null, null],
      ["0m", null],
      ["soon", null],
      ["2026-12-02", "2026-12-01"],
    ] as const) {
      expect(readRange(from, to)).toEqual(DEFAULT_RANGE);
    }
  });

  it("takes a custom time by the reader's clock and shows the same again", () => {
    const range = fromFields("2026-12-24T09:30", "2026-12-24T18:00");
    if ("problem" in range) {
      throw new Error(range.problem);
    }
    const { start, end } = boundsOf(range, now);
    expect([toField(start), toField(end)]).toEqual(["2026-12-24T09:30", "2026-12-24T18:00"]);
    expect(end - start).toBe(8.5 * 3_600_000);
  });

  it("says what is wrong with a custom time", () => {
    expect(fromFields("2026-12-24T09:30", "2026-12-24T09:30")).toHaveProperty("problem");
    expect(fromFields("", "2026-12-24T09:30")).toHaveProperty("problem");
  });

  it("names one that is no preset", () => {
    expect(labelOf({ from: "3h" })).toBe("Last 3 hours");
    expect(labelOf({ from: "1d" })).toBe("Last day");
  });

  it("marks bytes at round figures of their own unit", () => {
    const ticks = scaleOf(260 * 1024 ** 2, "By").map((tick) => formatValue(tick, "By"));
    expect(ticks).toEqual(["0 B", "100 MiB", "200 MiB", "300 MiB"]);
  });

  it("marks a chart's time at whole hours", () => {
    const start = new Date(2026, 11, 26, 1, 59).getTime();
    const hours = timesOf(start, start + 86_400_000, 8).map((at) => new Date(at));
    expect(hours.length).toBeLessThanOrEqual(8);
    expect(hours.map((at) => at.getMinutes())).toEqual(hours.map(() => 0));
    expect(hours[0]?.getHours()).toBe(3);
  });
});
