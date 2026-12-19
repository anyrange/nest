// What Nest asks of a harness beyond a turn, through the scripted harness: questions for the user,
// modes, a model's other settings, a message's context, the host's MCP servers, a dispatch's
// tools swapped into a live session, idle sessions closed, a turn ended where it is, and the
// events a harness tells as it works.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Agent from "@nest/core/Agent";
import type * as Events from "@nest/core/Events";
import { define, failureDetail, HarnessError, MAX_DETAIL } from "@nest/core/Harness";
import type { McpServerConfig, SessionEvent } from "@nest/core/Harness";
import * as Nest from "@nest/core/Nest";
import { sqlite } from "@nest/core/storage/sqlite";
import * as Tool from "@nest/core/Tool";
import { layer, scriptedEffect } from "../src/testing.ts";
import type { Script, ScriptedOptions } from "../src/testing.ts";
import { withoutTimeLimit } from "./helpers.ts";

const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

const echo = Agent.make({ name: "echo", instructions: "Echo." });

/** Nest on one scripted harness, `s`, with `echo` and the agents given. */
const withNest =
  (
    harness: ReturnType<typeof scriptedEffect>,
    options: Partial<Nest.Options> = {},
    agents: ReadonlyArray<Agent.Any> = [],
  ) =>
  <A, E>(effect: Effect.Effect<A, E, Nest.Nest>) =>
    Effect.provide(
      effect,
      layer({
        agents: [echo, ...agents],
        harnesses: { s: harness.harness },
        models: ["s"],
        ...options,
      }),
    );

const pendingIn = (run: Nest.Run) =>
  run.requests.pending.pipe(
    Effect.repeat({
      until: (pending) => pending.length > 0,
      schedule: Schedule.spaced("10 millis"),
    }),
  );

const until = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.die(new Error("The condition was not met in time.")),
    }),
  );

/** Dispatches, and waits for the answer: its text, and the run's thread. */
const answered = (nest: Nest.Nest["Service"], agent: string, options: Nest.DispatchOptions) =>
  Effect.gen(function* () {
    const run = yield* nest.dispatch(agent, options);
    const result = yield* run.await;
    return { text: result.text, thread: run.thread, run: run.id };
  });

const storedTypes = (stored: ReadonlyArray<Events.Stored>) => stored.map(({ event }) => event.type);

