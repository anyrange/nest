// The attachment stores: the same behaviour in memory and in a directory, and what each adds.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Attachments from "@nest/core/Attachments";
import * as Storage from "@nest/core/Storage";
import * as Store from "@nest/core/Store";
import { memory } from "@nest/core/storage/memory";
import { sqlite } from "@nest/core/storage/sqlite";

const { sniffMediaType } = Attachments;

const tempDir = () => mkdtempSync(join(tmpdir(), "nest-attachments-"));
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const UNKNOWN_ID = "att_AAAAAAAAAAAA";
const BAD_IDS = [
  "",
  "att_",
  "run_AAAAAAAAAAAA",
  "../att_AAAAAAAAAAAA",
  "att_../../etc/passwd",
  "att_a/b",
  String.raw`att_a\b`,
  "att_a.json",
  "att_a\0",
  "att_a\n",
  "/etc/passwd",
];

const BACKENDS: ReadonlyArray<
  readonly [string, (options?: Attachments.DirectoryOptions) => Attachments.Attachments]
> = [
  ["memory", (options) => Attachments.memory(options)],
  ["directory", (options) => Attachments.directory(join(tempDir(), "deep", "store"), options)],
];

describe.each(BACKENDS)("attachments in %s", (_, open) => {
  it.effect("keeps bytes under a new id, with what is known of them", () =>
    Effect.gen(function* () {
      const store = open();
      yield* TestClock.setTime(Date.parse("2026-01-02T03:04:05.678Z"));
      const meta = yield* store.put({ bytes: PNG, name: "shot.png" });
      assert.deepStrictEqual(meta, {
        id: meta.id,
        name: "shot.png",
        mediaType: "image/png",
        size: PNG.length,
        sha256: sha256(PNG),
        createdAt: "2026-01-02T03:04:05.678Z",
      });
      assert.isTrue(Schema.is(Attachments.AttachmentId)(meta.id));
      assert.deepStrictEqual(yield* store.get(meta.id), Option.some({ meta, bytes: PNG }));
      assert.deepStrictEqual(yield* store.meta(meta.id), Option.some(meta));
      assert.deepStrictEqual(
        yield* store.readBase64(meta.id),
        Option.some({ meta, data: Buffer.from(PNG).toString("base64") }),
      );
      const again = yield* store.put({ bytes: PNG });
      assert.notStrictEqual(again.id, meta.id);
      assert.notProperty(again, "name");
    }),
  );

  it.effect("takes text and base64", () =>
    Effect.gen(function* () {
      const store = open();
      const text = yield* store.put({ bytes: "héllo" });
      assert.strictEqual(text.mediaType, "text/plain");
      assert.strictEqual(text.size, 6);
      assert.strictEqual(text.sha256, sha256(utf8("héllo")));
      const encoded = yield* store.put({
        bytes: Buffer.from(PNG).toString("base64"),
        encoding: "base64",
      });
      assert.strictEqual(encoded.mediaType, "image/png");
      assert.deepStrictEqual(Option.getOrThrow(yield* store.get(encoded.id)).bytes, PNG);
      const empty = yield* store.put({ bytes: new Uint8Array() });
      assert.strictEqual(empty.size, 0);
      assert.strictEqual(Option.getOrThrow(yield* store.readBase64(empty.id)).data, "");

      const error = yield* Effect.flip(store.put({ bytes: "not base64!", encoding: "base64" }));
      assert.strictEqual(error.reason, "invalid_data");
    }),
  );

  it.effect("takes the media type it is told, if it is one", () =>
    Effect.gen(function* () {
      const store = open();
      const told = yield* store.put({ bytes: PNG, mediaType: "text/plain; charset=utf-8" });
      assert.strictEqual(told.mediaType, "text/plain; charset=utf-8");
      for (const mediaType of ["", "png", "text/plain\r\nSet-Cookie: a=b", "text/plain; a\nb"]) {
        const error = yield* Effect.flip(store.put({ bytes: PNG, mediaType }));
        assert.strictEqual(error.reason, "invalid_data", JSON.stringify(mediaType));
      }
      assert.lengthOf(yield* store.list(), 1);
    }),
  );

  it.effect("keeps a file's name, and no path", () =>
    Effect.gen(function* () {
      const store = open();
      for (const [name, kept] of [
        ["../../etc/pass\nwd", "passwd"],
        [String.raw`C:\work\notes.md`, "notes.md"],
        ["..", undefined],
        ["a/", undefined],
      ] as const) {
        assert.strictEqual((yield* store.put({ bytes: "x", name })).name, kept);
      }
    }),
  );

  it.effect("keeps a copy: neither what was given nor what is read changes it", () =>
    Effect.gen(function* () {
      const store = open();
      const given = Buffer.from("original");
      const { id } = yield* store.put({ bytes: given });
      given.fill(0);
      Option.getOrThrow(yield* store.get(id)).bytes.fill(0);
      assert.deepStrictEqual(Option.getOrThrow(yield* store.get(id)).bytes, utf8("original"));
    }),
  );

  it.effect("lists the oldest first, and forgets what is removed", () =>
    Effect.gen(function* () {
      const store = open();
      assert.deepStrictEqual(yield* store.list(), []);
      const metas: Array<Attachments.AttachmentMeta> = [];
      for (const text of ["one", "two", "three"]) {
        metas.push(yield* store.put({ bytes: text }));
        yield* TestClock.adjust("1 second");
      }
      assert.deepStrictEqual(yield* store.list(), metas);

      const id = metas[1]?.id ?? "";
      const removals = yield* Effect.all([store.remove(id), store.remove(id)], {
        concurrency: "unbounded",
      });
      assert.sameMembers(removals, [true, false]);
      assert.deepStrictEqual(yield* store.get(id), Option.none());
      assert.deepStrictEqual(yield* store.meta(id), Option.none());
      assert.deepStrictEqual(yield* store.readBase64(id), Option.none());
      assert.deepStrictEqual(
        yield* store.list(),
        metas.filter((meta) => meta.id !== id),
      );
    }),
  );

  it.effect("has nothing under an unknown id, and refuses what is not an id", () =>
    Effect.gen(function* () {
      const store = open();
      for (const id of [UNKNOWN_ID, `att_${"a".repeat(5000)}`]) {
        assert.deepStrictEqual(yield* store.get(id), Option.none());
        assert.deepStrictEqual(yield* store.meta(id), Option.none());
        assert.deepStrictEqual(yield* store.readBase64(id), Option.none());
        assert.isFalse(yield* store.remove(id));
      }
      for (const id of BAD_IDS) {
        for (const operation of [store.get, store.meta, store.readBase64, store.remove]) {
          const error = yield* Effect.flip<unknown, Attachments.AttachmentError, never>(
            operation(id),
          );
          assert.strictEqual(error.reason, "invalid_id", JSON.stringify(id));
        }
      }
    }),
  );

  it.effect("bounds a name and a media type, and keeps a name well-formed", () =>
    Effect.gen(function* () {
      const store = open();
      const long = yield* store.put({ bytes: "x", name: `${"n".repeat(300)}.txt` });
      assert.strictEqual(long.name, "n".repeat(255));
      // Cut between characters, never inside one.
      const emoji = yield* store.put({ bytes: "x", name: "😀".repeat(200) });
      assert.strictEqual(emoji.name, "😀".repeat(127));
      assert.isTrue(emoji.name?.isWellFormed());
      // A lone surrogate is U+FFFD: the name can go into a URL and a header.
      const broken = yield* store.put({ bytes: "x", name: "bad\uD800name\uDC00.txt" });
      assert.strictEqual(broken.name, "bad\uFFFDname\uFFFD.txt");
      assert.doesNotThrow(() => encodeURIComponent(broken.name ?? ""));
      const mediaType = `text/${"x".repeat(300)}`;
      const error = yield* Effect.flip(store.put({ bytes: "x", mediaType }));
      assert.strictEqual(error.reason, "invalid_data");
      assert.include(error.message, "255");
      assert.lengthOf(yield* store.list(), 3);
      const kept = yield* store.get(broken.id);
      assert.strictEqual(Option.getOrUndefined(kept)?.meta.name, "bad\uFFFDname\uFFFD.txt");
    }),
  );

  it.effect("refuses more than maxBytes, counted once decoded", () =>
    Effect.gen(function* () {
      const store = open({ maxBytes: 4 });
      yield* store.put({ bytes: "1234" });
      yield* store.put({ bytes: "MTIzNA==", encoding: "base64" });
      for (const bytes of ["12345", "ééé", utf8("12345")]) {
        assert.strictEqual((yield* Effect.flip(store.put({ bytes }))).reason, "too_large");
      }
      assert.lengthOf(yield* store.list(), 2);
    }),
  );
});

