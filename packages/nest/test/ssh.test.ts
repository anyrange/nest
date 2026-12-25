// Machines reached over SSH, with a fake `ssh` that runs the commands on this machine in a home of
// the test's own: what is put there is real, and so is the Nest that comes up. The plain API: no
// Effect import here.
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { createNest } from "@nest/core";
import type { SshKindOptions } from "../src/remote/ssh.ts";
import { ssh } from "../src/remote/ssh.ts";
import { errorOf } from "./serving.ts";
import { until } from "./plain.ts";

const FAKE = fileURLToPath(new URL("fixtures/fake-ssh.ts", import.meta.url));
const SRC = new URL("../src/", import.meta.url).href;

const ending: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const end of ending.splice(0).toReversed()) {
    await end();
  }
});

/** A server as an app has one: Nest's routes under `/nest`, and a route of its own. */
const SERVER = `
import { createServer } from "node:http";
import { join } from "node:path";
import { createNest } from "${SRC}index.ts";
import { sqlite } from "${SRC}storage/sqlite.ts";
import { scripted } from "${SRC}testing.ts";

const { harness } = scripted(async (turn) => {
  const said = turn.prompt.split("\\n").at(-1);
  if (said === "wait") {
    await new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  }
  return process.argv[2] + ": " + said;
});
const nest = await createNest({
  providers: { s: harness, claude: false, codex: false, antigravity: false, pi: false },
  model: { provider: "s", model: "default" },
  storage: sqlite(join(process.env.NEST_DATA, "nest.db")),
  http: { token: process.env.NEST_TOKEN, manage: true },
});
const server = createServer(async (incoming, outgoing) => {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const { pathname, search } = new URL(incoming.url, "http://x");
  let response;
  if (pathname.startsWith("/nest/")) {
    response = await nest.fetch(new Request("http://" + incoming.headers.host + pathname.slice(5) + search, {
      method: incoming.method,
      headers: incoming.headers,
      ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
    }));
  } else {
    response = Response.json({ cwd: process.cwd(), version: "VERSION", extra: process.env.EXTRA });
  }
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body !== null) for await (const chunk of response.body) outgoing.write(chunk);
  outgoing.end();
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", async () => { await nest.close(); process.exit(0); });
`;

const wrote = async (path: string, text: string, mode = 0o644) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await chmod(path, mode);
};

