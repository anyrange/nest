// A storage of the host's own: what a Nest needs of it, and what it refuses.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import type { Row, StorageAdapter, StorageConnection, StorageTx } from "@nest/core/Storage";

import { createNest, defineStorage } from "../src/index.ts";
import type { AttachmentStorage, StoredAttachment } from "../src/index.ts";
import { observability } from "../src/observability/index.ts";
import { memory } from "../src/storage/memory.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import { answeringLater } from "./plain.ts";

const agent = () => ({ claude: scripted(async () => "ok").harness });

const bucket = () => {
  const kept = new Map<string, StoredAttachment>();
  const attachments: AttachmentStorage = {
    put: async (one) => {
      kept.set(one.meta.id, one);
    },
    get: async (id) => kept.get(id),
    meta: async (id) => kept.get(id)?.meta,
    list: async () => [...kept.values()].map(({ meta }) => meta),
    remove: async (id) => kept.delete(id),
  };
  return { kept, attachments };
};

describe("a storage of the host's own", () => {
  it("keeps a Nest's store and attachments, answering with promises", async () => {
    const { kept, attachments } = bucket();
    const storage = defineStorage({ ...answeringLater(memory()), attachments });
    await using nest = await createNest({ providers: agent(), storage });
    const { id } = await nest.attachments.put({ bytes: "a file" });
    const done = await nest.run({
      message: "hello",
      attachments: [{ id }],
    });
    assert.strictEqual(done.status, "succeeded");
    assert.deepStrictEqual([...kept.keys()], [id]);
    assert.strictEqual((await nest.runs.list({ thread: done.thread })).length, 1);
  });

  it("gives way to the attachments the host says", async () => {
    const own = bucket();
    const other = bucket();
    await using nest = await createNest({
      providers: agent(),
      storage: { ...memory(), attachments: other.attachments },
      attachments: own.attachments,
    });
    const { id } = await nest.attachments.put({ bytes: "x" });
    assert.deepStrictEqual([...own.kept.keys()], [id]);
    assert.strictEqual(other.kept.size, 0);
  });

  it("is refused where it is none, or of another contract", async () => {
    const refusal = async (storage: unknown) => {
      try {
        await using _ = await createNest({ storage: storage as StorageAdapter });
      } catch (error) {
        return error instanceof Error ? error.message : "";
      }
      return undefined;
    };
    assert.match((await refusal({})) ?? "", /not a storage: use memory/);
    assert.match((await refusal({ ...memory(), contract: 2 })) ?? "", /version 2 .* has 1/);
  });

  it("has to say where telemetry goes, when it outlives the process", async () => {
    const { ephemeral: _, ...durable } = memory();
    const file = join(mkdtempSync(join(tmpdir(), "nest-storage-")), "telemetry.db");
    let refused: unknown;
    try {
      await using _nest = await createNest({ storage: durable, observability: observability() });
    } catch (error) {
      refused = error;
    }
    assert.match(String(refused), /no directory to keep telemetry in/);
    await using nest = await createNest({
      storage: durable,
      observability: observability({ file }),
    });
    assert.isDefined(nest);
  });
});

/** Works in the one write transaction there is. */
const writing = async (
  connection: StorageConnection,
  body: (tx: StorageTx) => Promise<void>,
): Promise<void> => {
  const tx = await connection.begin();
  assert.isDefined(tx);
  await body(tx);
  await tx.commit();
};

const WORDS = {
  name: "words",
  key: ["word"],
  columns: { word: { type: "text" }, value: { type: "integer", nullable: true } },
  indexes: [{ name: "words_value", columns: ["value", "word"] }],
} as const;

describe.each([
  ["memory", memory],
  ["SQLite", () => sqlite(join(mkdtempSync(join(tmpdir(), "nest-storage-")), "nest.db"))],
] as const)("rows in %s", (_name, storage) => {
  it("order text by code points, and nulls match nothing but isNull", async () => {
    const connection = await storage().connect();
    await connection.prepare([WORDS]);
    // UTF-16 order, which JavaScript compares by, puts the emoji before U+FF5E.
    const words = ["é", "～", "a", "😀", "Z", "_"];
    await writing(connection, async (tx) => {
      for (const word of words) {
        await tx.put("words", { word, value: word === "a" ? 1 : null });
      }
    });
    const found = async (query: Parameters<StorageConnection["find"]>[1]) =>
      (await connection.find("words", query)).map(({ word }) => word);
    const sorted = ["Z", "_", "a", "é", "～", "😀"];
    const orderBy = [{ column: "word" }];
    assert.deepStrictEqual(await found({ orderBy }), sorted);
    assert.deepStrictEqual(await found({ orderBy, where: { word: { gt: "é" } } }), ["～", "😀"]);
    assert.deepStrictEqual(await found({ where: { value: { lt: 5 } } }), ["a"]);
    assert.deepStrictEqual(
      await found({
        orderBy: [{ column: "word", desc: true }],
        where: { value: { isNull: true } },
      }),
      sorted.filter((word) => word !== "a").toReversed(),
    );
    assert.strictEqual(await connection.count("words", { word: { in: ["a", "Z", "q"] } }), 2);
    await connection.close();
  });

  it("gain the columns a later Nest adds, without losing what they hold", async () => {
    const adapter = storage();
    if (adapter.ephemeral === true) {
      return;
    }
    const before = await adapter.connect();
    await before.prepare([WORDS]);
    await writing(before, async (tx) => tx.put("words", { word: "a", value: 1 }));
    await before.close();
    const after = await adapter.connect();
    const more = {
      ...WORDS,
      columns: { ...WORDS.columns, extra: { type: "text", nullable: true } },
    } as const;
    await after.prepare([more]);
    const rows: ReadonlyArray<Row> = await after.find("words", {});
    assert.deepStrictEqual(
      rows.map((row) => ({ ...row })),
      [{ word: "a", value: 1, extra: null }],
    );
    await after.close();
  });
});

describe("a SQLite file", () => {
  it("has the indexes of its tables once, however often it is opened", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "nest-storage-")), "nest.db");
    const indexes = async () => {
      await using _ = await createNest({ storage: sqlite(file) });
      const db = new DatabaseSync(file);
      const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all();
      db.close();
      return names.length;
    };
    const first = await indexes();
    assert.isAbove(first, 10);
    assert.strictEqual(await indexes(), first);
  });
});