describe("attachments in memory", () => {
  it.effect("holds no more than maxTotalBytes, however many are put at once", () =>
    Effect.gen(function* () {
      // Each takes its bytes and what is known of it.
      const taken = JSON.stringify(yield* Attachments.memory().put({ bytes: "1234" })).length + 4;
      const store = Attachments.memory({ maxTotalBytes: Math.floor(taken * 2.5) });
      const reasons = yield* Effect.forEach(
        ["1234", "1234", "1234"],
        (bytes) =>
          store.put({ bytes }).pipe(
            Effect.as("kept"),
            Effect.catch((error) => Effect.succeed(error.reason)),
          ),
        { concurrency: "unbounded" },
      );
      assert.sameMembers(reasons, ["kept", "kept", "too_large"]);
      const [first] = yield* store.list();
      yield* store.remove(first?.id ?? "");
      // Removing one that is gone gives no room back.
      yield* store.remove(first?.id ?? "");
      yield* store.put({ bytes: "123456" });
      assert.strictEqual((yield* Effect.flip(store.put({ bytes: "1" }))).reason, "too_large");
    }),
  );

  it.effect("counts what is known of an attachment, so empty ones cannot fill it", () =>
    Effect.gen(function* () {
      const store = Attachments.memory({ maxTotalBytes: 4096 });
      const kept = yield* Effect.forEach(Array.from({ length: 1000 }), () =>
        store.put({ bytes: new Uint8Array(0), name: "n".repeat(255) }).pipe(
          Effect.as(true),
          Effect.catch((error) => Effect.succeed(error.reason === "too_large" ? false : error)),
        ),
      );
      const count = kept.filter((ok) => ok === true).length;
      assert.isAbove(count, 0);
      assert.isBelow(count, 20);
      assert.lengthOf(yield* store.list(), count);
      // Removing one gives its room back, metadata and all.
      const [first] = yield* store.list();
      assert.isTrue(yield* store.remove(first?.id ?? ""));
      yield* store.put({ bytes: new Uint8Array(0), name: "n".repeat(255) });
    }),
  );

  it.effect("is a service of its own for each build of the layer", () =>
    Effect.gen(function* () {
      const layer = Attachments.layerMemory();
      const put = Attachments.AttachmentStore.use((store) =>
        store.put({ bytes: "x" }).pipe(Effect.andThen(store.list())),
      );
      assert.lengthOf(yield* Effect.provide(put, layer), 1);
      assert.lengthOf(yield* Effect.provide(put, layer, { local: true }), 1);
    }),
  );
});