/** An account on another machine, and an app here that has a server for it. */
const account = async () => {
  const dir = await mkdtemp(join(tmpdir(), "nest-ssh-"));
  const home = join(dir, "home");
  const files = join(dir, "server");
  const log = join(dir, "ssh.log");
  const node = join(dir, "bin");
  await mkdir(home);
  await wrote(join(files, "lib/main.js"), SERVER.replace("VERSION", "1"));
  await wrote(join(files, "package.json"), '{"type":"module"}');
  await wrote(
    join(node, "node"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/node.log"\nexec "${process.execPath}" "$@"\n`,
    0o755,
  );
  await wrote(
    join(dir, "ssh"),
    `#!/bin/sh\nFAKE_SSH_HOME="${home}" FAKE_SSH_LOG="${log}" FAKE_SSH_PATH="${node}:/usr/bin:/bin:/usr/sbin:/sbin" exec "${process.execPath}" "${FAKE}" "$@"\n`,
    0o755,
  );
  const base = join(home, ".nest/servers/app");
  const pid = async () =>
    (JSON.parse(await readFile(join(base, "state.json"), "utf8")) as { pid: number }).pid;
  const stop = async () => {
    if (existsSync(join(base, "state.json"))) {
      try {
        process.kill(await pid(), "SIGKILL");
      } catch {
        // It has ended.
      }
    }
  };
  ending.push(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const kind = (more: Partial<SshKindOptions> = {}) =>
    ssh({
      name: "app",
      command: [join(dir, "ssh")],
      server: { files, entry: "lib/main.js" },
      args: ["box"],
      env: { EXTRA: "it's" },
      path: "/nest",
      ...more,
    });
  const main = async (more: Partial<SshKindOptions> = {}) => {
    const nest = await createNest({
      providers: {},
      machineKinds: { ssh: kind(more) },
      http: { token: "t", manage: true },
    });
    ending.push(() => nest.close());
    return nest;
  };
  const calls = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Array<string>);
  return { dir, home, files, base, main, pid, stop, calls };
};

const versionsIn = async (base: string) =>
  (await readdir(join(base, "versions"))).filter((name) => !name.startsWith("."));

const reach = { kind: "ssh", settings: { host: "me@box" } };

describe("a machine reached over SSH", () => {
  it("is given the server, which stays up when the main Nest goes", async () => {
    const { main, base, pid, home, calls } = await account();
    const nest = await main();
    const progress: Array<string> = [];
    const added = await nest.machines.add("box", reach, {
      onProgress: (message) => void progress.push(message),
    });
    assert.deepStrictEqual(progress, [
      "Connecting to me@box",
      "Copying the server there",
      "Starting its server",
      "Opening a tunnel",
    ]);
    assert.deepStrictEqual(added.settings, { host: "me@box" });

    const box = await nest.machines.connect("box");
    const run = await box.dispatch({ message: "hello" });
    assert.include(await run.wait(), { text: "box: hello" });
    const own = await (await box.fetch("/api/about")).json();
    assert.deepInclude(own, { version: "1", extra: "it's" });
    assert.match(String((own as { cwd: string }).cwd), /\/home$/);

    // Its token is for that account alone to read, and is not in the main store.
    assert.strictEqual((await stat(join(base, "token"))).mode & 0o777, 0o600);
    assert.strictEqual((await stat(base)).mode & 0o777, 0o700);
    const token = await readFile(join(base, "token"), "utf8");
    assert.notInclude(JSON.stringify(await nest.machines.list()), token);
    // Nor in the arguments of any program.
    assert.notInclude(JSON.stringify(await calls()), token);
    for (const call of await calls()) {
      assert.include(call, "BatchMode=yes");
      assert.strictEqual(call.at(call.indexOf("--") + 1), "me@box");
    }
    assert.isFalse(existsSync(join(home, ".nest/servers/app/lock")));

    const first = await pid();
    await nest.close();
    const again = await main();
    const later: Array<string> = [];
    await again.machines.add("box", reach, { onProgress: (message) => void later.push(message) });
    assert.deepStrictEqual(later, ["Connecting to me@box", "Opening a tunnel"]);
    assert.strictEqual(await pid(), first);
    const seen = await (await again.machines.connect("box")).runs.read(run.id);
    assert.strictEqual(seen?.state, "succeeded");
  }, 90_000);

  // Good test. Caught: a dead connection was never let go.
  it("is brought up again when its server ended, with its history", async () => {
    const { main, stop } = await account();
    const nest = await main();
    await nest.machines.add("box", reach);
    const box = await nest.machines.connect("box");
    const run = await box.dispatch({ message: "hello" });
    await run.wait();
    await stop();
    // The first that asks finds the way anew.
    assert.strictEqual((await box.runs.read(run.id))?.state, "succeeded");
  }, 90_000);

  it("takes only its own version, whole, and shows no program's arguments what it was asked", async () => {
    const { main, files, base, dir, home } = await account();
    // Its node before the machine's, in the shell a person logs in to there.
    await wrote(join(home, ".profile"), `PATH="${join(dir, "bin")}:$PATH"\n`);
    const server = { files, entry: "lib/main.js", version: "1.0" };
    // Left there by a copy of another version, and by one that had no start file.
    await wrote(join(base, "versions/.whole-1.0-beta-abc123/lib/main.js"), "throw 1;");
    await mkdir(join(base, "versions/1.0"), { recursive: true });
    const nest = await main({ server });
    await nest.machines.add("box", reach);
    const box = await nest.machines.connect("box");
    assert.deepInclude(await (await box.fetch("/api/about")).json(), { version: "1" });
    const ran = (await readFile(join(dir, "node.log"), "utf8")).split("\n");
    const up = ran.filter((line) => line.includes("up.mjs"));
    assert.isNotEmpty(up);
    for (const line of up) {
      assert.match(line, /up\.mjs$/);
    }
  }, 60_000);

  it("says so when neither the update nor the version before it starts", async () => {
    const { main, files, base } = await account();
    const nest = await main();
    await nest.machines.add("box", reach);
    await nest.close();
    const [before = ""] = await versionsIn(base);
    await writeFile(join(base, "versions", before, "lib/main.js"), 'throw new Error("lost");');
    await writeFile(join(files, "lib/main.js"), 'throw new Error("broken build");');
    const next = await main();
    await next.machines.add("box", reach);
    const [, , said = ""] = await errorOf(next.machines.update("box"));
    assert.match(said, /broken build/);
    assert.match(said, /The version before did not start again either/);
  }, 90_000);

  it("is updated to the server that is shipped now, unless runs are at work there", async () => {
    const { main, files, base } = await account();
    const nest = await main();
    await nest.machines.add("box", reach);
    await nest.close();

    await writeFile(join(files, "lib/main.js"), SERVER.replace("VERSION", "2"));
    const next = await main();
    await next.machines.add("box", reach);
    const box = await next.machines.connect("box");
    const version = async () =>
      ((await (await box.fetch("/api/about")).json()) as { version: string }).version;
    // The one that runs is let run.
    assert.strictEqual(await version(), "1");
    const run = await box.dispatch({ message: "wait" });
    await until(async () => (await run.status()).state === "running");
    assert.deepStrictEqual((await errorOf(next.machines.update("box"))).slice(1), [
      "setup_failed",
      "1 run is at work there: wait for the end, or update it with force.",
    ]);
    assert.strictEqual(await version(), "1");
    await run.cancel();
    await next.machines.update("box");
    assert.strictEqual(await version(), "2");
    assert.strictEqual((await versionsIn(base)).length, 2);
    await next.close();

    // One that does not start leaves the one before it.
    await writeFile(join(files, "lib/main.js"), 'throw new Error("broken build");');
    const last = await main();
    await last.machines.add("box", reach);
    assert.match((await errorOf(last.machines.update("box")))[2] ?? "", /broken build/);
    const still = await last.machines.connect("box");
    assert.deepInclude(await (await still.fetch("/api/about")).json(), { version: "2" });
  }, 120_000);

  // Good test. Caught: CI: two setups at once ran each other's half-written script (013e681).
  it("is started once, whoever asks", async () => {
    const { main, base } = await account();
    const [one, two] = await Promise.all([main(), main()]);
    await Promise.all([one.machines.add("box", reach), two.machines.add("box", reach)]);
    const ids = await Promise.all(
      [one, two].map(async (nest) => (await nest.machines.list())[0]?.id),
    );
    assert.strictEqual(ids[0], ids[1]);
    assert.strictEqual((await versionsIn(base)).length, 1);
  }, 90_000);

  it("says what a person can do about it", async () => {
    const { main, dir } = await account();
    const nest = await main();
    const adding = async (settings: Record<string, string>) =>
      (await errorOf(nest.machines.add("box", { kind: "ssh", settings }))).slice(1);
    assert.deepStrictEqual(await adding({ host: "denied" }), [
      "unauthorized",
      "denied did not let this machine in: `ssh denied` has to work without asking for a password.",
    ]);
    const [reason, stranger] = await adding({ host: "stranger" });
    assert.strictEqual(reason, "unauthorized");
    assert.match(stranger ?? "", /run `ssh stranger` once/);
    assert.deepStrictEqual(await adding({ host: "nowhere" }), [
      "unreachable",
      "ssh: Could not resolve hostname nowhere: nodename nor servname provided",
    ]);
    assert.strictEqual((await adding({ host: "-oProxyCommand=x" }))[0], "invalid");
    assert.strictEqual((await adding({ host: "a;b" }))[0], "invalid");
    assert.deepStrictEqual(await adding({ host: "box", directory: "~/no such" }), [
      "setup_failed",
      "There is no folder ~/no such there.",
    ]);
    const none = await main({ command: [join(dir, "no-ssh")] });
    assert.match(
      (await errorOf(none.machines.add("box", reach)))[2] ?? "",
      /There is no `.*no-ssh` on this machine/,
    );
  }, 60_000);

  it("works in the folder it was given", async () => {
    const { main, home } = await account();
    await mkdir(join(home, "my code"));
    const nest = await main();
    await nest.machines.add("box", {
      kind: "ssh",
      settings: { host: "box", directory: "~/my code" },
    });
    const about = await (await (await nest.machines.connect("box")).fetch("/api/about")).json();
    assert.match(String((about as { cwd: string }).cwd), /\/home\/my code$/);
  }, 60_000);
});
