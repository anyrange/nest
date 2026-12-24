import { readFileSync } from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { createNest } from "@nest/core/adapter";
import * as Catalog from "@nest/core/Catalog";
import { build, define } from "@nest/core/Harness";
import type { Definition, Discovery } from "@nest/core/Harness";
import * as Harnesses from "@nest/core/Harnesses";
import { acp, antigravity, claude, codex } from "@nest/provider-acp/Acp";
import * as Claude from "@nest/provider-acp/Claude";
import * as Codex from "@nest/provider-acp/Codex";
import { pi } from "@nest/provider-pi/Pi";
import { scriptedEffect } from "../src/testing.ts";
import { FAKE_ACP, FAKE_PI, FIXTURES } from "./helpers.ts";

const HARNESSES_DOC = new URL("../../../docs/guide/harnesses.md", import.meta.url);

/** The grid under `## Capabilities` in docs/guide/harnesses.md: each row's cells by column. */
const documentedGrid = () => {
  const text = readFileSync(HARNESSES_DOC, "utf8");
  const section = text.slice(text.indexOf("## Capabilities"));
  const lines = section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
  // The first table in the section: its header, its rule, and the rows up to a break.
  const end = lines.findIndex((cells, index) => index > 1 && cells[0]?.startsWith("`") !== true);
  const [header = [], , ...rows] = end === -1 ? lines : lines.slice(0, end);
  return Object.fromEntries(
    rows.map(([name = "", ...cells]) => [
      name,
      Object.fromEntries(cells.map((cell, index) => [header[index + 1] ?? "", cell])),
    ]),
  );
};

/** The catalog of these harnesses alone, as Nest makes it. */
const catalogLayer = (given: Record<string, Definition>, options?: Catalog.Options) =>
  Layer.effect(
    Catalog.Catalog,
    Effect.gen(function* () {
      const harnesses = yield* Harnesses.make(new Map(Object.entries(given)));
      return Catalog.make(harnesses, options);
    }),
  );

const FAKE_CLAUDE = `${FIXTURES}fake-claude.ts`;
const FAKE_CODEX = `${FIXTURES}fake-codex.ts`;

const found: Discovery = {
  installed: true,
  version: "1.0.0",
  auth: "signed_in",
  models: [{ id: "m", label: "M", options: [] }],
  defaultModel: "m",
  source: "listing",
};

/** A harness whose `discover` counts how often it is asked. */
const counted = (discovery: Discovery) => {
  let asked = 0;
  return {
    asked: () => asked,
    harness: define(
      Effect.succeed({
        label: "Counted",
        capabilities: { structuredOutput: false, nativeSkills: false, inProcessTools: true },
        open: () => Effect.die("not opened"),
        discover: Effect.sync(() => {
          asked++;
          return discovery;
        }),
      }),
    ),
  };
};

