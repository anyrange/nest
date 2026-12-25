// Signing a provider in and out (`nest.auth`): what is the same for every one, with scripted
// harnesses; and Claude Code, Codex and an ACP agent, with their fakes.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Auth from "@nest/core/Auth";
import { NestError } from "@nest/core/adapter";
import { build, define } from "@nest/core/Harness";
import type { Definition, Discovery } from "@nest/core/Harness";
import * as Harnesses from "@nest/core/Harnesses";
import * as Http from "@nest/core/Http";
import type * as Nest from "@nest/core/Nest";
import { Nest as NestService } from "@nest/core/Nest";
import * as SignIns from "@nest/core/SignIns";
import { acp, claude, codex } from "../src/acp.ts";
import { createNest } from "../src/index.ts";
import { layer, scripted } from "../src/testing.ts";
import type { ScriptedAuth, ScriptedSignIn } from "../src/testing.ts";
import { FAKE_ACP, FIXTURES, withEnv } from "./helpers.ts";

const open = (options: Nest.Options) =>
  Effect.map(Layer.build(layer(options)), (context) => Context.get(context, NestService));

/** The state once `done` says so. */
const until = (
  nest: NestService["Service"],
  harness: string,
  done: (state: Auth.State) => boolean,
) =>
  nest.auth
    .state(harness)
    .pipe(
      Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("20 seconds"),
    );
const waiting = (state: Auth.State) => state.interaction !== undefined;
const ended = (state: Auth.State) => ["succeeded", "failed", "cancelled"].includes(state.phase);

/** The catalog's entry of a provider. */
const entryOf = (nest: NestService["Service"], provider: string) =>
  Effect.map(nest.catalog(), (entries) => entries.find(({ name }) => name === provider));

/** The answer to what a state asks. */
const answer = (state: Auth.State, response: Auth.Response): Auth.Answer => ({
  flow: state.flow ?? "",
  interaction: state.interaction?.id ?? "",
  response,
});

const PAGE = {
  type: "browser",
  url: "https://example.com/sign-in",
  requiresConsent: false,
  acceptsCode: true,
} as const;
const KEY = {
  type: "credentials",
  fields: [{ name: "key", label: "API key", secret: true }],
} as const;

/** A harness signed in with the code `good`, whose catalog entry says whether it is. */
const account = (auth: ScriptedAuth = {}) => {
  const counts = { asked: 0, signedIn: false, aborted: 0 };
  const harness = scripted(async () => "ok", {
    discovery: (): Discovery => {
      counts.asked += 1;
      return {
        installed: true,
        auth: counts.signedIn ? "signed_in" : "signed_out",
        models: counts.signedIn ? [{ id: "m", label: "M", options: [] }] : [],
        source: "listing",
      };
    },
    auth: {
      signIn: async (flow) => {
        flow.signal.addEventListener("abort", () => {
          counts.aborted += 1;
        });
        const given = await flow.ask(PAGE);
        if (given.type !== "code" || given.code !== "good") {
          throw new Error("That code is not the one.");
        }
        counts.signedIn = true;
      },
      signOut: async () => {
        counts.signedIn = false;
      },
      ...auth,
    },
  });
  return { counts, harness };
};

const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    typeof error === "object" && error !== null && "reason" in error ? error.reason : error,
  );

