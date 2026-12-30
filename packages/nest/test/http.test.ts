import { randomUUID } from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { AttachmentError } from "@nest/core/Attachments";
import { CheckpointError } from "@nest/core/Checkpoints";
import { HarnessError } from "@nest/core/Harness";
import { WorkspaceError } from "@nest/core/Workspace";
import * as Errors from "@nest/core/Errors";
import * as Http from "@nest/core/Http";
import * as Nest from "@nest/core/Nest";
import { scriptedEffect } from "../src/testing.ts";
import { PROJECT, readJson, serveApp, projectLayer, lastLine, untilWithin } from "./helpers.ts";

const harness = scriptedEffect((turn) => {
  const command = lastLine(turn.prompt);
  if (command === "wait") {
    return Effect.as(Effect.sleep("200 millis"), "waited");
  }
  if (command === "ask") {
    return Effect.map(turn.ask({ kind: "edit", title: "Edit it" }), (decision) =>
      decision === undefined ? "released" : decision.outcome,
    );
  }
  if (command === "question") {
    return Effect.map(
      turn.question({
        title: "Pick one",
        questions: [
          {
            id: "color",
            prompt: "Favorite color?",
            options: [
              { id: "red", label: "Red" },
              { id: "blue", label: "Blue" },
            ],
          },
        ],
      }),
      (answer) =>
        answer === undefined
          ? "none"
          : answer.cancelled
            ? "cancelled"
            : String(answer.answers.color),
    );
  }
  if (command === "deltas") {
    turn.say("a");
    turn.say("b");
    turn.say("c");
    return Effect.as(Effect.sleep("50 millis"), "abc");
  }
  if (command === "limit") {
    return Effect.fail(
      new HarnessError({
        kind: "usage_limit",
        harness: "s",
        reason: "failed",
        cause: new Error("429 from /Users/me/.claude/stderr.log"),
      }),
    );
  }
  if (command === "verdict") {
    return Effect.gen(function* () {
      const wrong = yield* turn.callTool("submit_result", { verdict: "maybe" });
      assert.isTrue(wrong.isError);
      yield* turn.callTool("submit_result", { verdict: "approve" });
      return "Looks good.";
    });
  }
  return Effect.succeed(command);
});

const nest = projectLayer({
  root: PROJECT,
  config: {
    providers: { s: harness.harness },
    model: { provider: "s", model: "default" },
    maxPause: 0,
  },
});

/** An app's own route: the handler gets the `Nest`. */
const own = HttpRouter.add(
  "GET",
  "/presets",
  Effect.gen(function* () {
    const { presets } = yield* Nest.Nest;
    return HttpServerResponse.jsonUnsafe([...presets.keys()]);
  }),
);

// Authentication is security.test.ts's: these requests are a trusted host's.
const app = Layer.mergeAll(Http.routes({ token: false, allowedHosts: ["nest"] }), own);

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://nest${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A request with a JSON body, by any method. */
const withBody = (method: string, path: string, body: unknown) =>
  new Request(`http://nest${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const get = (path: string) => new Request(`http://nest${path}`);
const remove = (path: string) => new Request(`http://nest${path}`, { method: "DELETE" });

/**
 * A server-sent event stream read a little at a time: `until` reads on until what came so far
 * holds what is wanted, and `cancel` stops it, as a test's finalizer must.
 */
const reading = (response: Response) => {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    until: (done: (text: string) => boolean) =>
      Effect.promise(async () => {
        while (reader !== undefined && !done(text)) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          text += decoder.decode(chunk.value, { stream: true });
        }
        return text;
      }),
    cancel: async () => {
      await reader?.cancel().catch(() => undefined);
    },
  };
};

/** Reads a server-sent event stream until `done` says it has what it needs, then stops. */
const readUntil = (response: Response, done: (text: string) => boolean) => {
  const feed = reading(response);
  return Effect.ensuring(feed.until(done), Effect.promise(feed.cancel));
};

const decodeDelta = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ event: Schema.Struct({ text: Schema.String }) })),
);

/** The text of each event of a type in a server-sent event stream's text. */
const textsOf = (text: string, type: string) =>
  text
    .split("\n\n")
    .map((block) => block.split("\n"))
    .filter((lines) => lines.includes(`event: ${type}`))
    .map(
      (lines) =>
        decodeDelta(lines.find((line) => line.startsWith("data: "))?.slice(6) ?? "{}").event.text,
    );

/** Polls until `check` holds of what `read` gives, for a run's state to come about. */
const eventually = untilWithin("2 seconds");

