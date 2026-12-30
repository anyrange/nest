// What a worker does when its store fails, is slow, or is taken from it: each test puts a fault
// into the store (`faulty`), or a second process on it, and checks that nothing is lost, written
// twice, or written by a worker that no longer holds the run.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Preset from "@nest/core/Preset";
import type * as Events from "@nest/core/Events";
import { HarnessError } from "@nest/core/Harness";
import type { Discovery } from "@nest/core/Harness";
import * as Harness from "@nest/core/Harness";
import type * as Nest from "@nest/core/Nest";
import * as Store from "@nest/core/Store";
import * as Worker from "@nest/core/Worker";
import * as Workspace from "@nest/core/Workspace";
import { memory } from "@nest/core/storage/memory";
import { acp } from "../src/acp.ts";
import { pi } from "../src/pi.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import {
  awaitRunWithin,
  echo,
  FAKE_ACP,
  FAKE_PI,
  faulty,
  killedWorker,
  lastLine,
  open,
  repository,
  untilWithin,
} from "./helpers.ts";
import type { Faulty } from "./helpers.ts";

/** Reported, not resumed, when its worker dies in the middle of a turn. */
const reporter = Preset.make({
  name: "reporter",
  instructions: "Report.",
  onInterrupted: "report",
});
const lead = Preset.make({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { delegation: true },
});
const planner = Preset.make({
  name: "planner",
  instructions: "ROLE:planner",
  toolkits: { schedules: { maxSchedules: 1 } },
});

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-durability-")), "nest.db");
const busy = (operation: string) => new Store.StoreError({ operation, reason: "busy" });

/** Nest on `storage` with these presets and the scripted harness `s`. */
const nestOn = (harness: ReturnType<typeof scriptedEffect>, options: Partial<Nest.Options> = {}) =>
  layer({
    presets: [echo, reporter, lead, planner],
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
    maxPause: 60_000,
    ...options,
  });

/** `effect` again every 20 ms until `done`, failing after `within`. */
const until = untilWithin("15 seconds");

const stateOf = (nest: Nest.Nest["Service"], id: string) =>
  Effect.map(nest.runs.read(id), (run) => Option.getOrThrow(run).state);

const typesOf = (events: ReadonlyArray<Events.Stored>) => events.map(({ event }) => event.type);

/** A run's await, failing after `within` rather than hanging the test. */
const awaitRun = awaitRunWithin("15 seconds");

/** Puts `before` ahead of each append it answers for: to fail it, or hold it. */
const onAppend = (
  faults: Faulty,
  before: (
    stream: Events.StreamRef,
    types: ReadonlyArray<string>,
  ) => Effect.Effect<void, Store.StoreError> | undefined,
) => {
  faults.patch = (tx) => ({
    ...tx,
    append: (stream, events) => {
      const first = before(
        stream,
        events.map((event) => event.type),
      );
      return first === undefined
        ? tx.append(stream, events)
        : Effect.andThen(first, tx.append(stream, events));
    },
  });
};

/** Fails the first `times` appends that carry an event of `type`. */
const failAppends = (faults: Faulty, type: string, times = 1) => {
  let left = times;
  onAppend(faults, (_stream, types) => {
    if (!types.includes(type) || left === 0) {
      return undefined;
    }
    left -= 1;
    return Effect.fail(busy(`append ${type}`));
  });
};

/** A harness whose first turn hits its usage limit, reset `after` ms later; then it echoes. */
const limitedOnce = (after: number) => {
  let calls = 0;
  return scriptedEffect((turn) =>
    Effect.suspend(() => {
      calls += 1;
      return calls === 1
        ? Effect.fail(
            new HarnessError({
              kind: "usage_limit",
              harness: "s",
              reason: "failed",
              resetsAt: (Date.now() + after) / 1000,
            }),
          )
        : Effect.succeed(`after the reset: ${lastLine(turn.prompt)}`);
    }),
  );
};

const echoing = () => scriptedEffect((turn) => Effect.succeed(lastLine(turn.prompt)));