describe("a sign-in", () => {
  it.live("asks for a code, ends, and has the catalog asked again", () =>
    Effect.gen(function* () {
      const { counts, harness } = account();
      const nest = yield* open({ providers: { it: harness.harness } });
      assert.strictEqual((yield* entryOf(nest, "it"))?.auth, "signed_out");
      const before = yield* nest.auth.state("it");
      assert.deepStrictEqual(before, {
        harness: "it",
        methods: [{ id: "account", name: "Account", type: "agent" }],
        canSignOut: true,
        phase: "idle",
      });

      const seen: Array<string> = [];
      const watched = yield* nest.auth.watch("it").pipe(
        Stream.tap((state) => Effect.sync(() => seen.push(state.phase))),
        Stream.takeUntil(ended),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const started = yield* nest.auth.signIn("it");
      assert.strictEqual(started.method, "account");
      assert.isString(started.expiresAt);
      const asked = yield* until(nest, "it", waiting);
      assert.deepStrictEqual(asked.interaction, { ...PAGE, id: "1" });
      // The same one, asked for again: not another.
      assert.strictEqual((yield* nest.auth.signIn("it")).flow, started.flow);
      assert.strictEqual(
        yield* reasonOf(nest.auth.signIn("it", { browser: "local" })),
        "in_progress",
      );

      const told = yield* nest.auth.respond("it", answer(asked, { type: "code", code: " good " }));
      assert.notProperty(told, "interaction");
      yield* until(nest, "it", (state) => state.phase === "succeeded");
      yield* Fiber.join(watched);
      assert.strictEqual(seen[0], "idle");
      assert.strictEqual(seen.at(-1), "succeeded");
      assert.deepInclude(yield* entryOf(nest, "it"), { auth: "signed_in", available: true });
      assert.strictEqual(counts.asked, 2);

      const out = yield* nest.auth.signOut("it");
      assert.strictEqual(out.phase, "idle");
      assert.strictEqual((yield* entryOf(nest, "it"))?.auth, "signed_out");
    }).pipe(Effect.scoped),
  );

  it.live("takes only an answer to what it asks now, and keeps none of it", () =>
    Effect.gen(function* () {
      const { harness } = account({
        signIn: async (flow) => {
          await flow.ask(PAGE);
          const given = await flow.ask(KEY, "Now the key.");
          throw new Error(given.type === "credentials" ? "No." : "Not a key.");
        },
      });
      const nest = yield* open({ providers: { it: harness.harness } });
      assert.strictEqual(
        yield* reasonOf(
          nest.auth.respond("it", {
            flow: "f",
            interaction: "1",
            response: { type: "code", code: "c" },
          }),
        ),
        "not_waiting",
      );
      yield* nest.auth.signIn("it");
      const page = yield* until(nest, "it", waiting);
      for (const response of [
        { type: "code", code: "two secret-words" },
        { type: "code", code: " " },
        { type: "browser", action: "accept" },
        { type: "credentials", values: { key: "secret" } },
      ] as const) {
        const error = yield* Effect.flip(nest.auth.respond("it", answer(page, response)));
        assert.deepInclude(error, { _tag: "AuthError", reason: "invalid_response" });
        assert.notInclude(JSON.stringify(error) + String(error), "secret");
      }
      // Not one of the answers at all: what it has is not repeated.
      const malformed = yield* Effect.flip(
        nest.auth.respond("it", answer(page, { type: "code", code: `secret${"x".repeat(5000)}` })),
      );
      assert.deepInclude(malformed, { reason: "invalid_response" });
      assert.notInclude(JSON.stringify(malformed) + String(malformed), "secret");

      yield* nest.auth.respond("it", answer(page, { type: "code", code: "c" }));
      const key = yield* until(nest, "it", (state) => state.interaction?.id === "2");
      assert.strictEqual(key.message, "Now the key.");
      assert.strictEqual(
        yield* reasonOf(nest.auth.respond("it", answer(page, { type: "code", code: "c" }))),
        "not_waiting",
      );
      const empty = yield* Effect.flip(
        nest.auth.respond("it", answer(key, { type: "credentials", values: { other: "x" } })),
      );
      assert.strictEqual(empty.message, "Enter: API key.");
      yield* nest.auth.respond(
        "it",
        answer(key, { type: "credentials", values: { key: "secret" } }),
      );
      const failed = yield* until(nest, "it", ended);
      assert.deepInclude(failed, { phase: "failed", message: "No." });
      assert.notInclude(JSON.stringify(failed), "secret");
    }).pipe(Effect.scoped),
  );

  it.live("stops when it is cancelled, and can be started again", () =>
    Effect.gen(function* () {
      let late: ScriptedSignIn | undefined;
      const { counts, harness } = account();
      const nest = yield* open({
        providers: {
          it: harness.harness,
          stubborn: account({
            signIn: async (flow) => {
              late = flow;
              await flow.show(PAGE);
              await new Promise(() => {});
            },
          }).harness.harness,
        },
      });
      yield* entryOf(nest, "it");
      const started = yield* nest.auth.signIn("it");
      yield* until(nest, "it", waiting);
      // Of another flow: nothing is stopped.
      assert.strictEqual((yield* nest.auth.cancel("it", { flow: "older" })).phase, "waiting");
      const cancelled = yield* nest.auth.cancel("it", { flow: started.flow });
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.notProperty(cancelled, "interaction");
      assert.strictEqual(counts.aborted, 1);
      // The program had started: whether it is signed in is asked again.
      yield* entryOf(nest, "it");
      assert.strictEqual(counts.asked, 2);
      assert.notStrictEqual((yield* nest.auth.signIn("it")).flow, started.flow);

      // One that goes on regardless changes nothing.
      yield* nest.auth.signIn("stubborn");
      yield* until(nest, "stubborn", waiting);
      yield* nest.auth.cancel("stubborn");
      yield* Effect.promise(async () => late?.show(PAGE).catch(() => undefined));
      assert.strictEqual((yield* nest.auth.state("stubborn")).phase, "cancelled");
    }).pipe(Effect.scoped),
  );

  it.live("ends when its provider is replaced or removed, or Nest closes", () =>
    Effect.gen(function* () {
      const first = account();
      const scope = yield* Scope.make();
      const nest = yield* open({ providers: { it: first.harness.harness } }).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      const states: Array<Auth.State> = [];
      const watched = yield* nest.auth.watch("it").pipe(
        Stream.runForEach((state) => Effect.sync(() => states.push(state))),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* nest.auth.signIn("it");
      yield* until(nest, "it", waiting);
      const second = account({ signOut: false });
      yield* nest.harnesses.set("it", second.harness.harness);
      assert.strictEqual(first.counts.aborted, 1);
      const now = yield* nest.auth.state("it");
      assert.deepInclude(now, { phase: "idle", canSignOut: false });
      assert.strictEqual(yield* reasonOf(nest.auth.signOut("it")), "unsupported");

      yield* nest.auth.signIn("it");
      yield* until(nest, "it", waiting);
      yield* nest.harnesses.remove("it");
      assert.strictEqual(second.counts.aborted, 1);
      yield* Fiber.join(watched).pipe(Effect.timeout("5 seconds"));
      assert.isTrue(states.some((state) => state.phase === "cancelled"));
      yield* Effect.flip(nest.auth.state("it"));

      const third = account();
      yield* nest.harnesses.set("it", third.harness.harness);
      yield* nest.auth.signIn("it");
      yield* until(nest, "it", waiting);
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(third.counts.aborted, 1);
    }),
  );

  it.live("goes on with a thread's session after it", () =>
    Effect.gen(function* () {
      const { harness } = account({ signIn: async () => {} });
      const nest = yield* open({
        providers: { it: harness.harness },
      });
      yield* (yield* nest.dispatch({
        message: "1",
        key: "t",
        model: { provider: "it", model: "m" },
      })).await;
      yield* nest.auth.signIn("it");
      yield* until(nest, "it", (state) => state.phase === "succeeded");
      yield* (yield* nest.dispatch({
        message: "2",
        key: "t",
        model: { provider: "it", model: "m" },
      })).await;
      assert.lengthOf(harness.opened, 2);
      assert.isString(harness.opened[1]?.resume);
    }).pipe(Effect.scoped),
  );

  /** A harness with this `auth`, and its sign-ins, which count the states they tell. */
  const signInsOf = (auth: Partial<Auth.Capability>) =>
    Effect.gen(function* () {
      const base = build(scripted(async () => "ok").harness);
      const harnesses = yield* Harnesses.make(
        new Map([
          [
            "it",
            define(
              Effect.map(base, (harness) => ({
                ...harness,
                auth: {
                  describe: Effect.succeed({
                    methods: [{ id: "account", name: "Account", type: "agent" as const }],
                    canSignOut: false,
                  }),
                  signIn: () => Effect.never,
                  signOut: Effect.void,
                  ...auth,
                },
              })),
            ),
          ],
        ]),
      );
      const told = { count: 0 };
      const signIns = yield* SignIns.make(harnesses, { onState: () => (told.count += 1) });
      return { harnesses, signIns, told };
    });

  it.live("is told of once while it stays the same, however often it is read", () =>
    Effect.gen(function* () {
      const { signIns, told } = yield* signInsOf({
        describe: Effect.fail(Auth.failed("It is not installed.")),
      });
      for (let read = 0; read < 3; read++) {
        assert.strictEqual((yield* signIns.state("it")).message, "It is not installed.");
      }
      assert.strictEqual(told.count, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("started again while the one before is stopping is a new one", () =>
    Effect.gen(function* () {
      const { signIns } = yield* signInsOf({
        signIn: (_method, flow) =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Effect.sleep("100 millis"));
            yield* flow.ask(PAGE);
          }),
      });
      const first = yield* signIns.signIn("it");
      const asked = yield* signIns
        .state("it")
        .pipe(Effect.repeat({ until: waiting, schedule: Schedule.spaced("5 millis") }));
      const cancelling = yield* Effect.forkChild(signIns.cancel("it"), { startImmediately: true });
      assert.strictEqual(
        yield* reasonOf(signIns.respond("it", answer(asked, { type: "code", code: "good" }))),
        "not_waiting",
      );
      assert.notStrictEqual((yield* signIns.signIn("it")).flow, first.flow);
      yield* Fiber.join(cancelling);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends for who watches when its provider goes while it is asked", () =>
    Effect.gen(function* () {
      const asking = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const { harnesses, signIns } = yield* signInsOf({
        describe: Effect.gen(function* () {
          yield* Deferred.succeed(asking, undefined);
          yield* Deferred.await(open);
          return { methods: [], canSignOut: false };
        }),
      });
      const watched = yield* Effect.forkChild(Stream.runDrain(signIns.watch("it")));
      yield* Deferred.await(asking);
      yield* Effect.forkChild(harnesses.remove("it"), { startImmediately: true });
      yield* signIns.closeRetired;
      yield* Deferred.succeed(open, undefined);
      yield* Fiber.join(watched).pipe(Effect.timeout("5 seconds"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("is given up after its time limit, and says what cannot be done", () =>
    Effect.gen(function* () {
      const { counts, harness } = account();
      const harnesses = yield* Harnesses.make(
        new Map<string, Definition>([
          ["it", harness.harness],
          ["none", scripted(async () => "ok").harness],
        ]),
      );
      const signIns = yield* SignIns.make(harnesses, { timeout: "50 millis" });
      yield* signIns.signIn("it");
      const late = yield* signIns
        .state("it")
        .pipe(
          Effect.repeat({ until: ended, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("5 seconds"),
        );
      assert.deepInclude(late, {
        phase: "failed",
        message: "The sign-in took too long. Start again.",
      });
      assert.strictEqual(counts.aborted, 1);
      assert.strictEqual(
        yield* reasonOf(signIns.signIn("it", { method: "nope" })),
        "unknown_method",
      );
      assert.deepStrictEqual(yield* signIns.state("none"), {
        harness: "none",
        methods: [],
        canSignOut: false,
        phase: "idle",
      });
      assert.strictEqual(yield* reasonOf(signIns.signIn("none")), "unsupported");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("has a status for each error, for a host's own routes", () =>
    Effect.gen(function* () {
      const statusOf = (reason: Auth.AuthErrorReason) =>
        Effect.map(
          Http.respond(Effect.fail(new Auth.AuthError({ reason, detail: "Why." }))),
          (response) => response.status,
        );
      assert.strictEqual(yield* statusOf("unknown_method"), 400);
      assert.strictEqual(yield* statusOf("in_progress"), 409);
      assert.strictEqual(yield* statusOf("failed"), 502);
    }),
  );

  it.live("shows no page that is not one of the web", () =>
    Effect.gen(function* () {
      const { harness } = account({
        signIn: async (flow) => flow.show({ ...PAGE, url: "javascript:alert(1)" }),
      });
      const nest = yield* open({ providers: { it: harness.harness } });
      yield* nest.auth.signIn("it");
      const state = yield* until(nest, "it", ended);
      assert.strictEqual(state.phase, "failed");
      assert.notInclude(JSON.stringify(state), "javascript");
    }).pipe(Effect.scoped),
  );

  it("is plain in the plain API", async () => {
    const { harness } = account();
    await using nest = await createNest({ providers: { it: harness.harness } });
    const seen: Array<string> = [];
    await nest.auth.signIn("it");
    for await (const state of nest.auth.watch("it")) {
      seen.push(state.phase);
      if (state.interaction !== undefined) {
        await nest.auth.respond("it", answer(state, { type: "code", code: "good" }));
      }
      if (ended(state)) {
        break;
      }
    }
    assert.strictEqual(seen.at(-1), "succeeded");
    assert.strictEqual((await nest.auth.signOut("it")).phase, "idle");
    const error = await nest.auth
      .signIn("it", { method: "nope" })
      .catch((error_: unknown) => error_);
    assert.instanceOf(error, NestError);
    assert.deepInclude(error, { tag: "AuthError", reason: "unknown_method" });
    const unknown = await nest.auth.state("nope").catch((error_: unknown) => error_);
    assert.deepInclude(unknown, { tag: "UnknownProvider" });
  });
});

// --- the providers' own programs ---------------------------------------------------------------

/** The fake as the machine's own program, its logs and its state, in a directory of its own. */
const program = (variable: string, fake: string) =>
  Effect.gen(function* () {
    const directory = mkdtempSync(join(tmpdir(), "nest-auth-"));
    const path = join(directory, "program");
    writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${FIXTURES}${fake}' "$@"\n`);
    chmodSync(path, 0o755);
    yield* withEnv(variable, path);
    const log = join(directory, "log");
    return {
      log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
      files: { log, state: join(directory, "state") },
    };
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("Claude Code", () => {
  const start = (login?: string) =>
    Effect.gen(function* () {
      const machine = yield* program("CLAUDE_CODE_EXECUTABLE", "fake-claude.ts");
      const nest = yield* open({
        providers: {
          claude: claude({
            env: {
              FAKE_CLAUDE_ACCOUNT: "none",
              FAKE_CLAUDE_LOG: machine.files.log,
              FAKE_CLAUDE_STATE: machine.files.state,
              ...(login === undefined ? {} : { FAKE_CLAUDE_LOGIN: login }),
            },
          }),
        },
      });
      return { nest, log: machine.log };
    });
  const code = (text: string) => ({ type: "code", code: text }) as const;

  it.live("is signed in with a code from a browser anywhere, and out", () =>
    Effect.gen(function* () {
      const { nest, log } = yield* start();
      assert.strictEqual((yield* entryOf(nest, "claude"))?.auth, "signed_out");
      const { methods } = yield* nest.auth.signIn("claude");
      assert.deepStrictEqual(
        methods.map((method) => method.id),
        ["claudeai", "console", "sso"],
      );
      const page = yield* until(nest, "claude", waiting);
      assert.deepStrictEqual(page.interaction, {
        type: "browser",
        url: "https://claude.ai/oauth/authorize?state=s&to=code",
        requiresConsent: false,
        acceptsCode: true,
        id: "1",
      });
      // Claude Code goes on after a code it cannot read: so does the sign-in.
      yield* nest.auth.respond("claude", answer(page, code("half")));
      const again = yield* until(nest, "claude", (state) => state.interaction?.id === "2");
      assert.include(again.message, "did not take that code");
      yield* nest.auth.respond("claude", answer(again, code("good#code")));
      yield* until(nest, "claude", (state) => state.phase === "succeeded");
      assert.strictEqual((yield* entryOf(nest, "claude"))?.auth, "signed_in");
      // The code went in on stdin, never as an argument.
      assert.include(log(), String.raw`{"stdin":"good#code\n"}`);
      yield* nest.auth.signOut("claude");
      assert.strictEqual((yield* entryOf(nest, "claude"))?.auth, "signed_out");
    }).pipe(Effect.scoped),
  );

  it.live("is signed in by its own page's answer where the browser is on this machine", () =>
    Effect.gen(function* () {
      const { nest } = yield* start("callback");
      yield* nest.auth.signIn("claude", { method: "console", browser: "local" });
      const page = yield* until(nest, "claude", waiting);
      assert.deepInclude(page.interaction, {
        url: "https://claude.ai/oauth/authorize?state=s&to=localhost",
        acceptsCode: false,
      });
      yield* until(nest, "claude", (state) => state.phase === "succeeded");
    }).pipe(Effect.scoped),
  );

  it.live("fails in Nest's words, and its program ends with a cancel", () =>
    Effect.gen(function* () {
      const refusing = yield* start("refuse");
      yield* refusing.nest.auth.signIn("claude");
      const page = yield* until(refusing.nest, "claude", waiting);
      yield* refusing.nest.auth.respond("claude", answer(page, code("bad")));
      const failed = yield* until(refusing.nest, "claude", ended);
      assert.deepInclude(failed, {
        phase: "failed",
        message: "Claude Code could not finish the sign-in. Start again.",
      });

      const { nest, log } = yield* start();
      yield* nest.auth.signIn("claude");
      yield* until(nest, "claude", waiting);
      const pid = Number(/"pid":(\d+)/.exec(log())?.[1]);
      assert.isTrue(alive(pid));
      yield* nest.auth.cancel("claude");
      assert.isFalse(alive(pid));

      const mute = yield* start("mute");
      yield* mute.nest.auth.signIn("claude");
      assert.strictEqual(
        (yield* until(mute.nest, "claude", ended)).message,
        "Claude Code stopped before it showed a sign-in page.",
      );
    }).pipe(Effect.scoped),
  );
});

describe.skipIf(process.platform === "win32")("Codex", () => {
  const start = (login = "ok") =>
    Effect.gen(function* () {
      const machine = yield* program("CODEX_PATH", "fake-codex.ts");
      const nest = yield* open({
        providers: {
          codex: codex({
            env: {
              FAKE_CODEX_LOG: machine.files.log,
              FAKE_CODEX_STATE: machine.files.state,
              FAKE_CODEX_LOGIN: login,
            },
          }),
        },
      });
      return { nest, log: machine.log };
    });

  it.live("is signed in with a device code from anywhere, or here with a page, and out", () =>
    Effect.gen(function* () {
      const { nest } = yield* start();
      assert.strictEqual((yield* entryOf(nest, "codex"))?.auth, "signed_out");
      yield* nest.auth.signIn("codex");
      const device = yield* until(nest, "codex", waiting);
      assert.deepStrictEqual(device.interaction, {
        type: "deviceCode",
        url: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        id: "1",
      });
      yield* until(nest, "codex", (state) => state.phase === "succeeded");
      assert.strictEqual((yield* entryOf(nest, "codex"))?.auth, "signed_in");
      yield* nest.auth.signOut("codex");
      assert.strictEqual((yield* entryOf(nest, "codex"))?.auth, "signed_out");

      yield* nest.auth.signIn("codex", { browser: "local" });
      const page = yield* until(nest, "codex", waiting);
      assert.deepInclude(page.interaction, { type: "browser", acceptsCode: false });
      yield* until(nest, "codex", (state) => state.phase === "succeeded");
    }).pipe(Effect.scoped),
  );

  it.live("is signed in with an API key, which a failure does not repeat", () =>
    Effect.gen(function* () {
      const { nest, log } = yield* start();
      const withKey = Effect.fnUntraced(function* (key: string) {
        yield* nest.auth.signIn("codex", { method: "apiKey" });
        const asked = yield* until(nest, "codex", waiting);
        yield* nest.auth.respond(
          "codex",
          answer(asked, { type: "credentials", values: { apiKey: key } }),
        );
        return yield* until(nest, "codex", ended);
      });
      const refused = yield* withKey("sk-secret");
      assert.deepInclude(refused, {
        phase: "failed",
        message: "Codex did not take the API key.",
      });
      assert.notInclude(JSON.stringify(refused), "sk-secret");
      assert.strictEqual((yield* withKey("sk-good")).phase, "succeeded");
      assert.notInclude(log(), "sk-");
    }).pipe(Effect.scoped),
  );

  it.live("says what to do without device codes, and tells Codex of a cancel", () =>
    Effect.gen(function* () {
      const disabled = yield* start("disabled");
      yield* disabled.nest.auth.signIn("codex");
      const refused = yield* until(disabled.nest, "codex", ended);
      assert.include(refused.message, "Turn on device code sign-in");

      const failing = yield* start("fail");
      yield* failing.nest.auth.signIn("codex");
      const failed = yield* until(failing.nest, "codex", ended);
      assert.strictEqual(failed.phase, "failed");
      assert.notInclude(JSON.stringify(failed), "secret");

      const { nest, log } = yield* start("wait");
      yield* nest.auth.signIn("codex");
      yield* until(nest, "codex", waiting);
      yield* nest.auth.cancel("codex");
      assert.include(log(), "account/login/cancel");
    }).pipe(Effect.scoped),
  );

  it.live("is not signed in where it is not installed", () =>
    Effect.gen(function* () {
      yield* withEnv("PATH", "/nowhere");
      const nest = yield* open({ providers: { codex: codex() } });
      const state = yield* nest.auth.state("codex");
      assert.lengthOf(state.methods, 0);
      assert.include(state.message, "not installed");
      assert.strictEqual(yield* reasonOf(nest.auth.signIn("codex")), "not_installed");
    }).pipe(Effect.scoped),
  );
});

describe("an ACP agent", () => {
  const agent = (login: string | undefined, state: string) => ({
    command: process.execPath,
    args: [FAKE_ACP],
    env: {
      FAKE_ACP_CAPS: JSON.stringify(login === undefined ? {} : { login }),
      FAKE_ACP_STATE: state,
    },
  });
  const stateFile = () => join(mkdtempSync(join(tmpdir(), "nest-auth-acp-")), "state");

  it.live("is signed in by its own method, with leave to open its page, and out", () =>
    Effect.gen(function* () {
      const file = stateFile();
      const given = agent("https://fake.example/sign-in", file);
      const nest = yield* open({
        // A preset with a command of its own is signed in as any ACP agent is.
        providers: { fake: acp({ ...given, label: "Fake" }), claude: claude(given) },
      });
      for (const name of ["fake", "claude"]) {
        const { methods } = yield* nest.auth.signIn(name);
        // The one for a terminal is not offered.
        assert.deepStrictEqual(methods, [
          { id: "page", name: "Fake account", description: "In a browser.", type: "agent" },
        ]);
        const asked = yield* until(nest, name, waiting);
        assert.deepInclude(asked.interaction, {
          url: "https://fake.example/sign-in",
          requiresConsent: true,
        });
        yield* nest.auth.respond(name, answer(asked, { type: "browser", action: "accept" }));
        yield* until(nest, name, (state) => state.phase === "succeeded");
        assert.strictEqual(readFileSync(file, "utf8"), "page");
        yield* nest.auth.signOut(name);
        assert.strictEqual(readFileSync(file, "utf8"), "out");
      }
    }).pipe(Effect.scoped),
  );

  it.live("fails when the person declines, or the page is none of the web", () =>
    Effect.gen(function* () {
      const nest = yield* open({
        providers: {
          fake: acp({ ...agent("https://fake.example/sign-in", stateFile()), label: "Fake" }),
          odd: acp({ ...agent("file:///etc/passwd", stateFile()), label: "Odd" }),
          plain: acp({ ...agent(undefined, stateFile()), label: "Plain" }),
        },
      });
      yield* nest.auth.signIn("fake");
      const asked = yield* until(nest, "fake", waiting);
      yield* nest.auth.respond("fake", answer(asked, { type: "browser", action: "decline" }));
      const declined = yield* until(nest, "fake", ended);
      assert.deepInclude(declined, {
        phase: "failed",
        message: "Fake could not finish the sign-in. Start again.",
      });
      yield* nest.auth.signIn("odd");
      assert.strictEqual((yield* until(nest, "odd", ended)).phase, "failed");
      assert.strictEqual(yield* reasonOf(nest.auth.signIn("plain")), "unsupported");
    }).pipe(Effect.scoped),
  );
});