describe("questions", () => {
  const asking = scriptedEffect((turn) =>
    Effect.gen(function* () {
      if (lastLine(turn.prompt) === "edit") {
        const decision = yield* turn.ask({ kind: "edit", title: "Edit README.md" });
        return decision?.outcome ?? "released";
      }
      const answer = yield* turn.question({
        title: "Paint",
        questions: [
          {
            id: "color",
            prompt: "Which color?",
            options: [
              { id: "red", label: "Red" },
              { id: "blue", label: "Blue" },
            ],
          },
          { id: "note", prompt: "Anything else?" },
        ],
      });
      return answer === undefined ? "nobody" : JSON.stringify(answer);
    }),
  );

  it.live("asks the caller, and takes only answers that fit", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "ask", permissions: "ask" });
      const [request] = yield* pendingIn(run);
      assert.deepInclude(request, { kind: "question", status: "open", run: run.id });
      assert.deepInclude(request!.payload, { title: "Paint" });
      const id = request!.id;
      const refused = (answer: unknown) => Effect.flip(nest.requests.answer(id, answer as any));
      // A decision is an approval's answer.
      const decision = yield* refused({ outcome: "allow_once" });
      assert.strictEqual(decision._tag, "InvalidAnswer");
      assert.match(decision.message, /takes answers to its questions/);
      const unknownOption = yield* refused({ answers: { color: "green", note: "" } });
      assert.match(unknownOption.message, /does not offer "green" \(it offers red, blue\)/);
      const missing = yield* refused({ answers: { color: "red" } });
      assert.match(missing.message, /question "note" has no answer/);
      const unknownQuestion = yield* refused({ answers: { color: "red", note: "", size: "L" } });
      assert.match(unknownQuestion.message, /it has no question "size"/);
      const two = yield* refused({ answers: { color: ["red", "blue"], note: "" } });
      assert.match(two.message, /takes one answer/);
      // Still open after all of them.
      assert.strictEqual((yield* run.requests.pending).length, 1);

      yield* run.requests.answer(id, { answers: { color: "blue", note: "Matte." } });
      assert.deepStrictEqual(JSON.parse((yield* run.await).text), {
        answers: { color: "blue", note: "Matte." },
      });
      const stored = yield* nest.export({ run: run.id });
      const types = storedTypes(stored);
      assert.includeMembers(types, ["request.opened", "request.resolved"]);
      assert.notInclude(types, "request.cancelled");
    }).pipe(withNest(asking)),
  );

  it.live("declining answers every question with what there was", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "ask", permissions: "ask" });
      const [request] = yield* pendingIn(run);
      yield* nest.requests.answer(request!.id, { answers: { color: "red" }, cancelled: true });
      assert.deepStrictEqual(JSON.parse((yield* run.await).text), {
        answers: { color: "red" },
        cancelled: true,
      });
    }).pipe(withNest(asking)),
  );

  it.live("an approval takes no answers to questions", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "edit", permissions: "ask" });
      const [request] = yield* pendingIn(run);
      assert.strictEqual(request!.kind, "approval");
      const wrong = yield* Effect.flip(
        nest.requests.answer(request!.id, { answers: { color: "red" } }),
      );
      assert.strictEqual(wrong._tag, "InvalidAnswer");
      assert.match(wrong.message, /takes a decision/);
      yield* nest.requests.answer(request!.id, { outcome: "allow_once" });
      assert.strictEqual((yield* run.await).text, "allow_once");
    }).pipe(withNest(asking)),
  );

  it.live("under ask, a tool of another MCP server is the caller's to allow", () => {
    const external = scriptedEffect(
      (turn) =>
        Effect.map(
          turn.ask({
            kind: "other",
            title: "Create an issue",
            tool: "mcp__github__create_issue",
            input: { title: "Bug" },
          }),
          (decision) => decision?.outcome ?? "released",
        ),
      { externalMcp: true },
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", {
        message: "file it",
        permissions: "ask",
        mcpServers: [{ name: "github", transport: "stdio", command: "github-mcp" }],
      });
      const [request] = yield* pendingIn(run);
      assert.strictEqual(request!.kind, "approval");
      assert.deepInclude(request!.payload, { tool: "mcp__github__create_issue" });
      yield* nest.requests.answer(request!.id, { outcome: "reject", reason: "Not now." });
      assert.strictEqual((yield* run.await).text, "reject");
    }).pipe(withNest(external));
  });

  it.live("an approval shows the whole input, not a cut one", () => {
    const command = `echo ${"x".repeat(10_000)} END-OF-COMMAND`;
    const long = scriptedEffect((turn) =>
      Effect.map(
        turn.ask({ kind: "execute", title: "Run a command", tool: "Bash", input: { command } }),
        (decision) => decision?.outcome ?? "released",
      ),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "run it", permissions: "ask" });
      yield* pendingIn(run);
      const [request] = yield* nest.requests.list({ run: run.id });
      const payload = request!.payload as { readonly input?: { readonly command?: string } };
      assert.strictEqual(payload.input?.command, command);
      yield* nest.requests.answer(request!.id, { outcome: "allow_once" });
      assert.strictEqual((yield* run.await).text, "allow_once");
    }).pipe(withNest(long));
  });

  it.live("with nobody to answer (permissions auto), the agent is given no way to ask", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const result = yield* answered(nest, "echo", { message: "ask" });
      assert.strictEqual(result.text, "nobody");
      assert.isUndefined(asking.opened.at(-1)?.ask);
    }).pipe(withNest(asking)),
  );

  it.live("a question still open when the run is cancelled is cancelled with it", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "ask", permissions: "ask" });
      const [request] = yield* pendingIn(run);
      yield* run.cancel();
      yield* Effect.exit(run.await);
      assert.deepStrictEqual(yield* run.requests.pending, []);
      const late = yield* Effect.flip(
        nest.requests.answer(request!.id, { answers: { color: "red", note: "" } }),
      );
      assert.strictEqual(late._tag, "UnknownRequest");
      const types = storedTypes(yield* nest.export({ run: run.id }));
      assert.include(types, "request.cancelled");
    }).pipe(withNest(asking)),
  );
});

