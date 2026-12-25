import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { PlanUsage } from "@nest/core/Harness";
import { spentWindow } from "@nest/core/Limits";
import * as Nest from "@nest/core/Nest";
import { PROBE_ARGS, planUsageOf, probe } from "@nest/provider-acp/ClaudeUsage";
import * as CodexUsage from "@nest/provider-acp/CodexUsage";
import { createNest } from "../src/index.ts";
import { layer, scripted, scriptedEffect } from "../src/testing.ts";
import { FIXTURES, withEnv } from "./helpers.ts";

const FAKE_CLAUDE = `${FIXTURES}fake-claude.ts`;
const AT = "2026-12-10T12:00:00.000Z";

/** A line of the fake's log: how it started, or a message it was sent. */
interface Logged {
  readonly args?: ReadonlyArray<string>;
  readonly nestToken?: string | null;
  readonly message?: {
    readonly type: string;
    readonly request: { readonly subtype: string; readonly skip_behaviors?: boolean };
  };
}

/** The fake `claude`, answering `get_usage` as `mode` says, with what it was sent logged. */
const fakeProbe = (mode: string, timeout?: Duration.Input) =>
  Effect.gen(function* () {
    const log = join(mkdtempSync(join(tmpdir(), "nest-claude-")), "log.jsonl");
    const usage = yield* probe({
      command: process.execPath,
      args: [FAKE_CLAUDE],
      env: { FAKE_CLAUDE_USAGE: mode, FAKE_CLAUDE_LOG: log },
      ...(timeout === undefined ? {} : { timeout }),
    });
    const logged = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Logged);
    return { usage, logged };
  });

it("names the used up window that resets last, whatever another leaves out", () => {
  const spent = { label: "", usedPercent: 100 };
  const usage: PlanUsage = {
    available: true,
    checkedAt: AT,
    windows: [
      { ...spent, id: "monthly" },
      { ...spent, id: "five_hour", resetsAt: AT },
      { ...spent, id: "seven_day", resetsAt: "2026-12-14T12:00:00.000Z" },
    ],
  };
  assert.strictEqual(spentWindow(usage, "m")?.id, "seven_day");
});