describe("attachments in a directory", () => {
  it.effect("outlive the store that put them", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const meta = yield* Attachments.directory(dir).put({ bytes: PNG, name: "shot.png" });
      const reopened = Attachments.directory(dir);
      assert.deepStrictEqual(yield* reopened.list(), [meta]);
      assert.deepStrictEqual(yield* reopened.get(meta.id), Option.some({ meta, bytes: PNG }));
      const provided = yield* Attachments.AttachmentStore.use((store) => store.list()).pipe(
        Effect.provide(Attachments.layerDirectory(dir)),
      );
      assert.deepStrictEqual(provided, [meta]);
      assert.isTrue(yield* reopened.remove(meta.id));
      assert.deepStrictEqual(readdirSync(dir), []);
    }),
  );

  it.effect("writes a blob and its metadata, for their owner only, and leaves nothing else", () =>
    Effect.gen(function* () {
      const dir = join(tempDir(), "store");
      const store = Attachments.directory(dir);
      assert.isFalse(existsSync(dir));
      const meta = yield* store.put({ bytes: "hello" });
      assert.sameMembers(readdirSync(dir), [`${meta.id}.bin`, `${meta.id}.json`]);
      assert.strictEqual(readFileSync(join(dir, `${meta.id}.bin`), "utf8"), "hello");
      assert.deepStrictEqual(
        JSON.parse(readFileSync(join(dir, `${meta.id}.json`), "utf8")) as unknown,
        meta,
      );
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(dir).mode & 0o777, 0o700);
        assert.strictEqual(statSync(join(dir, `${meta.id}.bin`)).mode & 0o777, 0o600);
      }
    }),
  );

  it.effect("tells a damaged attachment, lists the rest, and can remove it", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const store = Attachments.directory(dir);
      const changed = yield* store.put({ bytes: "hello" });
      writeFileSync(join(dir, `${changed.id}.bin`), "jello");
      assert.strictEqual((yield* Effect.flip(store.get(changed.id))).reason, "invalid_data");

      const broken = yield* store.put({ bytes: "hello" });
      writeFileSync(join(dir, `${broken.id}.json`), "{");
      assert.strictEqual((yield* Effect.flip(store.meta(broken.id))).reason, "invalid_data");
      assert.deepStrictEqual(yield* store.list(), [changed]);
      assert.isTrue(yield* store.remove(broken.id));
      assert.isTrue(yield* store.remove(changed.id));
      assert.deepStrictEqual(readdirSync(dir), []);
    }),
  );

  it.effect("does not take metadata of another id for this one's", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      const store = Attachments.directory(dir);
      const meta = yield* store.put({ bytes: "hello" });
      // What a disk that ignores case does for an id that differs only in case.
      writeFileSync(join(dir, `${UNKNOWN_ID}.json`), JSON.stringify(meta));
      assert.deepStrictEqual(yield* store.get(UNKNOWN_ID), Option.none());
      assert.isFalse(yield* store.remove(UNKNOWN_ID));
      assert.deepStrictEqual(yield* store.list(), [meta]);
    }),
  );

  it.effect("fails with io_failed where no directory can be", () =>
    Effect.gen(function* () {
      const file = join(tempDir(), "file");
      writeFileSync(file, "");
      const store = Attachments.directory(file);
      for (const operation of [store.put({ bytes: "x" }), store.list(), store.get(UNKNOWN_ID)]) {
        const error = yield* Effect.flip<unknown, Attachments.AttachmentError, never>(operation);
        assert.strictEqual(error.reason, "io_failed");
      }
    }),
  );
});