describe("fencing: a worker writes for a run only while it holds the run", () => {
  it.live(
    "a worker that lost its leases without knowing writes nothing more for the run",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const faults = faulty(sqlite(database));
        const gate = yield* Deferred.make<void>();
        const answered = yield* Deferred.make<void>();
        // A's turn goes on until B's has started, and answers after, unless A stopped it first.
        const first = scriptedEffect(() =>
          Deferred.await(gate).pipe(
            Effect.ensuring(Deferred.succeed(answered, undefined)),
            Effect.as("from A"),
          ),
        );
        const second = scriptedEffect(() =>
          Deferred.succeed(gate, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.as("from B"),
          ),
        );
        const a = yield* open(
          nestOn(first, { storage: faults.storage, role: "worker", lease: 1000 }),
        );
        const run = yield* a.dispatch("echo", { message: "work" });
        yield* until(stateOf(a, run.id), (state) => state === "running");
        // A goes on as if it renewed its leases, as a process paused past them would: its
        // renewals write nothing, and the leases run out.
        faults.patch = (tx) => ({
          ...tx,
          worker: { ...tx.worker, renew: () => Effect.succeed(true) },
          runs: { ...tx.runs, renewLeases: () => Effect.succeed(0) },
        });
        const b = yield* open(
          nestOn(second, { storage: sqlite(database), role: "auto", lease: 1000 }),
        );
        const result = yield* awaitRun(b, run.id);
        assert.strictEqual(result.text, "from B");
        // A finds it holds neither the run nor the store, and stops: what it wrote by then is
        // all it writes.
        const stopped = yield* a.role.pipe(
          Effect.repeat({
            until: (role) => role === "client",
            schedule: Schedule.spaced("20 millis"),
          }),
          Effect.timeoutOption("10 seconds"),
        );
        const events = yield* b.export({ run: run.id });
        assert.isFalse(
          events.some(({ event }) => JSON.stringify(event).includes("from A")),
          "A wrote for a run it no longer held",
        );
        assert.strictEqual(typesOf(events).filter((type) => type === "run.succeeded").length, 1);
        assert.strictEqual(yield* stateOf(b, run.id), "succeeded");
        assert.isTrue(Option.isSome(stopped), "A still takes itself for the worker");
      }).pipe(Effect.scoped),
    20_000,
  );

  it.live(
    "a worker that cannot renew stops its runs before its lease runs out, and becomes a client",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const faults = faulty(sqlite(database));
        const stopped = yield* Deferred.make<void>();
        const first = scriptedEffect(() =>
          Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))),
        );
        const a = yield* open(
          nestOn(first, { storage: faults.storage, role: "worker", lease: 1000 }),
        );
        const run = yield* a.dispatch("echo", { message: "work" });
        yield* until(stateOf(a, run.id), (state) => state === "running");
        faults.patch = (tx) => ({
          ...tx,
          worker: { ...tx.worker, renew: () => Effect.fail(busy("renew")) },
        });
        // Its turn is stopped, and it is no longer the worker, without another process's help.
        yield* Deferred.await(stopped).pipe(Effect.timeout("10 seconds"));
        yield* until(a.role, (role) => role === "client");
        // The run was left as it was, for the next worker.
        assert.strictEqual(yield* stateOf(a, run.id), "running");
        faults.patch = (tx) => tx;
        const b = yield* open(
          nestOn(echoing(), { storage: sqlite(database), role: "auto", lease: 1000 }),
        );
        assert.strictEqual((yield* awaitRun(b, run.id)).text, "work");
      }).pipe(Effect.scoped),
    20_000,
  );
});