describe("Claude Code's plan usage", () => {
  it("reads each window, the models' own, and the spend", () => {
    const usage = planUsageOf(
      {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 16, resets_at: "2026-12-10T18:00:00.000+00:00" },
          seven_day: { utilization: 126, resets_at: "not a time" },
          seven_day_opus: null,
          seven_day_sonnet: { utilization: null, resets_at: null },
          some_future_window: { utilization: 3 },
          model_scoped: [
            { display_name: "Fable", utilization: 11, resets_at: "2026-12-16T09:00:00Z" },
            { display_name: "Unknown", utilization: null, resets_at: null },
            "not a window",
          ],
          spend: {
            enabled: true,
            used: { amount_minor: 1250, currency: "USD", exponent: 2 },
            limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
          },
        },
      },
      AT,
    );
    assert.deepStrictEqual(usage, {
      available: true,
      checkedAt: AT,
      plan: "max",
      windows: [
        { id: "five_hour", usedPercent: 16, resetsAt: "2026-12-10T18:00:00.000Z" },
        { id: "seven_day", usedPercent: 100 },
        {
          id: "seven_day_fable",
          label: "Fable",
          usedPercent: 11,
          resetsAt: "2026-12-16T09:00:00.000Z",
        },
      ],
      extraUsage: {
        enabled: true,
        usedPercent: 25,
        used: { amount: 12.5, currency: "USD" },
        limit: { amount: 50, currency: "USD" },
      },
    });
  });

  it("reads extra usage without a spend budget", () => {
    const usage = planUsageOf(
      {
        subscription_type: null,
        rate_limits_available: true,
        rate_limits: {
          extra_usage: {
            is_enabled: false,
            monthly_limit: 200,
            used_credits: 50,
            utilization: null,
          },
        },
      },
      AT,
    );
    assert.deepStrictEqual(usage, {
      available: true,
      checkedAt: AT,
      windows: [],
      extraUsage: { enabled: false, usedPercent: 25 },
    });
  });

  it("says when there is no plan, or no answer it can read", () => {
    const noPlan = planUsageOf({ rate_limits_available: false, rate_limits: null }, AT);
    assert.strictEqual(noPlan.available ? undefined : noPlan.reason, "no_plan");
    const unread = planUsageOf({ rate_limits: {} }, AT);
    assert.strictEqual(unread.available ? undefined : unread.reason, "failed");
    const empty = planUsageOf({ rate_limits_available: true, rate_limits: null }, AT);
    assert.strictEqual(empty.available ? undefined : empty.reason, "failed");
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks claude without a prompt, tools, settings or Nest's token, and stops it", () =>
      Effect.gen(function* () {
        yield* withEnv("NEST_MCP_TOKEN", "secret");
        const { usage, logged } = yield* fakeProbe("ok");
        assert.isTrue(usage.available);
        assert.deepStrictEqual(usage.available ? usage.windows.map((window) => window.id) : [], [
          "five_hour",
          "seven_day",
          "seven_day_fable",
        ]);
        const [start, ...messages] = logged;
        assert.deepStrictEqual(start?.args, [...PROBE_ARGS]);
        assert.include(PROBE_ARGS, "--tools=");
        assert.include(PROBE_ARGS, "--setting-sources=");
        assert.isNull(start?.nestToken);
        // Only control requests: no user message, so no model turn.
        assert.deepStrictEqual(
          messages.map((entry) => [entry.message?.type, entry.message?.request.subtype]),
          [
            ["control_request", "initialize"],
            ["control_request", "get_usage"],
          ],
        );
        assert.isTrue(messages[1]?.message?.request.skip_behaviors);
        // What `initialize` said of the account is not kept.
        assert.notInclude(JSON.stringify(usage), "example.com");
      }).pipe(Effect.scoped),
    );

    it.effect("says why it has no usage to tell, without failing", () =>
      Effect.gen(function* () {
        const reasonOf = (usage: PlanUsage) => (usage.available ? "available" : usage.reason);
        assert.strictEqual(reasonOf((yield* fakeProbe("no_plan")).usage), "no_plan");
        assert.strictEqual(reasonOf((yield* fakeProbe("unsupported")).usage), "unsupported");
        assert.strictEqual(reasonOf((yield* fakeProbe("exit")).usage), "failed");
        const hung = (yield* fakeProbe("hang", "1 second")).usage;
        assert.strictEqual(reasonOf(hung), "failed");
        assert.include(hung.available ? "" : hung.message, "in time");
        const none = yield* probe({ command: undefined });
        assert.strictEqual(reasonOf(none), "unsupported");
        const missing = yield* probe({ command: join(tmpdir(), "no-such-claude") });
        assert.strictEqual(reasonOf(missing), "failed");
      }),
    );
  });
});

const FAKE_CODEX = `${FIXTURES}fake-codex.ts`;

/** The fake `codex app-server`, answering as `mode` says, with what it was sent logged. */
const fakeCodexProbe = (mode: string) =>
  Effect.gen(function* () {
    const log = join(mkdtempSync(join(tmpdir(), "nest-codex-")), "log.jsonl");
    const usage = yield* CodexUsage.probe({
      command: process.execPath,
      args: [FAKE_CODEX],
      env: { FAKE_CODEX_USAGE: mode, FAKE_CODEX_LOG: log },
    });
    const logged = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { args?: ReadonlyArray<string>; method?: string });
    return { usage, logged };
  });