describe("a session's settings", () => {
  /** Says what its session was opened with, and the mode it is in. */
  const telling = (options: ScriptedOptions = {}) =>
    scriptedEffect(
      (turn) =>
        Effect.succeed(
          JSON.stringify({
            session: turn.session,
            mode: turn.mode ?? null,
            index: turn.index,
            prompt: withoutTimeLimit(turn.prompt),
          }),
        ),
      options,
    );

  it.live("a mode: the agent's, then a dispatch's, set in the open session", () => {
    const harness = telling({ modes: ["plan", "default"] });
    const planner = Agent.make({ name: "planner", instructions: "Plan.", mode: "plan" });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "planner", { message: "one" });
      assert.strictEqual(JSON.parse(first.text).mode, "plan");
      assert.strictEqual(harness.opened[0]?.mode, "plan");
      // The thread's next message, in another mode: the same session, its mode changed.
      const next = yield* answered(nest, "planner", {
        thread: first.thread,
        message: "two",
        mode: "default",
      });
      assert.deepInclude(JSON.parse(next.text), { mode: "default", index: 1 });
      assert.strictEqual(harness.opened.length, 1);
      assert.deepStrictEqual(harness.modes, [{ session: "scripted-1", mode: "default" }]);
    }).pipe(withNest(harness, {}, [planner]));
  });

  it.live("a harness with no modes says it runs without one", () => {
    const harness = telling();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "one", mode: "plan" });
      yield* run.await;
      const notices = (yield* nest.export({ run: run.id })).flatMap(({ event }) =>
        event.type === "session.updated" && typeof event["notice"] === "string"
          ? [event["notice"]]
          : [],
      );
      assert.isTrue(notices.some((notice) => /has no modes/.test(notice)));
    }).pipe(withNest(harness));
  });

  it.live("a model's other settings, and what the instructions do", () => {
    const harness = telling();
    const replacing = Agent.make({
      name: "replacing",
      instructions: "Only this.",
      instructionsMode: "replace",
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* answered(nest, "replacing", {
        message: "one",
        options: { fastMode: true, effort: "high" },
      });
      const opened = harness.opened[0];
      assert.strictEqual(opened?.instructionsMode, "replace");
      assert.deepInclude(opened?.modelOptions ?? {}, { fastMode: true });
      assert.strictEqual(opened?.effort, "high");
    }).pipe(withNest(harness, {}, [replacing]));
  });

  it.live("a message's context goes with it alone, in the same session", () => {
    const harness = telling();
    const informed = Agent.make({
      name: "informed",
      instructions: "Read.",
      context: "Repo: nest.",
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "informed", {
        message: "one",
        context: "File: a.ts",
      });
      const told = JSON.parse(first.text).prompt as string;
      assert.match(told, /<context>[\s\S]*Context: nest\.|<context>[\s\S]*Repo: nest\./);
      assert.match(told, /File: a\.ts/);
      const second = yield* answered(nest, "informed", {
        thread: first.thread,
        message: "two",
        context: "File: b.ts",
      });
      const again = JSON.parse(second.text) as { prompt: string; index: number };
      assert.match(again.prompt, /File: b\.ts/);
      assert.notMatch(again.prompt, /File: a\.ts/);
      // Another context is no reason for another session.
      assert.strictEqual(again.index, 1);
      assert.strictEqual(harness.opened.length, 1);
    }).pipe(withNest(harness, { context: "Nest-wide." }, [informed]));
  });

  it.live("an agent's context may come of its thread's data", () => {
    const harness = telling();
    const placed = Agent.make({
      name: "placed",
      data: Schema.Struct({ project: Schema.String }),
      context: (data) => `Project: ${data.project}.`,
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "placed", { message: "one", data: { project: "web" } });
      assert.match(JSON.parse(first.text).prompt as string, /<context>[\s\S]*Project: web\./);
      const other = yield* answered(nest, "placed", { message: "two", data: { project: "api" } });
      assert.match(JSON.parse(other.text).prompt as string, /Project: api\./);
    }).pipe(withNest(harness, {}, [placed]));
  });

  it.live("the host's MCP servers: Nest's, the agent's and the dispatch's, by name", () => {
    const harness = telling({ externalMcp: true });
    const docs: McpServerConfig = { name: "docs", transport: "http", url: "https://docs.example" };
    const linked = Agent.make({
      name: "linked",
      instructions: "Look it up.",
      mcpServers: [{ name: "search", transport: "stdio", command: "search-mcp" }, docs],
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* answered(nest, "linked", {
        message: "one",
        mcpServers: [{ name: "docs", transport: "http", url: "https://other.example" }],
      });
      const servers = harness.opened[0]?.mcpServers ?? [];
      // The dispatch's `docs` takes the place of the agent's.
      assert.sameDeepMembers(
        servers.map((server) => [
          server.name,
          server.transport === "http" ? server.url : server.command,
        ]),
        [
          ["global", "global-mcp"],
          ["search", "search-mcp"],
          ["docs", "https://other.example"],
        ],
      );
    }).pipe(
      withNest(
        harness,
        { mcpServers: [{ name: "global", transport: "stdio", command: "global-mcp" }] },
        [linked],
      ),
    );
  });

  it.live("a harness that cannot connect to MCP servers runs without them, and says so", () => {
    const harness = telling();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", {
        message: "one",
        mcpServers: [{ name: "docs", transport: "stdio", command: "docs-mcp" }],
      });
      yield* run.await;
      const notices = (yield* nest.export({ run: run.id })).flatMap(({ event }) =>
        typeof event["notice"] === "string" ? [event["notice"]] : [],
      );
      assert.isTrue(
        notices.some((notice) => /cannot connect to other MCP servers.*docs/.test(notice)),
      );
    }).pipe(withNest(harness));
  });

  it.live("MCP servers that are not ones are refused", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const named = yield* Effect.flip(
        nest.dispatch("echo", {
          message: "one",
          mcpServers: [{ name: "nest", transport: "stdio", command: "x" }],
        }),
      );
      assert.deepInclude(named, { _tag: "InvalidDispatch", reason: "invalid_mcp_servers" });
      const twice = yield* Effect.flip(
        nest.dispatch("echo", {
          message: "one",
          mcpServers: [
            { name: "a", transport: "stdio", command: "x" },
            { name: "a", transport: "stdio", command: "y" },
          ],
        }),
      );
      assert.deepInclude(twice, { _tag: "InvalidDispatch", reason: "invalid_mcp_servers" });
    }).pipe(withNest(telling({ externalMcp: true }))),
  );
});