describe("the outbox: a row whose work fails is tried again, then parked", () => {
  it.live(
    "a child's outcome the store refused once is still delivered to its parent's thread",
    () =>
      Effect.gen(function* () {
        const faults = faulty(memory());
        const gate = yield* Deferred.make<void>();
        const harness = scriptedEffect((turn) =>
          !turn.instructions.includes("ROLE:lead")
            ? Effect.as(Deferred.await(gate), "child done")
            : turn.prompt.includes("child done")
              ? Effect.succeed("heard")
              : turn.callTool("delegate", { task: "later" }).pipe(Effect.as("started")),
        );
        const nest = yield* open(nestOn(harness, { storage: faults.storage }));
        const parent = yield* nest.dispatch("lead", { message: "go" });
        yield* awaitRun(nest, parent.id);
        // The delivery's run is refused once.
        failAppends(faults, "run.started");
        yield* Deferred.succeed(gate, undefined);
        const [delivered] = yield* until(
          nest.runs.list({ thread: parent.thread }),
          (runs) => runs.length === 2,
        );
        assert.strictEqual((yield* awaitRun(nest, delivered?.id ?? "")).text, "heard");
      }).pipe(Effect.scoped),
  );

  // Good test. Caught: the last failure was not counted.
  it.live("a row that keeps failing is parked, and its run fails with why", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(limitedOnce(100), { storage: faults.storage }));
      const run = yield* nest.dispatch("echo", { message: "hello" });
      yield* until(stateOf(nest, run.id), (state) => state === "paused");
      failAppends(faults, "run.resumed", Number.MAX_SAFE_INTEGER);
      const error = yield* Effect.flip(awaitRun(nest, run.id));
      assert.match(String(error), /gave up on its run\.resume after 3 tries/);
      assert.strictEqual(yield* stateOf(nest, run.id), "failed");
      const rows = yield* faults.store!.outbox.list({ kind: "run.resume" });
      assert.strictEqual(rows.length, 1);
      assert.isDefined(rows[0]?.parked);
      assert.strictEqual(rows[0]?.failures, 3);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Worker.Tuning, {
        outboxBackoff: 10,
        outboxBackoffMax: 20,
        outboxAttempts: 3,
      }),
    ),
  );

  it.live("a row of a kind the worker does not do is left alone, without a busy loop", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      yield* open(nestOn(echoing(), { storage: faults.storage, role: "worker" }));
      yield* faults.store!.transaction((tx) =>
        tx.outbox.add({ kind: "someone.else", payload: {} }),
      );
      const before = faults.transactions;
      yield* Effect.sleep("300 millis");
      assert.isBelow(faults.transactions - before, 20);
    }).pipe(Effect.scoped),
  );

  it.live("a schedule whose firing fails is tried again later, without a busy loop", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(echoing(), { storage: faults.storage, role: "worker" }));
      failAppends(faults, "run.started", Number.MAX_SAFE_INTEGER);
      yield* nest.schedules.create({ preset: "echo", message: "tick", at: new Date() });
      const before = faults.transactions;
      yield* Effect.sleep("300 millis");
      assert.isBelow(faults.transactions - before, 20);
      // Once the store takes it, it fires.
      faults.patch = (tx) => tx;
      yield* until(nest.runs.list({}), (runs) =>
        runs.some((each) => each.origin.kind === "schedule"),
      );
    }).pipe(Effect.scoped),
  );
});

describe("the worker's loop and feed outlive a failing store", () => {
  it.live("a pass the store failed is tried again: a run dispatched after still runs", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(echoing(), { storage: faults.storage, role: "worker" }));
      let left = 3;
      faults.patch = (tx) => ({
        ...tx,
        outbox: {
          ...tx.outbox,
          claim: (claim) => {
            if (left === 0) {
              return tx.outbox.claim(claim);
            }
            left -= 1;
            return Effect.fail(busy("claim"));
          },
        },
      });
      const run = yield* nest.dispatch("echo", { message: "still here" });
      assert.strictEqual((yield* awaitRun(nest, run.id)).text, "still here");
      assert.strictEqual(left, 0);
    }).pipe(Effect.scoped),
  );

  it.live(
    "the worker's feed fails, and resumes: an answer from another process still arrives",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const faults = faulty(sqlite(database));
        // The first feed fails as it starts: the worker's own, which it opens as it starts.
        let failed = 0;
        faults.events = (stream) => {
          if (failed > 0) {
            return stream;
          }
          failed += 1;
          return Stream.fail(new Store.StoreError({ operation: "events", reason: "failed" }));
        };
        const asking = scriptedEffect((turn) =>
          Effect.map(
            turn.ask({ kind: "edit", title: "Edit README.md" }),
            (decision) => decision?.outcome ?? "released",
          ),
        );
        const worker = yield* open(nestOn(asking, { storage: faults.storage, role: "worker" }));
        yield* until(
          Effect.sync(() => failed),
          (count) => count > 0,
        );
        const run = yield* worker.dispatch("echo", { message: "edit", permissions: "ask" });
        const client = yield* open(nestOn(asking, { storage: sqlite(database), role: "client" }));
        const [request] = yield* until(
          client.requests.list({ run: run.id }),
          (pending) => pending.length > 0,
        );
        yield* client.requests.answer(request?.id ?? "", { outcome: "allow_once" });
        assert.strictEqual((yield* awaitRun(worker, run.id)).text, "allow_once");
      }).pipe(Effect.scoped),
  );
});

