// The browser's transcript fold, over the events a real Nest gives for a scripted turn: the stored
// ones make the run's items, and a live delta of an item a snapshot already has is not added twice.
import * as Schema from "effect/Schema";
import { createNest } from "nest";
import type { FeedEvent } from "nest";
import { memory } from "nest/storage/memory";
import { FeedEvent as FeedSchema } from "nest/schemas";
import { assert, describe, it } from "vite-plus/test";

import { fakeHarness } from "../server/fake.ts";
import { fold, inSnapshot, liveOf } from "../web/src/transcript.ts";

const toFeed = Schema.decodeUnknownSync(FeedSchema);

describe("the transcript fold", () => {
  it("folds a scripted turn and keeps a snapshot's text from doubling", async () => {
    const nest = await createNest({
      storage: memory(),
      harnesses: { fake: fakeHarness().harness, claude: false, codex: false, pi: false },
    });
    try {
      const seen: Array<FeedEvent> = [];
      // Read until the run's end comes on the feed, which can be after `wait()` returns.
      const followed = (async () => {
        for await (const item of nest.events({ after: 0 })) {
          seen.push(item);
          if (item.event.type === "run.succeeded" || item.event.type === "run.failed") {
            return;
          }
        }
      })();
      const run = await nest.dispatch({ message: "say something", model: "fake/swift" });
      assert.strictEqual((await run.wait()).status, "succeeded");
      await followed;

      const items = seen.map((item) => toFeed(item));
      const stored = items.flatMap((item) => ("live" in item ? [] : [item]));
      const [block] = fold(stored, new Map());
      assert.isDefined(block);
      assert.strictEqual(block?.prompt.text, "say something");
      assert.strictEqual(block?.state, "succeeded");
      const message = block?.items.find((item) => item.kind === "message");
      assert.include(message?.kind === "message" ? message.text : "", "say something");

      const delta = items.find((item) => "live" in item && item.event["type"] === "message.delta");
      assert.isDefined(delta);
      if (delta === undefined || !("live" in delta)) {
        return;
      }
      const item = String(delta.event["item"]);
      const snapshot = liveOf([
        { run: run.id, item, kind: "message", text: "So far", after: delta.after },
      ]);
      assert.isTrue(inSnapshot(snapshot, delta));
      assert.isFalse(inSnapshot(new Map(), delta));
    } finally {
      await nest.close();
    }
  });
});
