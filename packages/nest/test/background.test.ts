// A harness's agent that goes on by itself: what it left running in the background when its turn
// ended comes to an end, and the turn it then begins is a run of its thread.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Preset from "@nest/core/Preset";
import * as Harness from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import { memory } from "@nest/core/storage/memory";
import { claude } from "@nest/provider-acp";
import { layer } from "../src/testing.ts";
import { FAKE_ACP, reply, sessionOptions, turnOf } from "./helpers.ts";

const builder = Preset.make({ name: "builder", instructions: "Build." });
const asker = Preset.make({ name: "asker", instructions: "Build.", permissions: "ask" });
const typed = Preset.make({
  name: "typed",
  instructions: "Build.",
  result: Schema.Struct({ ok: Schema.Boolean }),
});

const nestWith = (options: Partial<Nest.Options> = {}) =>
  layer({
    presets: [builder, asker, typed],
    providers: {
      claude: claude({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
    },
    model: { provider: "claude", model: "default" },
    storage: memory(),
    ...options,
  });

/** What the fake agent answers: its messages in the session, and the sessions it closed. */
const saidIn = (text: string) => {
  const said: { readonly prompts: ReadonlyArray<string>; readonly closed?: ReadonlyArray<string> } =
    JSON.parse(text.slice(text.indexOf("{")));
  return said;
};

/** The run of a thread its agent began by itself, once it is there. */
const ownRun = (thread: string) =>
  Effect.gen(function* () {
    const nest = yield* Nest.Nest;
    const found = yield* nest.runs.list({ thread }).pipe(
      Effect.map((runs) => runs.find((run) => run.origin.kind === "background")),
      Effect.filterOrFail(
        (run) => run !== undefined,
        () => "not yet" as const,
      ),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(20)), times: 300 }),
      Effect.orDie,
    );
    return Option.getOrThrow(yield* nest.runs.handle(found?.id ?? ""));
  });

describe("an agent that goes on by itself", () => {
  it.live("has a run of its thread for the turn, in the same session, with its cost", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch(builder, { message: "background 60" });
      assert.strictEqual((yield* first.await).text, "Building.");
      const own = yield* ownRun(first.thread);
      assert.strictEqual((yield* own.await).text, "The build is done.");
      const [before, run] = [
        Option.getOrThrow(yield* nest.runs.read(first.id)),
        Option.getOrThrow(yield* nest.runs.read(own.id)),
      ];
      assert.deepStrictEqual(run.origin, {
        kind: "background",
        ownerRun: first.id,
        rootRun: first.id,
        depth: 0,
      });
      assert.strictEqual(run.input.kind === "system" ? run.input.reason : "", "background");
      assert.include(run.input.kind === "system" ? run.input.text : "", "- make build");
      assert.strictEqual(run.session, before.session);
      assert.strictEqual(run.usage?.cost?.amount, 0.5);
      // It was sent no message: the next one is the second the session has.
      const next = yield* (yield* nest.dispatch(builder, { message: "hi", thread: first.thread }))
        .await;
      assert.lengthOf(saidIn(next.text).prompts, 2);
      assert.lengthOf(yield* nest.runs.list({ thread: first.thread }), 3);
    }).pipe(Effect.provide(nestWith())),
  );

  it.live("keeps the session past its idle time while something runs, and only then", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch(builder, { message: "background 700" });
      yield* first.await;
      const own = yield* ownRun(first.thread);
      assert.strictEqual((yield* own.await).text, "The build is done.");
      yield* Effect.sleep("400 millis");
      const next = yield* nest.dispatch(builder, { message: "hi", thread: first.thread });
      // It was closed once, since then, and opened again.
      assert.deepStrictEqual(saidIn((yield* next.await).text).closed, ["fake-1"]);
    }).pipe(Effect.provide(nestWith({ sessionIdleTimeout: "200 millis" }))),
  );

  it.live("asks its caller in that run", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* nest.dispatch(asker, { message: "background 30 ask" });
      yield* first.await;
      const own = yield* ownRun(first.thread);
      const request = yield* nest.requests.list({ run: own.id }).pipe(
        Effect.map((requests) => requests[0]),
        Effect.filterOrFail(
          (found) => found !== undefined,
          () => "not yet" as const,
        ),
        Effect.retry({ schedule: Schedule.spaced(Duration.millis(20)), times: 300 }),
        Effect.orDie,
      );
      yield* nest.requests.answer(request?.id ?? "", { outcome: "allow_once" });
      assert.include((yield* own.await).text, '"optionId":"yes"');
    }).pipe(Effect.provide(nestWith())),
  );

  it.live("is part of the turn of a message that came before a run took it", () =>
    Effect.gen(function* () {
      const harness = yield* Harness.build(
        claude({ command: process.execPath, args: [FAKE_ACP], label: "fake" }),
      );
      const session = yield* harness.open(sessionOptions());
      const waiting = yield* Effect.forkScoped(session.background?.begun ?? Effect.never);
      yield* reply(session, "background 50");
      assert.deepStrictEqual(session.background?.running(), ["make build"]);
      assert.isUndefined(session.background?.turn());
      assert.deepStrictEqual(yield* Fiber.join(waiting), ["make build"]);
      const { events } = yield* turnOf(session, "hi");
      const said = events.flatMap((event) =>
        event.type === "message.completed" ? [event.text] : [],
      );
      assert.match(said[0] ?? "", /^The build /);
      assert.isUndefined(session.background?.turn());
      assert.deepStrictEqual(session.background?.running(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
