import type { RunInfo } from "nest";
import { assert, describe, it } from "vite-plus/test";

import { usageReport } from "../server/usage.ts";

const NOW = Date.parse("2026-03-10T12:00:00Z");

/** A run as the store has it, as far as the report reads one. */
const ran = (createdAt: string, usageByModel: RunInfo["usageByModel"]) =>
  ({ createdAt, usageByModel }) as RunInfo;

const opus = { provider: "claude", model: "opus" };
const astra = { provider: "codex", model: "astra" };

describe("the usage report", () => {
  it("puts a run on the day it was on the window's clock", () => {
    const runs = [ran("2026-03-09T20:00:00Z", [{ ...opus, usage: { inputTokens: 1 } }])];
    const dayIn = (zone: string) => usageReport(runs, 7, zone, NOW).rows[0]?.day;
    assert.strictEqual(dayIn("UTC"), "2026-03-09");
    assert.strictEqual(dayIn("Asia/Tokyo"), "2026-03-10");
    assert.deepEqual(usageReport(runs, 2, "UTC", NOW).days, ["2026-03-09", "2026-03-10"]);
    assert.lengthOf(usageReport(runs, 1, "UTC", NOW).rows, 0);
    assert.throws(() => usageReport(runs, 7, "Nowhere/None", NOW), RangeError);
  });

  it("counts cached tokens once, whichever way a harness tells them", () => {
    const tokens = { cachedReadTokens: 60, outputTokens: 10, totalTokens: 110 };
    const inputs = [
      { ...tokens, inputTokens: 100 }, // cached inside the input
      { ...tokens, inputTokens: 40 }, // and beside it
    ].map((usage) => {
      const [row] = usageReport(
        [ran("2026-03-10T09:00:00Z", [{ ...opus, usage }])],
        1,
        "UTC",
        NOW,
      ).rows;
      return [row?.input, row?.cacheRead, row?.uncosted];
    });
    assert.deepEqual(inputs, [
      [40, 60, 110],
      [40, 60, 110],
    ]);
  });

  it("counts a run that tried two models once, and keeps apart what has no cost", () => {
    const { rows } = usageReport(
      [
        ran("2026-03-10T09:00:00Z", [
          { ...astra, usage: { inputTokens: 5 } },
          { ...opus, usage: { inputTokens: 7, cost: { amount: 0.5, currency: "USD" } } },
        ]),
      ],
      1,
      "UTC",
      NOW,
    );
    assert.deepEqual(
      rows.map(({ provider, runs, cost, uncosted }) => [provider, runs, cost, uncosted]),
      [
        ["codex", 0, undefined, 5],
        ["claude", 1, 0.5, 0],
      ],
    );
  });
});