describe("Codex's plan usage", () => {
  it("reads the main allowance's windows by how long they are, and its plan", () => {
    const window = (usedPercent: number, windowDurationMins: number | null) => ({
      usedPercent,
      windowDurationMins,
      resetsAt: 1_797_506_529,
    });
    const usage = CodexUsage.planUsageOf(
      {
        rateLimits: null,
        rateLimitsByLimitId: {
          codex: {
            planType: "pro",
            primary: window(16, 300),
            secondary: window(126, null),
            individualLimit: { remainingPercent: 70, resetsAt: 1_797_506_529 },
          },
          "gpt-6-luna": { primary: window(90, 300) },
        },
      },
      AT,
    );
    assert.deepStrictEqual(usage, {
      available: true,
      checkedAt: AT,
      plan: "pro",
      windows: [
        { id: "five_hour", usedPercent: 16, resetsAt: "2026-12-17T11:22:09.000Z" },
        { id: "seven_day", usedPercent: 100, resetsAt: "2026-12-17T11:22:09.000Z" },
        {
          id: "monthly_credits",
          label: "Monthly credit limit",
          usedPercent: 30,
          resetsAt: "2026-12-17T11:22:09.000Z",
        },
      ],
    });
    // Free's primary window is a month when Codex does not say how long it is.
    const free = CodexUsage.planUsageOf(
      { rateLimits: { planType: "free", primary: window(29, null) } },
      AT,
    );
    assert.deepStrictEqual(free.available ? free.windows.map((each) => each.id) : [], ["monthly"]);
    const keyed = CodexUsage.planUsageOf({ rateLimits: null }, AT);
    assert.strictEqual(keyed.available ? undefined : keyed.reason, "no_plan");
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("asks the app-server without a thread, and keeps nothing but the usage", () =>
      Effect.gen(function* () {
        const { usage, logged } = yield* fakeCodexProbe("ok");
        assert.deepInclude(usage, { available: true, plan: "free" });
        assert.deepStrictEqual(logged[0]?.args, ["app-server"]);
        assert.deepStrictEqual(
          logged.slice(1).map((entry) => entry.method),
          ["initialize", "initialized", "account/rateLimits/read"],
        );
        assert.notInclude(JSON.stringify(usage), "account-secret");
      }),
    );

    it.effect("says why it has no usage to tell, without failing", () =>
      Effect.gen(function* () {
        const reasonOf = (usage: PlanUsage) => (usage.available ? "available" : usage.reason);
        assert.strictEqual(reasonOf((yield* fakeCodexProbe("api_key")).usage), "no_plan");
        assert.strictEqual(reasonOf((yield* fakeCodexProbe("unsupported")).usage), "unsupported");
        assert.strictEqual(reasonOf((yield* fakeCodexProbe("exit")).usage), "failed");
        assert.strictEqual(
          reasonOf(yield* CodexUsage.probe({ command: undefined })),
          "unsupported",
        );
      }),
    );
  });
});

const told: PlanUsage = {
  available: true,
  checkedAt: AT,
  windows: [{ id: "five_hour", usedPercent: 40 }],
};

describe("nest.planUsage", () => {
  it.effect(
    "answers a harness's plan usage, unsupported without one, and fails on no harness",
    () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        assert.deepStrictEqual(yield* nest.planUsage("told"), told);
        const silent = yield* nest.planUsage("silent");
        assert.deepStrictEqual(silent.available ? undefined : [silent.reason, silent.message], [
          "unsupported",
          "Scripted cannot tell its plan's usage.",
        ]);
        const error = yield* Effect.flip(nest.planUsage("nope"));
        assert.deepStrictEqual(error.known, ["told", "silent"]);
      }).pipe(
        Effect.provide(
          layer({
            presets: [],
            providers: {
              told: scriptedEffect(() => Effect.succeed("ok"), { planUsage: told }).harness,
              silent: scriptedEffect(() => Effect.succeed("ok")).harness,
            },
            model: { provider: "told", model: "default" },
          }),
        ),
      ),
  );

  it("is a Promise in the plain API", async () => {
    const nest = await createNest({
      presets: [],
      providers: { told: scripted(async () => "ok", { planUsage: told }).harness },
      model: { provider: "told", model: "default" },
    });
    try {
      assert.deepStrictEqual(await nest.planUsage("told"), told);
    } finally {
      await nest.close();
    }
  });
});
