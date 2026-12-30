// Jobs: runs whose work is the host's code, in steps. What is checked here is what they are
// for: a finished step is never done again, whatever stopped the process; a job that waits holds
// nothing; and what it started ends with it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Preset from "@nest/core/Preset";
import { JobError } from "@nest/core/Errors";
import { HarnessError } from "@nest/core/Harness";
import * as Job from "@nest/core/Job";
import { MAX_ATTEMPTS } from "@nest/core/Jobs";
import type * as Nest from "@nest/core/Nest";
import type * as Store from "@nest/core/Store";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import { awaitRunWithin, lastLine, open, untilWithin } from "./helpers.ts";

const Script = Schema.Struct({ lines: Schema.Array(Schema.String) });
const writer = Preset.make({ name: "writer", instructions: "ROLE:writer", result: Script });
const echo = Preset.make({ name: "echo", instructions: "ROLE:echo" });

const harness = scriptedEffect((turn) =>
  Effect.gen(function* () {
    const said = lastLine(turn.prompt);
    if (said.startsWith("slow")) {
      yield* Effect.never;
    }
    if (turn.instructions.includes("ROLE:writer")) {
      yield* turn.callTool("submit_result", { lines: [said] });
      return "written";
    }
    return said.startsWith("fail")
      ? yield* new HarnessError({ kind: "cancelled", harness: "s", reason: "failed" })
      : said;
  }),
);

const fresh = () => join(mkdtempSync(join(tmpdir(), "nest-jobs-")), "nest.db");

const nestOn = (jobs: ReadonlyArray<Preset.Any>, options: Partial<Nest.Options> = {}) =>
  layer({
    presets: [writer, echo],
    jobs,
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
    lease: 1000,
    ...options,
  });

/** A Nest whose process the test ends: `stop` closes it. */
const process_ = (nest: ReturnType<typeof nestOn>) =>
  Effect.gen(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (made) =>
      Scope.close(made, Exit.void),
    );
    return {
      nest: yield* open(nest).pipe(Scope.provide(scope)),
      stop: Scope.close(scope, Exit.void),
    };
  });

const until = untilWithin("10 seconds");

const read = (nest: Nest.Nest["Service"], id: string) =>
  Effect.map(nest.runs.read(id), (run) => Option.getOrThrow(run));

const reach = (nest: Nest.Nest["Service"], id: string, state: Store.Run["state"]) =>
  until(read(nest, id), (run) => run.state === state);

const awaitRun = awaitRunWithin("10 seconds");

/** The request a run waits for, once it has one. */
const asked = (nest: Nest.Nest["Service"], run: string) =>
  Effect.map(
    until(nest.requests.list({ run }), (requests) => requests.length > 0),
    ([request]) => {
      assert(request !== undefined);
      return request;
    },
  );

const typesOf = (nest: Nest.Nest["Service"], run: string) =>
  Effect.map(nest.export({ run }), (events) => events.map(({ event }) => event.type));

const VERDICT = { questions: [{ id: "verdict", prompt: "Publish it?" }] };
const saying = (verdict: string) => ({ answers: { verdict } });

/** Counts what is done, by name. */
const counter = () => {
  const counts = new Map<string, number>();
  return {
    count: (name: string) =>
      Effect.sync(() => {
        const next = (counts.get(name) ?? 0) + 1;
        counts.set(name, next);
        return next;
      }),
    of: (name: string) => counts.get(name) ?? 0,
  };
};