describe("a dispatch's tools in a live session", () => {
  it.live(
    "the next message's tools are new closures by the same names, in the same session",
    () => {
      const harness = scriptedEffect((turn) =>
        Effect.map(turn.callTool("whoami", {}), (outcome) => `${turn.index}: ${outcome.text}`),
      );
      const tool = (answer: string) =>
        Tool.make("whoami", {
          description: "Says who answers.",
          input: Schema.Struct({}),
          run: () => Effect.succeed(answer),
        });
      return Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const first = yield* answered(nest, "echo", {
          message: "one",
          tools: [tool("first")],
        });
        assert.strictEqual(first.text, "0: first");
        const second = yield* answered(nest, "echo", {
          thread: first.thread,
          message: "two",
          tools: [tool("second")],
        });
        assert.strictEqual(second.text, "1: second");
        assert.strictEqual(harness.opened.length, 1);
      }).pipe(withNest(harness));
    },
  );

  it.live("tools of other names need a session of their own", () => {
    const harness = scriptedEffect((turn) =>
      Effect.map(
        turn.tools,
        (tools) => `${turn.index}: ${tools.map((tool) => tool.name).join(",")}`,
      ),
    );
    const named = (name: string) =>
      Tool.make(name, {
        description: "A tool.",
        input: Schema.Struct({}),
        run: () => Effect.succeed(name),
      });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", {
        message: "one",
        tools: [named("alpha")],
      });
      const second = yield* answered(nest, "echo", {
        thread: first.thread,
        message: "two",
        tools: [named("beta")],
      });
      assert.match(second.text, /^0: .*beta/);
      assert.strictEqual(harness.opened.length, 2);
    }).pipe(withNest(harness));
  });
});