describe("a write that must not be dropped is tried again", () => {
  it.live("how a run ended, refused once, is written once it can be, and it ran once", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const harness = echoing();
      const nest = yield* open(nestOn(harness, { storage: faults.storage, lease: 300 }));
      failAppends(faults, "run.succeeded");
      const run = yield* nest.dispatch("echo", { message: "once" });
      assert.strictEqual((yield* awaitRun(nest, run.id)).text, "once");
      assert.strictEqual(harness.prompts.length, 1);
      const types = typesOf(yield* nest.export({ run: run.id }));
      assert.strictEqual(types.filter((type) => type === "run.succeeded").length, 1);
      assert.notInclude(types, "run.resumed");
    }).pipe(Effect.scoped),
  );

  it.live("a run cancelled as its pause is being written ends cancelled", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(limitedOnce(60_000), { storage: faults.storage }));
      const pausing = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      onAppend(faults, (_stream, types) =>
        types.includes("run.paused")
          ? Effect.andThen(Deferred.succeed(pausing, undefined), Deferred.await(gate))
          : undefined,
      );
      const run = yield* nest.dispatch("echo", { message: "x" });
      yield* Deferred.await(pausing);
      const cancelling = yield* Effect.forkChild(run.cancel({ reason: "enough" }));
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(cancelling);
      assert.strictEqual(yield* stateOf(nest, run.id), "cancelled");
    }).pipe(Effect.scoped),
  );

  it.live("a store that does not answer once does not stop a run at a tool call", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      let failed = 0;
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          faults.reads = (reads) => ({
            ...reads,
            runs: {
              ...reads.runs,
              lease: (run) =>
                Effect.suspend(() => {
                  failed += 1;
                  return failed === 1 ? Effect.fail(busy("runs.lease")) : reads.runs.lease(run);
                }),
            },
          });
          return (yield* turn.callTool("list_schedules", {})).isError ? "refused" : "listed";
        }),
      );
      const nest = yield* open(nestOn(harness, { storage: faults.storage }));
      const run = yield* nest.dispatch("planner", { message: "x" });
      assert.strictEqual((yield* awaitRun(nest, run.id)).text, "listed");
      assert.isAbove(failed, 1);
      assert.strictEqual(harness.prompts.length, 1);
    }).pipe(Effect.scoped),
  );

  it.live("what a tool call had come to is kept when its turn is cancelled", () =>
    Effect.gen(function* () {
      const said = yield* Deferred.make<void>();
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          turn.emit({ type: "usage", inputTokens: 100, outputTokens: 20 });
          turn.emit({ type: "usage", contextUsed: 5 });
          turn.emit({ type: "tool.started", item: "t", kind: "execute", title: "Terminal" });
          turn.emit({ type: "tool.updated", item: "t", title: "make", input: { command: "make" } });
          turn.emit({ type: "tool.output.delta", item: "t", text: "compiling " });
          turn.emit({ type: "tool.output.delta", item: "t", text: "a.c" });
          turn.emit({ type: "message.delta", item: "m", text: "Building" });
          yield* Deferred.succeed(said, undefined);
          return yield* Effect.never;
        }),
      );
      const nest = yield* open(nestOn(harness));
      const run = yield* nest.dispatch("echo", { message: "build" });
      yield* Deferred.await(said);
      // Read meanwhile, the turn's usage is what both reports said.
      const read = Effect.map(nest.threads.timeline(run.thread), ({ runs }) => runs[0]);
      const live = yield* until(read, (now) => (now?.items.length ?? 0) > 1);
      assert.deepInclude(live?.usage, { inputTokens: 100, outputTokens: 20, contextUsed: 5 });
      yield* run.cancel();
      const ended = (yield* nest.export({ run: run.id })).find(
        ({ event }) => event.type === "tool.completed",
      );
      assert.deepInclude(ended?.event, {
        item: "t",
        title: "make",
        kind: "execute",
        status: "failed",
        input: { command: "make" },
        output: "compiling a.c",
      });
    }).pipe(Effect.scoped),
  );

  it.live("an attempt's start, refused once, is still recorded", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(echoing(), { storage: faults.storage }));
      failAppends(faults, "attempt.started");
      const run = yield* nest.dispatch("echo", { message: "once" });
      yield* awaitRun(nest, run.id);
      assert.include(typesOf(yield* nest.export({ run: run.id })), "attempt.started");
    }).pipe(Effect.scoped),
  );
});

