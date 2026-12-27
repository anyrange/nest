// Events of a store's tests, and the few steps those take: used by the suite any storage runs
// (`storage.ts`) and by the tests of Nest's own.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Events from "@nest/core/Events";
import type * as Models from "@nest/core/Models";
import type * as Store from "@nest/core/Store";

export type Service = Store.Store["Service"];

// --- events --------------------------------------------------------------------------------------

const scripted: Models.ModelSelection = { provider: "s", model: "default" };

export const created = (
  thread: string,
  extra: { readonly key?: string; readonly project?: string } = {},
): Events.Fields =>
  Events.encode({
    type: "thread.created",
    thread,
    project: extra.project ?? "p",
    ...(extra.key === undefined ? {} : { key: extra.key }),
    title: `thread ${thread}`,
    origin: { kind: "caller", actor: { kind: "user", id: "u1" } },
  });

export const started = (
  run: string,
  thread: string,
  extra: {
    readonly parent?: { readonly run: string; readonly thread: string; readonly root: string };
    readonly project?: string;
    readonly preset?: string;
  } = {},
): Events.Fields =>
  Events.encode({
    type: "run.started",
    run,
    thread,
    project: extra.project ?? "p",
    preset: extra.preset ?? "a",
    origin:
      extra.parent === undefined
        ? { kind: "caller" }
        : {
            kind: "agent",
            parentRun: extra.parent.run,
            parentThread: extra.parent.thread,
            rootRun: extra.parent.root,
            depth: 1,
          },
    input: { kind: "message", text: "hello" },
    models: [scripted],
    permissions: "ask",
  });

export const attempt: Events.Fields = Events.encode({
  type: "attempt.started",
  model: scripted,
  session: "x",
  resumed: false,
  preamble: "none",
});

/** A steer asked for. */
export const asked = (steer: string, run: string, idempotencyKey?: string): Events.Fields =>
  Events.encode({
    type: "steer.requested",
    steer,
    run,
    input: { kind: "steer", text: "left" },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  });

export const succeeded: Events.Fields = Events.encode({
  type: "run.succeeded",
  text: "done",
  model: scripted,
});

export const T = Events.threadStream;
export const R = Events.runStream;

/** A thread with a run, in one transaction. */
export const seed = (store: Service, thread: string, run: string) =>
  store.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.append(T(thread), [created(thread)]);
      yield* tx.append(R(run), [started(run, thread)]);
    }),
  );

/**
 * Takes `count` events of a feed, or fails after a few seconds. `ready` is done once it has had
 * the first `stored` (those stored as it began): it waits for new ones from then on.
 */
export const take = (
  store: Service,
  filter: Store.EventFilter,
  count: number,
  ready?: { readonly stored: number; readonly latch: Deferred.Deferred<void> },
) => {
  let seen = 0;
  return store.events(filter).pipe(
    Stream.tap(() =>
      Effect.suspend(() => {
        seen += 1;
        return ready !== undefined && seen === ready.stored
          ? Deferred.succeed(ready.latch, undefined)
          : Effect.void;
      }),
    ),
    Stream.take(count),
    Stream.runCollect,
    Effect.map((events) => [...events]),
    Effect.timeout("5 seconds"),
  );
};

/** A latch for `take`'s `ready`. */
export const caughtUp = (stored: number) =>
  Effect.map(Deferred.make<void>(), (latch) => ({ stored, latch }));
