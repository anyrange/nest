// The scenarios, on a Nest that keeps its telemetry itself: each ends as it says, with no stack to
// send it to.
import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";

import { createNest } from "nest";
import type { Nest } from "nest";

import { options, scenarios } from "../scenarios.ts";

const ENDS: Readonly<Record<string, string>> = { outage: "failed", cancelled: "cancelled" };

describe("the scenarios", () => {
  let nest: Nest;
  beforeAll(async () => {
    nest = await createNest(options);
  });
  afterAll(() => nest.close());

  for (const [name, run] of Object.entries(scenarios)) {
    it(`${name} ${ENDS[name] ?? "succeeds"}`, async () => {
      assert.strictEqual(await run(nest), ENDS[name] ?? "succeeded");
    });
  }
});