describe("a job's run", () => {
  it.live("does its steps and hands out work, and gives what its code gave", () =>
    Effect.gen(function* () {
      const produce = Job.make({
        name: "produce",
        data: Schema.Struct({ channel: Schema.String }),
        runData: Schema.Struct({ piece: Schema.String }),
        run: (job) =>
          Effect.gen(function* () {
            const script = yield* job.delegate("write", writer, { message: job.runData.piece });
            const video = yield* job.step("render", ({ attempt }) =>
              Effect.succeed({ file: `${script.output.lines.join()}.mp4`, attempt }),
            );
            return { ...video, channel: job.data.channel, asked: job.message };
          }),
      });
      const nest = yield* open(nestOn([produce]));
      const run = yield* nest.dispatch(produce, {
        message: "Make it",
        data: { channel: "news" },
        runData: { piece: "cats" },
      });
      const result = yield* run.await;
      assert.deepStrictEqual(result.output, {
        file: "cats.mp4",
        attempt: 1,
        channel: "news",
        asked: "Make it",
      });
      assert.isUndefined(result.model);
      const [child] = yield* nest.runs.children(run.id);
      assert.strictEqual(child?.preset, "writer");
      assert.strictEqual(child?.rootRun, run.id);
      // A chat shows the steps, each with what it came to, and the run of the one that was handed out.
      const timeline = yield* nest.threads.timeline(run.thread);
      assert.strictEqual(timeline.status, "idle");
      assert.deepStrictEqual(
        timeline.runs[0]?.items.map((item) =>
          item.kind === "step" ? [item.step.name, item.step.kind, item.step.status] : item.kind,
        ),
        [
          ["write", "delegate", "completed"],
          ["render", "step", "completed"],
        ],
      );
      const [write] = timeline.runs[0]?.items ?? [];
      assert.strictEqual(write?.kind === "step" ? write.step.run : undefined, child?.id);
    }).pipe(Effect.scoped),
  );

  it.live("works on several things at once, each going on as soon as it may", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const order: Array<string> = [];
      const both = Job.make({
        name: "both",
        run: (job) =>
          Effect.all(
            [
              job.step("long", Effect.as(Deferred.await(gate), "long")),
              Effect.flatMap(job.delegate("one", echo, { message: "one" }), ({ output }) =>
                job.step(
                  "after",
                  Effect.sync(() => `${output}, ${order.push("after")}`),
                ),
              ),
              Effect.flatMap(job.ask("ask", VERDICT), (answer) =>
                job.step(
                  "answered",
                  Effect.sync(() => order.push(answer.status)),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          ),
      });
      const nest = yield* open(nestOn([both]));
      const run = yield* nest.dispatch(both, { message: "go" });
      // The long step holds the run here, and what waits beside it goes on all the same.
      yield* until(
        Effect.sync(() => order),
        () => order.length === 1,
      );
      const request = yield* asked(nest, run.id);
      yield* nest.requests.answer(request.id, saying("yes"));
      yield* until(
        Effect.sync(() => order),
        () => order.length === 2,
      );
      yield* Deferred.succeed(gate, undefined);
      assert.deepStrictEqual((yield* run.await).output, ["long", "one, 1", 2]);
      assert.notInclude(yield* typesOf(nest, run.id), "run.waiting");
    }).pipe(Effect.scoped),
  );

  // Good test. Caught: a wait nobody observed kept its children's place.
  it.live("starts runs at once and waits for them all, with one place for every run", () =>
    Effect.gen(function* () {
      const fan = Job.make({
        name: "fan",
        run: (job) =>
          Effect.map(
            Effect.forEach(
              ["a", "b", "c"],
              (each) => job.delegate(`echo-${each}`, "echo", { message: each }),
              { concurrency: "unbounded" },
            ),
            (results) => results.map(({ text }) => text),
          ),
      });
      const nest = yield* open(nestOn([fan], { maxConcurrentRuns: 1 }));
      const run = yield* nest.dispatch(fan, { message: "go" });
      assert.deepStrictEqual((yield* awaitRun(nest, run.id)).output, ["a", "b", "c"]);
      assert.strictEqual((yield* nest.runs.children(run.id)).length, 3);
    }).pipe(Effect.scoped),
  );
});

describe("a step that fails", () => {
  it.live("gives the same reason when the code runs again", () =>
    Effect.gen(function* () {
      const reasonOf = <A>(step: Effect.Effect<A, JobError>) =>
        Effect.map(Effect.flip(step), ({ reason }) => reason);
      const seen: Array<string> = [];
      const picky = Job.make({
        name: "picky",
        run: (job) =>
          Effect.gen(function* () {
            seen.push(
              yield* reasonOf(
                job.step(
                  "odd",
                  Effect.succeed(() => 1),
                ),
              ),
            );
            // Long enough that the run lets go of the code on a busy machine too.
            yield* job.sleep("rest", "300 millis");
          }),
      });
      const nest = yield* open(nestOn([picky]));
      yield* awaitRun(nest, (yield* nest.dispatch(picky, { message: "go" })).id);
      assert.deepStrictEqual(seen, ["not_json", "not_json"]);
    }).pipe(Effect.scoped),
  );

  it.live("says of a time that cannot be waited for that it is none", () =>
    Effect.gen(function* () {
      const detailOf = <A>(step: Effect.Effect<A, JobError>) =>
        Effect.map(Effect.flip(step), ({ step: name, detail }) => `${name}: ${detail}`);
      const late = Job.make({
        name: "late",
        run: (job) =>
          Effect.all([
            detailOf(job.ask("ask", { ...VERDICT, timeout: "Infinity" })),
            detailOf(job.sleep("sleep", 1e300)),
            detailOf(job.sleep("date", new Date(Number.NaN))),
            detailOf(job.wait("wait", { signal: "x", timeout: "soon" as "1 day" })),
          ]),
      });
      const nest = yield* open(nestOn([late]));
      const run = yield* awaitRun(nest, (yield* nest.dispatch(late, { message: "go" })).id);
      const noTimeout = "its timeout is no length of time that can be waited.";
      assert.deepStrictEqual(run.output, [
        `ask: ${noTimeout}`,
        "sleep: it is no time to wait for.",
        "date: it is no time to wait for.",
        `wait: ${noTimeout}`,
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("waiting for a person", () => {
  it.live("holds no place and no lease, and goes on with the answer", () =>
    Effect.gen(function* () {
      const did = counter();
      const publish = Job.make({
        name: "publish",
        run: (job) =>
          Effect.gen(function* () {
            yield* did.count("code");
            yield* job.step("render", did.count("render"));
            const answer = yield* job.ask("review", { title: "The cut", ...VERDICT });
            return answer.status === "answered" ? answer : "no";
          }),
      });
      const nest = yield* open(nestOn([publish], { maxConcurrentRuns: 1 }));
      const run = yield* nest.dispatch(publish, { message: "go" });
      const waiting = yield* reach(nest, run.id, "waiting");
      const request = yield* asked(nest, run.id);
      assert.deepStrictEqual(waiting.waiting?.requests, [request.id]);
      assert.deepStrictEqual(request.payload, { id: "review", title: "The cut", ...VERDICT });
      const thread = Option.getOrThrow(yield* nest.threads.read(run.thread)).thread;
      assert.strictEqual(thread.status, "waiting_question");
      assert.strictEqual((yield* nest.threads.timeline(run.thread)).status, "waiting_question");
      // The one place there is, is free.
      assert.strictEqual((yield* (yield* nest.dispatch(echo, { message: "hi" })).await).text, "hi");
      yield* nest.requests.answer(request.id, saying("yes"), {
        actor: { kind: "user", id: "ada" },
      });
      assert.deepStrictEqual((yield* awaitRun(nest, run.id)).output, {
        status: "answered",
        answers: { verdict: "yes" },
        by: { kind: "user", id: "ada" },
      });
      assert.strictEqual(did.of("render"), 1);
      assert.strictEqual(did.of("code"), 2);
    }).pipe(Effect.scoped),
  );

  it.live("outlives the process that asked, and is answered from another", () =>
    Effect.gen(function* () {
      const database = fresh();
      const did = counter();
      const publish = Job.make({
        name: "publish",
        run: (job) =>
          Effect.gen(function* () {
            yield* job.step("render", did.count("render"));
            const answer = yield* job.ask("review", VERDICT);
            return `${answer.status} ${yield* job.step("publish", did.count("publish"))}`;
          }),
      });
      const first = yield* process_(nestOn([publish], { storage: sqlite(database) }));
      const run = yield* first.nest.dispatch(publish, { message: "go" });
      yield* reach(first.nest, run.id, "waiting");
      yield* first.stop;
      // A client answers while nobody works.
      const client = yield* open(nestOn([publish], { storage: sqlite(database), role: "client" }));
      const request = yield* asked(client, run.id);
      yield* client.requests.answer(request.id, { answers: {}, cancelled: true });
      yield* open(nestOn([publish], { storage: sqlite(database) }));
      assert.strictEqual((yield* awaitRun(client, run.id)).output, "declined 1");
      assert.strictEqual(did.of("render"), 1);
    }).pipe(Effect.scoped),
  );

  it.live("ends at its timeout, and takes no answer after it", () =>
    Effect.gen(function* () {
      const publish = Job.make({
        name: "publish",
        run: (job) => Effect.map(job.ask("review", { ...VERDICT, timeout: 150 }), (a) => a.status),
      });
      const nest = yield* open(nestOn([publish]));
      const run = yield* nest.dispatch(publish, { message: "go" });
      const request = yield* asked(nest, run.id);
      assert.strictEqual((yield* awaitRun(nest, run.id)).output, "timed_out");
      const late = yield* Effect.exit(nest.requests.answer(request.id, saying("yes")));
      assert.isTrue(Exit.isFailure(late));
    }).pipe(Effect.scoped),
  );
});

describe("waiting for a time", () => {
  it.live("sleeps with nothing running, across a restart too", () =>
    Effect.gen(function* () {
      const database = fresh();
      const nap = Job.make({
        name: "nap",
        run: (job) =>
          Effect.gen(function* () {
            const from = yield* job.step(
              "from",
              Effect.sync(() => Date.now()),
            );
            yield* job.sleep("rest", 400);
            return Date.now() - from;
          }),
      });
      const first = yield* process_(nestOn([nap], { storage: sqlite(database) }));
      const run = yield* first.nest.dispatch(nap, { message: "go" });
      const waiting = yield* reach(first.nest, run.id, "waiting");
      assert.isString(waiting.waiting?.until);
      const { thread } = Option.getOrThrow(yield* first.nest.threads.read(run.thread));
      assert.strictEqual(thread.status, "waiting");
      yield* first.stop;
      const second = yield* open(nestOn([nap], { storage: sqlite(database) }));
      const slept = (yield* awaitRun(second, run.id)).output;
      assert.isAtLeast(Number(slept), 400);
    }).pipe(Effect.scoped),
  );
});

describe("a process that stops", () => {
  /** A job whose second step stops its process the first `stops` times. */
  const cutting = (
    did: ReturnType<typeof counter>,
    reached: Deferred.Deferred<void>,
    onInterrupted: Preset.OnInterrupted,
  ) =>
    Job.make({
      name: "cut",
      run: (job) =>
        Effect.gen(function* () {
          yield* job.step("first", did.count("first"));
          return yield* job
            .step(
              "second",
              ({ attempt }) =>
                Effect.gen(function* () {
                  yield* did.count("second");
                  if (attempt === 1) {
                    yield* Deferred.succeed(reached, undefined);
                    yield* Effect.never;
                  }
                  return `attempt ${attempt}`;
                }),
              { onInterrupted },
            )
            .pipe(
              Effect.catchIf(
                (error) => error.reason === "interrupted",
                () => Effect.succeed("caught"),
              ),
            );
        }),
    });

  const acrossRestart = (onInterrupted: Preset.OnInterrupted) =>
    Effect.gen(function* () {
      const database = fresh();
      const did = counter();
      const reached = yield* Deferred.make<void>();
      const job = cutting(did, reached, onInterrupted);
      const first = yield* process_(nestOn([job], { storage: sqlite(database) }));
      const run = yield* first.nest.dispatch(job, { message: "go" });
      yield* Deferred.await(reached);
      yield* first.stop;
      const second = yield* open(nestOn([job], { storage: sqlite(database) }));
      return { did, output: (yield* awaitRun(second, run.id)).output };
    });

  it.live("a finished step is not done again, and the one cut off is", () =>
    Effect.gen(function* () {
      const { did, output } = yield* acrossRestart("resume");
      assert.strictEqual(output, "attempt 2");
      assert.strictEqual(did.of("first"), 1);
      assert.strictEqual(did.of("second"), 2);
    }).pipe(Effect.scoped),
  );

  it.live("a step that must not be done twice fails instead, and the job may go on", () =>
    Effect.gen(function* () {
      const { did, output } = yield* acrossRestart("report");
      assert.strictEqual(output, "caught");
      assert.strictEqual(did.of("second"), 1);
    }).pipe(Effect.scoped),
  );

  it.live("a step that stops its process each time is given up on", () =>
    Effect.gen(function* () {
      const database = fresh();
      const did = counter();
      const crash = Job.make({
        name: "crash",
        run: (job) => job.step("crash", Effect.andThen(did.count("crash"), Effect.never)),
      });
      let id: string | undefined;
      for (let time = 1; time <= MAX_ATTEMPTS; time++) {
        const one = yield* process_(nestOn([crash], { storage: sqlite(database) }));
        id ??= (yield* one.nest.dispatch(crash, { message: "go" })).id;
        yield* until(
          Effect.sync(() => did.of("crash")),
          (count) => count === time,
        );
        yield* one.stop;
      }
      const last = yield* open(nestOn([crash], { storage: sqlite(database) }));
      const exit = yield* Effect.flip(awaitRun(last, id ?? ""));
      assert.strictEqual(exit._tag, "JobError");
      assert.include(exit.message, `${MAX_ATTEMPTS} times`);
      assert.strictEqual(did.of("crash"), MAX_ATTEMPTS);
    }).pipe(Effect.scoped),
  );

  it.live("a run it started and a question it asked are waited for, not begun again", () =>
    Effect.gen(function* () {
      const database = fresh();
      const reached = yield* Deferred.make<void>();
      let blocks = true;
      const mixed = Job.make({
        name: "mixed",
        run: (job) =>
          Effect.all(
            [
              Effect.map(job.delegate("child", echo, { message: "hello" }), ({ text }) => text),
              Effect.map(job.ask("review", VERDICT), ({ status }) => status),
              job.step(
                "busy",
                Effect.suspend(() =>
                  blocks
                    ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
                    : Effect.succeed("free"),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          ),
      });
      const first = yield* process_(nestOn([mixed], { storage: sqlite(database) }));
      const run = yield* first.nest.dispatch(mixed, { message: "go" });
      yield* Deferred.await(reached);
      const request = yield* asked(first.nest, run.id);
      yield* until(first.nest.runs.children(run.id), (children) => children.length === 1);
      yield* first.stop;
      blocks = false;
      const second = yield* open(nestOn([mixed], { storage: sqlite(database) }));
      yield* reach(second, run.id, "waiting");
      assert.deepStrictEqual(
        (yield* second.requests.list({ run: run.id })).map(({ id }) => id),
        [request.id],
      );
      yield* second.requests.answer(request.id, saying("yes"));
      assert.deepStrictEqual((yield* awaitRun(second, run.id)).output, [
        "hello",
        "answered",
        "free",
      ]);
      assert.strictEqual((yield* second.runs.children(run.id)).length, 1);
    }).pipe(Effect.scoped),
  );
});

describe("failures", () => {
  it.live("what a step or the code throws fails the run, said in its error", () =>
    Effect.gen(function* () {
      const inStep = Job.make({
        name: "in-step",
        run: (job) => job.step("render", Effect.fail(new Error("no disk"))),
      });
      const inCode = Job.make({ name: "in-code", run: () => Effect.die(new Error("a bug")) });
      const nest = yield* open(nestOn([inStep, inCode]));
      const step = yield* Effect.flip((yield* nest.dispatch(inStep, { message: "go" })).await);
      assert.instanceOf(step, JobError);
      assert.include(step.message, 'Step "render" failed: no disk');
      const code = yield* Effect.flip((yield* nest.dispatch(inCode, { message: "go" })).await);
      assert.include(code.message, "The job failed: a bug");
    }).pipe(Effect.scoped),
  );

  it.live("a failure that was caught is the same when the code comes to it again", () =>
    Effect.gen(function* () {
      const did = counter();
      const seen: Array<string> = [];
      const careful = Job.make({
        name: "careful",
        run: (job) =>
          Effect.gen(function* () {
            const caught = yield* Effect.flip(
              job.step("try", Effect.andThen(did.count("try"), Effect.fail(new Error("no")))),
            );
            const child = yield* Effect.flip(job.delegate("child", echo, { message: "fail" }));
            seen.push(caught.message);
            yield* job.ask("then", VERDICT);
            return child.message;
          }),
      });
      const nest = yield* open(nestOn([careful]));
      const run = yield* nest.dispatch(careful, { message: "go" });
      yield* reach(nest, run.id, "waiting");
      yield* nest.requests.answer((yield* asked(nest, run.id)).id, saying("ok"));
      const { output } = yield* awaitRun(nest, run.id);
      assert.include(String(output), 'Step "child" failed: run run_');
      assert.strictEqual(did.of("try"), 1);
      assert.strictEqual(new Set(seen).size, 1);
    }).pipe(Effect.scoped),
  );

  it.live("a name used twice, and a value that is not JSON, are said", () =>
    Effect.gen(function* () {
      const twice = Job.make({
        name: "twice",
        run: (job) =>
          Effect.andThen(job.step("same", Effect.succeed(1)), job.step("same", Effect.succeed(2))),
      });
      const date = Job.make({
        name: "date",
        run: (job) => job.step("when", Effect.succeed({ at: [new Date()] })),
      });
      const nest = yield* open(nestOn([twice, date]));
      const same = yield* Effect.flip((yield* nest.dispatch(twice, { message: "go" })).await);
      assert.strictEqual(same._tag === "JobError" ? same.reason : "", "duplicate_step");
      const when = yield* Effect.flip((yield* nest.dispatch(date, { message: "go" })).await);
      assert.include(when.message, "it.at[0] is a Date");
    }).pipe(Effect.scoped),
  );
});

describe("the error of a run a job started", () => {
  it.live("has the run and its own error, or why it was refused, after a restart too", () =>
    Effect.gen(function* () {
      const seen: Array<JobError> = [];
      const careful = Job.make({
        name: "careful",
        run: (job) =>
          Effect.gen(function* () {
            const failed = yield* Effect.flip(job.delegate("fails", echo, { message: "fail" }));
            const refused = yield* Effect.flip(
              job.delegate("refused", echo, {
                message: "go",
                model: { provider: "nobody", model: "none" },
              }),
            );
            seen.push(failed, refused);
            yield* job.ask("then", VERDICT);
          }),
      });
      const nest = yield* open(nestOn([careful]));
      const run = yield* nest.dispatch(careful, { message: "go" });
      yield* reach(nest, run.id, "waiting");
      yield* nest.requests.answer((yield* asked(nest, run.id)).id, saying("ok"));
      yield* awaitRun(nest, run.id);
      const [child] = yield* nest.runs.children(run.id);
      // The first two as they failed, the rest as the store gave them back.
      assert.isAtLeast(seen.length, 4);
      seen.forEach((error, index) => {
        if (index % 2 === 0) {
          assert.strictEqual(error.run, child?.id);
          assert.deepStrictEqual(error.error, child?.error);
          assert.isString(error.error?._tag);
        } else {
          assert.isUndefined(error.run);
          assert.strictEqual(error.error?._tag, "InvalidDispatch");
          assert.strictEqual(error.error?.reason, "unknown_provider");
        }
      });
    }).pipe(Effect.scoped),
  );
});

describe("a cancel", () => {
  it.live("stops the step at work and the runs it started", () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      const busy = Job.make({
        name: "busy",
        run: (job) =>
          Effect.all(
            [
              job.delegate("child", echo, { message: "slow" }),
              job.step(
                "work",
                Effect.onInterrupt(Effect.never, () => Deferred.succeed(stopped, undefined)),
              ),
            ],
            { concurrency: "unbounded" },
          ),
      });
      const nest = yield* open(nestOn([busy]));
      const run = yield* nest.dispatch(busy, { message: "go" });
      const [child] = yield* until(nest.runs.children(run.id), (c) => c[0]?.state === "running");
      assert.isFalse(yield* run.interrupt());
      yield* run.cancel();
      yield* Deferred.await(stopped);
      assert.strictEqual((yield* read(nest, run.id)).state, "cancelled");
      yield* reach(nest, child?.id ?? "", "cancelled");
    }).pipe(Effect.scoped),
  );

  it.live("ends one that waits, and its question with it", () =>
    Effect.gen(function* () {
      const ask = Job.make({ name: "ask", run: (job) => job.ask("review", VERDICT) });
      const nest = yield* open(nestOn([ask]));
      const run = yield* nest.dispatch(ask, { message: "go" });
      yield* reach(nest, run.id, "waiting");
      yield* run.cancel();
      assert.strictEqual((yield* read(nest, run.id)).state, "cancelled");
      assert.strictEqual((yield* nest.requests.list({ run: run.id })).length, 0);
    }).pipe(Effect.scoped),
  );
});

describe("what a job no longer waits for", () => {
  it.live("ends with the job, whether it succeeded or failed", () =>
    Effect.gen(function* () {
      const limited = Job.make({
        name: "limited",
        run: (job) =>
          Effect.raceFirst(
            Effect.as(job.delegate("work", echo, { message: "slow" }), "done"),
            Effect.as(job.sleep("limit", "300 millis"), "limit"),
          ),
      });
      const broken = Job.make({
        name: "broken",
        run: (job) =>
          Effect.all(
            [
              job.delegate("work", echo, { message: "slow" }),
              Effect.andThen(
                job.sleep("a while", "300 millis"),
                job.step("break", Effect.fail(new Error("no"))),
              ),
            ],
            { concurrency: "unbounded" },
          ),
      });
      const nest = yield* open(nestOn([limited, broken]));
      for (const [job, state] of [
        ["limited", "succeeded"],
        ["broken", "failed"],
      ] as const) {
        const run = yield* nest.dispatch(job, { message: "go" });
        yield* reach(nest, run.id, state);
        const [child] = yield* nest.runs.children(run.id);
        const ended = yield* reach(nest, child?.id ?? "", "cancelled");
        assert.strictEqual(ended.cancelReason, "parent_ended");
      }
    }).pipe(Effect.scoped),
  );

  it.live("does not hold up a branch between its steps", () =>
    Effect.gen(function* () {
      const quick = Job.make({
        name: "quick",
        run: (job) =>
          Effect.all(
            [
              Effect.gen(function* () {
                yield* job.delegate("fast", echo, { message: "fast" });
                for (let index = 0; index < 200; index++) {
                  yield* job.step(`step ${index}`, Effect.succeed(index));
                }
              }),
              job.delegate("slow", echo, { message: "slow" }),
            ],
            { concurrency: "unbounded" },
          ),
      });
      const nest = yield* open(nestOn([quick]));
      const run = yield* nest.dispatch(quick, { message: "go" });
      yield* until(typesOf(nest, run.id), (types) => types.includes("run.waiting"));
      // Suspended once, with nothing left to do but wait: every step was done before.
      const steps = (yield* typesOf(nest, run.id)).filter((type) => type === "step.completed");
      assert.strictEqual(steps.length, 201);
      yield* run.cancel();
    }).pipe(Effect.scoped),
  );
});

describe("a job by its name", () => {
  it.live("is dispatched once for an idempotency key, and refuses what only a model takes", () =>
    Effect.gen(function* () {
      const did = counter();
      const tick = Job.make({
        name: "tick",
        runData: Schema.Struct({ piece: Schema.String }),
        run: (job) => Effect.as(did.count("tick"), job.runData.piece),
      });
      const nest = yield* open(nestOn([tick]));
      const given = { message: "go", runData: { piece: "a" }, idempotencyKey: "one" };
      const run = yield* nest.dispatch(tick, given);
      yield* run.await;
      assert.strictEqual((yield* nest.dispatch(tick, given)).id, run.id);
      assert.strictEqual(did.of("tick"), 1);
      const refused = yield* Effect.flip(
        nest.dispatch(tick, { ...given, model: { provider: "s", model: "default" } }),
      );
      assert.include(refused.message, "tick is a job");
      const missing = yield* Effect.flip(nest.dispatch(tick, { message: "go" }));
      assert.strictEqual(
        missing._tag === "InvalidDispatch" ? missing.reason : "",
        "invalid_run_data",
      );
      const steered = yield* Effect.flip(run.steer("faster"));
      assert.include(steered.message, "tick is a job");
    }).pipe(Effect.scoped),
  );

  it.live("is run by a schedule", () =>
    Effect.gen(function* () {
      const tick = Job.make({ name: "tick", run: (job) => Effect.succeed(job.message) });
      const nest = yield* open(nestOn([tick]));
      yield* nest.schedules.create({ preset: "tick", message: "now", at: Date.now() + 50 });
      const [run] = yield* until(
        nest.runs.list({ job: "tick" }),
        ([first]) => first?.state === "succeeded",
      );
      assert.strictEqual(run?.output, "now");
      assert.strictEqual(run?.origin.kind, "schedule");
    }).pipe(Effect.scoped),
  );

  it.live("holds what it starts to what it was given itself", () =>
    Effect.gen(function* () {
      const builder = Preset.make({ name: "builder", instructions: "ROLE:echo", access: "full" });
      const build = Job.make({
        name: "build",
        run: (job) =>
          Effect.map(job.delegate("make", builder, { message: "made" }), ({ run }) => run),
      });
      const nest = yield* open(nestOn([build], { presets: [builder] }));
      const run = yield* nest.dispatch(build, {
        message: "go",
        ceiling: {
          level: "read",
          network: false,
          shell: false,
          enforce: "strict",
          permissions: "ask",
          toolkits: [],
        },
      });
      const { output } = yield* awaitRun(nest, run.id);
      const [made] = yield* nest.runs.children(run.id);
      assert.strictEqual(made?.id, output);
      assert.strictEqual(made?.state, "succeeded");
      assert.strictEqual(made?.ceiling?.level, "read");
      assert.strictEqual(made?.permissions, "ask");
      assert.strictEqual(made?.depth, 1);
    }).pipe(Effect.scoped),
  );
});

describe("what a job hands out", () => {
  it.live("needs no preset: options alone, with a typed result, and one without a name", () =>
    Effect.gen(function* () {
      const Count = Schema.Struct({ count: Schema.Number });
      const counting = Preset.make({ instructions: "ROLE:count", result: Count });
      const did: Array<ReadonlyArray<string>> = [];
      const counts = scriptedEffect((turn) =>
        Effect.gen(function* () {
          did.push([turn.model ?? "default", turn.instructions]);
          if (turn.output === undefined && lastLine(turn.prompt) === "plain") {
            return "said";
          }
          yield* turn.callTool("submit_result", { count: lastLine(turn.prompt).length });
          return "counted";
        }),
      );
      const tally = Job.make({
        name: "tally",
        run: (job) =>
          Effect.gen(function* () {
            const alone = yield* job.delegate("alone", {
              message: "four",
              model: { provider: "s", model: "deep" },
              result: Count,
            });
            const unnamed = yield* job.delegate("unnamed", counting, { message: "three" });
            const over = yield* job.delegate("over", echo, { message: "six", result: Count });
            const text = yield* job.delegate("text", { message: "plain" });
            const said: string = text.output;
            return [alone.output.count + 1, unnamed.output.count, over.output.count, said];
          }),
      });
      const nest = yield* open(nestOn([tally], { providers: { s: counts.harness } }));
      const run = yield* nest.dispatch(tally, { message: "go" });
      assert.deepStrictEqual((yield* awaitRun(nest, run.id)).output, [5, 5, 3, "said"]);
      assert.deepStrictEqual(
        did.map(([model]) => model),
        ["deep", "default", "default", "default"],
      );
      assert.include(did[1]?.[1], "ROLE:count");
      assert.deepStrictEqual(
        (yield* nest.runs.children(run.id)).map(({ preset }) => preset),
        [undefined, undefined, "echo", undefined],
      );
    }).pipe(Effect.scoped),
  );

  it.live("is refused as a dispatch is, and says why in the step's failure", () =>
    Effect.gen(function* () {
      const lost = Job.make({
        name: "lost",
        run: (job) =>
          Effect.map(
            Effect.all([
              Effect.flip(job.delegate("nobody", "nobody", { message: "hi" })),
              Effect.flip(
                job.delegate("nowhere", {
                  message: "hi",
                  model: { provider: "x", model: "default" },
                }),
              ),
            ]),
            (errors) => errors.map(({ message }) => message),
          ),
      });
      const nest = yield* open(nestOn([lost]));
      const run = yield* nest.dispatch(lost, { message: "go" });
      const [nobody, nowhere] = (yield* awaitRun(nest, run.id)).output as ReadonlyArray<string>;
      assert.include(nobody, 'There is no preset or job "nobody"');
      assert.include(nowhere, 'Nest has no provider "x"');
      assert.strictEqual((yield* nest.runs.children(run.id)).length, 0);
    }).pipe(Effect.scoped),
  );
});