describe("leases are given back", () => {
  it.live("a worker that closes gives back the outbox rows it was doing", () =>
    Effect.gen(function* () {
      const database = fresh();
      const faults = faulty(sqlite(database));
      yield* Effect.gen(function* () {
        const nest = yield* open(
          nestOn(limitedOnce(100), { storage: faults.storage, role: "worker" }),
        );
        const run = yield* nest.dispatch("echo", { message: "hello" });
        yield* until(stateOf(nest, run.id), (state) => state === "paused");
        // Its resume never gets written: the worker is in the middle of the row as it closes.
        onAppend(faults, (_stream, types) =>
          types.includes("run.resumed") ? Effect.never : undefined,
        );
        yield* until(faults.store!.outbox.list({ kind: "run.resume" }), (rows) =>
          rows.some((row) => row.lease !== undefined),
        );
      }).pipe(Effect.scoped);
      const reader = faulty(sqlite(database));
      yield* open(nestOn(echoing(), { storage: reader.storage, role: "client" }));
      const rows = yield* reader.store!.outbox.list({ kind: "run.resume" });
      assert.strictEqual(rows.length, 1);
      assert.isUndefined(rows[0]?.lease);
    }).pipe(Effect.scoped),
  );

  it.live(
    "a run cancelled where no worker holds it keeps no lease",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        // A worker in its own process, killed once its runs are running: its leases stay.
        const runs = JSON.parse(
          yield* Effect.promise(() => killedWorker("worker.ts", database, "300")),
        ) as { echo: string; writer: string };
        const reader = faulty(sqlite(database));
        const client = yield* open(nestOn(echoing(), { storage: reader.storage, role: "client" }));
        yield* until(
          reader.store!.runs.lease(runs.echo),
          (lease) => Option.isSome(lease) && lease.value.expiresAt < Date.now(),
        );
        yield* Option.getOrThrow(yield* client.runs.handle(runs.echo)).cancel({ reason: "enough" });
        assert.strictEqual(yield* stateOf(client, runs.echo), "cancelled");
        assert.isTrue(Option.isNone(yield* reader.store!.runs.lease(runs.echo)));
      }).pipe(Effect.scoped),
    20_000,
  );
});