describe("live sessions", () => {
  const quick = () => scriptedEffect((turn) => Effect.succeed(`${turn.session} ${turn.index}`));

  it.live("one no run uses is closed once it has been idle long enough", () => {
    const harness = quick();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const first = yield* answered(nest, "echo", { message: "one" });
      yield* until(
        Effect.sync(() => harness.closed.length),
        (closed) => closed === 1,
      );
      // The thread's next message opens it again, resumed.
      const next = yield* answered(nest, "echo", {
        thread: first.thread,
        message: "two",
      });
      assert.strictEqual(next.text, `${first.text.split(" ")[0]} 0`);
      assert.isTrue(harness.opened.length === 2 && harness.opened[1]?.resume !== undefined);
    }).pipe(withNest(harness, { sessionIdleTimeout: "100 millis" }));
  });

  it.live("past maxLiveSessions, the idle one least lately used is closed", () => {
    const harness = quick();
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const a = yield* answered(nest, "echo", { message: "a" });
      yield* answered(nest, "echo", { message: "b" });
      // Two open: `a`'s was used least lately.
      assert.deepStrictEqual(harness.closed, []);
      yield* answered(nest, "echo", { message: "c" });
      assert.deepStrictEqual(harness.closed, [a.text.split(" ")[0]]);
    }).pipe(withNest(harness, { maxLiveSessions: 2, sessionIdleTimeout: 0 }));
  });

  it.live("a session a run works in is not closed to make room", () => {
    let release: (() => void) | undefined;
    const holding = scriptedEffect((turn) =>
      lastLine(turn.prompt) === "hold"
        ? Effect.as(
            Effect.callback<void>((resume) => {
              release = () => resume(Effect.void);
            }),
            `${turn.session} held`,
          )
        : Effect.succeed(`${turn.session} quick`),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const held = yield* nest.dispatch("echo", { message: "hold" });
      yield* Stream.runHead(nest.events({ run: held.id, types: ["turn.started"] }));
      const quickOne = yield* answered(nest, "echo", { message: "quick" });
      // The held one is busy: room is made by closing nothing, so both were open. Once the quick
      // one's run lets its session go, that one is over the limit and idle, and goes, even with
      // no idle timeout; the held one stays.
      yield* until(
        Effect.sync(() => holding.closed.length),
        (closed) => closed > 0,
      );
      assert.deepStrictEqual(holding.closed, [quickOne.text.split(" ")[0]]);
      release?.();
      const done = yield* held.await;
      assert.match(done.text, /held$/);
      assert.match(quickOne.text, /quick$/);
    }).pipe(withNest(holding, { maxLiveSessions: 1, sessionIdleTimeout: 0 }));
  });
});

describe("run.interrupt()", () => {
  /** Says something, then works on until it is stopped. */
  const working: Script = (turn) =>
    lastLine(turn.prompt) === "work"
      ? Effect.andThen(
          Effect.sync(() => turn.say("Half way there.")),
          Effect.never,
        )
      : Effect.succeed(`${turn.session} ${turn.index}: ${lastLine(turn.prompt)}`);

  it.live("ends the turn with what was said, and the thread goes on in the same session", () => {
    const harness = scriptedEffect(working);
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "work" });
      yield* until(
        Effect.map(nest.export({ run: run.id }), (stored) => storedTypes(stored)),
        (types) => types.includes("turn.started"),
      );
      yield* Effect.sleep("50 millis");
      assert.isTrue(yield* run.interrupt({ reason: "Enough." }));
      const result = yield* run.await;
      assert.strictEqual(result.text, "Half way there.");
      assert.deepStrictEqual(harness.interrupts, ["scripted-1"]);
      const types = storedTypes(yield* nest.export({ run: run.id }));
      assert.include(types, "turn.interrupted");
      // Nothing to interrupt now.
      assert.isFalse(yield* run.interrupt());
      const next = yield* answered(nest, "echo", {
        thread: run.thread,
        message: "again",
      });
      assert.strictEqual(next.text, "scripted-1 1: again");
      assert.strictEqual(harness.opened.length, 1);
    }).pipe(withNest(harness));
  });

  it.live("an agent with a typed result it had not given ends without one", () => {
    const harness = scriptedEffect(working);
    const typed = Agent.make({
      name: "typed",
      instructions: "Answer.",
      result: Schema.Struct({ answer: Schema.String }),
    });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("typed", { message: "work" });
      yield* until(
        Effect.map(nest.export({ run: run.id }), (stored) => storedTypes(stored)),
        (types) => types.includes("turn.started"),
      );
      yield* Effect.sleep("50 millis");
      assert.isTrue(yield* run.interrupt());
      const failed = yield* Effect.flip(run.await);
      assert.deepInclude(failed, { _tag: "NoResult", reason: "not_submitted" });
    }).pipe(withNest(harness, {}, [typed]));
  });

  it.live("a harness that cannot end a turn by itself is stopped, with what it said", () => {
    const harness = scriptedEffect(working, { interrupt: false });
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "work" });
      yield* until(
        Effect.map(nest.export({ run: run.id }), (stored) => storedTypes(stored)),
        (types) => types.includes("turn.started"),
      );
      yield* Effect.sleep("50 millis");
      assert.isTrue(yield* run.interrupt());
      assert.strictEqual((yield* run.await).text, "Half way there.");
      assert.deepStrictEqual(harness.interrupts, []);
    }).pipe(withNest(harness));
  });
});

