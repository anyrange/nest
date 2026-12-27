// The store in Postgres, against a server of the tests' own: made in a temporary directory from the
// programs of the machine, reached by a socket in it, and gone with it. `NEST_TEST_POSTGRES_BIN` says
// where they are; with none, these tests are skipped.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import pg from "pg";
import { afterAll, assert, beforeAll, describe, it } from "vitest";

import { createNest } from "../src/index.ts";
import { postgres, schemaSql } from "../src/storage/postgres.ts";
import type { Options, PostgresPool } from "../src/storage/postgres.ts";
import { scripted } from "../src/testing.ts";
import { runStorageConformance } from "../src/testing/storage.ts";
import { until } from "./plain.ts";

const run = promisify(execFile);

/** Where the programs may be: Homebrew's, Debian's by version (the newest), and the `PATH`'s. */
const debian = "/usr/lib/postgresql";
const bin = [
  process.env["NEST_TEST_POSTGRES_BIN"],
  "/opt/homebrew/bin",
  "/usr/local/bin",
  ...(existsSync(debian)
    ? readdirSync(debian)
        .toSorted((a, b) => Number(b) - Number(a))
        .map((version) => join(debian, version, "bin"))
    : []),
].find((dir) => dir !== undefined && existsSync(join(dir, "initdb")));