describe("HTTP", () => {
  it.live("dispatches and waits, dispatches and answers at once, and reads runs", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const key = randomUUID();

      const sync = yield* send(post("/dispatch", { preset: "echo", message: "hello", key }));
      assert.strictEqual(sync.status, 200);
      const answered = yield* readJson(sync);
      assert.deepInclude(answered, {
        output: "hello",
        text: "hello",
        model: { provider: "s", model: "default" },
      });
      assert.match(answered.run, /^run_/);
      assert.match(answered.thread, /^thr_/);

      // By the thread's id, or its key: the same thread.
      const accepted = yield* send(
        post("/runs", { preset: "echo", message: "wait", thread: answered.thread }),
      );
      assert.strictEqual(accepted.status, 202);
      const { run, thread } = yield* readJson(accepted);
      assert.strictEqual(thread, answered.thread);
      const running = yield* send(get(`/runs/${run}`));
      assert.strictEqual(running.status, 202);
      assert.deepInclude(yield* readJson(running), { run, thread });
      const done = yield* eventually(
        send(get(`/runs/${run}`)),
        (response) => response.status !== 202,
      );
      assert.strictEqual(done.status, 200);
      assert.deepInclude(yield* readJson(done), { run, thread, text: "waited" });

      // The same idempotency key, by header or body, is the same run.
      const keyed = yield* send(
        post("/runs", { preset: "echo", message: "k" }, { "idempotency-key": "k1" }),
      );
      const keyedRun = (yield* readJson(keyed)).run;
      assert.match(keyedRun, /^run_/);
      const again = yield* send(
        post("/runs", { preset: "echo", message: "k", idempotencyKey: "k1" }),
      );
      assert.strictEqual((yield* readJson(again)).run, keyedRun);

      const presets = yield* send(get("/presets"));
      assert.deepStrictEqual(yield* readJson(presets), ["echo", "issue", "typed", "writer"]);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("dispatches without a preset, lists the catalog, and keeps schedules", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const answered = yield* readJson(
        yield* send(
          post("/dispatch", { message: "own", instructions: "Be brief.", access: "read" }),
        ),
      );
      assert.deepInclude(answered, { text: "own", model: { provider: "s", model: "default" } });
      const accepted = yield* send(
        post("/runs", { message: "own", model: { provider: "s", model: "default" } }),
      );
      assert.strictEqual(accepted.status, 202);
      // A run's own data reaches the dispatch, which this preset has no schema for.
      const own = yield* send(
        post("/runs", { preset: "echo", message: "x", runData: { batch: 1 } }),
      );
      assert.strictEqual(own.status, 400);
      assert.include(yield* Effect.promise(() => own.text()), "runData");
      // A model of a provider Nest lacks.
      const unknown = yield* send(
        post("/dispatch", { message: "x", model: { provider: "nope", model: "m" } }),
      );
      assert.strictEqual(unknown.status, 400);
      assert.match((yield* readJson(unknown)).error, /nope/);
      // A field nobody reads is refused: what it asked for would be lost.
      const stray = yield* send(post("/runs", { message: "x", options: { effort: "high" } }));
      assert.strictEqual(stray.status, 400);
      assert.include((yield* readJson(stray)).error, "options");

      const catalog: Array<{ name: string; available: boolean }> = yield* readJson(
        yield* send(get("/catalog?refresh=1")),
      );
      assert.deepStrictEqual(
        catalog.map((entry) => [entry.name, entry.available]),
        [["s", true]],
      );

      const made = yield* send(post("/schedules", { message: "tick", every: "1 hour" }));
      assert.strictEqual(made.status, 201);
      const schedule = yield* readJson(made);
      assert.notProperty(schedule, "preset");
      const listed: Array<{ id: string }> = yield* readJson(yield* send(get("/schedules")));
      assert.include(
        listed.map((one) => one.id),
        schedule.id,
      );
      const disabled = yield* readJson(yield* send(post(`/schedules/${schedule.id}/pause`, {})));
      assert.isFalse(disabled.enabled);
      const enabled = yield* readJson(yield* send(post(`/schedules/${schedule.id}/resume`, {})));
      assert.isTrue(enabled.enabled);
      const removed = yield* send(remove(`/schedules/${schedule.id}`));
      assert.strictEqual(removed.status, 204);
      const gone = yield* send(post(`/schedules/${schedule.id}/resume`, {}));
      assert.strictEqual(gone.status, 404);
      const neither = yield* send(post("/schedules", { message: "tick" }));
      assert.strictEqual(neither.status, 400);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("runs by a preset or by none, and says which", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const bare = yield* send(post("/runs", { message: "one" }));
      assert.strictEqual(bare.status, 202);
      const own = yield* readJson(bare);
      assert.hasAllKeys(own, ["run", "thread", "project"]);

      const first = yield* readJson(yield* send(post("/runs", { message: "two", preset: "echo" })));
      assert.strictEqual(first.preset, "echo");
      // A thread's next message, with no preset named, goes on as its last run did.
      const next = yield* readJson(
        yield* send(post("/runs", { message: "three", thread: first.thread })),
      );
      assert.strictEqual(next.preset, "echo");
      yield* eventually(send(get(`/runs/${next.run}`)), (response) => response.status === 200);
      const runsOf = (query: string) =>
        Effect.map(
          Effect.flatMap(send(get(`/runs?${query}`)), readJson),
          (runs: Array<{ id: string }>) => runs.map(({ id }) => id),
        );
      const ofEcho = yield* runsOf("preset=echo&limit=100");
      assert.includeMembers(ofEcho, [first.run, next.run]);
      assert.notInclude(ofEcho, own.run);

      const unknown = yield* send(post("/runs", { message: "x", preset: "nobody" }));
      assert.strictEqual(unknown.status, 404);
      const said = yield* readJson(unknown);
      assert.strictEqual(said.tag, "UnknownPreset");
      assert.match(said.error, /nobody.*echo, issue, typed, writer/);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("answers with a result by the JSON Schema of the body, and refuses another", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const result = {
        type: "object",
        properties: { verdict: { enum: ["approve", "reject"] } },
        required: ["verdict"],
        additionalProperties: false,
      };
      // In place of the preset's own, and without one.
      for (const preset of [{}, { preset: "typed" }]) {
        const answered = yield* send(post("/dispatch", { message: "verdict", result, ...preset }));
        const body = yield* readJson(answered);
        assert.strictEqual(answered.status, 200, body.error);
        assert.deepInclude(body, { output: { verdict: "approve" }, text: "Looks good." });
      }
      const none = yield* send(post("/dispatch", { message: "x", result, resultRetries: 0 }));
      assert.strictEqual(none.status, 502);
      assert.strictEqual((yield* readJson(none)).tag, "NoResult");
      for (const wrong of [
        { type: "array", items: { type: "string" } },
        { type: "string" },
        "Verdict",
        { type: "object", properties: { verdict: { $ref: "#/$defs/nowhere" } } },
      ]) {
        const refused = yield* send(post("/runs", { message: "verdict", result: wrong }));
        assert.strictEqual(refused.status, 400, JSON.stringify(wrong));
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("refuses more than a preset has, and more than to read without one", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const accessOf = (body: { readonly access: string; readonly preset?: string }) =>
        Effect.gen(function* () {
          const { run } = yield* readJson(
            yield* send(post("/runs", { message: "x", key: randomUUID(), ...body })),
          );
          const record: { access: { level: string } } = yield* readJson(
            yield* send(get(`/runs/${run}/record`)),
          );
          return record.access.level;
        });
      assert.strictEqual(yield* accessOf({ access: "none" }), "none");
      assert.strictEqual(yield* accessOf({ preset: "writer", access: "workspace" }), "workspace");
      assert.strictEqual(yield* accessOf({ preset: "writer", access: "read" }), "read");
      for (const [body, says] of [
        [{ access: "workspace" }, /above that of a dispatch without a preset/],
        [{ access: { level: "read", network: true } }, /above that of a dispatch without a preset/],
        [{ preset: "echo", access: "workspace" }, /echo/],
        [{ preset: "writer", access: "full" }, /writer/],
      ] as const) {
        const refused = yield* send(post("/runs", { message: "x", ...body }));
        const said = yield* readJson(refused);
        assert.strictEqual(refused.status, 400, JSON.stringify(body));
        assert.strictEqual(said.tag, "InvalidDispatch");
        assert.match(said.error, says);
        assert.match(said.error, /raiseAccess/);
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("takes signals and follows, and a dispatch that tells a thread", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const me = yield* readJson(yield* send(post("/dispatch", { message: "hello" })));
      const made = yield* send(
        post("/follows", { thread: me.thread, signals: ["paid"], timeout: "1 hour" }),
      );
      assert.strictEqual(made.status, 201);
      const follow = yield* readJson(made);
      // Its states as `/runs` takes them: a space after the comma, and a typo refused.
      const waiting = `/follows?thread=${me.thread}&states=met,%20waiting`;
      assert.strictEqual((yield* readJson(yield* send(get(waiting)))).length, 1);
      assert.strictEqual((yield* send(get("/follows?states=wating"))).status, 400);
      const sent = yield* send(post("/signals", { name: "paid", payload: { sum: 5 }, id: "p1" }));
      assert.strictEqual(sent.status, 201);
      assert.notStrictEqual(
        (yield* readJson(yield* send(get(`/follows/${follow.id}`)))).state,
        "waiting",
      );
      const other = yield* readJson(
        yield* send(post("/follows", { thread: me.thread, signals: ["never"] })),
      );
      const ended = yield* readJson(yield* send(remove(`/follows/${other.id}`)));
      assert.strictEqual(ended.state, "cancelled");
      const notify = { thread: "thr_none" };
      assert.strictEqual((yield* send(post("/runs", { message: "x", notify }))).status, 400);
      assert.strictEqual((yield* send(get("/follows/flw_none"))).status, 404);
      assert.strictEqual((yield* send(post("/follows", { thread: me.thread }))).status, 400);
      assert.strictEqual((yield* send(post("/signals", { name: "" }))).status, 400);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("changes, pauses, triggers and tells the history of a schedule", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const to = (id: string, path = "", init: RequestInit = {}) =>
        send(new Request(`http://nest/schedules/${id}${path}`, init));
      const made = yield* send(
        post("/schedules", {
          name: "Nightly",
          preset: "echo",
          message: "tick",
          cron: "0 3 * * *",
          timezone: "Asia/Almaty",
          overlap: "skip",
          misfire: "skip",
          retry: { max: 1, delay: "1 minute" },
          timeout: "1 hour",
          model: { provider: "s", model: "default", options: { effort: "high" } },
          workspace: "worktree",
        }),
      );
      const schedule = yield* readJson(made);
      assert.strictEqual(made.status, 201, schedule.error);
      assert.deepInclude(schedule, {
        preset: "echo",
        timeout: 3_600_000,
        retry: { max: 1, delay: 60_000 },
      });
      assert.strictEqual((yield* readJson(yield* to(schedule.id))).name, "Nightly");
      const patch = (body: unknown) => send(withBody("PATCH", `/schedules/${schedule.id}`, body));
      const changed = yield* readJson(
        yield* patch({ timeout: null, workspace: null, message: "tock", every: "2 hours" }),
      );
      assert.deepInclude(changed, { message: "tock", every: 7_200_000, name: "Nightly" });
      assert.notProperty(changed, "timeout");
      assert.notProperty(changed, "cron");
      // The server does not let a request raise the preset's access, nor send it elsewhere.
      for (const raised of [{ access: "full" }, { workspace: { path: "/" } }]) {
        const refused = yield* patch(raised);
        assert.strictEqual(refused.status, 400);
        assert.match((yield* readJson(refused)).error, /Refused/);
      }
      assert.strictEqual((yield* patch({ overlap: "sometimes" })).status, 400);

      const named: Array<unknown> = yield* readJson(yield* send(get("/schedules?name=Nightly")));
      assert.lengthOf(named, 1);
      const paused = yield* readJson(yield* send(post(`/schedules/${schedule.id}/pause`, {})));
      assert.strictEqual(paused.stopped.reason, "paused");
      const resumed = yield* readJson(yield* send(post(`/schedules/${schedule.id}/resume`, {})));
      assert.isTrue(resumed.enabled);
      const execution = yield* readJson(yield* send(post(`/schedules/${schedule.id}/trigger`, {})));
      assert.strictEqual(execution.trigger, "manual");
      const history: Array<{ id: string }> = yield* readJson(
        yield* to(schedule.id, "/history?limit=5"),
      );
      assert.deepStrictEqual(
        history.map(({ id }) => id),
        [execution.id],
      );
      assert.strictEqual((yield* to(schedule.id, "/history?limit=none")).status, 400);
      yield* send(remove(`/schedules/${schedule.id}`));
      for (const path of ["", "/history"]) {
        assert.strictEqual((yield* to(schedule.id, path)).status, 404);
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("keeps every model setting of a schedule, made and changed", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const model = { provider: "s", model: "default" };
      const made = yield* send(
        post("/schedules", {
          message: "tick",
          every: "1 hour",
          model: { ...model, options: { effort: "high", mode: "plan", fastMode: true } },
        }),
      );
      const schedule = yield* readJson(made);
      assert.strictEqual(made.status, 201, schedule.error);
      assert.deepStrictEqual(schedule.model, {
        ...model,
        options: { effort: "high", mode: "plan", fastMode: true },
      });
      const changed = yield* send(
        withBody("PATCH", `/schedules/${schedule.id}`, {
          model: {
            ...model,
            options: { effort: "low", mode: "default", fastMode: false, thinking: true },
          },
        }),
      );
      const after = yield* readJson(changed);
      assert.strictEqual(changed.status, 200, after.error);
      assert.deepStrictEqual(after.model, {
        ...model,
        options: { effort: "low", mode: "default", fastMode: false, thinking: true },
      });
      assert.deepStrictEqual(
        (yield* readJson(yield* send(get(`/schedules/${schedule.id}`)))).model,
        after.model,
      );
      // A setting of the wrong type is the client's mistake.
      const wrong = yield* send(
        withBody("PATCH", `/schedules/${schedule.id}`, {
          model: { ...model, options: { fastMode: ["yes"] } },
        }),
      );
      assert.strictEqual(wrong.status, 400);
      yield* send(remove(`/schedules/${schedule.id}`));
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("refuses a steer to a run dispatched with more than its preset's own", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const service = yield* Nest.Nest;
      const refusedSteer = (run: string) =>
        Effect.gen(function* () {
          const refused = yield* send(post(`/runs/${run}/steer`, { message: "more" }));
          const body = yield* readJson(refused);
          assert.strictEqual(refused.status, 400, JSON.stringify(body));
          assert.strictEqual(body.tag, "InvalidDispatch");
          assert.match(body.error, /raiseAccess/);
        });
      // Running: its session is at full access, which no request over HTTP could ask for.
      const running = yield* service.dispatch("echo", {
        message: "wait",
        key: randomUUID(),
        access: "full",
      });
      yield* eventually(Effect.orDie(running.status), (status) => status.state === "running");
      yield* refusedSteer(running.id);
      yield* running.await;
      // Ended: its steer would be a follow-up that keeps its settings.
      yield* refusedSteer(running.id);
      const elsewhere = yield* service.dispatch("echo", {
        message: "one",
        key: randomUUID(),
        mcpServers: [{ name: "x", transport: "stdio", command: "true" }],
      });
      yield* elsewhere.await;
      yield* refusedSteer(elsewhere.id);
      // Nothing was steered.
      for (const run of [running.id, elsewhere.id]) {
        assert.deepStrictEqual(yield* readJson(yield* send(get(`/runs/${run}/steers`))), []);
      }
      // A server that lets a request raise access lets it steer such a run.
      const raising = yield* serveApp(
        Http.routes({ token: false, allowedHosts: ["nest"], raiseAccess: true }),
      );
      const queued = yield* raising(post(`/runs/${running.id}/steer`, { message: "more" }));
      const answered = yield* readJson(queued);
      assert.strictEqual(queued.status, 200, answered.error);
      assert.strictEqual(answered.outcome, "queued");
      const followUp = yield* service.runs.handle(answered.run);
      if (Option.isSome(followUp)) {
        yield* followUp.value.await;
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("steers, cancels, and answers requests", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      // A run that has ended: its steer is the thread's next message.
      const first = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "one", key: randomUUID() })),
      );
      const steered = yield* send(post(`/runs/${first.run}/steer`, { message: "two" }));
      assert.strictEqual(steered.status, 200);
      const queued = yield* readJson(steered);
      assert.strictEqual(queued.outcome, "queued");
      assert.match(queued.run, /^run_/);

      // With a key, in the header or the body, a retry is the same steer.
      const keyed = post(
        `/runs/${first.run}/steer`,
        { message: "three" },
        { "idempotency-key": "again" },
      );
      const once = yield* readJson(yield* send(keyed));
      const retried = yield* readJson(
        yield* send(
          post(`/runs/${first.run}/steer`, { message: "three", idempotencyKey: "again" }),
        ),
      );
      assert.deepStrictEqual(retried, once);
      const kept = yield* readJson(yield* send(get(`/steers/${once.steer}`)));
      assert.deepStrictEqual([kept.status, kept.queuedRun], ["queued", once.run]);
      const ofRun = yield* readJson(yield* send(get(`/runs/${first.run}/steers`)));
      assert.deepStrictEqual(
        [ofRun[0].id, ofRun[1].id, ofRun.length],
        [queued.steer, once.steer, 2],
      );
      // Not to be queued, it is dropped, and says why.
      const dropped = yield* readJson(
        yield* send(post(`/runs/${first.run}/steer`, { message: "now", queue: false })),
      );
      assert.deepStrictEqual([dropped.outcome, dropped.reason], ["not_taken", "run_ended"]);
      const none = yield* send(get("/steers/str_nope"));
      assert.strictEqual(none.status, 404);

      const waiting = yield* readJson(
        yield* send(post("/runs", { preset: "echo", message: "wait", key: randomUUID() })),
      );
      const cancelled = yield* send(post(`/runs/${waiting.run}/cancel`, { reason: "enough" }));
      assert.strictEqual(cancelled.status, 204);
      const read = yield* send(get(`/runs/${waiting.run}`));
      assert.strictEqual(read.status, 409);
      assert.strictEqual((yield* readJson(read)).tag, "RunCancelled");

      // `curl -X POST`: no body, as every field of it may be left out.
      const plain = yield* readJson(
        yield* send(post("/runs", { preset: "echo", message: "wait", key: randomUUID() })),
      );
      const bare = new Request(`http://nest/runs/${plain.run}/cancel`, { method: "POST" });
      assert.strictEqual((yield* send(bare)).status, 204);
      assert.strictEqual((yield* send(get(`/runs/${plain.run}`))).status, 409);

      const unknown = yield* send(post("/requests/req_nope", { outcome: "allow_once" }));
      assert.strictEqual(unknown.status, 404);
      const wrong = yield* send(post("/requests/req_nope", { outcome: "maybe" }));
      assert.strictEqual(wrong.status, 400);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("streams events as server-sent events, from Last-Event-ID", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const done = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "sse", key: randomUUID() })),
      );
      /** The first `count` server-sent events of a response, each as its lines. */
      const read = (response: Response, count: number) =>
        Effect.map(
          readUntil(response, (text) => text.split("\n\n").length > count),
          (text) =>
            text
              .split("\n\n")
              .slice(0, count)
              .map((block) => block.split("\n")),
        );
      const feed = yield* send(get(`/events?run=${done.run}&types=run.started,run.succeeded`));
      assert.strictEqual(feed.status, 200);
      assert.match(feed.headers.get("content-type") ?? "", /text\/event-stream/);
      const [started, succeeded] = yield* read(feed, 2);
      assert.strictEqual(started?.[1], "event: run.started");
      assert.strictEqual(succeeded?.[1], "event: run.succeeded");
      const id = Number(started?.[0]?.replace("id: ", ""));
      assert.isTrue(Number.isSafeInteger(id));
      const data = JSON.parse(succeeded?.[2]?.replace("data: ", "") ?? "{}");
      assert.deepInclude(data, { run: done.run, thread: done.thread });
      // Reconnected after the first: the next is the second.
      const resumed = yield* send(
        new Request(`http://nest/events?run=${done.run}&types=run.started,run.succeeded`, {
          headers: { "last-event-id": String(id) },
        }),
      );
      const [next] = yield* read(resumed, 1);
      assert.strictEqual(next?.[1], "event: run.succeeded");
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("answers an allowed origin's preflight before the token, and adds CORS headers", () =>
    Effect.gen(function* () {
      const cors = Http.routes({
        token: Redacted.make("t"),
        allowedHosts: ["nest"],
        allowedOrigins: ["https://app.example"],
      });
      const send = yield* serveApp(cors);
      const origin = { origin: "https://app.example" };
      const preflight = yield* send(
        new Request("http://nest/runs", {
          method: "OPTIONS",
          headers: { ...origin, "access-control-request-method": "POST" },
        }),
      );
      assert.strictEqual(preflight.status, 204);
      assert.strictEqual(
        preflight.headers.get("access-control-allow-origin"),
        "https://app.example",
      );
      assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /PATCH/);
      for (const header of [
        "Authorization",
        "Content-Type",
        "Last-Event-ID",
        "X-Attachment-Name",
      ]) {
        assert.include(preflight.headers.get("access-control-allow-headers"), header);
      }
      assert.strictEqual(preflight.headers.get("access-control-max-age"), "86400");
      assert.strictEqual(preflight.headers.get("vary"), "Origin");

      // With the token: answered, with the origin's headers.
      const read = yield* send(
        new Request("http://nest/harnesses", { headers: { ...origin, authorization: "Bearer t" } }),
      );
      assert.strictEqual(read.status, 200);
      assert.strictEqual(read.headers.get("access-control-allow-origin"), "https://app.example");
      assert.strictEqual(read.headers.get("vary"), "Origin");
      // Without it: refused, in words the page can read.
      const refused = yield* send(new Request("http://nest/harnesses", { headers: origin }));
      assert.strictEqual(refused.status, 401);
      assert.strictEqual(refused.headers.get("access-control-allow-origin"), "https://app.example");

      // Another origin, preflight or not: refused, with no CORS headers.
      const evil = { origin: "https://evil.example" };
      for (const request of [
        new Request("http://nest/runs", { method: "OPTIONS", headers: evil }),
        new Request("http://nest/harnesses", { headers: { ...evil, authorization: "Bearer t" } }),
      ]) {
        const response = yield* send(request);
        assert.strictEqual(response.status, 403);
        assert.isNull(response.headers.get("access-control-allow-origin"));
      }
      // Another host, even from an allowed origin.
      const host = yield* send(
        new Request("http://evil.example/runs", { method: "OPTIONS", headers: origin }),
      );
      assert.strictEqual(host.status, 403);
      // No origin: no CORS headers, and an OPTIONS needs the token as any request.
      const plain = yield* send(
        new Request("http://nest/harnesses", { headers: { authorization: "Bearer t" } }),
      );
      assert.isNull(plain.headers.get("access-control-allow-origin"));
      const options = yield* send(new Request("http://nest/runs", { method: "OPTIONS" }));
      assert.strictEqual(options.status, 401);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("dispatches with every option, and refuses one that sends the run elsewhere", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const answered = yield* send(
        post("/dispatch", {
          preset: "echo",
          message: "every",
          key: randomUUID(),
          context: "The file open is README.md.",
          instructionsMode: "append",
          checkpoints: false,
          turnTimeout: "1 minute",
          idleTimeout: 0,
          maxPause: "2 days",
          timeout: "1 hour",
          wrapUp: { after: "50 minutes", message: "Finish." },
          model: { provider: "s", model: "default", options: { effort: "high", verbose: true } },
          freshContext: true,
          onInterrupted: "report",
          reportProblems: false,
          resultRetries: 0,
          actor: { kind: "user", id: "u1", label: "Ada" },
          idempotency: "once",
          toolkits: { schedules: false },
          workspace: "current",
          cwd: ".",
        }),
      );
      const body = yield* readJson(answered);
      assert.strictEqual(answered.status, 200, body.error);
      assert.strictEqual(body.text, "every");
      // Its `cwd` is held inside the workspace by the worker too, through any link: the words of
      // a `cwd` are all the route can look at.
      const startedOf = (run: string, over: typeof send) =>
        Effect.map(
          Effect.flatMap(over(get(`/runs/${run}/events`)), readJson),
          (events: Array<{ event: { type: string; restrictCwd?: boolean } }>) =>
            events.find(({ event }) => event.type === "run.started")?.event,
        );
      assert.isTrue((yield* startedOf(body.run, send))?.restrictCwd);
      const raising = yield* serveApp(
        Http.routes({ token: false, allowedHosts: ["nest"], raiseAccess: true }),
      );
      const trusted = yield* readJson(
        yield* raising(
          post("/dispatch", { preset: "echo", message: "x", key: randomUUID(), cwd: "." }),
        ),
      );
      assert.isUndefined((yield* startedOf(trusted.run, raising))?.restrictCwd);
      const noCwd = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "x", key: randomUUID() })),
      );
      assert.isUndefined((yield* startedOf(noCwd.run, send))?.restrictCwd);
      assert.strictEqual(
        (yield* send(post("/dispatch", { message: "x", turnTimeout: "soon" }))).status,
        400,
      );
      // Words a duration's schema would take but Nest cannot wait for: refused, never a 500.
      for (const field of ["turnTimeout", "idleTimeout", "maxPause", "timeout"]) {
        for (const duration of [
          ".5 seconds",
          "+1 second",
          "-5 seconds",
          "1e3 seconds",
          "NaN seconds",
          "Infinity seconds",
          "Infinity",
          -1,
        ]) {
          const refused = yield* send(
            post("/runs", { preset: "echo", message: "x", [field]: duration }),
          );
          assert.strictEqual(refused.status, 400, `${field}: ${JSON.stringify(duration)}`);
        }
      }
      const decimal = yield* send(
        post("/runs", {
          preset: "echo",
          message: "x",
          key: randomUUID(),
          turnTimeout: "1.5 seconds",
          idleTimeout: "0 seconds",
        }),
      );
      assert.strictEqual(decimal.status, 202);

      for (const raised of [
        { workspace: { path: "/" } },
        { workspace: { worktree: "wsp_other" } },
        { cwd: "../.." },
        { cwd: "/etc" },
        { mcpServers: [{ name: "x", transport: "stdio", command: "sh" }] },
        { toolkits: { schedules: true } },
        { skills: ["./skills/deploy"] },
      ]) {
        const refused = yield* send(post("/runs", { preset: "echo", message: "x", ...raised }));
        assert.strictEqual(refused.status, 400, JSON.stringify(raised));
        assert.match((yield* readJson(refused)).error, /raise/);
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("lists, reads, renames, archives, forks, rolls back and deletes threads", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const first = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "one", key: randomUUID() })),
      );
      const thread = first.thread;
      const second = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "two", thread })),
      );

      const listed: Array<{ id: string }> = yield* readJson(yield* send(get("/threads?limit=100")));
      assert.include(
        listed.map(({ id }) => id),
        thread,
      );
      const detail: { thread: { id: string }; runs: Array<{ id: string }> } = yield* readJson(
        yield* send(get(`/threads/${thread}`)),
      );
      assert.strictEqual(detail.thread.id, thread);
      assert.deepStrictEqual(
        detail.runs.map(({ id }) => id),
        [first.run, second.run],
      );
      assert.strictEqual((yield* send(get("/threads/thr_nope"))).status, 404);

      const renamed = yield* send(withBody("PATCH", `/threads/${thread}`, { title: "Renamed" }));
      assert.strictEqual(renamed.status, 200);
      assert.strictEqual((yield* readJson(renamed)).title, "Renamed");
      yield* send(withBody("PATCH", `/threads/${thread}`, { archived: true }));
      const active: Array<{ id: string }> = yield* readJson(yield* send(get("/threads?limit=100")));
      assert.notInclude(
        active.map(({ id }) => id),
        thread,
      );
      const all: Array<{ id: string }> = yield* readJson(
        yield* send(get("/threads?archived=true&limit=100")),
      );
      assert.include(
        all.map(({ id }) => id),
        thread,
      );
      yield* send(withBody("PATCH", `/threads/${thread}`, { archived: false }));
      assert.strictEqual(
        (yield* send(withBody("PATCH", "/threads/thr_nope", { title: "x" }))).status,
        404,
      );
      assert.strictEqual((yield* send(get("/threads?limit=0"))).status, 400);

      const timeline = yield* readJson(yield* send(get(`/threads/${thread}/timeline?limit=1`)));
      assert.deepInclude(timeline, { thread, title: "Renamed", totalRuns: 2, hasMore: true });
      assert.lengthOf(timeline.runs, 1);
      assert.strictEqual((yield* send(get("/threads/thr_nope/timeline"))).status, 404);

      // Forked after the first run: a new thread.
      const forked = yield* send(post(`/threads/${thread}/fork`, { fromRun: first.run }));
      assert.strictEqual(forked.status, 201);
      const copy = yield* readJson(forked);
      assert.notStrictEqual(copy.id, thread);
      // The body may be left out.
      const bare = yield* send(
        new Request(`http://nest/threads/${thread}/fork`, { method: "POST" }),
      );
      assert.strictEqual(bare.status, 201);

      // The scripted harness cannot compact its session.
      const compacted = yield* send(post(`/threads/${thread}/compact`, {}));
      assert.strictEqual(compacted.status, 501);
      assert.strictEqual((yield* readJson(compacted)).tag, "UnsupportedCapability");

      const rolled = yield* send(post(`/threads/${thread}/rollback`, {}));
      const back = yield* readJson(rolled);
      assert.strictEqual(rolled.status, 200, back.error);
      assert.deepStrictEqual(back.runs, [second.run]);
      assert.strictEqual(back.run, first.run);
      const unknown = yield* send(post(`/threads/${thread}/rollback`, { toRun: "run_nope" }));
      assert.strictEqual(unknown.status, 404);
      const checkpoint = yield* send(post(`/threads/${thread}/rollback`, { checkpoint: "nope" }));
      assert.isAtLeast(checkpoint.status, 400);
      assert.isBelow(checkpoint.status, 500);
      // What it says names no directory of the server's.
      const missing = yield* Effect.promise(() => checkpoint.text());
      assert.strictEqual(JSON.parse(missing).tag, "CheckpointError");
      assert.notInclude(missing, PROJECT.replace(/\/$/, ""));

      const diff = yield* send(
        get(`/threads/${thread}/diff?includeUntracked=false&maxPatchBytes=1000`),
      );
      const changed = yield* readJson(diff);
      assert.strictEqual(diff.status, 200, changed.error);
      assert.isArray(changed.files);
      assert.isBoolean(changed.truncated);
      assert.strictEqual(
        (yield* send(get(`/threads/${thread}/diff?maxPatchBytes=-1`))).status,
        400,
      );

      assert.strictEqual((yield* send(remove(`/threads/${thread}`))).status, 204);
      assert.strictEqual((yield* send(remove("/threads/thr_nope"))).status, 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("lists runs, reads their events, tells what they changed, and interrupts", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const done = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "runs", key: randomUUID() })),
      );
      const listed: Array<{ id: string; state: string }> = yield* readJson(
        yield* send(get(`/runs?thread=${done.thread}&states=succeeded,failed`)),
      );
      assert.deepStrictEqual(
        listed.map(({ id, state }) => [id, state]),
        [[done.run, "succeeded"]],
      );
      const none: Array<unknown> = yield* readJson(
        yield* send(get(`/runs?thread=${done.thread}&states=running`)),
      );
      assert.lengthOf(none, 0);
      assert.strictEqual((yield* send(get("/runs?states=nope"))).status, 400);

      const events: Array<{ seq: number; event: { type: string } }> = yield* readJson(
        yield* send(get(`/runs/${done.run}/events`)),
      );
      assert.include(
        events.map(({ event }) => event.type),
        "run.succeeded",
      );
      const page: Array<{ seq: number }> = yield* readJson(
        yield* send(get(`/runs/${done.run}/events?after=${events[0]?.seq ?? 0}&limit=1`)),
      );
      assert.deepStrictEqual(
        page.map(({ seq }) => seq),
        [events[1]?.seq],
      );
      assert.strictEqual((yield* send(get("/runs/run_nope/events"))).status, 404);

      const diff = yield* send(get(`/runs/${done.run}/diff?includeUntracked=0&maxPatchBytes=1000`));
      const changed = yield* readJson(diff);
      assert.strictEqual(diff.status, 200, changed.error);
      assert.isArray(changed.files);
      assert.strictEqual((yield* send(get("/runs/run_nope/diff"))).status, 404);

      // A run that has ended has no turn to end.
      const ended = yield* send(post(`/runs/${done.run}/interrupt`, { reason: "enough" }));
      assert.strictEqual(ended.status, 200);
      assert.deepStrictEqual(yield* readJson(ended), { interrupted: false });
      assert.strictEqual((yield* send(post("/runs/run_nope/interrupt", {}))).status, 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("lists the requests waiting, and takes the answer their kind takes", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const { run, thread } = yield* readJson(
        yield* send(
          post("/runs", { preset: "echo", message: "ask", key: randomUUID(), permissions: "ask" }),
        ),
      );
      const waiting: Array<{ id: string; run: string }> = yield* eventually(
        Effect.flatMap(send(get(`/requests?run=${run}`)), readJson),
        (requests: Array<{ id: string; run: string }>) => requests.length === 1,
      );
      const request = waiting[0]?.id ?? "";
      const ofThread: Array<{ id: string }> = yield* readJson(
        yield* send(get(`/requests?thread=${thread}`)),
      );
      assert.deepStrictEqual(
        ofThread.map(({ id }) => id),
        [request],
      );

      // Answers to a question, to an approval: refused, and the request still waits.
      const wrong = yield* send(post(`/requests/${request}`, { answers: { q: "yes" } }));
      assert.strictEqual(wrong.status, 400);
      assert.strictEqual((yield* readJson(wrong)).tag, "InvalidAnswer");
      // Both shapes at once is neither.
      const both = yield* send(
        post(`/requests/${request}`, { outcome: "allow_once", answers: { q: "yes" } }),
      );
      assert.strictEqual(both.status, 400);

      const answered = yield* send(post(`/requests/${request}`, { outcome: "allow_once" }));
      assert.strictEqual(answered.status, 204);
      const result = yield* eventually(
        Effect.flatMap(send(get(`/runs/${run}`)), readJson),
        (read: { text?: string }) => read.text !== undefined,
      );
      assert.strictEqual(result.text, "allow_once");
      const after: Array<unknown> = yield* readJson(yield* send(get(`/requests?run=${run}`)));
      assert.lengthOf(after, 0);

      // A question request answered over HTTP with `{ answers }`.
      const qRun = yield* readJson(
        yield* send(
          post("/runs", {
            preset: "echo",
            message: "question",
            key: randomUUID(),
            permissions: "ask",
          }),
        ),
      );
      const qWaiting: Array<{ id: string; kind: string }> = yield* eventually(
        Effect.flatMap(send(get(`/requests?run=${qRun.run}`)), readJson),
        (requests: Array<{ id: string; kind: string }>) => requests.length === 1,
      );
      assert.strictEqual(qWaiting[0]?.kind, "question");
      const qId = qWaiting[0]?.id ?? "";
      const wrongDecision = yield* send(post(`/requests/${qId}`, { outcome: "allow_once" }));
      assert.strictEqual(wrongDecision.status, 400);
      assert.strictEqual((yield* readJson(wrongDecision)).tag, "InvalidAnswer");
      const qAnswered = yield* send(post(`/requests/${qId}`, { answers: { color: "blue" } }));
      assert.strictEqual(qAnswered.status, 204);
      const qResult = yield* eventually(
        Effect.flatMap(send(get(`/runs/${qRun.run}`)), readJson),
        (read: { text?: string }) => read.text !== undefined,
      );
      assert.strictEqual(qResult.text, "blue");
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("lists workspaces, and answers for one there is not", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const listed = yield* send(get("/workspaces?project=default"));
      assert.strictEqual(listed.status, 200);
      assert.deepStrictEqual(yield* readJson(listed), []);
      assert.strictEqual((yield* send(get("/workspaces/wsp_nope/diff"))).status, 404);
      const cleaned = yield* send(post("/workspaces/clean", { idle: "7 days", merged: true }));
      assert.deepStrictEqual(yield* readJson(cleaned), { cleaned: [], kept: [] });
      const bad = yield* send(post("/workspaces/clean", { idle: "a while" }));
      assert.strictEqual(bad.status, 400);
      assert.strictEqual((yield* send(remove("/workspaces/wsp_nope?force=true"))).status, 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("keeps the default model, and tells the providers and their plan's usage", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      assert.deepStrictEqual(yield* readJson(yield* send(get("/harnesses"))), ["s"]);
      const usage = yield* send(get("/plan-usage/s"));
      assert.strictEqual(usage.status, 200);
      assert.deepInclude(yield* readJson(usage), { available: false, reason: "unsupported" });
      assert.strictEqual((yield* send(get("/plan-usage/nope"))).status, 404);

      const unset = yield* send(get("/default-model"));
      assert.strictEqual(unset.status, 404);
      assert.strictEqual((yield* readJson(unset)).tag, "NoDefaultModel");
      const set = yield* send(
        withBody("PUT", "/default-model", { provider: "s", model: "default" }),
      );
      const saved = yield* readJson(set);
      assert.strictEqual(set.status, 200, saved.error);
      assert.deepStrictEqual(saved, { provider: "s", model: "default" });
      assert.deepStrictEqual(yield* readJson(yield* send(get("/default-model"))), saved);
      const wrong = yield* send(
        withBody("PUT", "/default-model", { provider: "nope", model: "m" }),
      );
      assert.strictEqual(wrong.status, 400);
      assert.strictEqual((yield* send(remove("/default-model"))).status, 204);
      assert.strictEqual((yield* send(get("/default-model"))).status, 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("keeps lists of models, favourites and prices, and tells cooldowns and usage", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const body = (path: string) => Effect.flatMap(send(get(path)), readJson);
      assert.strictEqual((yield* send(get("/models/router"))).status, 404);
      const set = yield* send(
        withBody("PUT", "/models/router", { models: [{ provider: "s", model: "default" }] }),
      );
      assert.strictEqual(set.status, 200);
      assert.deepStrictEqual(yield* body("/models"), {
        router: [{ provider: "s", model: "default" }],
      });
      const wrong = yield* send(
        withBody("PUT", "/models/router", { models: [{ provider: "nope", model: "m" }] }),
      );
      assert.strictEqual(wrong.status, 400);
      assert.strictEqual(
        (yield* send(post("/dispatch", { message: "hi", model: { list: "router" } }))).status,
        200,
      );
      assert.strictEqual(
        (yield* send(post("/dispatch", { message: "hi", model: { list: "s/x" } }))).status,
        400,
      );
      assert.strictEqual((yield* send(remove("/models/router"))).status, 204);
      assert.deepStrictEqual(yield* body("/models"), {});

      const a = { provider: "s", model: "a" };
      yield* send(
        withBody("PUT", "/favorite-models", {
          models: [a, a, { provider: "s", model: "b" }],
        }),
      );
      assert.deepStrictEqual(yield* body("/favorite-models"), [a, { provider: "s", model: "b" }]);

      const price = { input: 1, output: 2 };
      yield* send(withBody("PUT", "/prices", { model: a, price }));
      assert.deepStrictEqual(yield* body("/prices"), [{ ...a, ...price }]);
      const negative = { model: a, price: { input: -1, output: 2 } };
      assert.strictEqual((yield* send(withBody("PUT", "/prices", negative))).status, 400);
      assert.strictEqual((yield* send(remove("/prices?provider=s&model=a"))).status, 204);
      assert.deepStrictEqual(yield* body("/prices"), []);

      assert.deepStrictEqual(yield* body("/cooldowns"), []);
      assert.deepStrictEqual(yield* readJson(yield* send(remove("/cooldowns?provider=s"))), {
        cleared: 0,
      });
      const [limits] = yield* body("/limits");
      assert.deepInclude(limits, { provider: "s", label: "Scripted" });
      assert.strictEqual((yield* body("/usage?by=day&since=7%20days")).by, "day");
      assert.strictEqual((yield* send(get("/usage?since=whenever"))).status, 400);
      assert.strictEqual((yield* send(get("/usage?by=mood"))).status, 400);

      const feed = yield* send(get("/changes"));
      assert.strictEqual(feed.headers.get("content-type"), "text/event-stream");
      const reader = feed.body!.getReader();
      const first = Effect.promise(async () =>
        new TextDecoder().decode((await reader.read()).value),
      );
      const reading = yield* Effect.forkScoped(first);
      yield* Effect.sleep("50 millis");
      yield* send(
        withBody("PUT", "/models/default", { models: [{ provider: "s", model: "default" }] }),
      );
      assert.strictEqual(yield* Fiber.join(reading), 'event: change\ndata: {"kind":"models"}\n\n');
      yield* Effect.promise(() => reader.cancel());
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("keeps attachments, by JSON or their bytes, and never serves one as a page", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const text = yield* send(
        post("/attachments", { bytes: "hello", name: "notes.txt", mediaType: "text/plain" }),
      );
      assert.strictEqual(text.status, 201);
      const notes = yield* readJson(text);
      assert.deepInclude(notes, { name: "notes.txt", mediaType: "text/plain", size: 5 });
      assert.match(notes.id, /^att_/);

      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const raw = yield* send(
        new Request("http://nest/attachments", {
          method: "POST",
          headers: { "content-type": "image/svg+xml", "x-attachment-name": "logo%20one.svg" },
          body: new TextEncoder().encode(svg),
        }),
      );
      assert.strictEqual(raw.status, 201);
      const logo = yield* readJson(raw);
      assert.deepInclude(logo, { name: "logo one.svg", mediaType: "image/svg+xml" });
      const page = yield* readJson(
        yield* send(
          post("/attachments", {
            data: Buffer.from("<h1>hi</h1>").toString("base64"),
            mediaType: "text/html",
          }),
        ),
      );
      // Neither, or both, is refused.
      assert.strictEqual((yield* send(post("/attachments", { name: "x" }))).status, 400);
      assert.strictEqual(
        (yield* send(post("/attachments", { bytes: "a", data: "YQ==" }))).status,
        400,
      );

      const listed: Array<{ id: string }> = yield* readJson(yield* send(get("/attachments")));
      assert.includeMembers(
        listed.map(({ id }) => id),
        [notes.id, logo.id, page.id],
      );

      const plain = yield* send(get(`/attachments/${notes.id}`));
      assert.strictEqual(plain.status, 200);
      assert.strictEqual(yield* Effect.promise(() => plain.text()), "hello");
      assert.match(plain.headers.get("content-type") ?? "", /^text\/plain/);
      assert.strictEqual(plain.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(plain.headers.get("cache-control"), "private, immutable");
      assert.isNull(plain.headers.get("content-security-policy"));
      for (const active of [logo, page]) {
        const served = yield* send(get(`/attachments/${active.id}`));
        assert.strictEqual(served.headers.get("content-type"), active.mediaType);
        assert.match(served.headers.get("content-disposition") ?? "", /^attachment/);
        assert.strictEqual(served.headers.get("content-security-policy"), "sandbox");
        assert.strictEqual(served.headers.get("x-content-type-options"), "nosniff");
      }
      const drawn = yield* send(get(`/attachments/${logo.id}`));
      assert.strictEqual(yield* Effect.promise(() => drawn.text()), svg);

      // A name with a lone surrogate, or a very long one, is still a header that can be sent.
      for (const name of ["\ud800bad.svg", `${"n".repeat(5000)}.svg`]) {
        const odd = yield* readJson(
          yield* send(post("/attachments", { bytes: svg, name, mediaType: "image/svg+xml" })),
        );
        assert.match(odd.id, /^att_/);
        const served = yield* send(get(`/attachments/${odd.id}`));
        assert.strictEqual(served.status, 200);
        const disposition = served.headers.get("content-disposition") ?? "";
        assert.match(disposition, /^attachment; filename\*=UTF-8''/);
        assert.isBelow(disposition.length, 2000);
        assert.strictEqual(yield* Effect.promise(() => served.text()), svg);
      }

      assert.strictEqual((yield* send(get("/attachments/att_nope"))).status, 404);
      assert.strictEqual((yield* send(get("/attachments/nope"))).status, 400);
      assert.strictEqual((yield* send(remove(`/attachments/${notes.id}`))).status, 204);
      assert.strictEqual((yield* send(remove(`/attachments/${notes.id}`))).status, 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("keeps a quiet event stream open, and joins deltas when asked", () =>
    Effect.gen(function* () {
      const heartbeat = Http.routes({
        token: false,
        allowedHosts: ["nest"],
        sseHeartbeatMillis: 50,
      });
      const send = yield* serveApp(heartbeat);
      const quiet = yield* send(get("/events?run=run_nope"));
      const kept = yield* readUntil(quiet, (text) => text.includes(": keepalive\n\n"));
      assert.include(kept, ": keepalive\n\n");
      assert.strictEqual((yield* send(get("/events?coalesceMs=5000"))).status, 400);

      const { thread } = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "first", key: randomUUID() })),
      );
      const feed = (query: string) =>
        send(get(`/events?thread=${thread}&types=message.delta,run.succeeded${query}`));
      // Each feed is open, and has sent what was stored (the first run's end), before the second
      // run says anything: then its deltas are all live, and joined by the clock alone.
      const joinedFeed = yield* feed("&coalesceMs=300");
      const apartFeed = yield* feed("");
      const joined = reading(joinedFeed);
      const apart = reading(apartFeed);
      yield* Effect.ensuring(
        Effect.gen(function* () {
          for (const each of [joined, apart]) {
            const synced = yield* each.until((text) => /: sync \d+\n\n/.test(text));
            assert.lengthOf(synced.split("event: run.succeeded"), 2);
          }
          const ran = yield* send(post("/dispatch", { preset: "echo", message: "deltas", thread }));
          assert.strictEqual(ran.status, 200);
          const isDone = (text: string) => text.split("event: run.succeeded").length > 2;
          assert.deepStrictEqual(textsOf(yield* apart.until(isDone), "message.delta"), [
            "a",
            "b",
            "c",
          ]);
          assert.deepStrictEqual(textsOf(yield* joined.until(isDone), "message.delta"), ["abc"]);
        }),
        Effect.promise(() => Promise.all([joined.cancel(), apart.cancel()])),
      );
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("tells the store's head, starts a feed there, and says when it is in sync", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const done = yield* readJson(
        yield* send(post("/dispatch", { preset: "echo", message: "head", key: randomUUID() })),
      );
      const headed = yield* send(get("/events/head"));
      assert.strictEqual(headed.status, 200);
      const { gseq } = yield* readJson(headed);
      assert.isTrue(Number.isSafeInteger(gseq) && gseq > 0);

      // From the start: what is stored, then the comment.
      const all = yield* send(get(`/events?thread=${done.thread}`));
      const replayed = yield* readUntil(all, (text) => text.includes(": sync "));
      assert.include(replayed, "event: run.succeeded");
      const sync = /: sync (\d+)\n\n/.exec(replayed);
      assert.isAtLeast(Number(sync?.[1]), gseq);
      assert.isBelow(replayed.indexOf("event: run.succeeded"), replayed.indexOf(": sync "));

      // From now: the comment first, and nothing stored before it, then what comes.
      const now = reading(yield* send(get(`/events?after=now&thread=${done.thread}`)));
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const first = yield* now.until((text) => text.includes(": sync "));
          assert.notInclude(first, "event: ");
          yield* send(post("/dispatch", { preset: "echo", message: "next", thread: done.thread }));
          const next = yield* now.until((text) => text.includes("event: run.succeeded"));
          assert.isBelow(next.indexOf(": sync "), next.indexOf("event: run.started"));
        }),
        Effect.promise(() => now.cancel()),
      );
      assert.strictEqual((yield* send(get("/events?after=later"))).status, 400);
      assert.strictEqual((yield* send(get("/events?after=-1"))).status, 400);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  // Good test. Caught: a body that cannot be read answered 500.
  it.live("answers Nest's errors with statuses", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const status = (request: Request) => Effect.map(send(request), (response) => response.status);
      assert.strictEqual(yield* status(post("/dispatch", { preset: "nobody", message: "x" })), 404);
      assert.strictEqual(yield* status(post("/dispatch", { preset: "echo", nope: 1 })), 400);
      assert.strictEqual(yield* status(post("/dispatch", "{")), 400);
      assert.strictEqual(
        yield* status(post("/dispatch", { preset: "echo", message: "x", thread: "thr_nope" })),
        404,
      );
      // A body past the limit is refused before it is read whole.
      const large = { message: "x".repeat(Number(Http.MAX_BODY)) };
      assert.strictEqual(yield* status(post("/dispatch", large)), 413);
      // Every model out of quota.
      const exhausted = yield* send(post("/dispatch", { preset: "echo", message: "limit" }));
      assert.strictEqual(exhausted.status, 503);
      const body = yield* readJson(exhausted);
      assert.match(
        body.error,
        /No model could answer:\n {2}s: usage_limit: s hit its usage limit\./,
      );
      assert.strictEqual(body.tag, "ModelsExhausted");
      // The cause (what the provider said, a path) is logged, never answered.
      assert.notMatch(JSON.stringify(body), /429|\/Users\/me/);
      // A run that owes a result and gives none.
      const noResult = yield* send(post("/dispatch", { preset: "typed", message: "x" }));
      assert.strictEqual(noResult.status, 502);
      assert.strictEqual(yield* status(get("/runs/run_nope")), 404);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it("maps errors to statuses", () => {
    const statusOf = (error: unknown) => Http.errorResponse(error).status;
    assert.strictEqual(
      statusOf(new HarnessError({ kind: "cancelled", harness: "s", reason: "cancelled" })),
      503,
    );
    assert.strictEqual(
      statusOf(new HarnessError({ kind: "provider", harness: "s", reason: "failed" })),
      502,
    );
    assert.strictEqual(statusOf(new Errors.RunCancelled({ run: "run_x" })), 409);
    assert.strictEqual(statusOf(new Errors.RunInterrupted({ run: "run_x" })), 503);
    assert.strictEqual(statusOf(new Errors.InvalidDispatch({ reason: "thread_and_key" })), 400);
    assert.strictEqual(statusOf(new Errors.UnknownRun({ run: "run_x" })), 404);
    assert.strictEqual(
      statusOf(new Errors.InvalidAnswer({ request: "req_x", kind: "approval" })),
      400,
    );
    assert.strictEqual(
      statusOf(new Errors.UnsupportedCapability({ harness: "S", capability: "compaction" })),
      501,
    );
    const checkpoint = (reason: CheckpointError["reason"]) =>
      statusOf(new CheckpointError({ dir: "/w", reason }));
    assert.deepStrictEqual(
      (["missing_checkpoint", "unsafe_restore", "not_a_repo", "git_failed"] as const).map(
        checkpoint,
      ),
      [404, 409, 400, 500],
    );
    const attachment = (reason: AttachmentError["reason"]) =>
      statusOf(new AttachmentError({ reason, detail: "x" }));
    assert.deepStrictEqual(
      (["not_found", "too_large", "invalid_id", "invalid_data", "io_failed"] as const).map(
        attachment,
      ),
      [404, 413, 400, 400, 500],
    );
    assert.strictEqual(statusOf(new Error("x")), 500);
  });

  it.effect("never answers with a path of the server's", () =>
    Effect.gen(function* () {
      const secret = "/srv/secret/nest-root";
      const bodyOf = (error: unknown) =>
        Effect.promise(() => HttpServerResponse.toWeb(Http.errorResponse(error)).text());
      const errors = [
        ...(["missing_checkpoint", "unsafe_restore", "not_a_repo", "git_failed"] as const).map(
          (reason) => new CheckpointError({ dir: secret, reason, ref: `${secret}/ref` }),
        ),
        ...(["not_found", "too_large", "invalid_id", "invalid_data", "io_failed"] as const).map(
          (reason) =>
            new AttachmentError({ reason, detail: `${secret}/attachments/att_x.json failed` }),
        ),
        ...(
          [
            "not_found",
            "no_directory",
            "not_git",
            "command_failed",
            "uncommitted",
            "in_use",
            "invalid_ref",
            "invalid_repository",
            "auth",
            "io",
          ] as const
        ).map(
          (reason) =>
            new WorkspaceError({ workspace: secret, reason, name: secret, command: secret }),
        ),
      ];
      for (const error of errors) {
        const text = yield* bodyOf(error);
        assert.notInclude(text, "/srv/secret", `${error._tag} ${error.reason}`);
        const body = JSON.parse(text);
        assert.strictEqual(body.tag, error._tag);
        assert.isAbove(body.error.length, 0);
      }
    }),
  );
});
