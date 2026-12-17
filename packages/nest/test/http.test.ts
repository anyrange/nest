import { randomUUID } from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { HarnessError } from "@nest/core/Harness";
import * as Errors from "@nest/core/Errors";
import * as Http from "@nest/core/Http";
import * as Nest from "@nest/core/Nest";
import { scriptedEffect } from "../src/testing.ts";
import { PROJECT, readJson, serveApp, projectLayer } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const harness = scriptedEffect((turn) => {
  const command = lastLine(turn.prompt);
  if (command === "wait") {
    return Effect.as(Effect.sleep("200 millis"), "waited");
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
  return Effect.succeed(command);
});

const nest = projectLayer({
  root: PROJECT,
  config: { harnesses: { s: harness.harness }, models: ["s"], maxPause: 0 },
});

/** An app's own route: the handler gets the `Nest`. */
const own = HttpRouter.add(
  "GET",
  "/agents",
  Effect.gen(function* () {
    const { agents } = yield* Nest.Nest;
    return HttpServerResponse.jsonUnsafe([...agents.keys()]);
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

describe("HTTP", () => {
  it.live("dispatches and waits, dispatches and answers at once, and reads runs", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const key = randomUUID();

      const sync = yield* send(post("/agents/echo/dispatch", { message: "hello", key }));
      assert.strictEqual(sync.status, 200);
      const answered = yield* readJson(sync);
      assert.deepInclude(answered, { output: "hello", text: "hello", model: "s" });
      assert.match(answered.run, /^run_/);
      assert.match(answered.thread, /^thr_/);

      // By the thread's id, or its key: the same thread.
      const accepted = yield* send(
        post("/agents/echo/runs", { message: "wait", thread: answered.thread }),
      );
      assert.strictEqual(accepted.status, 202);
      const { run, thread } = yield* readJson(accepted);
      assert.strictEqual(thread, answered.thread);
      const running = yield* send(new Request(`http://nest/runs/${run}`));
      assert.strictEqual(running.status, 202);
      assert.deepInclude(yield* readJson(running), { run, thread });
      yield* Effect.sleep("300 millis");
      const done = yield* send(new Request(`http://nest/runs/${run}`));
      assert.strictEqual(done.status, 200);
      assert.deepInclude(yield* readJson(done), { run, thread, text: "waited" });

      // The same idempotency key, by header or body, is the same run.
      const keyed = yield* send(
        post("/agents/echo/runs", { message: "k" }, { "idempotency-key": "k1" }),
      );
      const keyedRun = (yield* readJson(keyed)).run;
      assert.match(keyedRun, /^run_/);
      const again = yield* send(post("/agents/echo/runs", { message: "k", idempotencyKey: "k1" }));
      assert.strictEqual((yield* readJson(again)).run, keyedRun);

      const agents = yield* send(new Request("http://nest/agents"));
      assert.deepStrictEqual(yield* readJson(agents), [
        "echo",
        "issue",
        "typed",
        "writer",
        "default",
      ]);
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("dispatches to Nest's own agent, lists the catalog, and keeps schedules", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const answered = yield* readJson(
        yield* send(
          post("/dispatch", { message: "own", instructions: "Be brief.", access: "read" }),
        ),
      );
      assert.deepInclude(answered, { text: "own", model: "s" });
      const accepted = yield* send(post("/runs", { message: "own", model: "s" }));
      assert.strictEqual(accepted.status, 202);
      // A model on a harness Nest lacks.
      const unknown = yield* send(post("/dispatch", { message: "x", model: "nope/m" }));
      assert.strictEqual(unknown.status, 400);
      assert.match((yield* readJson(unknown)).error, /nope/);

      const catalog: Array<{ name: string; available: boolean }> = yield* readJson(
        yield* send(new Request("http://nest/catalog?refresh=1")),
      );
      assert.deepStrictEqual(
        catalog.map((entry) => [entry.name, entry.available]),
        [["s", true]],
      );

      const made = yield* send(post("/schedules", { message: "tick", every: "1 hour" }));
      assert.strictEqual(made.status, 201);
      const schedule = yield* readJson(made);
      assert.strictEqual(schedule.agent, "default");
      const listed: Array<{ id: string }> = yield* readJson(
        yield* send(new Request("http://nest/schedules")),
      );
      assert.include(
        listed.map((one) => one.id),
        schedule.id,
      );
      const disabled = yield* readJson(yield* send(post(`/schedules/${schedule.id}/disable`, {})));
      assert.isFalse(disabled.enabled);
      const enabled = yield* readJson(yield* send(post(`/schedules/${schedule.id}/enable`, {})));
      assert.isTrue(enabled.enabled);
      const removed = yield* send(
        new Request(`http://nest/schedules/${schedule.id}`, { method: "DELETE" }),
      );
      assert.strictEqual(removed.status, 204);
      const gone = yield* send(post(`/schedules/${schedule.id}/enable`, {}));
      assert.strictEqual(gone.status, 404);
      const neither = yield* send(post("/schedules", { message: "tick" }));
      assert.strictEqual(neither.status, 400);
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
          message: "tick",
          cron: "0 3 * * *",
          timezone: "Asia/Almaty",
          overlap: "skip",
          misfire: "skip",
          retry: { max: 1, delay: "1 minute" },
          timeout: "1 hour",
          options: { effort: "high" },
          workspace: "worktree",
        }),
      );
      const schedule = yield* readJson(made);
      assert.strictEqual(made.status, 201, schedule.error);
      assert.deepInclude(schedule, { timeout: 3_600_000, retry: { max: 1, delay: 60_000 } });
      assert.strictEqual((yield* readJson(yield* to(schedule.id))).name, "Nightly");
      const patch = (body: unknown) =>
        to(schedule.id, "", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const changed = yield* readJson(
        yield* patch({ timeout: null, workspace: null, message: "tock", every: "2 hours" }),
      );
      assert.deepInclude(changed, { message: "tock", every: 7_200_000, name: "Nightly" });
      assert.notProperty(changed, "timeout");
      assert.notProperty(changed, "cron");
      // The server does not let a request raise the agent's access, nor send it elsewhere.
      for (const raised of [{ access: "full" }, { workspace: { path: "/" } }]) {
        const refused = yield* patch(raised);
        assert.strictEqual(refused.status, 400);
        assert.match((yield* readJson(refused)).error, /Refused/);
      }
      assert.strictEqual((yield* patch({ overlap: "sometimes" })).status, 400);

      const named: Array<unknown> = yield* readJson(
        yield* send(new Request("http://nest/schedules?name=Nightly")),
      );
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
      yield* to(schedule.id, "", { method: "DELETE" });
      for (const path of ["", "/history"]) {
        assert.strictEqual((yield* to(schedule.id, path)).status, 404);
      }
    }).pipe(Effect.scoped, Effect.provide(nest)),
  );

  it.live("steers, cancels, and answers requests", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      // A run that has ended: its steer is the thread's next message.
      const first = yield* readJson(
        yield* send(post("/agents/echo/dispatch", { message: "one", key: randomUUID() })),
      );
      const steered = yield* send(post(`/runs/${first.run}/steer`, { message: "two" }));
      assert.strictEqual(steered.status, 200);
      const queued = yield* readJson(steered);
      assert.strictEqual(queued.outcome, "queued");
      assert.match(queued.run, /^run_/);

      // With a key, in the header or the body, a retry is the same steer.
      const keyed = new Request(`http://nest/runs/${first.run}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "again" },
        body: JSON.stringify({ message: "three" }),
      });
      const once = yield* readJson(yield* send(keyed));
      const retried = yield* readJson(
        yield* send(
          post(`/runs/${first.run}/steer`, { message: "three", idempotencyKey: "again" }),
        ),
      );
      assert.deepStrictEqual(retried, once);
      const kept = yield* readJson(yield* send(new Request(`http://nest/steers/${once.steer}`)));
      assert.deepStrictEqual([kept.status, kept.queuedRun], ["queued", once.run]);
      const ofRun = yield* readJson(
        yield* send(new Request(`http://nest/runs/${first.run}/steers`)),
      );
      assert.deepStrictEqual(
        [ofRun[0].id, ofRun[1].id, ofRun.length],
        [queued.steer, once.steer, 2],
      );
      const none = yield* send(new Request("http://nest/steers/str_nope"));
      assert.strictEqual(none.status, 404);

      const waiting = yield* readJson(
        yield* send(post("/agents/echo/runs", { message: "wait", key: randomUUID() })),
      );
      const cancelled = yield* send(post(`/runs/${waiting.run}/cancel`, { reason: "enough" }));
      assert.strictEqual(cancelled.status, 204);
      const read = yield* send(new Request(`http://nest/runs/${waiting.run}`));
      assert.strictEqual(read.status, 409);
      assert.strictEqual((yield* readJson(read)).tag, "RunCancelled");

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
        yield* send(post("/agents/echo/dispatch", { message: "sse", key: randomUUID() })),
      );
      /** The first `count` server-sent events of a response, each as its lines. */
      const read = (response: Response, count: number) =>
        Effect.promise(async () => {
          const reader = response.body?.getReader();
          const decoder = new TextDecoder();
          let text = "";
          while (reader !== undefined && text.split("\n\n").length <= count) {
            const chunk = await reader.read();
            if (chunk.done) {
              break;
            }
            text += decoder.decode(chunk.value, { stream: true });
          }
          await reader?.cancel();
          return text
            .split("\n\n")
            .slice(0, count)
            .map((block) => block.split("\n"));
        });
      const feed = yield* send(
        new Request(`http://nest/events?run=${done.run}&types=run.started,run.succeeded`),
      );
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

  it.live("answers Nest's errors with statuses", () =>
    Effect.gen(function* () {
      const send = yield* serveApp(app);
      const status = (request: Request) => Effect.map(send(request), (response) => response.status);
      assert.strictEqual(yield* status(post("/agents/nobody/dispatch", { message: "x" })), 404);
      assert.strictEqual(yield* status(post("/agents/echo/dispatch", { nope: 1 })), 400);
      assert.strictEqual(yield* status(post("/agents/echo/dispatch", "{")), 400);
      assert.strictEqual(
        yield* status(post("/agents/echo/dispatch", { message: "x", thread: "thr_nope" })),
        404,
      );
      // A body past the limit is refused before it is read whole.
      const large = { message: "x".repeat(Number(Http.MAX_BODY)) };
      assert.strictEqual(yield* status(post("/agents/echo/dispatch", large)), 413);
      // Every model out of quota.
      const exhausted = yield* send(post("/agents/echo/dispatch", { message: "limit" }));
      assert.strictEqual(exhausted.status, 503);
      const body = yield* readJson(exhausted);
      assert.match(
        body.error,
        /No model could answer:\n {2}s: usage_limit: s hit its usage limit\./,
      );
      assert.strictEqual(body.tag, "ModelsExhausted");
      // The cause (what the provider said, a path) is logged, never answered.
      assert.notMatch(JSON.stringify(body), /429|\/Users\/me/);
      // A typed agent that gives no result.
      const noResult = yield* send(post("/agents/typed/dispatch", { message: "x" }));
      assert.strictEqual(noResult.status, 502);
      assert.strictEqual(yield* status(new Request("http://nest/runs/run_nope")), 404);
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
    assert.strictEqual(statusOf(new Error("x")), 500);
  });
});