describe("the files a storage keeps itself in", () => {
  it("are none in memory, and a SQLite file's with its journal and attachments", () => {
    assert.deepStrictEqual(memory().ownedPaths, []);
    const file = join("relative", "nest.db");
    assert.deepStrictEqual(sqlite(file).ownedPaths, [
      resolve(file),
      `${resolve(file)}-wal`,
      `${resolve(file)}-shm`,
      `${resolve(file)}-attachments`,
    ]);
  });

  it.effect("are the store's too, once open", () =>
    Effect.gen(function* () {
      const file = join(tempDir(), "nest.db");
      const backend = Storage.backendOf(sqlite(file));
      assert.isDefined(backend);
      if (backend === undefined) {
        return;
      }
      const paths = Effect.gen(function* () {
        return (yield* Store.Store).ownedPaths;
      });
      assert.deepStrictEqual(yield* Effect.provide(paths, backend), sqlite(file).ownedPaths);
      assert.deepStrictEqual(yield* Effect.provide(paths, Store.layerMemory()), []);
    }),
  );

  it.effect("refuses SQLite's :memory:, writing nothing, and names the store in memory", () =>
    Effect.gen(function* () {
      const cwd = process.cwd();
      const storage = sqlite(":memory:");
      assert.deepStrictEqual(storage.ownedPaths, []);
      const backend = Storage.backendOf(storage);
      assert.isDefined(backend);
      if (backend === undefined) {
        return;
      }
      const error = yield* Effect.flip(Effect.scoped(Layer.build(backend)));
      assert.isTrue(Schema.is(Store.StoreError)(error));
      assert.include(error.message, ":memory:");
      assert.include(error.message, "memory()");
      // Its attachments are in memory: no directory named after it.
      const attachments = Storage.attachmentsOf(storage);
      yield* attachments?.put({ bytes: "x" }) ?? Effect.void;
      assert.isFalse(existsSync(join(cwd, ":memory:")));
      assert.isFalse(existsSync(join(cwd, ":memory:-attachments")));
    }),
  );
});