describe("what is checked is checked where it is written", () => {
  it.live("a thread is not removed while a run of it is open, however late the run came", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const nest = yield* open(nestOn(echoing(), { storage: faults.storage, role: "client" }));
      const run = yield* nest.dispatch("echo", { message: "queued" });
      // What is read outside the transaction says no run is open: it is behind the store.
      faults.reads = (reads) => ({
        ...reads,
        runs: {
          ...reads.runs,
          list: () => Effect.succeed([]),
          count: () => Effect.succeed(0),
        },
      });
      const removed = yield* Effect.exit(nest.threads.remove(run.thread));
      assert.isTrue(Exit.isFailure(removed), "it removed a thread whose run is open");
      assert.match(String(removed), /has runs that have not ended/);
      faults.reads = (reads) => reads;
      assert.isTrue(Option.isSome(yield* nest.threads.read(run.thread)));
    }).pipe(Effect.scoped),
  );

  it.live("a child's outcome is not delivered to a thread archived since", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const gate = yield* Deferred.make<void>();
      const harness = scriptedEffect((turn) =>
        turn.instructions.includes("ROLE:lead")
          ? turn.callTool("delegate", { task: "later" }).pipe(Effect.as("started"))
          : Effect.as(Deferred.await(gate), "child done"),
      );
      const nest = yield* open(nestOn(harness, { storage: faults.storage }));
      const parent = yield* nest.dispatch("lead", { message: "go" });
      yield* awaitRun(nest, parent.id);
      const thread = { ...Option.getOrThrow(yield* faults.store!.threads.get(parent.thread)) };
      assert.isFalse(thread.archived);
      assert.lengthOf(yield* nest.runs.list({ parentRun: parent.id }), 1);
      yield* nest.threads.archive(parent.thread);
      // What is read outside the transaction still has it unarchived.
      faults.reads = (reads) => ({
        ...reads,
        threads: {
          ...reads.threads,
          get: (id) =>
            id === thread.id ? Effect.succeed(Option.some(thread)) : reads.threads.get(id),
        },
      });
      yield* Deferred.succeed(gate, undefined);
      yield* until(
        faults.store!.outbox.list({ kind: "child.notify" }),
        (rows) => rows.length === 0,
      );
      yield* until(faults.store!.outbox.list({ kind: "run.release" }), (rows) => rows.length === 0);
      const runs = yield* faults.store!.runs.list({ thread: parent.thread });
      assert.deepStrictEqual(
        runs.map((each) => each.id),
        [parent.id],
      );
    }).pipe(Effect.scoped),
  );

  it.live("two schedules at once cannot both pass maxSchedules", () =>
    Effect.gen(function* () {
      const faults = faulty(memory());
      const outcomes: Array<boolean> = [];
      const harness = scriptedEffect((turn) =>
        Effect.gen(function* () {
          if (!turn.instructions.includes("ROLE:planner")) {
            return "ok";
          }
          const at = new Date(Date.now() + 60_000).toISOString();
          for (const message of ["one", "two"]) {
            const outcome = yield* turn.callTool("schedule_run", { message, at });
            outcomes.push(outcome.isError);
          }
          return "planned";
        }),
      );
      const nest = yield* open(nestOn(harness, { storage: faults.storage }));
      // What is read outside a transaction has no schedules: it is behind the store.
      faults.reads = (reads) => ({
        ...reads,
        schedules: { ...reads.schedules, list: () => Effect.succeed([]) },
      });
      const run = yield* nest.dispatch("planner", { message: "plan" });
      yield* awaitRun(nest, run.id);
      faults.reads = (reads) => reads;
      assert.deepStrictEqual(outcomes, [false, true]);
      assert.strictEqual((yield* nest.schedules.list()).length, 1);
    }).pipe(Effect.scoped),
  );

  it.live(
    "a zombie worker that lost its lease cannot schedule_run or delete another worker's retain:run worktree",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const repo = repository({ "a.txt": "one\n" });
        const home = mkdtempSync(join(tmpdir(), "nest-zombie-home-"));

        const builder = Preset.make({
          name: "builder",
          instructions: "Build.",
          access: "workspace",
          onInterrupted: "resume",
          workspace: Workspace.worktree({
            repository: repo,
            directory: join(home, "worktrees"),
            retain: "run",
          }),
          toolkits: { schedules: {} },
        });

        const aStarted = yield* Deferred.make<void>();
        const aProceed = yield* Deferred.make<void>();
        const bStarted = yield* Deferred.make<string>();
        const bFinish = yield* Deferred.make<void>();
        let zombieScheduleResult: "pending" | "refused" | "succeeded" = "pending";

        // Worker A: stalls past its lease, then tries to call schedule_run and exits.
        const harnessA = scriptedEffect((turn) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(aStarted, undefined);
            yield* Deferred.await(aProceed);
            const res = yield* turn
              .callTool("schedule_run", {
                message: "from zombie",
                at: new Date(Date.now() + 60_000).toISOString(),
              })
              .pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    zombieScheduleResult = "refused";
                  }),
                ),
              );
            zombieScheduleResult = res.isError ? "refused" : "succeeded";
            return "from A";
          }),
        );
        // Worker B: recovers the run in its retain:run worktree and waits while A exits.
        const harnessB = scriptedEffect((turn) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(bStarted, turn.cwd);
            yield* Deferred.await(bFinish);
            return "from B";
          }),
        );

        const faultsA = faulty(sqlite(database));
        const nestA = yield* open(
          nestOn(harnessA, {
            presets: [builder],
            storage: faultsA.storage,
            role: "worker",
            lease: 400,
          }),
        );
        const run = yield* nestA.dispatch("builder", { message: "go" });
        yield* Deferred.await(aStarted);
        // A goes on as if it renewed its leases and still held the worker lease, so it stays a
        // true zombie until its own tool call or finish() checks the run lease.
        const aLease = Option.getOrThrow(yield* faultsA.store!.worker.holder);
        faultsA.patch = (tx) => ({
          ...tx,
          worker: {
            ...tx.worker,
            holder: Effect.succeed(Option.some({ ...aLease, expiresAt: tx.now + 60_000 })),
            renew: () => Effect.succeed(true),
          },
          runs: { ...tx.runs, renewLeases: () => Effect.succeed(0) },
        });
        yield* Effect.sleep("500 millis");
        const nestB = yield* open(
          nestOn(harnessB, {
            presets: [builder],
            storage: sqlite(database),
            role: "worker",
            lease: 5000,
          }),
        );
        const worktreeDir = yield* Deferred.await(bStarted);
        assert.isTrue(existsSync(worktreeDir));

        // Unblock Worker A: its schedule_run must fail/interrupt and its finish() must not delete B's worktree.
        yield* Deferred.succeed(aProceed, undefined);
        yield* Effect.sleep("300 millis");
        assert.strictEqual(
          zombieScheduleResult,
          "refused",
          "zombie schedule_run should be refused",
        );
        assert.deepStrictEqual(yield* nestB.schedules.list(), []);
        assert.isTrue(existsSync(worktreeDir), "zombie finish() deleted Worker B's worktree");
        assert.lengthOf(yield* nestB.workspaces.list(), 1);

        yield* Deferred.succeed(bFinish, undefined);
        assert.strictEqual((yield* awaitRun(nestB, run.id)).text, "from B");
      }).pipe(Effect.scoped),
    20_000,
  );
});

