// Attachments through a run: what `nest.attachments` keeps is named by its id in a dispatch, and
// the harness is given its bytes; bytes given inline go as they are. The record keeps what each
// is, not the bytes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Agent from "@nest/core/Agent";
import * as Nest from "@nest/core/Nest";
import { acp } from "@nest/provider-acp/Acp";
import { pi } from "@nest/provider-pi/Pi";
import { layer, scriptedEffect } from "../src/testing.ts";
import { FAKE_ACP, FAKE_PI } from "./helpers.ts";

const echo = Agent.make({ name: "echo", instructions: "Echo." });

const base64 = (text: string) => Buffer.from(text).toString("base64");

/** What a harness that tells its input as JSON said. */
const said = (text: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(text);
  assert.isObject(value);
  return Object.fromEntries(Object.entries(value as object));
};

/** The `input.attachments` of the run's `run.started`, as the store keeps it. */
const recorded = (nest: Nest.Nest["Service"], run: string) =>
  Effect.map(nest.export({ run }), (events) => {
    const started = events.find(({ event }) => event.type === "run.started");
    const input: unknown = started?.event["input"];
    return typeof input === "object" && input !== null && "attachments" in input
      ? input.attachments
      : undefined;
  });

describe("attachments, through a run", () => {
  const telling = scriptedEffect((turn) =>
    Effect.succeed(JSON.stringify({ attachments: turn.attachments })),
  );

  it.effect(
    "keeps bytes, gives them to the harness by id or inline, and records only what they are",
    () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const png = yield* nest.attachments.put({
          bytes: base64("not really a png"),
          encoding: "base64",
          mediaType: "image/png",
          name: "/tmp/shot.png",
        });
        // The name keeps no directory; the meta and the bytes are there by the id.
        assert.deepInclude(png, { name: "shot.png", mediaType: "image/png", size: 16 });
        const kept = Option.getOrThrow(yield* nest.attachments.get(png.id));
        assert.strictEqual(Buffer.from(kept.bytes).toString(), "not really a png");
        assert.deepStrictEqual(Option.getOrThrow(yield* nest.attachments.meta(png.id)), png);
        const notes = yield* nest.attachments.put({ bytes: "Some notes.", name: "notes.md" });
        assert.sameMembers(
          (yield* nest.attachments.list()).map(({ id }) => id),
          [png.id, notes.id],
        );

        const run = yield* nest.dispatch("echo", {
          message: "look",
          attachments: [
            { id: png.id },
            { id: notes.id, name: "plan.md" },
            { data: base64("GIF89a"), mediaType: "image/gif", name: "inline.gif" },
            { path: "docs/a.md" },
          ],
        });
        const answer = said((yield* run.await).text);
        assert.deepStrictEqual(answer["attachments"], [
          { data: base64("not really a png"), mediaType: "image/png", name: "shot.png" },
          { data: base64("Some notes."), mediaType: "text/markdown", name: "plan.md" },
          { data: base64("GIF89a"), mediaType: "image/gif", name: "inline.gif" },
          { path: "docs/a.md" },
        ]);
        // The record names what Nest keeps by its id, with what it is, and not its bytes.
        const record = yield* recorded(nest, run.id);
        assert.deepInclude(record, {
          id: png.id,
          mediaType: "image/png",
          name: "shot.png",
          size: 16,
        });
        assert.notInclude(JSON.stringify(record), base64("not really a png"));

        // Removed, it is gone, and a dispatch that names it is refused before it runs.
        assert.isTrue(yield* nest.attachments.remove(png.id));
        assert.isFalse(yield* nest.attachments.remove(png.id));
        assert.isTrue(Option.isNone(yield* nest.attachments.get(png.id)));
        const refused = yield* Effect.flip(
          nest.dispatch("echo", { message: "look", attachments: [{ id: png.id }] }),
        );
        assert.deepInclude(refused, { _tag: "InvalidDispatch", reason: "invalid_attachments" });
        const malformed = yield* Effect.flip(
          nest.dispatch("echo", {
            message: "look",
            attachments: [{ size: 3 } as any],
          }),
        );
        assert.deepInclude(malformed, { _tag: "InvalidDispatch", reason: "invalid_attachments" });
      }).pipe(
        Effect.provide(layer({ agents: [echo], harnesses: { s: telling.harness }, models: ["s"] })),
      ),
  );

  it.effect("a later run on the thread names them by id too", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const kept = yield* nest.attachments.put({ bytes: "Later notes.", name: "later.txt" });
      const run = yield* nest.dispatch("echo", { message: "first" });
      yield* run.await;
      const next = yield* nest.dispatch("echo", {
        thread: run.thread,
        message: "again",
        attachments: [{ id: kept.id }],
      });
      const answer = said((yield* next.await).text);
      assert.deepStrictEqual(answer["attachments"], [
        { data: base64("Later notes."), mediaType: "text/plain", name: "later.txt" },
      ]);
    }).pipe(
      Effect.provide(layer({ agents: [echo], harnesses: { s: telling.harness }, models: ["s"] })),
    ),
  );

  it.effect(
    "a message carries 32 attachments at most, and 64 MiB in all, each reference counted",
    () =>
      Effect.gen(function* () {
        const nest = yield* Nest.Nest;
        const many = Array.from({ length: 33 }, (_, index) => ({ path: `docs/${index}.md` }));
        const tooMany = yield* Effect.flip(
          nest.dispatch("echo", { message: "look", attachments: many }),
        );
        assert.deepInclude(tooMany, { _tag: "InvalidDispatch", reason: "invalid_attachments" });
        assert.match(tooMany.message, /32 attachments at most/);

        // 20 MiB kept once, named four times: 80 MiB in all.
        const big = yield* nest.attachments.put({
          bytes: Buffer.alloc(20 * 1024 * 1024, 1).toString("base64"),
          encoding: "base64",
          mediaType: "application/octet-stream",
        });
        const again = Array.from({ length: 4 }, () => ({ id: big.id }));
        const tooLarge = yield* Effect.flip(
          nest.dispatch("echo", { message: "look", attachments: again }),
        );
        assert.deepInclude(tooLarge, { _tag: "InvalidDispatch", reason: "invalid_attachments" });
        assert.match(tooLarge.message, /bytes at most in all/);

        // A steer is held to the same.
        const run = yield* nest.dispatch("echo", { message: "first" });
        yield* run.await;
        const steered = yield* Effect.flip(run.steer("more", { attachments: many }));
        assert.deepInclude(steered, { _tag: "InvalidDispatch", reason: "invalid_attachments" });

        // Within the budget, one named twice is given twice, read once.
        const small = yield* nest.attachments.put({ bytes: "Twice.", name: "twice.txt" });
        const twice = yield* nest.dispatch("echo", {
          message: "look",
          attachments: [{ id: small.id }, { id: small.id }],
        });
        const answer = said((yield* twice.await).text);
        assert.deepStrictEqual(answer["attachments"], [
          { data: base64("Twice."), mediaType: "text/plain", name: "twice.txt" },
          { data: base64("Twice."), mediaType: "text/plain", name: "twice.txt" },
        ]);
      }).pipe(
        Effect.provide(layer({ agents: [echo], harnesses: { s: telling.harness }, models: ["s"] })),
      ),
  );

  it.live("an ACP agent is given image and resource blocks of what Nest keeps", () =>
    Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const png = yield* nest.attachments.put({
        bytes: base64("png bytes"),
        encoding: "base64",
        mediaType: "image/png",
      });
      const notes = yield* nest.attachments.put({ bytes: "Some notes.", name: "notes.txt" });
      const run = yield* nest.dispatch("echo", {
        message: "look",
        attachments: [{ id: png.id }, { id: notes.id }],
      });
      const answer = said((yield* run.await).text);
      assert.deepStrictEqual(answer["blocks"], [
        `image image/png ${base64("png bytes").length}`,
        "resource attachment:///notes.txt text/plain text:Some notes.",
      ]);
    }).pipe(
      Effect.provide(
        layer({
          agents: [echo],
          harnesses: {
            fake: acp({
              command: process.execPath,
              args: [FAKE_ACP],
              env: {
                FAKE_ACP_CAPS: JSON.stringify({
                  prompts: { image: true, audio: true, embeddedContext: true },
                }),
              },
              label: "fake",
            }),
          },
          models: ["fake"],
        }),
      ),
    ),
  );

  it.live("Pi is given the bytes of an image Nest keeps", () => {
    const directory = mkdtempSync(join(tmpdir(), "nest-attached-pi-"));
    return Effect.gen(function* () {
      const nest = yield* Nest.Nest;
      const png = yield* nest.attachments.put({
        bytes: base64("png bytes"),
        encoding: "base64",
        mediaType: "image/png",
      });
      const run = yield* nest.dispatch("echo", {
        message: "look",
        attachments: [{ id: png.id }],
      });
      const answer = said((yield* run.await).text);
      assert.deepStrictEqual(answer["images"], [`image/png ${base64("png bytes").length}`]);
    }).pipe(
      Effect.provide(
        layer({
          agents: [echo],
          harnesses: {
            pi: pi({ command: process.execPath, args: [FAKE_PI], env: { FAKE_PI_DIR: directory } }),
          },
          models: ["pi"],
        }),
      ),
    );
  });
});
