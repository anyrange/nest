// A run as spans: one trace for all that a dispatch led to, whichever process or machine did it,
// with what the agent did told by OpenTelemetry's names for it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { HarnessError } from "@nest/core/Harness";
import * as Http from "@nest/core/Http";
import * as Job from "@nest/core/Job";
import * as Nest from "@nest/core/Nest";
import * as Preset from "@nest/core/Preset";
import * as Remote from "@nest/core/Remote";
import { sqlite } from "../src/storage/sqlite.ts";
import { layer, scriptedEffect } from "../src/testing.ts";
import { awaitRunWithin, lastLine, open, serveApp, until } from "./helpers.ts";

/** A tracer that keeps its spans. */
const recorder = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  /** By a span's name, or by its operation, which its name has more after. */
  const named = (name: string) =>
    spans.filter(
      (span) => span.name === name || span.attributes.get("gen_ai.operation.name") === name,
    );
  return {
    spans,
    layer: Layer.succeed(Tracer.Tracer, tracer),
    named,
    one: (name: string) => {
      const found = named(name);
      assert.strictEqual(found.length, 1, `${name}: ${spans.map((span) => span.name).join(", ")}`);
      return found[0]!;
    },
  };
};

const parentOf = (span: Tracer.NativeSpan) => Option.getOrUndefined(span.parent)?.spanId;
const failed = ({ status }: Tracer.NativeSpan) =>
  status._tag === "Ended" && Exit.isFailure(status.exit);
const lasted = ({ status }: Tracer.NativeSpan) =>
  status._tag === "Ended" ? Number(status.endTime - status.startTime) / 1e6 : Number.NaN;
const get = (span: Tracer.NativeSpan, key: string) => span.attributes.get(key);

const lead = Preset.make({
  name: "lead",
  instructions: "ROLE:lead",
  toolkits: { delegation: { preset: "worker" } },
});
const worker = Preset.make({ name: "worker", instructions: "ROLE:worker" });

const agents = scriptedEffect((turn) =>
  Effect.gen(function* () {
    if (turn.instructions.includes("ROLE:lead")) {
      if (turn.prompt.includes("What you waited for that has ended:")) {
        return "all done";
      }
      yield* turn.callTool("delegate", { task: "paint", mode: "wait" });
      return "handed out";
    }
    turn.emit({
      type: "tool.started",
      item: "t1",
      title: "Read a file",
      kind: "read",
      tool: "Read",
      input: { path: "a.txt", token: "sk-verysecretvalue" },
    });
    turn.emit({
      type: "tool.completed",
      item: "t1",
      title: "Read a file",
      kind: "read",
      status: "failed",
      output: "no such file",
    });
    turn.emit({
      type: "usage",
      inputTokens: 10,
      outputTokens: 3,
      cachedReadTokens: 4,
      totalTokens: 13,
      cost: { amount: 0.25, currency: "USD" },
    });
    return `did ${lastLine(turn.prompt)}`;
  }),
);

const options: Nest.Options = {
  presets: [lead, worker],
  providers: { s: agents.harness },
  model: { provider: "s", model: "big", options: { effort: "high" } },
};