describe("recovery", () => {
  it.live(
    "a run whose worker stopped after resuming it, before its turn, is resumed whatever onInterrupted says",
    () =>
      Effect.gen(function* () {
        const database = fresh();
        const faults = faulty(sqlite(database));
        const id = yield* Effect.gen(function* () {
          const nest = yield* open(
            nestOn(limitedOnce(100), { storage: faults.storage, role: "worker" }),
          );
          const run = yield* nest.dispatch("reporter", { message: "go on" });
          yield* until(stateOf(nest, run.id), (state) => state === "paused");
          // It is resumed at its reset, and the worker stops before its next turn starts.
          onAppend(faults, (_stream, types) =>
            types.includes("attempt.started") ? Effect.never : undefined,
          );
          yield* until(stateOf(nest, run.id), (state) => state === "running");
          return run.id;
        }).pipe(Effect.scoped);
        const nest = yield* open(nestOn(echoing(), { storage: sqlite(database), role: "worker" }));
        assert.strictEqual((yield* awaitRun(nest, id)).text, "go on");
        const types = typesOf(yield* nest.export({ run: id }));
        assert.notInclude(types, "run.interrupted");
        assert.strictEqual(types.filter((type) => type === "turn.started").length, 2);
      }).pipe(Effect.scoped),
    20_000,
  );
});

describe("schedules", () => {
  it.live("a schedule made now fires now, not at the worker's next pass", () =>
    Effect.gen(function* () {
      // A long lease: the worker's passes are 5 seconds apart.
      const nest = yield* open(nestOn(echoing(), { role: "worker", lease: 60_000 }));
      yield* Effect.sleep("50 millis");
      yield* nest.schedules.create({ preset: "echo", message: "now", at: new Date() });
      yield* until(
        nest.runs.list({}),
        (runs) => runs.some((each) => each.origin.kind === "schedule"),
        "2 seconds",
      );
    }).pipe(Effect.scoped),
  );

  it.live("a schedule whose model is not there for now is tried again, not disabled", () =>
    Effect.gen(function* () {
      let signedIn = true;
      const found: Discovery = {
        installed: true,
        auth: "signed_in",
        models: [],
        source: "none",
      };
      const inner = echoing();
      const harness = Harness.define(
        Effect.map(Harness.build(inner.harness), (built) => ({
          ...built,
          discover: Effect.sync(() =>
            signedIn
              ? found
              : {
                  ...found,
                  auth: "signed_out" as const,
                  unavailable: { reason: "signed_out" as const, message: "Not signed in." },
                },
          ),
        })),
      );
      const nest = yield* open(
        layer({
          presets: [echo],
          providers: { s: harness },
          maxPause: 0,
          role: "worker",
        }),
      );
      // Made while the harness is signed in; it signs out before the schedule fires.
      yield* nest.schedules.create({
        preset: "echo",
        message: "later",
        at: new Date(Date.now() + 100),
      });
      signedIn = false;
      yield* nest.catalog({ refresh: true });
      yield* Effect.sleep("400 millis");
      const [still] = yield* nest.schedules.list();
      assert.isTrue(still?.enabled);
      signedIn = true;
      yield* nest.catalog({ refresh: true });
      yield* until(nest.runs.list({}), (runs) =>
        runs.some((each) => each.origin.kind === "schedule"),
      );
    }).pipe(Effect.scoped),
  );
});

