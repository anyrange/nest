// Run on the machine, on the Node found there: sees that the server is up, and says where it is.
// It has nothing but Node: it is copied there as it is. What it says is lines that begin with
// `@nest `, since a login shell may print anything beside them.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const base = import.meta.dirname;
/** What `index.ts` asks: see `Asked` there. No program started here is to inherit it. */
const asked = JSON.parse(Buffer.from(process.env.NEST_ASKED ?? "", "base64").toString("utf8"));
delete process.env.NEST_ASKED;

const say = (what) => fs.writeSync(1, `@nest ${JSON.stringify(what)}\n`);
/** What a person is told as it is. */
class Failure extends Error {
  name = "Failure";
}

const versions = join(base, "versions");
const own = join(versions, asked.version);
const statePath = join(base, "state.json");
const logPath = join(base, "server.log");
const tokenPath = join(base, "token");

const read = (path) => {
  try {
    return fs.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};
const stateOf = () => {
  try {
    return JSON.parse(read(statePath) ?? "");
  } catch {
    return undefined;
  }
};
const pause = (millis) =>
  new Promise((done) => {
    setTimeout(done, millis);
  });
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const token = () => {
  const kept = read(tokenPath)?.trim();
  if (kept) {
    return kept;
  }
  const made = randomBytes(32).toString("base64url");
  fs.writeFileSync(tokenPath, made, { mode: 0o600 });
  return made;
};

const get = async (state, path) => {
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}${asked.path}${path}`, {
      headers: { authorization: `Bearer ${token()}` },
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
};
/** Whether the server answers, and takes this token: so no other program that has its port does. */
const answers = async (state) => typeof (await get(state, "environment"))?.id === "string";

/** Whether the process of a state is still the server, and not another that got its number. */
const isServer = (state) => {
  if (state === undefined || !isAlive(state.pid)) {
    return false;
  }
  const { stdout } = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(state.pid)], {
    encoding: "utf8",
  });
  // With no `ps` to ask, its number is all there is to go by.
  return typeof stdout !== "string" || stdout === "" || stdout.includes(versions);
};

const tail = () => (read(logPath) ?? "").trim().split("\n").slice(-8).join("\n").slice(-1500);

/**
 * Takes away the lock of a process that is gone. One at a time, and looked at again: another may
 * have done so, and taken the lock itself.
 */
const unlock = (lock) => {
  const guard = `${lock}.guard`;
  try {
    fs.writeFileSync(guard, "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
    // Held for a moment alone, unless whoever held it was stopped in that moment.
    const held = fs.statSync(guard, { throwIfNoEntry: false });
    if (held !== undefined && Date.now() - held.mtimeMs > 10_000) {
      fs.rmSync(guard, { force: true });
    }
    return;
  }
  try {
    const holder = Number(read(lock));
    if (holder > 0 && !isAlive(holder)) {
      fs.rmSync(lock, { force: true });
    }
  } finally {
    fs.rmSync(guard, { force: true });
  }
};

/** One at a time, whoever asks: two that find no server would start two. */
const locked = async (work) => {
  const lock = join(base, "lock");
  const until = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      const holder = Number(read(lock));
      if (holder > 0 && !isAlive(holder)) {
        unlock(lock);
      }
      if (Date.now() > until) {
        throw new Failure("Another is still setting it up there.");
      }
      await pause(holder > 0 && !isAlive(holder) ? 20 : 300);
    }
  }
  try {
    return await work();
  } finally {
    if (read(lock) === String(process.pid)) {
      fs.rmSync(lock, { force: true });
    }
  }
};

const isInstalled = () => fs.existsSync(join(own, asked.entry));

/** Puts a version in its place, over one there without its start file. */
const place = (from, what) => {
  if (!fs.existsSync(join(from, asked.entry))) {
    fs.rmSync(from, { recursive: true, force: true });
    throw new Failure(`${what} has no ${asked.entry}.`);
  }
  fs.rmSync(own, { recursive: true, force: true });
  fs.renameSync(from, own);
};

const names = () => (fs.existsSync(versions) ? fs.readdirSync(versions) : []);

/** Puts the version there from npm, where it is one of npm's. Other ones come over `ssh`. */
const install = () => {
  if (isInstalled()) {
    return true;
  }
  if (asked.package === undefined) {
    // It came over `ssh`, whole, under a name of its own: the version, then what `mktemp` chose.
    const came = names().find(
      (name) => name.slice(0, name.lastIndexOf("-")) === `.whole-${asked.version}`,
    );
    if (came === undefined) {
      return false;
    }
    place(join(versions, came), "The server put there");
    return true;
  }
  say({ progress: `Installing ${asked.package}` });
  fs.mkdirSync(versions, { recursive: true });
  const work = fs.mkdtempSync(join(versions, ".new-"));
  try {
    fs.writeFileSync(join(work, "package.json"), '{"private":true}\n');
    const npm = spawnSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--loglevel=error", asked.package],
      { cwd: work, encoding: "utf8", timeout: 10 * 60_000 },
    );
    if (npm.status !== 0) {
      const why = (npm.stderr || npm.error?.message || "").trim().slice(-800);
      throw new Failure(`npm could not install ${asked.package} there: ${why}`);
    }
    place(work, asked.package);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return true;
};

const freePort = () =>
  new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** The folder it works in, `~` being the home there. */
const folder = () => {
  const given = asked.directory ?? "~";
  const path = resolve(homedir(), given.replace(/^~(?=\/|$)/, homedir()));
  if (!fs.statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Failure(`There is no folder ${given} there.`);
  }
  return path;
};

const start = async (version, entry, cwd) => {
  say({ progress: "Starting its server" });
  const data = join(base, "data");
  fs.mkdirSync(data, { recursive: true });
  if ((fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > 10_000_000) {
    fs.renameSync(logPath, `${logPath}.old`);
  }
  const log = fs.openSync(logPath, "a", 0o600);
  const port = await freePort();
  const child = spawn(process.execPath, [join(versions, version, entry), ...asked.args], {
    cwd,
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      ...process.env,
      ...asked.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      NEST_TOKEN: token(),
      NEST_DATA: data,
    },
  });
  let ended = false;
  child.once("error", () => (ended = true));
  child.once("exit", () => (ended = true));
  child.unref();
  const state = { pid: child.pid, port, version, entry, cwd };
  fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  for (let tries = 0; tries < 300; tries++) {
    if (await answers(state)) {
      return state;
    }
    if (ended) {
      throw new Failure(`Its server stopped as it started:\n${tail()}`);
    }
    await pause(200);
  }
  await end(state);
  throw new Failure(`Its server did not answer within a minute:\n${tail()}`);
};

const end = async (state) => {
  if (!isServer(state)) {
    return;
  }
  say({ progress: "Stopping its server" });
  process.kill(state.pid, "SIGTERM");
  for (let tries = 0; tries < 150 && isAlive(state.pid); tries++) {
    await pause(200);
  }
  if (isAlive(state.pid)) {
    process.kill(state.pid, "SIGKILL");
    await pause(500);
  }
};

/** Keeps the versions given, and what may be on its way there still. */
const tidy = (kept) => {
  const old = Date.now() - 60 * 60_000;
  for (const name of names()) {
    const isComing = name.startsWith(".") && fs.statSync(join(versions, name)).mtimeMs > old;
    if (!kept.includes(name) && !isComing) {
      fs.rmSync(join(versions, name), { recursive: true, force: true });
    }
  }
};

const need = () => {
  // Where a server of the host's own is to be unpacked, by the next command.
  fs.mkdirSync(versions, { recursive: true });
  say({ need: asked.version });
};

const ready = (state) => say({ ready: { port: state.port, token: token() } });

const main = async () => {
  const cwd = folder();
  const state = stateOf();
  if (asked.do === "open") {
    if (isServer(state)) {
      // It may be starting still, or busy.
      for (let tries = 0; tries < 60; tries++) {
        if (await answers(state)) {
          return ready(state);
        }
        if (!isAlive(state.pid)) {
          break;
        }
        await pause(500);
      }
      if (isAlive(state.pid)) {
        throw new Failure(`Its server runs (process ${state.pid}) and does not answer:\n${tail()}`);
      }
    }
    if (!install()) {
      return need();
    }
    return ready(await start(asked.version, asked.entry, cwd));
  }
  if (!install()) {
    return need();
  }
  const runs = isServer(state);
  if (runs && state.version === asked.version && state.cwd === cwd && !asked.force) {
    if (await answers(state)) {
      return ready(state);
    }
  }
  if (runs && !asked.force) {
    const working = await get(state, "runs?states=running&limit=200");
    if (working === undefined) {
      throw new Failure(
        "Its server does not say whether runs are at work there: update it with force.",
      );
    }
    if (working.length > 0) {
      const many = working.length === 1 ? "1 run is" : `${working.length} runs are`;
      throw new Failure(`${many} at work there: wait for the end, or update it with force.`);
    }
  }
  await end(state);
  let now;
  try {
    now = await start(asked.version, asked.entry, cwd);
  } catch (error) {
    if (state !== undefined && fs.existsSync(join(versions, state.version, state.entry))) {
      say({ progress: "Going back to the version before" });
      try {
        await start(state.version, state.entry, state.cwd);
      } catch (error_) {
        throw new Failure(
          `${error.message}\nThe version before did not start again either, so no server runs there: ${error_.message}`,
          { cause: error_ },
        );
      }
    }
    throw error;
  }
  tidy([now.version, ...(state === undefined ? [] : [state.version])]);
  return ready(now);
};

try {
  await locked(main);
} catch (error) {
  say({ failed: error?.name === "Failure" ? error.message : String(error?.stack ?? error) });
}
