// When a schedule fires: cron expressions on a time zone's clock, across its changes, and what
// the times missed come to. Pure functions, so the moments here are fixed.
import { assert, describe, it } from "@effect/vitest";

import * as Recurrence from "@nest/core/Recurrence";

const at = (iso: string) => Date.parse(iso);
const iso = (millis: number | undefined) =>
  millis === undefined ? undefined : new Date(millis).toISOString();

/** The next `count` times of a cron expression after `from`. */
const times = (cron: string, timezone: string, from: string, count: number) => {
  const found: Array<string | undefined> = [];
  let after = at(from);
  for (let index = 0; index < count; index++) {
    const next = Recurrence.first({ cron, timezone }, after);
    found.push(iso(next));
    after = next ?? after;
  }
  return found;
};

describe("a cron expression on a zone's clock", () => {
  it("is that clock's time, not UTC's", () => {
    assert.deepStrictEqual(times("0 3 * * *", "Asia/Almaty", "2026-06-01T00:00:00Z", 2), [
      "2026-06-01T22:00:00.000Z",
      "2026-06-02T22:00:00.000Z",
    ]);
  });

  it("keeps its time of day across a change of the clock", () => {
    // New York is at -05:00 until 8 March 2026, then at -04:00.
    assert.deepStrictEqual(times("0 9 * * *", "America/New_York", "2026-03-07T00:00:00Z", 3), [
      "2026-03-07T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z",
      "2026-03-09T13:00:00.000Z",
    ]);
  });

  it("fires once for a time the clock skips, as much later", () => {
    // Berlin goes from 02:00 to 03:00 on 29 March 2026: there is no 02:30.
    assert.deepStrictEqual(times("30 2 * * *", "Europe/Berlin", "2026-03-28T12:00:00Z", 2), [
      "2026-03-29T01:30:00.000Z",
      "2026-03-30T00:30:00.000Z",
    ]);
  });

  it("fires once for a time that comes twice, at the first", () => {
    // Berlin goes back from 03:00 to 02:00 on 25 October 2026: 02:30 comes twice.
    assert.deepStrictEqual(times("30 2 * * *", "Europe/Berlin", "2026-10-24T12:00:00Z", 2), [
      "2026-10-25T00:30:00.000Z",
      "2026-10-26T01:30:00.000Z",
    ]);
  });

  it("goes on every hour through one that comes twice, when it runs every hour", () => {
    assert.deepStrictEqual(times("30 * * * *", "Europe/Berlin", "2026-10-24T23:00:00Z", 4), [
      "2026-10-24T23:30:00.000Z",
      "2026-10-25T00:30:00.000Z",
      "2026-10-25T01:30:00.000Z",
      "2026-10-25T02:30:00.000Z",
    ]);
  });

  it("is refused where it is no expression, no zone, or never comes", () => {
    assert.isUndefined(Recurrence.problemOf("0 3 * * *", "Asia/Almaty"));
    assert.match(Recurrence.problemOf("0 3 * *", "UTC") ?? "", /is not a cron expression/);
    assert.match(Recurrence.problemOf("0 3 * * *", "Mars/Olympus") ?? "", /is not a time zone/);
    assert.match(Recurrence.problemOf("0 3 * * *", "+05:00") ?? "", /is not a time zone/);
    assert.match(Recurrence.problemOf("0 0 30 2 *", "UTC") ?? "", /never comes/);
  });
});

describe("the times that passed", () => {
  const minute = 60_000;
  const every = { every: minute };

  it("once: one firing for all of them, at the first", () => {
    assert.deepStrictEqual(Recurrence.decide(every, 0, 5.5 * minute, "once"), {
      fire: 0,
      missed: undefined,
      next: 6 * minute,
    });
  });

  it("skip: none for those long gone, and one for the one just come", () => {
    assert.deepStrictEqual(Recurrence.decide({ every: 10 * minute }, 0, 15 * minute, "skip"), {
      fire: undefined,
      missed: 0,
      next: 20 * minute,
    });
    assert.deepStrictEqual(Recurrence.decide({ every: 10 * minute }, 0, 10.5 * minute, "skip"), {
      fire: 10 * minute,
      missed: 0,
      next: 20 * minute,
    });
  });

  it("catch-up: each in turn, the latest hundred at most, none past the end", () => {
    assert.deepStrictEqual(Recurrence.decide(every, 0, 2.5 * minute, "catch-up"), {
      fire: 0,
      missed: undefined,
      next: minute,
    });
    const late = Recurrence.decide(every, 0, 1000 * minute, "catch-up");
    assert.strictEqual(late.fire, 901 * minute);
    assert.strictEqual(late.missed, 0);
    const ended = Recurrence.decide(every, 0, 1000 * minute, "catch-up", 3 * minute);
    assert.strictEqual(ended.fire, 0);
  });

  it("knows the shortest time between two firings", () => {
    const gap = (cron: string) => Recurrence.shortestGap({ cron, timezone: "UTC" });
    assert.strictEqual(gap("* * * * *"), 60);
    assert.strictEqual(gap("0 3 * * *"), 86_400);
    assert.strictEqual(gap("0,5 9,17 * * *"), 300);
    assert.strictEqual(gap("59 23 * * *"), 86_400);
    assert.strictEqual(Recurrence.shortestGap({ every: 5000 }), 5);
    assert.strictEqual(Recurrence.shortestGap({ runAt: 0 }), Number.POSITIVE_INFINITY);
  });
});
