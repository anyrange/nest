// What the tests share that runs nothing of Nest or Effect: the plain API's tests use it too.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";

import type { StorageAdapter, StorageReader } from "../src/index.ts";

/** The last line of a prompt: the message, after what Nest puts before it. */
export const lastLine = (prompt: string) => prompt.split("\n").at(-1) ?? "";

/** Reads every 10 ms until the value is `done`, throwing after `limit` milliseconds of waiting. */
export const untilWithin =
  (limit: number) =>
  async <A>(read: () => A | Promise<A>, done: (value: A) => boolean = Boolean): Promise<A> => {
    for (let waited = 0; waited < limit; waited += 10) {
      const value = await read();
      if (done(value)) {
        return value;
      }
      await sleep(10);
    }
    throw new Error("Timed out waiting.");
  };

export const until = untilWithin(5000);

/** Runs a script of `fixtures/` in its own process, killed once it prints a line: that line. */
export const killedWorker = async (script: string, ...args: ReadonlyArray<string>) => {
  const worker = spawn(process.execPath, [join(import.meta.dirname, "fixtures", script), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(worker, "exit");
  const [line] = (await Promise.race([
    once(createInterface({ input: worker.stdout }), "line"),
    exit.then(([code]) => {
      throw new Error(`The worker exited with ${code}.`);
    }),
  ])) as [string];
  worker.kill("SIGKILL");
  await exit;
  return line;
};

const later = async <A>(body: () => A | Promise<A>): Promise<A> => {
  await setImmediate();
  return body();
};

const reads = (inner: StorageReader): StorageReader => ({
  find: (table, query) => later(() => inner.find(table, query)),
  count: (table, where) => later(() => inner.count(table, where)),
});

/** `adapter`, each of whose answers is a promise that takes a turn of the event loop. */
export const answeringLater = (adapter: StorageAdapter): StorageAdapter => {
  return {
    ...adapter,
    connect: () =>
      later(async () => {
        const inner = await adapter.connect();
        return {
          ...inner,
          ...reads(inner),
          prepare: (tables) => later(() => inner.prepare(tables)),
          begin: () =>
            later(async () => {
              const tx = await inner.begin();
              return tx === undefined
                ? undefined
                : {
                    ...reads(tx),
                    put: (table, row) => later(() => tx.put(table, row)),
                    delete: (table, where) => later(() => tx.delete(table, where)),
                    commit: () => later(() => tx.commit()),
                    rollback: () => later(() => tx.rollback()),
                  };
            }),
          close: () => later(() => inner.close()),
        };
      }),
  };
};
