# Storage

A Nest keeps its threads, runs and events in one store. `storage` says where:

| Storage         | Import                            | Where                                                                        |
| --------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `memory()`      | `@anyrange/nest/storage/memory`   | This process, gone when it exits. The default                                |
| `sqlite(file)`  | `@anyrange/nest/storage/sqlite`   | A SQLite file (`node:sqlite`), shared by every process that opens it         |
| `postgres(url)` | `@anyrange/nest/storage/postgres` | A Postgres database, shared by every process that reaches it, on any machine |
| your own        | `defineStorage({ ... })`          | Any database with transactions                                               |

`sqlite(file, { busyTimeout, pollInterval })`: how long a transaction waits for another process's (5
seconds), and how often it looks for what another process wrote (200 ms).

## Postgres

```ts
import { createNest } from "@anyrange/nest";
import { postgres } from "@anyrange/nest/storage/postgres";

const nest = await createNest({ storage: postgres(process.env.DATABASE_URL) });
```

Install [`pg`](https://node-postgres.com) beside Nest: it is loaded when a Nest starts. The database is
Postgres 11 or later with the encoding UTF8. In place of a URL, `postgres()` takes a pool of your own (that of
`pg`, or one with its methods), which stays open when Nest closes and needs room for 3 clients at least.

| Option         | Default              | What it is                                                                                                       |
| -------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `prefix`       | `nest_`              | What the names of its tables and indexes begin with. Two prefixes are two stores                                 |
| `schema`       | of the `search_path` | The schema its tables are in, which must exist                                                                   |
| `migrate`      | `true`               | Whether it makes the tables it lacks. With `false`, run `schemaSql({ prefix, schema })` with your own migrations |
| `attachments`  | a table              | Where the bytes messages carry go: a bucket keeps them out of the database                                       |
| `busyTimeout`  | 5 seconds            | How long a transaction waits for another process's                                                               |
| `pollInterval` | 2 seconds            | How often it looks for what others wrote, beside being told by `LISTEN`                                          |

- One process is the [worker](../guide/runs-and-threads.md#storage-workers-and-clients) and runs every run, as with
  SQLite; the others are its clients, and one takes over when its lease runs out. A database adds
  machines to reach the store from, not workers.
- One transaction writes at a time, under an advisory lock, so a distant database makes a run slower:
  a turn takes a few transactions of some round trips each.
- Behind PgBouncer in transaction mode there is no `LISTEN`: a client then sees a commit within `pollInterval`.
- `observability()` has to be told where to keep its telemetry: `observability({ file })`.
- A new Nest may add tables and columns. With `migrate: false`, run the new `schemaSql()` before you start it:
  it changes nothing that is there.

## A storage of your own

An adapter keeps rows. It makes the tables Nest gives it, finds rows by simple conditions, and writes
them in transactions. Everything else (events, projections, leases, the outbox, migrations of what the
rows hold) is Nest's, the same on every database. A method answers with its value or a Promise of it,
and no type is Effect's.

```ts
import { createNest, defineStorage } from "@anyrange/nest";

const myStorage = (url: string) =>
  defineStorage({
    contract: 1,
    name: "mine",
    attachments: "memory", // or an AttachmentStorage: see below
    connect: async () => {
      const db = await open(url);
      return {
        prepare: (tables) => db.makeMissing(tables),
        find: (table, query) => db.find(table, query),
        count: (table, where) => db.count(table, where),
        begin: async () => {
          const tx = await db.beginAlone();
          return {
            find: (table, query) => tx.find(table, query),
            count: (table, where) => tx.count(table, where),
            put: (table, row) => tx.upsert(table, row),
            delete: (table, where) => tx.delete(table, where),
            commit: () => tx.commit(),
            rollback: () => tx.rollback(),
          };
        },
        close: () => db.close(),
      };
    },
  });

const nest = await createNest({ storage: myStorage(process.env.DATABASE_URL) });
```

The contract is experimental: a minor release may change it. An adapter names the version it is
written to (`contract: 1`), and a Nest with another refuses it when it starts.

### The rules

1. **One write transaction at a time**, of every process that opens the store. `begin` answers
   `undefined` while another holds it, and Nest asks again for up to `busyTimeout` (5000 ms).
2. **A read outside a transaction sees what is committed**, all of it and nothing else. One inside sees
   the transaction's own writes.
3. **A transaction rolled back, or whose commit fails, leaves nothing.** When `commit` throws, Nest
   calls `rollback`.
4. **Text compares by code points**, as UTF-8 bytes do, and by no language's rules. In Postgres that is
   `COLLATE "C"`.

A database without transactions that stay open between statements (Cloudflare D1, an HTTP-only
driver) cannot hold a store.

### Checking yours

`@anyrange/nest/testing/storage` has the tests every storage of Nest's own passes, as a
[Vitest](https://vitest.dev) suite (`vitest` 3 or later, which you install):

```ts
import { runStorageConformance } from "@anyrange/nest/testing/storage";
import { myStorage } from "../src/myStorage.ts";

runStorageConformance("my database", () => myStorage(freshTestUrl()), { shared: true });
```

The function gives an adapter of an empty storage each time it is called, one for every test: a new file,
or a schema or a prefix of its own. `shared: true` adds what several processes on one store need, with
two `connect()`s of one adapter in the place of two processes. An `AttachmentStorage` it names is
checked too.

### The connection

| Member                                            | What it does                                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare(tables)`                                 | Makes the tables, columns and indexes that are missing, and changes nothing that is there. Called once, first. Processes may call it at one time               |
| `find(table, { where, orderBy, limit, columns })` | The rows that match. `where` holds a condition for each column: `eq`, `in`, `gt`, `gte`, `lt`, `lte`, `isNull`; all must be so. A null meets none but `isNull` |
| `count(table, where)`                             | How many match                                                                                                                                                 |
| `begin()`                                         | The write transaction, or `undefined` while another process has it                                                                                             |
| `watch?(wake)`                                    | Calls `wake` when another process may have committed; gives what stops it. Leave it out for a store one process opens                                          |
| `now?()`                                          | The time in epoch milliseconds, for a store several machines open: leases are compared by it                                                                   |
| `close()`                                         | Lets go of the database                                                                                                                                        |

A table is data: `{ name, columns, key, indexes }`, whose columns are `text` or `integer` (up to
`Number.MAX_SAFE_INTEGER`), `nullable` or not. Some are words of SQL (`key`, `window`), so quote names.
No index is unique: Nest checks what must be, in its transaction. `put` replaces the row with its key.

### The adapter

| Field         | What it says                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `contract`    | `1`                                                                                                              |
| `name`        | What an error calls it                                                                                           |
| `connect()`   | Opens it, when a Nest starts                                                                                     |
| `attachments` | Where the bytes messages carry go: an `AttachmentStorage`, or `"memory"`, which loses them with the process      |
| `ephemeral`   | `true` when what it keeps goes with the process                                                                  |
| `busyTimeout` | How long a transaction waits for another process's, in milliseconds                                              |
| `directory`   | Where Nest keeps files beside the store, such as its telemetry. Without it, `observability({ file })` has to say |
| `paths`       | The files it keeps itself in, left out of a workspace's checkpoints                                              |

## Attachments elsewhere

The bytes messages carry can go to a bucket whatever the store is: `attachments` takes a directory or an
`AttachmentStorage`, five methods over a key and its bytes.

```ts
const nest = await createNest({
  storage: sqlite(".nest/nest.db"),
  attachments: {
    put: ({ meta, bytes }) => bucket.put(meta.id, bytes, { meta }),
    get: async (id) => {
      const found = await bucket.get(id);
      return found && { meta: found.meta, bytes: found.bytes };
    },
    meta: async (id) => (await bucket.head(id))?.meta,
    list: async () => (await bucket.list()).map(({ meta }) => meta),
    remove: (id) => bucket.delete(id),
  },
});
```

Nest makes the ids, and checks what it reads against the attachment's `sha256`.