describe("the catalog", () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("lists each harness with what it says, its capabilities and its access", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Catalog;
        const entries = yield* catalog.list();
        assert.deepStrictEqual(
          entries.map(({ name, available, auth, source }) => [name, available, auth, source]),
          [
            ["scripted", true, "signed_in", "listing"],
            ["silent", true, "unknown", "none"],
          ],
        );
        const [first, second] = entries;
        // A scripted harness is called what it is given, else `Scripted`.
        assert.deepStrictEqual([first?.label, second?.label], ["Demo", "Scripted"]);
        assert.deepStrictEqual(first?.models, found.models);
        assert.strictEqual(first?.defaultModel, "m");
        assert.strictEqual(first?.version, "1.0.0");
        assert.isTrue(first?.capabilities.inProcessTools);
        assert.strictEqual(first?.access.length, 28);
        assert.deepStrictEqual(first?.access[0], {
          level: "none",
          permissions: "auto",
          network: false,
          shell: false,
          held: true,
          by: "tools",
        });
        assert.isUndefined(yield* catalog.get("nope"));
      }).pipe(
        Effect.provide(
          catalogLayer({
            scripted: scriptedEffect(() => Effect.succeed("ok"), {
              discovery: found,
              label: "Demo",
            }).harness,
            silent: scriptedEffect(() => Effect.succeed("ok")).harness,
          }),
        ),
      ),
    );

    it.effect("keeps an answer until it is refreshed", () => {
      const harness = counted(found);
      return Effect.gen(function* () {
        const catalog = yield* Catalog.Catalog;
        yield* catalog.list();
        yield* catalog.get("counted");
        assert.strictEqual(harness.asked(), 1);
        yield* catalog.list({ refresh: true });
        assert.strictEqual(harness.asked(), 2);
      }).pipe(Effect.provide(catalogLayer({ counted: harness.harness })));
    });

    it.effect("says why a harness cannot run", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Catalog;
        const [missing, out, slow] = yield* catalog.list();
        assert.deepInclude(missing, { available: false, installed: false });
        assert.strictEqual(missing?.unavailable?.reason, "not_installed");
        assert.strictEqual(out?.unavailable?.reason, "signed_out");
        assert.deepStrictEqual(slow?.unavailable, {
          reason: "failed",
          message: "Slow did not answer in time.",
        });
      }).pipe(
        Effect.provide(
          catalogLayer(
            {
              missing: scriptedEffect(() => Effect.succeed("ok"), {
                discovery: { ...found, installed: false },
              }).harness,
              out: scriptedEffect(() => Effect.succeed("ok"), {
                discovery: { ...found, auth: "signed_out" },
              }).harness,
              slow: define(
                Effect.succeed({
                  label: "Slow",
                  capabilities: {
                    structuredOutput: false,
                    nativeSkills: false,
                    inProcessTools: true,
                  },
                  open: () => Effect.die("not opened"),
                  discover: Effect.never,
                }),
              ),
            },
            { timeout: "50 millis" },
          ),
        ),
      ),
    );

    it.effect("asks an ACP agent and Pi what they have", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Catalog;
        const entries = yield* catalog.list();
        assert.deepStrictEqual(
          entries.map(({ name, label, version, source, models }) => [
            name,
            label,
            version,
            source,
            models.map((model) => model.id),
          ]),
          [
            ["fake", "fake", "1.2.3", "listing", ["default", "sonnet", "opus"]],
            ["pi", "Pi", "1.8.0", "listing", ["anthropic/claude-haiku", "openrouter/z-ai/glm-5"]],
          ],
        );
        // An ACP agent without a table of its own holds only as far as it asks.
        assert.deepInclude(
          entries[0]?.access.find((row) => row.level === "read"),
          {
            held: true,
            by: "prompts",
          },
        );
      }).pipe(
        Effect.provide(
          catalogLayer({
            fake: acp({
              command: process.execPath,
              args: [FAKE_ACP],
              env: { FAKE_ACP_CAPS: JSON.stringify({ options: true }) },
              label: "fake",
            }),
            pi: pi({ command: process.execPath, args: [FAKE_PI] }),
          }),
        ),
      ),
    );

    it.effect("reads Claude Code's models, efforts and sign-in from its initialize", () =>
      Effect.gen(function* () {
        const signedIn = yield* Claude.discover({ command: process.execPath, args: [FAKE_CLAUDE] });
        assert.deepStrictEqual(signedIn, {
          installed: true,
          version: "2.1.0",
          auth: "signed_in",
          account: { email: "someone@example.com", plan: "Claude Max" },
          models: [
            {
              id: "claude-opus-5-5",
              label: "Opus 5.5",
              aliases: ["opus", "default"],
              options: [
                {
                  id: "effort",
                  label: "Effort",
                  values: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            },
            {
              id: "claude-haiku-5-5",
              label: "Haiku 5.5",
              aliases: ["haiku"],
              description: "Fastest",
              options: [],
            },
            { id: "claude-opus-5", label: "Opus 5", options: [] },
          ],
          defaultModel: "claude-opus-5-5",
          source: "listing",
        });
        // By the id, the harness's own name for it, or its label; never another version.
        const entry = { models: signedIn.models } as Catalog.Entry;
        const named = (wanted: string) => Catalog.findModel(entry, wanted)?.id;
        for (const wanted of ["claude-opus-5-5", "opus", "default", "Opus 5.5", "opus-5.5"]) {
          assert.strictEqual(named(wanted), "claude-opus-5-5", wanted);
        }
        assert.strictEqual(named("opus-5"), "claude-opus-5");
        assert.isUndefined(named("claude-haiku-4-5"));
        // Where a row does not say what it runs, or two run the same, the values are the ids.
        assert.deepStrictEqual(
          Claude.modelsOf([
            { value: "default" },
            { value: "opus", resolvedModel: "m-1" },
            { value: "opus-again", resolvedModel: "m-1" },
            { value: "haiku" },
          ]).models.map((model) => model.id),
          ["default", "m-1", "opus-again", "haiku"],
        );
        // No credential in the account: `claude auth status` says.
        const out = yield* Claude.discover({
          command: process.execPath,
          args: [FAKE_CLAUDE],
          env: { FAKE_CLAUDE_ACCOUNT: "none", FAKE_CLAUDE_LOGGED_IN: "false" },
        });
        assert.strictEqual(out.auth, "signed_out");
        assert.strictEqual(out.unavailable?.reason, "signed_out");
        const loggedIn = yield* Claude.discover({
          command: process.execPath,
          args: [FAKE_CLAUDE],
          env: { FAKE_CLAUDE_ACCOUNT: "none", FAKE_CLAUDE_LOGGED_IN: "true" },
        });
        assert.strictEqual(loggedIn.auth, "signed_in");
      }),
    );

    it.effect("reads Codex's models, its pinned model and sign-in from its app-server", () =>
      Effect.gen(function* () {
        const signedIn = yield* Codex.discover({ command: process.execPath, args: [FAKE_CODEX] });
        assert.deepStrictEqual(
          { ...signedIn, models: signedIn.models.map((model) => model.id) },
          {
            installed: true,
            version: "0.9.1",
            auth: "signed_in",
            account: { email: "someone@example.com", plan: "ChatGPT Plus" },
            // The pinned model first; the hidden one left out; both pages read.
            models: ["gpt-pinned", "gpt-luna", "gpt-sol"],
            defaultModel: "gpt-pinned",
            source: "listing",
          },
        );
        // The config's effort where the model has it, else the model's own default.
        assert.deepStrictEqual(
          signedIn.models.map((model) => model.options[0]?.default),
          [undefined, "low", "low"],
        );
        assert.deepStrictEqual(signedIn.models[1]?.options[0]?.values[0], {
          id: "low",
          label: "Low",
          description: "low!",
        });
        const out = yield* Codex.discover({
          command: process.execPath,
          args: [FAKE_CODEX],
          env: { FAKE_CODEX_ACCOUNT: "none" },
        });
        assert.strictEqual(out.auth, "signed_out");
        assert.strictEqual(out.unavailable?.reason, "signed_out");
      }),
    );
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "lists each built-in's capabilities, as docs/guide/harnesses.md's grid has them",
      () =>
        Effect.gen(function* () {
          const command = { command: process.execPath, args: [FAKE_ACP] };
          const builtins = {
            "`claude()`": claude(command),
            "`codex()`": codex(command),
            "`antigravity()`": antigravity(command),
            "`acp()`": acp(command),
            "`pi()`": pi({ command: process.execPath, args: [FAKE_PI] }),
          };
          const rows = [
            "structuredOutput",
            "nativeSkills",
            "inProcessTools",
            "subagents",
            "resume",
            "steer",
            "attachments",
          ] as const;
          const grid: Record<string, Record<string, string>> = {};
          for (const [column, definition] of Object.entries(builtins)) {
            const harness = yield* build(definition);
            const { capabilities } = Catalog.entryOf(column, harness, found, "");
            for (const row of rows) {
              const value = capabilities[row];
              (grid[`\`${row}\``] ??= {})[column] =
                value === undefined ? "its handshake" : value ? "yes" : "no";
            }
          }
          assert.deepStrictEqual(documentedGrid(), grid);
        }).pipe(Effect.scoped),
    );
  });

  it("has a plain shape", async () => {
    const nest = await createNest({
      harnesses: {
        scripted: scriptedEffect(() => Effect.succeed("ok"), { discovery: found }).harness,
      },
    });
    try {
      const [entry] = await nest.catalog();
      assert.strictEqual(entry?.name, "scripted");
      assert.strictEqual((await nest.catalog({ refresh: true }))[0]?.version, "1.0.0");
    } finally {
      await nest.close();
    }
  });
});
