// A steer as an operation the store keeps: asked for by any process, handed over by the worker,
// and settled once, whatever dies, races or is retried meanwhile. Two Nests on one SQLite file
// stand in for two processes; a harness whose answer the test holds decides every race.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Agent from "@nest/core/Agent";
import * as Harness from "@nest/core/Harness";
import * as Job from "@nest/core/Job";
import * as Nest from "@nest/core/Nest";
import * as Steers from "@nest/core/Steers";
import * as Store from "@nest/core/Store";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedTurn } from "../src/testing.ts";
import { faulty, echo, inTime, lastLine, until } from "./helpers.ts";
import type { Faulty } from "./helpers.ts";

type Service = Nest.Nest["Service"];

const lead = Agent.make({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { orchestration: { agents: ["echo"], maxRuns: 2 } },
});

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-steer-")), "nest.db");
const busy = (operation: string) => new Store.StoreError({ operation, reason: "busy" });

/** `hold` waits until `release`; anything else is echoed. */
const holding =
  (release: Deferred.Deferred<void>): Script =>
  (turn) =>
    lastLine(turn.prompt) === "hold"
      ? Effect.as(Deferred.await(release), "held")
      : Effect.succeed(`heard: ${lastLine(turn.prompt)}`);

/** A scripted harness whose sessions answer a steer with `answer`; `asked` has what they got. */
const answering = (
  script: Script,
  answer: (text: string) => Effect.Effect<Harness.SteerAnswer>,
) => {
  const inner = scriptedEffect(script);
  const asked: Array<string> = [];
  const harness = Harness.define(
    Effect.map(Harness.build(inner.harness), (built) => ({
      ...built,
      open: (options: Harness.SessionOptions) =>
        Effect.map(built.open(options), (session) => ({
          ...session,
          steer: ({ text }: Harness.Input) =>
            Effect.suspend(() => {
              asked.push(text);
              return answer(text);
            }),
        })),
    })),
  );
  return { ...inner, harness, asked };
};

const nestOn = (harness: Harness.Definition, options: Partial<Nest.Options> = {}) =>
  layer({ agents: [echo, lead], harnesses: { s: harness }, models: ["s"], ...options });

/** Builds a Nest in the test's scope, or in `scope`. */
const open = (nest: ReturnType<typeof nestOn>) =>
  Effect.map(Layer.build(nest), (context) => Context.get(context, Nest.Nest));

/** A run by its id, as `nest` sees it. */
const runOf = (nest: Service, id: string) => Effect.map(nest.run(id), Option.getOrThrow);

/** A run of `echo` in its turn, which holds until the test lets it go. */
const inTurn = (nest: Service, options: Partial<Nest.DispatchOptions> = {}, agent = "echo") =>
  Effect.gen(function* () {
    const run = yield* nest.dispatch(agent, { message: "hold", ...options });
    yield* Stream.runHead(nest.events({ run: run.id, types: ["turn.started"] }));
    return run;
  });

const steersOf = (nest: Service, run: string) => nest.steers.list({ run });
const statuses = (steers: ReadonlyArray<Store.Steer>) =>
  steers.map(({ status, reason }) => (reason === undefined ? status : `${status}: ${reason}`));
const statusesOf = (nest: Service, run: string) => Effect.map(steersOf(nest, run), statuses);

/** Waits until a run's steers are as `wanted`, in order. */
const untilSteers = (nest: Service, run: string, wanted: ReadonlyArray<string>) =>
  until(statusesOf(nest, run), (now) => now.join() === wanted.join());

const typesOf = (nest: Service, run: string) =>
  Effect.map(nest.runs.events(run), (events) => events.map(({ event }) => event.type));

const threadRuns = (nest: Service, thread: string) => nest.runs.list({ thread });

/** Fails the first `times` appends that carry an event of `type`; counts what it refused. */
const refuse = (faults: Faulty, type: string, times = 1) => {
  const state = { refused: 0 };
  faults.patch = (tx) => ({
    ...tx,
    append: (stream, events) => {
      if (state.refused < times && events.some((event) => event.type === type)) {
        state.refused += 1;
        return Effect.fail(busy(`append ${type}`));
      }
      return tx.append(stream, events);
    },
  });
  return state;
};

const quick = (tuning: Partial<Steers.Tuning>) =>
  Effect.provideService(Steers.Tuning, {
    answer: 30_000,
    patience: 30_000,
    check: 20,
    ...tuning,
  });