describe("sniffMediaType", () => {
  it("tells the binary formats by their bytes, whatever the name", () => {
    assert.strictEqual(sniffMediaType(PNG, "shot.txt"), "image/png");
    assert.strictEqual(sniffMediaType(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0)), "image/jpeg");
    assert.strictEqual(sniffMediaType(utf8("GIF87a...")), "image/gif");
    assert.strictEqual(sniffMediaType(utf8("GIF89a...")), "image/gif");
    assert.strictEqual(sniffMediaType(utf8("RIFF\u0001\u0002\u0003\u0004WEBPVP8 ")), "image/webp");
    assert.strictEqual(sniffMediaType(utf8("%PDF-1.7\n")), "application/pdf");
  });

  it("tells SVG and JSON by what they say", () => {
    for (const svg of [
      "<svg/>",
      "\uFEFF  <SVG xmlns='x'>",
      `<?xml version="1.0"?>\n<!-- <p> --><!-- b -->\n<!DOCTYPE svg PUBLIC "a" "b">\n<svg>`,
    ]) {
      assert.strictEqual(sniffMediaType(utf8(svg)), "image/svg+xml", svg);
    }
    assert.strictEqual(sniffMediaType(utf8(` {"a": [1]} `)), "application/json");
    assert.strictEqual(sniffMediaType(utf8("[1, 2]")), "application/json");
    assert.strictEqual(sniffMediaType(utf8("[not json]")), "application/octet-stream");
    assert.strictEqual(
      sniffMediaType(utf8("<html><svg></svg></html>")),
      "application/octet-stream",
    );
  });

  it("tells text by its extension", () => {
    for (const [name, type] of [
      ["a.txt", "text/plain"],
      ["README.MD", "text/markdown"],
      ["dir.json/main.py", "text/x-python"],
      ["a.test.ts", "text/typescript"],
      ["a.json", "application/json"],
      ["a.yml", "application/yaml"],
      ["a.svg", "image/svg+xml"],
    ] as const) {
      assert.strictEqual(sniffMediaType(utf8("some text"), name), type, name);
    }
  });

  it("falls back to bytes", () => {
    assert.strictEqual(sniffMediaType(utf8("some text")), "application/octet-stream");
    assert.strictEqual(sniffMediaType(new Uint8Array()), "application/octet-stream");
    for (const name of ["a.png", "a.constructor", "dir.ts/file", "a."]) {
      assert.strictEqual(sniffMediaType(utf8("text"), name), "application/octet-stream", name);
    }
    // Binary that calls itself text.
    assert.strictEqual(sniffMediaType(Uint8Array.of(1, 0, 2), "a.txt"), "application/octet-stream");
  });
});
