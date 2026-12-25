// What the tests share that imports nothing of Nest or Effect: the plain API's tests use it too.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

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