describe("closing while a turn runs", () => {
  const harnesses = {
    acp: acp({ command: process.execPath, args: [FAKE_ACP], label: "Fake" }),
    pi: pi({
      command: process.execPath,
      args: [FAKE_PI],
      env: { FAKE_PI_DIR: mkdtempSync(join(tmpdir(), "nest-durability-pi-")) },
    }),
  };
  for (const [name, harness] of Object.entries(harnesses)) {
    it.live(
      `${name}: Nest closes at once, and leaves the run for the next worker`,
      () =>
        Effect.gen(function* () {
          const database = fresh();
          const id = yield* Effect.gen(function* () {
            const nest = yield* open(
              layer({
                presets: [echo],
                providers: { [name]: harness },
                model: { provider: name, model: "default" },
                storage: sqlite(database),
                role: "worker",
              }),
            );
            const run = yield* nest.dispatch("echo", { message: "wait" });
            yield* until(nest.runs.events(run.id), (events) =>
              typesOf(events).includes("turn.started"),
            );
            return run.id;
          }).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.die(new Error("Nest did not close in time.")),
            }),
          );
          // Its turn was cut off, not failed: its process stopped after the run did.
          const nest = yield* open(
            nestOn(echoing(), { storage: sqlite(database), role: "client" }),
          );
          assert.strictEqual(yield* stateOf(nest, id), "running");
        }).pipe(Effect.scoped),
      20_000,
    );
  }
});

describe("a row that does not decode", () => {
  it.live("is that run's trouble alone: the others run, and the worker goes on", () => {
    const file = fresh();
    const harness = scriptedEffect((turn) => Effect.succeed(lastLine(turn.prompt)));
    const logged: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      logged.push(String(message));
    });
    return Effect.gen(function* () {
      const { badRun, badThread, badRow, good } = yield* Effect.gen(function* () {
        const client = yield* open(nestOn(harness, { storage: sqlite(file), role: "client" }));
        const of = (message: string) => client.dispatch("echo", { message });
        return {
          badRun: yield* of("one"),
          badThread: yield* of("two"),
          badRow: yield* of("three"),
          good: yield* of("four"),
        };
      }).pipe(Effect.scoped);
      const db = new DatabaseSync(file);
      const damage = (table: string, id: string) =>
        db.prepare(`UPDATE ${table} SET doc = '{"id"' WHERE id = ?`).run(id);
      damage("runs", badRun.id);
      damage("threads", badThread.thread);
      db.prepare(
        `INSERT INTO outbox (id, kind, run_at, lease_expires_at, attempts, place, doc)
         VALUES ('out_bad', 'run.cancel', 0, 0, 0, 0, '[]')`,
      ).run();
      db.close();

      const nest = yield* open(nestOn(harness, { storage: sqlite(file), role: "worker" }));
      assert.strictEqual(
        yield* until(stateOf(nest, good.id), (s) => s === "succeeded"),
        "succeeded",
      );
      assert.strictEqual(
        yield* until(stateOf(nest, badRow.id), (s) => s === "succeeded"),
        "succeeded",
      );
      // Several passes later it still works, and has said of each only once what is wrong.
      for (const message of ["five", "six"]) {
        assert.strictEqual(
          (yield* Effect.flatMap(nest.dispatch("echo", { message }), (run) => run.await)).text,
          message,
        );
      }
      const saidOf = (id: string) =>
        logged.filter((line) => line.includes(id) && /is left (?:out|as it is)/.test(line)).length;
      assert.deepStrictEqual([badRun.id, badThread.id, "out_bad"].map(saidOf), [1, 1, 1]);
      assert.isFalse(logged.some((line) => line.includes("stops for good")));
      const error = yield* Effect.flip(nest.runs.read(badRun.id));
      assert.strictEqual(error.reason, "corrupt");
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
  });
});
