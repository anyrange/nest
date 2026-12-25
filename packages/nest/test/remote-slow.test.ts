// How long a call to a Nest on another machine waits: on the test's clock, over a scripted
// network, since each of these takes minutes.
import { assert, describe, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { PROTOCOL, Remote } from "../src/remote.ts";
import type { EnvironmentDetails } from "../src/remote.ts";

const environment: EnvironmentDetails = {
  id: "env_1",
  protocol: PROTOCOL,
  project: "p",
  presets: [],
  role: "worker",
  head: 0,
};

/** A server whose threads take `takes` to list, and that is `there` or answers nothing at all. */
const network = (takes: Duration.Input) => {
  const state = { there: true, asked: 0 };
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (!state.there) {
        return yield* Effect.never;
      }
      if (url.pathname === "/environment") {
        state.asked++;
        return HttpClientResponse.fromWeb(request, Response.json(environment));
      }
      yield* Effect.sleep(takes);
      return HttpClientResponse.fromWeb(request, Response.json([]));
    }),
  );
  return { state, client };
};

const connect = (client: HttpClient.HttpClient) =>
  Remote.connect({ url: "http://box" }).pipe(Effect.provideService(HttpClient.HttpClient, client));

/** Minutes pass a few seconds at a time: a body is read by promises, which a jump leaves behind. */
const pass = (seconds: number) =>
  Effect.gen(function* () {
    for (let at = 0; at < seconds; at += 5) {
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(
        () =>
          new Promise((resolve) => {
            setImmediate(resolve);
          }),
      );
    }
  });

describe("a call without an answer", () => {
  it.effect("is waited for while the server is there", () =>
    Effect.gen(function* () {
      const { client, state } = network("5 minutes");
      const box = yield* connect(client);
      const asked = state.asked;
      const calling = yield* Effect.forkChild(box.threads.list());
      yield* pass(300);
      assert.deepStrictEqual(yield* Fiber.join(calling), []);
      assert.isAtLeast(state.asked - asked, 10);
    }),
  );

  it.effect("fails once the server is not", () =>
    Effect.gen(function* () {
      const { client, state } = network("5 minutes");
      const box = yield* connect(client);
      state.there = false;
      const calling = yield* Effect.forkChild(Effect.flip(box.threads.list()));
      yield* TestClock.adjust("79 seconds");
      assert.isUndefined(calling.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* Fiber.join(calling)).reason, "unreachable");
    }),
  );

  it.effect("connecting has less patience", () =>
    Effect.gen(function* () {
      const { client, state } = network("1 second");
      state.there = false;
      const connecting = yield* Effect.forkChild(Effect.flip(connect(client)));
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual((yield* Fiber.join(connecting)).reason, "unreachable");
    }),
  );
});