describe("a steer from another process", () => {
  it.live("reaches the turn in progress through the store, once for each key", () =>
    Effect.gen(function* () {
      const database = fresh();
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          const first = yield* turn.steered;
          const second = yield* turn.steered;
          return `${first.text}, then ${second.text}`;
        }),
      );
      const worker = yield* open(
        nestOn(harness.harness, { storage: sqlite(database), role: "worker" }),
      );
      // A client needs none of the agents or harnesses the run has.
      const client = () =>
        open(layer({ harnesses: {}, storage: sqlite(database), role: "client" }));
      const one = yield* client();
      const run = yield* inTurn(worker);
      const by = { kind: "user", id: "ann" } as const;
      const left = yield* inTime(
        (yield* runOf(one, run.id)).steer("left", { idempotencyKey: "k", actor: by }),
      );
      assert.strictEqual(left.outcome, "accepted");
      // A retry, from a third process, is the same steer: the turn is not told twice.
      const two = yield* client();
      const again = yield* (yield* runOf(two, run.id)).steer("left", { idempotencyKey: "k" });
      assert.deepStrictEqual(again, left);
      yield* (yield* runOf(two, run.id)).steer("right");
      assert.strictEqual((yield* inTime(run.await)).text, "left, then right");
      assert.deepStrictEqual(harness.steers, ["left", "right"]);
      const steered = (yield* worker.runs.events(run.id)).filter(
        ({ event }) => event.type === "turn.steered",
      );
      assert.deepStrictEqual(steered[0]?.event["by"], by);
      assert.strictEqual(steered[0]?.event["steer"], left.steer);
      // What came of it is there for anyone, with the turn that took it.
      const kept = Option.getOrThrow(yield* two.steers.read(left.steer));
      assert.strictEqual(kept.status, "accepted");
      assert.strictEqual(kept.turn, steered[0]?.event["turn"]);
      assert.deepStrictEqual(
        (yield* two.export({ thread: run.thread }))
          .map(({ event }) => event)
          .filter((event) => event["steer"] === left.steer)
          .map((event) => event.type),
        ["steer.requested", "steer.delivering", "turn.steered", "steer.settled"],
      );
    }).pipe(Effect.scoped),
  );

  it.live("declined, is queued once however many ask, held to all the run was", () =>
    Effect.gen(function* () {
      const reporting = Agent.make({
        name: "echo",
        instructions: "Echo.",
        runData: Schema.Struct({ batch: Schema.Int }),
      });
      const database = fresh();
      const release = yield* Deferred.make<void>();
      const harness = scriptedEffect(holding(release), { steer: "decline" });
      const worker = yield* open(
        layer({
          agents: [reporting],
          harnesses: { s: harness.harness, other: scriptedEffect(() => Effect.die("no")).harness },
          models: ["other"],
          storage: sqlite(database),
          role: "worker",
        }),
      );
      const run = yield* inTurn(worker, {
        model: "s/small",
        access: { level: "read", network: false },
        permissions: "ask",
        instructions: "Only this run's.",
        toolkits: { schedules: false },
        cwd: ".",
        turnTimeout: "7 minutes",
        idleTimeout: "3 minutes",
        maxPause: "2 days",
        runData: { batch: 7 },
      });
      const clients = yield* Effect.forEach([1, 2, 3], () =>
        open(layer({ harnesses: {}, storage: sqlite(database), role: "client" })),
      );
      const outcomes = yield* Effect.forEach(
        clients,
        (client) =>
          Effect.flatMap(runOf(client, run.id), (handle) =>
            handle.steer("later", { idempotencyKey: "once" }),
          ),
        { concurrency: "unbounded" },
      ).pipe(inTime);
      const queued = outcomes.map((outcome) =>
        outcome.outcome === "queued" ? outcome.run.id : outcome.outcome,
      );
      assert.strictEqual(new Set(queued).size, 1);
      const runs = yield* threadRuns(worker, run.thread);
      assert.deepStrictEqual(
        runs.map(({ id }) => id).toSorted(),
        [run.id, queued[0] ?? ""].toSorted(),
      );
      const held = ({
        models,
        access,
        permissions,
        instructions,
        toolkits,
        cwd,
        turnTimeout,
        idleTimeout,
        maxPause,
        runData,
      }: Store.Run) => ({
        models,
        access,
        permissions,
        instructions,
        toolkits,
        cwd,
        turnTimeout,
        idleTimeout,
        maxPause,
        runData,
      });
      const first = Option.getOrThrow(yield* worker.runs.read(run.id));
      const next = Option.getOrThrow(yield* worker.runs.read(queued[0] ?? ""));
      assert.deepStrictEqual(held(next), held(first));
      assert.deepStrictEqual(next.runData, { batch: 7 });
      assert.deepStrictEqual(next.models, ["s/small"]);
      assert.deepStrictEqual(next.input, { kind: "message", text: "later" });
      assert.deepStrictEqual(yield* statusesOf(worker, run.id), ["queued: declined"]);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(
        (yield* inTime((yield* runOf(worker, next.id)).await)).text,
        "heard: later",
      );
    }).pipe(Effect.scoped),
  );

  it.live("for a run no worker is working, is queued at once, with no worker there at all", () =>
    Effect.gen(function* () {
      const client = yield* open(
        nestOn(scriptedEffect(() => Effect.succeed("x")).harness, {
          storage: sqlite(fresh()),
          role: "client",
        }),
      );
      const run = yield* client.dispatch("echo", { message: "first" });
      const steered = yield* inTime(run.steer("second", { idempotencyKey: "k" }), "1 second");
      assert.strictEqual(steered.outcome, "queued");
      const again = yield* run.steer("second", { idempotencyKey: "k" });
      assert.strictEqual(again.steer, steered.steer);
      assert.strictEqual((yield* threadRuns(client, run.thread)).length, 2);
      assert.deepStrictEqual(yield* statusesOf(client, run.id), ["queued: no_turn"]);
    }).pipe(Effect.scoped),
  );

  it.live("that a busy worker does not take up is queued by its caller", () =>
    Effect.gen(function* () {
      const database = fresh();
      const release = yield* Deferred.make<void>();
      const harness = scriptedEffect(holding(release));
      const faults = faulty(sqlite(database));
      const worker = yield* open(
        nestOn(harness.harness, { storage: faults.storage, role: "worker" }),
      );
      // This worker sees no steers: it runs the turn, and never hands one over.
      faults.reads = (reads) => ({
        ...reads,
        steers: { ...reads.steers, list: () => Effect.succeed([]) },
      });
      const run = yield* inTurn(worker);
      const client = yield* open(
        nestOn(harness.harness, { storage: sqlite(database), role: "client" }),
      );
      const steered = yield* inTime((yield* runOf(client, run.id)).steer("later"));
      assert.strictEqual(steered.outcome, "queued");
      assert.deepStrictEqual(yield* statusesOf(client, run.id), ["queued: not_taken"]);
      assert.deepStrictEqual(harness.steers, []);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({ patience: 200 })),
  );
});