describe("a run's spans", () => {
  it.live("are one trace with its caller's and its children's", () => {
    const kept = recorder();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest
        .dispatch("lead", { message: "go", actor: { kind: "user", id: "ana" } })
        .pipe(Effect.withSpan("app"));
      assert.strictEqual((yield* run.await).text, "all done");
      yield* until(
        Effect.sync(() => kept.named("nest.run")),
        (runs) => runs.length === 3 && runs.every(({ status }) => status._tag === "Ended"),
      );

      const app = kept.one("app");
      const [first, child, second] = kept.named("nest.run");
      assert(first !== undefined && child !== undefined && second !== undefined);
      for (const { name, traceId } of kept.spans.filter(({ name }) =>
        /^(nest|chat|execute)/.test(name),
      )) {
        assert.strictEqual(traceId, app.traceId, name);
      }
      // The parent's stretches are beneath one span; the child beneath the call that made it.
      assert.strictEqual(parentOf(first), parentOf(second));
      assert.strictEqual(get(first, "nest.run.state"), "waiting");
      assert.strictEqual(get(second, "nest.run.state"), "succeeded");
      assert.strictEqual(get(second, "nest.run.resumed"), true);
      assert.strictEqual(get(first, "user.id"), "ana");
      assert.strictEqual(get(first, "gen_ai.conversation.id"), run.thread);
      const delegate = kept.one("nest.delegate");
      assert.strictEqual(get(child, "nest.run.id"), get(delegate, "nest.delegate.run"));
      const tool = kept
        .named("execute_tool")
        .find((span) => get(span, "gen_ai.tool.name") === "delegate");
      assert(tool !== undefined);
      assert.strictEqual(parentOf(delegate), tool.spanId);
      const chat = kept.named("chat").find((span) => span.spanId === parentOf(tool));
      assert(chat !== undefined, "the tool is called in a turn");
      const wait = kept.one("nest.wait");
      assert.strictEqual(get(wait, "nest.wait.for"), "runs");
      assert.strictEqual(parentOf(wait), parentOf(first));
      // The child's trace, as the store has it, is what it goes on with.
      const stored = Option.getOrThrow(yield* nest.runs.read(String(get(child, "nest.run.id"))));
      assert.strictEqual(stored.trace?.traceId, app.traceId);
      assert.strictEqual(stored.trace?.spanId, parentOf(child));
    }).pipe(Effect.provide(layer(options).pipe(Layer.provideMerge(kept.layer))), Effect.scoped);
  });

  it.live("say what a turn used and did, and hold no content unless asked", () =>
    Effect.gen(function* () {
      const spansWith = (more: Nest.Options) => {
        const kept = recorder();
        return Effect.gen(function* () {
          const nest = yield* open(layer({ ...options, ...more }));
          yield* (yield* nest.dispatch("worker", { message: "paint" })).await;
          return kept;
        }).pipe(Effect.provide(kept.layer), Effect.scoped);
      };
      const kept = yield* spansWith({});
      const chat = kept.one("chat");
      assert.strictEqual(chat.name, "chat big");
      for (const [key, value] of Object.entries({
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": "s",
        "gen_ai.request.model": "big",
        "nest.model.options.effort": "high",
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.usage.output_tokens": 3,
        "gen_ai.usage.cache_read.input_tokens": 4,
        "gen_ai.usage.cost": 0.25,
      })) {
        assert.strictEqual(get(chat, key), value, key);
      }
      const tool = kept.one("execute_tool");
      assert.strictEqual(tool.name, "execute_tool Read");
      assert.strictEqual(get(tool, "gen_ai.tool.name"), "Read");
      assert.strictEqual(parentOf(tool), chat.spanId);
      assert.isTrue(failed(tool));
      assert.isFalse(failed(chat));
      const told = JSON.stringify(kept.spans.map((span) => [...span.attributes]));
      assert.notInclude(told, "a.txt");
      assert.notInclude(told, "paint");

      const redacted = yield* spansWith({ captureContent: "redacted" });
      const input = String(get(redacted.one("execute_tool"), "gen_ai.tool.call.arguments"));
      assert.include(input, "a.txt");
      assert.notInclude(input, "verysecret");
      const [said] = JSON.parse(String(get(redacted.one("chat"), "gen_ai.output.messages")));
      assert.deepStrictEqual(said, {
        role: "assistant",
        parts: [{ type: "text", content: "did paint" }],
      });
    }),
  );

  it.live("tell a failover from its first model to the next", () => {
    const kept = recorder();
    const flaky = scriptedEffect((turn) =>
      turn.model === "down"
        ? Effect.fail(new HarnessError({ kind: "provider", harness: "s", reason: "failed" }))
        : Effect.succeed("up"),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch({
        message: "x",
        model: [
          { provider: "s", model: "down" },
          { provider: "s", model: "up" },
        ],
      });
      yield* run.await;
      const attempts = kept.named("nest.attempt");
      assert.deepStrictEqual(
        attempts.map((span) => [get(span, "gen_ai.request.model"), failed(span)]),
        [
          ["down", true],
          ["up", false],
        ],
      );
      assert.strictEqual(get(attempts[0]!, "nest.run.id"), run.id);
    }).pipe(
      Effect.provide(
        layer({ providers: { s: flaky.harness } }).pipe(Layer.provideMerge(kept.layer)),
      ),
      Effect.scoped,
    );
  });

  it.live("tell a workflow's phases and agents, and those an earlier run kept", () => {
    const kept = recorder();
    const at = 1_700_000_000_000;
    const runs = scriptedEffect((turn) =>
      Effect.sync(() => {
        const agent = { state: "completed", toolCalls: 1 } as const;
        turn.emit({
          type: "workflow.updated",
          workflow: "w",
          title: "audit",
          phases: [
            { index: 1, title: "Look" },
            { index: 2, title: "Judge" },
          ],
          agents: [
            { ...agent, index: 1, label: "a", phase: 1, startedAt: at, durationMs: 500 },
            { ...agent, index: 2, label: "b", phase: 1, cached: true, startedAt: at },
            { ...agent, index: 3, label: "c", phase: 2, startedAt: at + 500, durationMs: 100 },
          ],
        });
        turn.emit({ type: "workflow.updated", workflow: "w", state: "completed" });
        return "ok";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* (yield* nest.dispatch({ message: "x" })).await;
      const whole = kept.one("nest.workflow");
      assert.strictEqual(parentOf(whole), kept.one("chat").spanId);
      const [look, judge] = kept.named("nest.workflow.phase");
      assert(look !== undefined && judge !== undefined);
      assert.strictEqual(parentOf(look), whole.spanId);
      assert.strictEqual(lasted(look), 500);
      assert.strictEqual(lasted(judge), 100);
      assert.deepStrictEqual(
        kept
          .named("nest.workflow.agent")
          .map((span) => [
            get(span, "gen_ai.agent.name"),
            parentOf(span) === look.spanId,
            get(span, "nest.workflow.cached") === true,
          ]),
        [
          ["a", true, false],
          ["b", true, true],
          ["c", false, false],
        ],
      );
    }).pipe(
      Effect.provide(
        layer({ providers: { s: runs.harness } }).pipe(Layer.provideMerge(kept.layer)),
      ),
      Effect.scoped,
    );
  });

  it.live("go on in one trace in the process that takes a job up again", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "nest-tracing-")), "nest.db");
      const publish = Job.make({
        name: "publish",
        data: Schema.Struct({}),
        run: (job) =>
          Effect.gen(function* () {
            yield* job.step("draft", Effect.succeed("d"));
            const answer = yield* job.ask("approve", {
              questions: [{ id: "ok", prompt: "Publish?" }],
            });
            return answer.status;
          }),
      });
      const nestOn = Effect.fnUntraced(function* (kept: ReturnType<typeof recorder>) {
        const scope = yield* Effect.acquireRelease(Scope.make(), (made) =>
          Scope.close(made, Exit.void),
        );
        const nest = yield* open(
          layer({ jobs: [publish], storage: sqlite(file), lease: 1000 }).pipe(
            Layer.provideMerge(kept.layer),
          ),
        ).pipe(Scope.provide(scope));
        return { nest, stop: Scope.close(scope, Exit.void) };
      });
      const before = recorder();
      const first = yield* nestOn(before);
      const run = yield* first.nest.dispatch("publish", { data: {}, message: "x" });
      yield* until(first.nest.runs.read(run.id), (found) =>
        Option.exists(found, ({ state }) => state === "waiting"),
      );
      yield* first.stop;
      yield* Effect.sleep(150);

      const after = recorder();
      const second = yield* nestOn(after);
      const [request] = yield* second.nest.requests.list({ run: run.id });
      yield* second.nest.requests.answer(request!.id, { answers: { ok: "yes" } });
      yield* awaitRunWithin("5 seconds")(second.nest, run.id);

      const [begun] = before.named("nest.run");
      const resumed = after.one("nest.run");
      assert.strictEqual(resumed.traceId, begun?.traceId);
      assert.strictEqual(parentOf(resumed), parentOf(begun!));
      assert.strictEqual(get(resumed, "nest.job"), "publish");
      // What was done before is not told of again; what was waited for has all of its time.
      assert.strictEqual(get(before.one("nest.job.step"), "nest.job.step"), "draft");
      const asked = after.one("nest.job.step");
      assert.strictEqual(get(asked, "nest.job.step.kind"), "ask");
      assert.isAtLeast(lasted(asked), 150);
      assert.strictEqual(get(after.one("nest.wait"), "nest.wait.for"), "request");
    }).pipe(Effect.scoped),
  );
});

describe("a trace over HTTP", () => {
  it.live("is gone on with by a dispatch, and sent by a client", () => {
    const kept = recorder();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const handle = yield* serveApp(Http.routes({ token: false }).pipe(Layer.provide(kept.layer)));
      const traceId = "0af7651916cd43dd8448eb211c80319c";
      const response = yield* handle(
        new Request("http://localhost/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            traceparent: `00-${traceId}-b7ad6b7169203331-01`,
          },
          body: JSON.stringify({ preset: "worker", message: "x" }),
        }),
      );
      assert.isBelow(response.status, 300);
      const [run] = yield* nest.runs.list({});
      assert.strictEqual(run?.trace?.traceId, traceId);

      const sent: Array<string | undefined> = [];
      const client = HttpClient.make((request) => {
        sent.push(request.headers["traceparent"]);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")));
      });
      yield* Remote.connect({ url: "http://localhost" }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.ignore,
        Effect.withSpan("app"),
      );
      assert.include(sent[0] ?? "", kept.one("app").traceId);
    }).pipe(Effect.provide(layer(options).pipe(Layer.provideMerge(kept.layer))), Effect.scoped);
  });
});