describe("what a harness tells as it works", () => {
  /** Released once the test watches the run. */
  let watching: Deferred.Deferred<void> | undefined;
  const telling = scriptedEffect((turn) =>
    Effect.gen(function* () {
      if (watching !== undefined) {
        yield* Deferred.await(watching);
      }
      const emit = (event: SessionEvent) => turn.emit(event);
      emit({ type: "commands.updated", commands: [{ name: "compact", hint: "<instructions>" }] });
      emit({
        type: "plan.updated",
        steps: [
          { text: "Read", status: "completed" },
          { text: "Fix", status: "in_progress", priority: "high" },
        ],
      });
      emit({
        type: "tool.started",
        item: "t1",
        title: "Edit a.ts",
        kind: "edit",
        locations: [{ path: "a.ts", line: 3 }],
      });
      emit({ type: "tool.output.delta", item: "t1", text: "compiling " });
      emit({ type: "tool.output.delta", item: "t1", text: "done" });
      emit({
        type: "tool.completed",
        item: "t1",
        title: "Edit a.ts",
        kind: "edit",
        status: "completed",
        diffs: [{ path: "a.ts", oldText: "let a", newText: "const a" }],
        content: [{ type: "text", text: "Edited." }],
      });
      return "Done.";
    }),
  );

  it.live("plans, commands and a tool's details are kept; what a tool prints is only live", () => {
    const database = join(mkdtempSync(join(tmpdir(), "nest-told-")), "nest.db");
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const go = yield* Deferred.make<void>();
      watching = go;
      const run = yield* nest.dispatch("echo", { message: "go" });
      // What this process watches, until the run ends: from before the tool prints.
      const watched = yield* run.events().pipe(Stream.runCollect, Effect.forkChild);
      yield* until(Effect.map(nest.export({ run: run.id }), storedTypes), (types) =>
        types.includes("turn.started"),
      );
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(go, undefined);
      yield* run.await;
      const stored = (yield* nest.export({ run: run.id })).map(({ event }) => event);
      const types = stored.map((event) => event.type);
      assert.includeMembers(types, [
        "plan.updated",
        "commands.updated",
        "tool.started",
        "tool.completed",
      ]);
      // Deltas are for watching: the store keeps none of them.
      assert.notInclude(types, "tool.output.delta");
      assert.deepInclude(
        stored.find((event) => event.type === "plan.updated"),
        {
          steps: [
            { text: "Read", status: "completed" },
            { text: "Fix", status: "in_progress", priority: "high" },
          ],
        },
      );
      assert.deepInclude(
        stored.find((event) => event.type === "tool.started"),
        {
          locations: [{ path: "a.ts", line: 3 }],
        },
      );
      assert.deepInclude(
        stored.find((event) => event.type === "tool.completed"),
        {
          diffs: [{ path: "a.ts", oldText: "let a", newText: "const a" }],
          content: [{ type: "text", text: "Edited." }],
        },
      );
      const seen = yield* Fiber.join(watched);
      assert.deepStrictEqual(
        [...seen].flatMap(({ event }) =>
          event.type === "tool.output.delta" ? [event["text"]] : [],
        ),
        ["compiling ", "done"],
      );
      // Each delta says where its text starts in its item's.
      assert.deepStrictEqual(
        [...seen].flatMap(({ event }) =>
          event.type === "tool.output.delta" ? [event["offset"]] : [],
        ),
        [0, "compiling ".length],
      );
    }).pipe(withNest(telling, { storage: sqlite(database) }));
  });
});