describe("a steer in the middle of a message", () => {
  it.live("is after it in the timeline, once the message is told whole", () => {
    const { harness } = scriptedEffect((turn) =>
      Effect.gen(function* () {
        turn.say("Reading");
        yield* turn.steered;
        turn.say(" the notes.");
        return "Reading the notes.";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* open(nestOn(harness));
      const run = yield* nest.dispatch("echo", { message: "read" });
      yield* Stream.runHead(nest.events({ run: run.id, types: ["message.delta"] }));
      yield* Effect.sleep(5);
      assert.strictEqual((yield* run.steer("faster")).outcome, "accepted");
      yield* run.await;
      const { runs } = yield* nest.threads.timeline(run.thread);
      assert.deepStrictEqual(
        runs[0]?.items.map(({ kind }) => kind).filter((kind) => kind !== "handoff"),
        ["message", "steer"],
      );
    }).pipe(Effect.scoped);
  });
});

describe("a steer whose delivery is not known", () => {
  it.live("its worker stopped while handing it over: uncertain, and sent nowhere else", () =>
    Effect.gen(function* () {
      const database = fresh();
      const release = yield* Deferred.make<void>();
      const first = answering(holding(release), () => Effect.never);
      const second = answering(
        (turn) => Effect.succeed(`again: ${lastLine(turn.prompt)}`),
        () => Effect.succeed("accepted"),
      );
      const scope = yield* Scope.make();
      const a = yield* open(
        nestOn(first.harness, { storage: sqlite(database), role: "worker", lease: 500 }),
      ).pipe(Scope.provide(scope));
      const run = yield* inTurn(a);
      const client = yield* open(
        nestOn(first.harness, { storage: sqlite(database), role: "client" }),
      );
      const handle = yield* runOf(client, run.id);
      const steer = yield* Effect.forkChild(handle.steer("left", { idempotencyKey: "k" }));
      yield* until(
        Effect.sync(() => first.asked.length),
        (count) => count === 1,
      );
      yield* Scope.close(scope, Exit.void);
      // The caller has its answer with no worker there.
      const outcome = yield* inTime(Fiber.join(steer));
      assert.strictEqual(outcome.outcome, "uncertain");
      const b = yield* open(
        nestOn(second.harness, { storage: sqlite(database), role: "worker", lease: 500 }),
      );
      yield* inTime((yield* runOf(b, run.id)).await);
      // Nor does a retry send it: it is told what came of it.
      assert.deepStrictEqual(yield* handle.steer("left", { idempotencyKey: "k" }), outcome);
      assert.deepStrictEqual(second.asked, []);
      assert.strictEqual((yield* threadRuns(b, run.thread)).length, 1);
      assert.deepStrictEqual(yield* statusesOf(b, run.id), ["uncertain: worker_lost"]);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a refusal after lease loss cannot queue a message before another worker notices", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const release = yield* Deferred.make<void>();
      const harness = answering(holding(release), () =>
        Effect.sync(() => {
          faults.patch = (tx) => ({
            ...tx,
            worker: { ...tx.worker, holder: Effect.succeed(Option.none()) },
          });
          return "declined" as const;
        }),
      );
      const nest = yield* open(nestOn(harness.harness, { storage: faults.storage }));
      const run = yield* inTurn(nest);
      const outcome = yield* inTime(run.steer("late"));
      faults.patch = (tx) => tx;
      assert.strictEqual(outcome.outcome, "uncertain");
      assert.deepStrictEqual(yield* statusesOf(nest, run.id), ["uncertain: worker_lost"]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 1);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped),
  );

  it.live("a worker that answers after it lost the store changes nothing", () =>
    Effect.gen(function* () {
      const database = fresh();
      const release = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<Harness.SteerAnswer>();
      const first = answering(
        // Its turn cannot be stopped, as a process paused past its leases'.
        (turn) => Effect.uninterruptible(holding(release)(turn)),
        () => Effect.uninterruptible(Deferred.await(answer)),
      );
      const faults = faulty(sqlite(database));
      const a = yield* open(
        nestOn(first.harness, { storage: faults.storage, role: "worker", lease: 300 }),
      );
      const run = yield* inTurn(a);
      const second = scriptedEffect(() => Effect.succeed("from B"));
      const b = yield* open(
        nestOn(second.harness, { storage: sqlite(database), role: "auto", lease: 300 }),
      );
      const steer = yield* Effect.forkChild((yield* runOf(b, run.id)).steer("left"));
      yield* untilSteers(b, run.id, ["delivering"]);
      faults.patch = (tx) => ({
        ...tx,
        worker: { ...tx.worker, renew: () => Effect.succeed(true) },
        runs: { ...tx.runs, renewLeases: () => Effect.succeed(0) },
      });
      assert.strictEqual((yield* inTime(Fiber.join(steer))).outcome, "uncertain");
      // A's harness refused it after all: too late to queue what its caller was told of.
      yield* Deferred.succeed(answer, "declined");
      yield* Deferred.succeed(release, undefined);
      yield* inTime((yield* runOf(b, run.id)).await);
      yield* Effect.sleep("100 millis");
      assert.deepStrictEqual(yield* statusesOf(b, run.id), ["uncertain: worker_lost"]);
      assert.strictEqual((yield* threadRuns(b, run.thread)).length, 1);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a harness that does not answer in time, or cannot say, makes it uncertain", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const harness = answering(holding(release), (text) =>
        text === "hang" ? Effect.never : Effect.succeed("uncertain"),
      );
      const nest = yield* open(nestOn(harness.harness, { storage: memory() }));
      const run = yield* inTurn(nest);
      const hanging = yield* Effect.forkChild(run.steer("hang"));
      yield* untilSteers(nest, run.id, ["delivering"]);
      // Meanwhile the worker goes on: other threads' runs are not held up.
      const other = yield* nest.dispatch("echo", { message: "hello" });
      assert.strictEqual((yield* inTime(other.await, "1 second")).text, "heard: hello");
      assert.strictEqual((yield* inTime(Fiber.join(hanging))).outcome, "uncertain");
      assert.strictEqual((yield* inTime(run.steer("odd"))).outcome, "uncertain");
      assert.deepStrictEqual(yield* statusesOf(nest, run.id), [
        "uncertain: no_answer",
        "uncertain: no_answer",
      ]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 1);
      assert.notInclude(yield* typesOf(nest, run.id), "turn.steered");
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({ answer: 1500 })),
  );
});

describe("races with a steer", () => {
  /** A run with one steer being handed over, whose answer the test gives, and one behind it. */
  const twoSteers = Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<Harness.SteerAnswer>();
    const harness = answering(holding(release), () => Deferred.await(answer));
    const nest = yield* open(nestOn(harness.harness, { storage: memory() }));
    const run = yield* inTurn(nest);
    const first = yield* Effect.forkChild(run.steer("one"));
    yield* untilSteers(nest, run.id, ["delivering"]);
    const second = yield* Effect.forkChild(run.steer("two"));
    yield* untilSteers(nest, run.id, ["delivering", "pending"]);
    return { nest, run, harness, release, answer, first, second };
  });

  it.live("steers of a run are handed over in order, one at a time", () =>
    Effect.gen(function* () {
      const { nest, run, harness, answer, first, second, release } = yield* twoSteers;
      assert.deepStrictEqual(harness.asked, ["one"]);
      yield* Deferred.succeed(answer, "accepted");
      assert.strictEqual((yield* inTime(Fiber.join(first))).outcome, "accepted");
      assert.strictEqual((yield* inTime(Fiber.join(second))).outcome, "accepted");
      assert.deepStrictEqual(harness.asked, ["one", "two"]);
      assert.deepStrictEqual(yield* statusesOf(nest, run.id), ["accepted", "accepted"]);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a cancel beats a steer not handed over yet: it starts no new work", () =>
    Effect.gen(function* () {
      const { nest, run, harness, answer, first, second } = yield* twoSteers;
      yield* run.cancel();
      assert.strictEqual((yield* inTime(Fiber.join(second))).outcome, "cancelled");
      // Nor does the one in the harness's hands, once it is refused.
      yield* Deferred.succeed(answer, "declined");
      assert.strictEqual((yield* inTime(Fiber.join(first))).outcome, "cancelled");
      assert.deepStrictEqual(harness.asked, ["one"]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 1);
      // One asked for after the cancel is a message for what comes next.
      const after = yield* inTime(run.steer("go on"));
      assert.strictEqual(after.outcome, "queued");
      if (after.outcome === "queued") {
        assert.strictEqual((yield* inTime(after.run.await)).text, "heard: go on");
      }
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a run that ends first queues what waited, and keeps what its harness took", () =>
    Effect.gen(function* () {
      const { nest, run, answer, first, second, release } = yield* twoSteers;
      yield* Deferred.succeed(release, undefined);
      yield* inTime(run.await);
      const queued = yield* inTime(Fiber.join(second));
      assert.strictEqual(queued.outcome, "queued");
      yield* Deferred.succeed(answer, "accepted");
      assert.strictEqual((yield* inTime(Fiber.join(first))).outcome, "accepted");
      assert.deepStrictEqual(yield* statusesOf(nest, run.id), ["accepted", "queued: run_ended"]);
      // Nothing is written on the run once it has ended.
      assert.strictEqual((yield* typesOf(nest, run.id)).at(-1), "run.succeeded");
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("deleting the thread settles its steers, and refuses new ones", () =>
    Effect.gen(function* () {
      const { nest, run, answer, first, second } = yield* twoSteers;
      yield* nest.threads.remove(run.thread, { force: true });
      assert.strictEqual((yield* inTime(Fiber.join(first))).outcome, "uncertain");
      assert.strictEqual((yield* inTime(Fiber.join(second))).outcome, "cancelled");
      yield* Deferred.succeed(answer, "declined");
      yield* Effect.sleep("50 millis");
      assert.deepStrictEqual(yield* statusesOf(nest, run.id), [
        "uncertain: thread_deleted",
        "cancelled: thread_deleted",
      ]);
      const error = yield* Effect.flip(run.steer("more"));
      assert.strictEqual(error._tag, "ThreadError");
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a caller that goes away leaves its steer to go on", () =>
    Effect.gen(function* () {
      const { nest, run, answer, first, second, release } = yield* twoSteers;
      yield* Fiber.interrupt(first);
      yield* Fiber.interrupt(second);
      yield* Deferred.succeed(answer, "accepted");
      yield* untilSteers(nest, run.id, ["accepted", "accepted"]);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );
});

describe("a steer and a store that fails", () => {
  it.live("what the harness said is written once it can be, and it is asked once", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const release = yield* Deferred.make<void>();
      const harness = answering(holding(release), () => Effect.succeed("accepted"));
      const nest = yield* open(nestOn(harness.harness, { storage: faults.storage }));
      const run = yield* inTurn(nest);
      const refused = refuse(faults, "steer.settled", 2);
      assert.strictEqual((yield* inTime(run.steer("left"))).outcome, "accepted");
      assert.strictEqual(refused.refused, 2);
      assert.deepStrictEqual(harness.asked, ["left"]);
      // Both events, or neither: the refused writes left no `turn.steered` behind.
      const types = yield* typesOf(nest, run.id);
      assert.strictEqual(types.filter((type) => type === "turn.steered").length, 1);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("a refused fallback is written whole, later, as one run", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const release = yield* Deferred.make<void>();
      const harness = answering(holding(release), () => Effect.succeed("declined"));
      const nest = yield* open(nestOn(harness.harness, { storage: faults.storage }));
      const run = yield* inTurn(nest);
      // Its run is written, then the steer's end is refused: both roll back.
      const refused = refuse(faults, "steer.settled", 3);
      assert.strictEqual((yield* inTime(run.steer("later"))).outcome, "queued");
      assert.strictEqual(refused.refused, 3);
      assert.deepStrictEqual(harness.asked, ["later"]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 2);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("one the store would not record was never asked for: the caller is told", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const release = yield* Deferred.make<void>();
      const harness = scriptedEffect(holding(release));
      const nest = yield* open(nestOn(harness.harness, { storage: faults.storage }));
      const run = yield* inTurn(nest);
      refuse(faults, "steer.requested");
      const error = yield* Effect.flip(run.steer("left", { idempotencyKey: "k" }));
      assert.strictEqual(error._tag, "StoreError");
      assert.deepStrictEqual(yield* steersOf(nest, run.id), []);
      assert.strictEqual((yield* run.steer("left", { idempotencyKey: "k" })).outcome, "accepted");
      assert.deepStrictEqual(harness.steers, ["left"]);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );
});

describe("a steer that cannot be queued", () => {
  it.live("a declined one past its tree's limit fails, the same for a retry", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const harness = answering(
        (turn) =>
          turn.instructions.includes("ROLE:lead")
            ? turn
                .callTool("start_thread", { agent: "echo", message: "hold" })
                .pipe(Effect.as("ok"))
            : holding(release)(turn),
        () => Effect.succeed("declined"),
      );
      const nest = yield* open(nestOn(harness.harness, { storage: memory() }));
      const root = yield* nest.dispatch("lead", { message: "go" });
      yield* inTime(root.await);
      const [child] = yield* nest.runs.children(root.id);
      const id = child?.id ?? "";
      yield* inTime(Stream.runHead(nest.events({ run: id, types: ["turn.started"] })));
      const handle = yield* runOf(nest, id);
      const error = yield* Effect.flip(inTime(handle.steer("more", { idempotencyKey: "k" })));
      assert.match(error.message, /maxRuns 2/);
      const again = yield* Effect.flip(handle.steer("more", { idempotencyKey: "k" }));
      assert.strictEqual(again.message, error.message);
      assert.deepStrictEqual(harness.asked, ["more"]);
      assert.deepStrictEqual(yield* statusesOf(nest, id), ["failed: max_runs"]);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );
});

describe("a steer that is not to be queued", () => {
  it.live("declined, it is dropped, for whoever retries it, and starts no run", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const harness = answering(holding(release), () => Effect.succeed("declined"));
      const nest = yield* open(nestOn(harness.harness, { storage: sqlite(fresh()) }));
      const run = yield* inTurn(nest);
      const options = { queue: false, idempotencyKey: "k" };
      const dropped = yield* inTime(run.steer("now", options));
      assert.deepInclude(dropped, { outcome: "not_taken", reason: "declined" });
      // What it was asked for with stays: a retry that would queue does not.
      const again = yield* run.steer("now", { idempotencyKey: "k" });
      assert.deepStrictEqual(again, dropped);
      assert.deepStrictEqual(harness.asked, ["now"]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 1);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("asked of a run that ended, or left when it ends, it is dropped", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<Harness.SteerAnswer>();
      const harness = answering(holding(release), () => Deferred.await(answer));
      const nest = yield* open(nestOn(harness.harness));
      const run = yield* inTurn(nest);
      // The first is with the harness, so the second still waits its turn when the run ends.
      const first = yield* Effect.forkChild(run.steer("one", { queue: false }));
      yield* untilSteers(nest, run.id, ["delivering"]);
      const second = yield* Effect.forkChild(run.steer("two", { queue: false }));
      yield* untilSteers(nest, run.id, ["delivering", "pending"]);
      yield* Deferred.succeed(release, undefined);
      yield* inTime(run.await);
      assert.deepInclude(yield* inTime(Fiber.join(second)), {
        outcome: "not_taken",
        reason: "run_ended",
      });
      yield* Deferred.succeed(answer, "accepted");
      yield* inTime(Fiber.join(first));
      const late = yield* run.steer("three", { queue: false });
      assert.deepInclude(late, { outcome: "not_taken", reason: "run_ended" });
      assert.deepStrictEqual(harness.asked, ["one"]);
      assert.strictEqual((yield* threadRuns(nest, run.thread)).length, 1);
    }).pipe(Effect.scoped, quick({})),
  );
});

// --- from an agent ---------------------------------------------------------------------------------

/** An agent that starts what the test tells it to: its turns are held, and given to the test. */
const boss = Agent.make({
  name: "boss",
  instructions: "ROLE:boss",
  access: "full",
  toolkits: { orchestration: { agents: ["echo", "crew"] } },
});
const crew = Job.make({
  name: "crew",
  run: (job) => Effect.map(job.agent("one", echo, { message: "hold" }), ({ text }) => text),
});

const decodeRun = Schema.decodeUnknownSync(
  Schema.Struct({ run: Schema.String, thread: Schema.String }),
);

/** The boss's turn in progress on a Nest whose `echo` holds until `release`. */
const bossOn = (
  options: {
    readonly answer?: Harness.SteerAnswer;
    readonly dispatch?: Partial<Nest.DispatchOptions>;
  } = {},
) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const turns: Array<ScriptedTurn> = [];
    const harness = answering(
      (turn) =>
        turn.instructions.includes("ROLE:boss")
          ? Effect.suspend(() => {
              turns.push(turn);
              return Effect.as(Deferred.await(release), "led");
            })
          : holding(release)(turn),
      () => Effect.succeed(options.answer ?? "accepted"),
    );
    const nest = yield* open(nestOn(harness.harness, { agents: [echo, boss, crew] }));
    const lead = (thread?: string, given = options.dispatch) =>
      Effect.gen(function* () {
        const before = turns.length;
        const run = yield* nest.dispatch("boss", {
          message: "lead",
          ...given,
          ...(thread === undefined ? {} : { thread }),
        });
        const [turn] = yield* until(
          Effect.sync(() => turns.slice(before)),
          (now) => now.length > 0,
        );
        return { run, call: turn!.callTool };
      });
    const start = (
      call: ScriptedTurn["callTool"],
      agent: string,
      extra: { readonly notify?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const started = yield* call("start_thread", { agent, message: "hold", ...extra });
        const child = decodeRun(started.structured);
        if (agent === "echo") {
          yield* inTime(Stream.runHead(nest.events({ run: child.run, types: ["turn.started"] })));
        }
        return child;
      });
    return { nest, harness, release, lead, start };
  });

describe("steer_run, for an agent inside a run", () => {
  it.live("reaches its child's turn, says who speaks, and is once for a repeated call", () =>
    Effect.gen(function* () {
      const { nest, harness, lead, start } = yield* bossOn();
      const { run, call } = yield* lead();
      const child = yield* start(call, "echo");
      const input = { run: child.run, message: "stop, do B" };
      const steered = yield* inTime(call("steer_run", input));
      assert.isFalse(steered.isError, steered.text);
      assert.deepInclude(steered.structured, { outcome: "accepted" });
      assert.deepStrictEqual((yield* call("steer_run", input)).structured, steered.structured);
      assert.deepStrictEqual(harness.asked, [
        "[The agent boss sent this message while you work, not the user.]\n\nstop, do B",
      ]);
      const [kept] = yield* steersOf(nest, child.run);
      assert.deepStrictEqual(kept?.by, { kind: "agent", id: run.id, label: "boss" });
      assert.deepStrictEqual(kept?.input, { kind: "steer", text: "stop, do B" });
      // Its own key names one message, whatever the words, and is not the host's of that name.
      const keyed = { run: child.run, message: "one", idempotencyKey: "k" };
      yield* call("steer_run", keyed);
      yield* call("steer_run", { ...keyed, message: "two" });
      yield* (yield* runOf(nest, child.run)).steer("host's", { idempotencyKey: "k" });
      assert.strictEqual(harness.asked.length, 3);
      assert.strictEqual(harness.asked[2], "host's");
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("what no turn takes is never queued, and the same words may be tried again", () =>
    Effect.gen(function* () {
      const { nest, harness, lead, start } = yield* bossOn({ answer: "declined" });
      const { call } = yield* lead();
      const child = yield* start(call, "echo");
      const input = { run: child.run, message: "now" };
      for (const tries of [1, 2]) {
        const dropped = yield* inTime(call("steer_run", input));
        assert.deepInclude(dropped.structured, { outcome: "not_taken", reason: "declined" });
        assert.strictEqual(harness.asked.length, tries);
      }
      assert.strictEqual((yield* threadRuns(nest, child.thread)).length, 1);
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("reaches the agents of a job it started; the job itself has no turn", () =>
    Effect.gen(function* () {
      const { nest, lead, start } = yield* bossOn();
      const { call } = yield* lead();
      const job = yield* start(call, "crew");
      const refused = yield* call("steer_run", { run: job.run, message: "now" });
      assert.match(refused.text, /^Refused: crew is a job, which has no turn to steer/);
      const [inner] = yield* until(nest.runs.children(job.run), (runs) => runs.length > 0);
      const id = inner?.id ?? "";
      yield* inTime(Stream.runHead(nest.events({ run: id, types: ["turn.started"] })));
      const steered = yield* inTime(call("steer_run", { run: id, message: "now" }));
      assert.deepInclude(steered.structured, { outcome: "accepted" });
    }).pipe(Effect.scoped, quick({})),
  );

  it.live("refuses a run it did not start, and one that may do more than it", () =>
    Effect.gen(function* () {
      const { nest, harness, lead, start } = yield* bossOn();
      const other = yield* inTurn(nest);
      const first = yield* lead();
      const child = yield* start(first.call, "echo");
      const outside = yield* first.call("steer_run", { run: other.id, message: "now" });
      assert.match(outside.text, /is outside what you started/);
      // The user is on the child's thread, with servers the child was not given.
      yield* first.call("cancel_run", { run: child.run });
      const taken = yield* inTurn(nest, {
        thread: child.thread,
        mcpServers: [{ name: "x", transport: "stdio", command: "true" }],
      });
      const given = yield* first.call("steer_run", { run: taken.id, message: "now" });
      assert.match(given.text, /^Refused: Run \S+ was dispatched with more: MCP servers/);
      yield* taken.cancel();
      const again = yield* start(first.call, "echo");
      yield* first.run.cancel();
      // The cancel took the child with it, so the next run's reach is tried on a new one of the user's.
      const full = yield* inTurn(nest, { thread: again.thread, access: "full" });
      const lower = yield* lead(first.run.thread, { access: "read" });
      const above = yield* lower.call("steer_run", { run: full.id, message: "now" });
      assert.match(above.text, /has access full.*above your own \(read/);
      yield* lower.run.cancel();
      const asking = yield* lead(first.run.thread, { permissions: "ask" });
      yield* full.cancel();
      const auto = yield* inTurn(nest, { thread: again.thread });
      const looser = yield* asking.call("steer_run", { run: auto.id, message: "now" });
      assert.match(looser.text, /answers its own approvals/);
      assert.deepStrictEqual(harness.asked, []);
    }).pipe(Effect.scoped, quick({})),
  );
});

describe("a steer of a child its parent is told of", () => {
  it.live("queued, its follow-up tells the parent too", () =>
    Effect.gen(function* () {
      const { nest, release, lead, start } = yield* bossOn({ answer: "declined" });
      const { run, call } = yield* lead();
      const child = yield* start(call, "echo", { notify: true });
      const steered = yield* inTime((yield* runOf(nest, child.run)).steer("later"));
      assert.strictEqual(steered.outcome, "queued");
      yield* Deferred.succeed(release, undefined);
      const told = yield* until(
        Effect.map(threadRuns(nest, run.thread), (runs) =>
          runs.flatMap(({ input }) =>
            input.kind === "children" ? input.settled.map(({ text }) => text) : [],
          ),
        ),
        (texts) => texts.length >= 2,
      );
      assert.sameMembers(told, ["held", "heard: later"]);
    }).pipe(Effect.scoped, quick({})),
  );
});
