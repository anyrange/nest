// The example in docs/integrations/testing.md, run: the project example on a scripted harness.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as Nest from "nest/effect";
import { projectLayer, scriptedEffect } from "nest/testing";

import triage from "../presets/triage/preset.ts";
import app from "../app.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("project example", () => {
  it.live("labels a crash as a bug", () => {
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const tools = (yield* turn.tools).map(({ name }) => name);
        // From the CLI there is no issue to comment on.
        assert.deepStrictEqual(tools, ["search_issues", "report_problem", "submit_result"]);
        const found = yield* turn.callTool("search_issues", { query: "crash root" });
        assert.match(found.text, /missing directory/);
        yield* turn.callTool("submit_result", {
          summary: "It crashes.",
          labels: ["bug", "cli"],
          priority: "high",
          duplicateOf: 101,
        });
        return "Done.";
      }),
    );
    return Effect.gen(function* () {
      const { output } = yield* Nest.run(triage, {
        key: `example-${randomUUID()}`,
        message: "It crashes on a missing --root",
      });
      assert.deepStrictEqual(output.labels, ["bug", "cli"]);
      assert.strictEqual(output.duplicateOf, 101);
      assert.match(harness.opened[0]?.instructions ?? "", /submit_result/);
    }).pipe(
      Effect.provide(
        projectLayer(ROOT, {
          config: { providers: { s: harness.harness }, model: { provider: "s", model: "default" } },
        }),
      ),
    );
  });

  it.live("comments on the issue its thread was created for", () => {
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        const commented = yield* turn.callTool("comment_on_issue", { body: "Looks like #101." });
        assert.match(commented.text, /acme\/nest#42/);
        yield* turn.callTool("submit_result", {
          summary: "It crashes.",
          labels: ["bug"],
          priority: "low",
          duplicateOf: 101,
        });
        return "Done.";
      }),
    );
    const previous = process.env["GITHUB_TOKEN"];
    delete process.env["GITHUB_TOKEN"];
    return Effect.gen(function* () {
      yield* Nest.run(triage, {
        key: `github:acme/nest#42-${randomUUID()}`,
        message: "It crashes",
        data: { owner: "acme", repo: "nest", number: 42 },
      });
      const outbox = readFileSync(`${ROOT}.nest/outbox.jsonl`, "utf8").trim().split("\n");
      assert.deepStrictEqual(JSON.parse(outbox.at(-1) ?? ""), {
        owner: "acme",
        repo: "nest",
        number: 42,
        body: "Looks like #101.",
      });
    }).pipe(
      Effect.provide(
        projectLayer(ROOT, {
          config: { providers: { s: harness.harness }, model: { provider: "s", model: "default" } },
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (previous !== undefined) {
            process.env["GITHUB_TOKEN"] = previous;
          }
        }),
      ),
    );
  });
  it.live("app.ts goes on with the thread of the key in its path", () => {
    const harness = scriptedEffect((turn) =>
      Effect.gen(function* () {
        yield* turn.callTool("submit_result", {
          summary: turn.prompt,
          labels: ["bug"],
          priority: "low",
          duplicateOf: null,
        });
        return "Done.";
      }),
    );
    return Effect.gen(function* () {
      const nest = yield* Effect.context<Nest.Nest>();
      const web = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(app.pipe(Layer.provideMerge(Layer.succeedContext(nest)))),
        ),
        (web) => Effect.promise(() => web.dispose()),
      );
      const key = `http-${randomUUID()}`;
      const post = (report: string) =>
        Effect.promise(async () => {
          const response = await web.handler(
            new Request(`http://nest/triage/${key}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ report }),
            }),
            nest,
          );
          assert.strictEqual(response.status, 200);
          return (await response.json()) as { readonly thread: string };
        });
      const first = yield* post("It crashes.");
      const second = yield* post("It still crashes.");
      assert.match(first.thread, /^thr_/);
      assert.strictEqual(second.thread, first.thread);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        projectLayer(ROOT, {
          config: { providers: { s: harness.harness }, model: { provider: "s", model: "default" } },
        }),
      ),
    );
  });
});
