// The bench's scenarios on the scripted harness: each runs on a Nest of its own in a temporary
// directory, with no login and no network, and says what it measured.
import { assert, describe, it } from "vite-plus/test";

import { runScenario } from "../server/scenarios.ts";

const measured = (result: Awaited<ReturnType<typeof runScenario>>, label: string) =>
  result.measurements.find((measurement) => measurement.label === label)?.value;

describe("scenarios on the scripted harness", () => {
  it("runs threads at once and measures each", async () => {
    const result = await runScenario("concurrent");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.strictEqual(measured(result, "succeeded"), 6);
    assert.isAbove(measured(result, "first token, mean") ?? 0, 0);
    assert.isAbove(measured(result, "live events, mean") ?? 0, 0);
  });

  it("delegates to child threads and resumes once they end", async () => {
    const result = await runScenario("delegate");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.strictEqual(measured(result, "children"), 3);
    assert.strictEqual(measured(result, "children succeeded"), 3);
    assert.isDefined(measured(result, "parent resumed after last child"));
  });

  it("cancels a streaming turn", async () => {
    const result = await runScenario("interrupt");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.isBelow(measured(result, "settled after cancel") ?? Infinity, 5000);
  });

  it("steers a streaming turn", async () => {
    const result = await runScenario("steer");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.strictEqual(measured(result, "accepted"), 1);
  });

  it("waits for an approval, then edits", async () => {
    const result = await runScenario("approval");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.strictEqual(measured(result, "file written"), 1);
  });

  it("recovers a run cut off by a restart", async () => {
    const result = await runScenario("restart");
    assert.isTrue(result.ok, result.error ?? result.notes.join(" "));
    assert.isDefined(measured(result, "recovered after open"));
  });
});