describe("a harness's command", () => {
  it.live("goes first in its message, with no time limit before it", () => {
    const harness = scriptedEffect((turn) => Effect.succeed(turn.prompt));
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const command = yield* answered(nest, "echo", { message: "/compact keep the plan" });
      assert.strictEqual(command.text, "/compact keep the plan");
      const plain = yield* answered(nest, "echo", { message: "hello", thread: command.thread });
      assert.match(plain.text, /^You have /);
    }).pipe(withNest(harness, { context: "The file open is a.ts." }));
  });
});

describe("the feed's head", () => {
  it.live("eventsHead, and a feed from now gives only what comes next", () => {
    const harness = scriptedEffect((turn) => Effect.succeed(lastLine(turn.prompt)));
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      yield* answered(nest, "echo", { message: "before" });
      const head = yield* nest.eventsHead;
      assert.isAbove(head, 0);
      const next = yield* nest
        .events({ after: "now", live: false })
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      yield* Effect.sleep("50 millis");
      const later = yield* answered(nest, "echo", { message: "after" });
      const [first] = [...(yield* Fiber.join(next))];
      // The new thread's first event: none of the run before.
      assert.deepInclude(first, { thread: later.thread });
      assert.isAbove(first !== undefined && "gseq" in first ? first.gseq : 0, head);
      assert.strictEqual(first?.event.type, "thread.created");
    }).pipe(withNest(harness));
  });
});

describe("why an attempt failed", () => {
  it("a harness's exit code and the end of what it said are in its message", () => {
    const error = new HarnessError({
      kind: "provider",
      harness: "Claude Code",
      reason: "exited",
      exitCode: 1,
      detail: failureDetail("\u001b[31mboom:\u001b[0m\n  out of\tmemory\n"),
    });
    assert.strictEqual(error.message, "Claude Code exited (code 1): boom: out of memory");
    assert.strictEqual(
      new HarnessError({ kind: "provider", harness: "Pi", reason: "exited" }).message,
      "Pi exited.",
    );
    assert.strictEqual(failureDetail("x".repeat(5000))?.length, MAX_DETAIL);
  });

  it.live("the attempt's event keeps them; a harness that never opens is given up on", () => {
    const failing = scriptedEffect(() =>
      Effect.fail(
        new HarnessError({
          kind: "provider",
          harness: "Scripted",
          reason: "exited",
          exitCode: 2,
          detail: "segfault",
        }),
      ),
    );
    const answering = scriptedEffect(() => Effect.succeed("answered"));
    const stuck = define(
      Effect.succeed({
        label: "Stuck",
        capabilities: {
          structuredOutput: false,
          nativeSkills: false,
          inProcessTools: true,
          resume: false,
          steer: false,
          attachments: false,
        },
        open: () => Effect.never,
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const run = yield* nest.dispatch("echo", { message: "go" });
      assert.strictEqual((yield* run.await).text, "answered");
      const failed = (yield* nest.export({ run: run.id }))
        .map(({ event }) => event)
        .filter((event) => event.type === "attempt.failed");
      assert.deepInclude(failed[0], {
        model: "f",
        error: {
          kind: "provider",
          reason: "exited",
          message: "Scripted exited (code 2): segfault",
          exitCode: 2,
          detail: "segfault",
        },
      });
      assert.deepInclude(failed[1], { model: "stuck" });
      assert.deepInclude(failed[1]?.["error"], { kind: "timeout", reason: "no_answer" });
    }).pipe(
      Effect.provide(
        layer({
          agents: [echo],
          harnesses: { f: failing.harness, stuck, s: answering.harness },
          models: ["f", "stuck", "s"],
          openTimeout: "200 millis",
        }),
      ),
    );
  });
});