describe.skipIf(bin === undefined)("Postgres", () => {
  const root = mkdtempSync(join(tmpdir(), "nest-pg-"));
  const data = join(root, "data");
  const url = `postgres://nest@/postgres?host=${encodeURIComponent(root)}`;
  let server: ReturnType<typeof spawn> | undefined;
  let admin: pg.Pool;

  beforeAll(async () => {
    const programs = bin ?? "";
    // In a language's order, for the tests to see that the store's own is another.
    const locale = ["--locale=C", "--locale-provider=icu", "--icu-locale=en-US"];
    const init = async (options: ReadonlyArray<string>) =>
      run(join(programs, "initdb"), [
        "-D",
        data,
        "-U",
        "nest",
        "--auth=trust",
        "--encoding=UTF8",
        "--no-sync",
        ...options,
      ]);
    await init(locale);
    server = spawn(
      join(programs, "postgres"),
      ["-D", data, "-k", root, "-c", "listen_addresses=", "-c", "fsync=off"],
      { stdio: "ignore" },
    );
    admin = new pg.Pool({ connectionString: url });
    admin.on("error", () => {});
    await until(async () => {
      try {
        await admin.query("SELECT 1");
        return true;
      } catch {
        return false;
      }
    });
  }, 60_000);

  afterAll(async () => {
    await admin?.end();
    if (server !== undefined) {
      const exit = once(server, "exit");
      server.kill("SIGINT");
      await exit;
    }
    rmSync(root, { recursive: true, force: true });
  });

  let made = 0;
  /** An empty storage: with a prefix of its own. */
  const fresh = (options: Options = {}, connection: PostgresPool | string = url) => {
    made += 1;
    return postgres(connection, { prefix: `t${made}_`, ...options });
  };
  const agent = (answer = "ok") => ({ claude: scripted(async () => answer).harness });

  runStorageConformance("the storage in Postgres", () => fresh(), { shared: true });
  runStorageConformance(
    "the storage in Postgres, of a pool of the host's",
    () => fresh({}, admin),
    { shared: true },
  );
  it("orders by a language's rules where it is not told otherwise", async () => {
    const { rows } = await admin.query<{ after: boolean }>("SELECT 'Z' > 'a' AS after");
    assert.deepStrictEqual(rows, [{ after: true }]);
  });

  it("holds the threads of a worker and of a client on another connection", async () => {
    const prefix = "app_";
    const worker = await createNest({
      providers: agent("from the worker"),
      storage: postgres(url, { prefix }),
    });
    const client = await createNest({
      providers: agent("from the client"),
      storage: postgres(url, { prefix }),
      role: "client",
    });
    const done = await client.run({ message: "hello" });
    assert.strictEqual(done.status === "succeeded" && done.text, "from the worker");
    const kept = await client.attachments.put({ bytes: "a file" });
    const found = await worker.attachments.get(kept.id);
    assert.strictEqual(new TextDecoder().decode(found?.bytes), "a file");
    await client.close();
    await worker.close();
    await using again = await createNest({ storage: postgres(url, { prefix }) });
    assert.strictEqual((await again.runs.list({ thread: done.thread })).length, 1);
    assert.strictEqual((await again.attachments.list()).length, 1);
  });

  it("tells who watches at once, and by looking where it is not told", async () => {
    const waits = async (listening: boolean) => {
      const quiet: PostgresPool = {
        connect: async () => {
          const client = await admin.connect();
          return {
            query: async (text, values) =>
              text.startsWith("LISTEN") && !listening
                ? Promise.reject(new Error("a pooler without LISTEN"))
                : client.query(text, values),
            on: client.on.bind(client),
            removeListener: client.removeListener.bind(client),
            release: (destroy) => client.release(destroy),
          };
        },
        query: async (text, values) => admin.query(text, values),
        end: async () => {},
      };
      const storage = fresh({ pollInterval: listening ? "1 minute" : "50 millis" }, quiet);
      const [one, two] = await Promise.all([storage.connect(), storage.connect()]);
      const table = {
        name: "w",
        key: ["id"],
        columns: { id: { type: "text" } },
        indexes: [],
      } as const;
      await one.prepare([table]);
      await two.prepare([table]);
      let woken = 0;
      const stop = two.watch?.(() => {
        woken += 1;
      });
      if (listening) {
        // Once as it starts to listen.
        await until(() => woken === 1);
      }
      const before = woken;
      const tx = await until(async () => one.begin());
      await tx?.put("w", { id: "a" });
      await tx?.commit();
      await until(() => woken > before);
      stop?.();
      await one.close();
      await two.close();
    };
    await waits(true);
    await waits(false);
  });

  it("goes on when its connections are cut, and rolls back what they had begun", async () => {
    const storage = fresh();
    const connection = await storage.connect();
    const table = {
      name: "c",
      key: ["id"],
      columns: { id: { type: "text" } },
      indexes: [],
    } as const;
    await connection.prepare([table]);
    const stop = connection.watch?.(() => {});
    const tx = await connection.begin();
    await tx?.put("c", { id: "lost" });
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'nest'",
    );
    let failed = false;
    try {
      await tx?.commit();
    } catch {
      failed = true;
      await tx?.rollback();
    }
    assert.isTrue(failed);
    const next = await until(async () => connection.begin());
    await next?.put("c", { id: "kept" });
    await next?.commit();
    const rows = await connection.find("c", {});
    assert.deepStrictEqual(
      rows.map(({ id }) => id),
      ["kept"],
    );
    stop?.();
    await connection.close();
  });

  it("does not take a transaction that had failed for one that committed", async () => {
    const connection = await fresh().connect();
    await connection.prepare([
      { name: "f", key: ["id"], columns: { id: { type: "text" } }, indexes: [] },
    ]);
    const tx = await connection.begin();
    await tx?.put("f", { id: "a" });
    let refused: unknown;
    try {
      await tx?.put("f", { id: null });
    } catch (error) {
      refused = error;
    }
    assert.match(String(refused), /null value/);
    let committed = true;
    try {
      await tx?.commit();
    } catch {
      committed = false;
      await tx?.rollback();
    }
    assert.isFalse(committed);
    assert.strictEqual(await connection.count("f", {}), 0);
    await connection.close();
  });

  it("makes no table when told not to, and starts on those of schemaSql()", async () => {
    const own = { prefix: "own_", schema: "agents" };
    await admin.query("CREATE SCHEMA agents");
    let refused: unknown;
    try {
      await using _ = await createNest({ storage: postgres(url, { ...own, migrate: false }) });
    } catch (error) {
      refused = error;
    }
    assert.match(String(refused), /lacks events\.gseq.* schemaSql\(\)/);
    const { rows } = await admin.query("SELECT 1 FROM pg_tables WHERE schemaname = 'agents'");
    assert.lengthOf(rows, 0);
    await admin.query(schemaSql(own));
    // As the migrations of a later version would.
    await admin.query(schemaSql(own));
    await using nest = await createNest({
      providers: agent(),
      storage: postgres(url, { ...own, migrate: false }),
    });
    const { id } = await nest.attachments.put({ bytes: "x" });
    const done = await nest.run({ message: "hello", attachments: [{ id }] });
    assert.strictEqual(done.status, "succeeded");
  });

  it("refuses a prefix or a schema that is not a plain name", () => {
    for (const options of [{ prefix: 'a"; DROP' }, { schema: "a'b" }, { prefix: "Nest" }]) {
      assert.throws(() => postgres(url, options), /is not a prefix or a schema/);
    }
  });
});
