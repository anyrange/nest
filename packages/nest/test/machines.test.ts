// The machines a Nest reaches for its clients: what is kept of one, and what a client that holds
// a token of the main Nest alone does there. Both Nests are served on ports of this machine, each
// with a store of its own. The plain API: no Effect import here.
import { mkdtemp, rm } from "node:fs/promises";
import { request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, it } from "vite-plus/test";

import { createNest, MachineProblem } from "@nest/core";
import type { FeedEvent, MachineKind, Nest, NestOptions } from "@nest/core";
import { sqlite } from "@nest/core/storage/sqlite";
import { errorOf, serve } from "./serving.ts";
import { connectNest } from "../src/remote.ts";
import { scripted } from "../src/testing.ts";
import type { Turn } from "../src/testing.ts";
import { until } from "./plain.ts";

const HOST = "host-secret";
const BOX = "box-secret";

const ending: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const end of ending.splice(0).toReversed()) {
    await end();
  }
});

const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

/** A Nest that says `<name>: <message>`, served with an app's own route beside its own. */
const machine = async (name: string, options: NestOptions = {}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { harness } = scripted(async (turn: Turn) => {
    const said = turn.prompt.split("\n").at(-1) ?? "";
    if (said === "wait") {
      return aborted(turn.signal);
    }
    if (said === "hold") {
      turn.say("held ");
      await held;
      turn.say("on");
      return "held on";
    }
    return `${name}: ${said}`;
  });
  const nest: Nest = await createNest({
    providers: { s: harness },
    model: { provider: "s", model: "default" },
    maxPause: 0,
    ...options,
  });
  const server = await serve(async (request) => {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) {
      return nest.fetch(request);
    }
    const caller = await nest.tokens.caller(request);
    if (caller === undefined) {
      return new Response("no", { status: 401, headers: { "x-app": name } });
    }
    return Response.json(
      { at: name, pathname, caller, body: await request.text() },
      { headers: { "x-app": name, "set-cookie": "own=1", "access-control-allow-origin": "*" } },
    );
  });
  ending.push(async () => {
    release();
    await nest.close();
    await server.stop();
  });
  return { nest, server, release: () => release() };
};

const box = (options: NestOptions = {}) => machine("box", { http: { token: BOX }, ...options });
const hub = (options: NestOptions = {}) =>
  machine("hub", { http: { token: HOST, manage: true }, secrets: keychain(), ...options });

const keychain = () => {
  const kept = new Map<string, string>();
  return {
    kept,
    get: (reference: string) => kept.get(reference),
    set: (reference: string, value: string) => void kept.set(reference, value),
    remove: (reference: string) => void kept.delete(reference),
  };
};

/** A main Nest that reaches a box, and a client that has a token of the main one alone. */
const both = async (access: "read" | "use" | "full" = "full", options: NestOptions = {}) => {
  const there = await box(options);
  const here = await hub();
  const added = await here.nest.machines.add("box", {
    settings: { url: there.server.url },
    token: { secretValue: BOX },
  });
  const { token, id } = await here.nest.tokens.create({
    label: "phone",
    access,
    machines: ["box"],
  });
  const phone = await connectNest({ url: here.server.url, token });
  ending.push(() => phone.close());
  return { there, here, added, phone, token, tokenId: id };
};

describe("a machine that is kept", () => {
  it("is known by the Nest that answered, with no secret in the store", async () => {
    const there = await box();
    const secrets = keychain();
    const here = await hub({ secrets });
    const added = await here.nest.machines.add("box", {
      settings: { url: `${there.server.url}/` },
      token: { secretValue: BOX },
    });
    const { id } = await there.nest.environment();
    assert.deepInclude(added, { id, name: "box", kind: "url" });
    assert.deepStrictEqual(added.settings, { url: `${there.server.url}/` });
    assert.notInclude(JSON.stringify(await here.nest.machines.list()), BOX);
    assert.deepStrictEqual([...secrets.kept.values()], [BOX]);
    assert.deepStrictEqual(await here.nest.machines.read(id), added);
    assert.deepStrictEqual(await here.nest.machines.read("box"), added);
    assert.isUndefined(await here.nest.machines.read("other"));
    assert.deepStrictEqual(await here.nest.machines.status("box"), { state: "ready" });

    await here.nest.machines.remove("box");
    assert.deepStrictEqual(await here.nest.machines.list(), []);
    assert.strictEqual(secrets.kept.size, 0);
    assert.deepStrictEqual((await errorOf(here.nest.machines.remove("box"))).slice(0, 2), [
      "MachineError",
      "not_found",
    ]);
  });

  it("is not kept when it cannot be", async () => {
    const there = await box();
    const secrets = keychain();
    const here = await hub({ secrets });
    const { machines } = here.nest;
    const token = { secretValue: BOX };
    const settings = { url: there.server.url };
    const reason = async (adding: Promise<unknown>) => (await errorOf(adding))[1];

    assert.strictEqual(await reason(machines.add("a b", { settings, token })), "bad_name");
    assert.strictEqual(await reason(machines.add("env_1", { settings, token })), "bad_name");
    assert.strictEqual(await reason(machines.add("x", { kind: "k", settings })), "unknown_kind");
    assert.strictEqual(await reason(machines.add("x", { settings: {} })), "invalid");
    assert.strictEqual(await reason(machines.add("x", { settings: { url: "box" } })), "invalid");
    assert.strictEqual(
      await reason(machines.add("x", { settings: { url: "http://a:b@box" } })),
      "invalid",
    );
    assert.strictEqual(
      await reason(machines.add("x", { settings: { ...settings, port: "1" } })),
      "invalid",
    );
    assert.strictEqual(
      await reason(machines.add("x", { settings, token: { secretValue: "wrong" } })),
      "unauthorized",
    );
    assert.strictEqual(
      await reason(machines.add("x", { settings, token: { secret: "env:NEST_NO_SUCH" } })),
      "no_credential",
    );
    assert.strictEqual(
      await reason(
        machines.add("x", {
          settings: { url: here.server.url },
          token: { secretValue: HOST },
        }),
      ),
      "self",
    );
    assert.strictEqual(
      await reason(machines.add("x", { settings: { url: "http://127.0.0.1:1" }, token })),
      "unreachable",
    );
    assert.strictEqual(secrets.kept.size, 0);

    await machines.add("box", { settings, token });
    assert.strictEqual(await reason(machines.add("box", { settings, token })), "taken");
    assert.strictEqual(await reason(machines.add("again", { settings, token })), "taken");
    assert.strictEqual((await machines.list()).length, 1);
    assert.deepStrictEqual(await machines.status("box"), { state: "ready" });
  });

  it("keeps its token when it is added twice at once", async () => {
    const there = await box();
    const secrets = keychain();
    const { machines } = (await hub({ secrets })).nest;
    const input = { settings: { url: there.server.url }, token: { secretValue: BOX } };
    const added = await Promise.allSettled([
      machines.add("box", input),
      machines.add("box", input),
    ]);
    assert.sameMembers(
      added.map(({ status }) => status),
      ["fulfilled", "rejected"],
    );
    assert.deepStrictEqual([...secrets.kept.values()], [BOX]);
    await machines.remove("box");
    assert.strictEqual(secrets.kept.size, 0);
  });

  it("is not ready while a proxy answers for it", async () => {
    const { there, here } = await both();
    const port = Number(new URL(there.server.url).port);
    await there.server.stop();
    const proxy = await serve(async () => new Response("down", { status: 502 }), port);
    ending.push(() => proxy.stop());
    assert.deepInclude(await here.nest.machines.status("box"), { state: "unreachable" });
  });

  it("is there after a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nest-machines-"));
    ending.push(() => rm(dir, { recursive: true, force: true }));
    const there = await box();
    const secrets = keychain();
    const store = () => sqlite(join(dir, "hub.db"));
    const first = await createNest({ providers: {}, storage: store(), secrets });
    await first.machines.add("box", {
      settings: { url: there.server.url },
      token: { secretValue: BOX },
    });
    await first.close();

    const again = await createNest({ providers: {}, storage: store(), secrets });
    ending.push(() => again.close());
    const reached = await again.machines.connect("box");
    const run = await reached.dispatch({ message: "hello" });
    assert.include(await run.wait(), { text: "box: hello" });
  });

  // Good test. Caught: an error of another bundle was not recognised.
  it("is refused when another Nest took its address", async () => {
    const { there, here } = await both();
    const port = Number(new URL(there.server.url).port);
    await there.server.stop();
    const other = await createNest({ providers: {}, http: { token: BOX } });
    ending.push(() => other.close());
    const taking = await serve((request) => other.fetch(request), port);
    ending.push(() => taking.stop());

    assert.deepInclude(await here.nest.machines.status("box"), { state: "wrong_environment" });
    const reached = await errorOf(here.nest.machines.connect("box"));
    assert.deepStrictEqual(reached.slice(0, 2), ["MachineError", "wrong_environment"]);
    // Its token was sent with the id that was meant alone.
    assert.isTrue(
      taking.seen
        .filter(({ headers }) => headers.authorization !== undefined)
        .every(({ headers }) => headers["nest-environment"] !== undefined),
    );
  });
});

describe("a client of the main Nest", () => {
  it("runs an agent on a machine it cannot reach itself", async () => {
    const { there, here, added, phone, token, tokenId } = await both();
    assert.deepStrictEqual(
      (await phone.machines.list()).map(({ name }) => name),
      ["box"],
    );
    const reached = await phone.machines.connect("box");
    assert.strictEqual(reached.environment.id, added.id);

    const events: Array<FeedEvent> = [];
    const run = await reached.dispatch({ message: "hold" });
    const reading = (async () => {
      for await (const event of run.events()) {
        events.push(event);
        if (events.length === 1) {
          // What it says live comes once the feed has given what is stored.
          setTimeout(there.release, 100);
        }
      }
    })();
    assert.include(await run.wait(), { status: "succeeded", text: "held on" });
    await reading;
    assert.isTrue(events.some(({ event }) => event.type.endsWith(".delta")));

    // It ran there and not here, and is written down as the phone's.
    assert.isUndefined(await here.nest.runs.read(run.id));
    const kept = await there.nest.runs.read(run.id);
    assert.deepInclude(kept?.origin, {
      kind: "caller",
      actor: { kind: "user", id: tokenId, label: "phone" },
    });

    // The box got its own token, and never the phone's.
    const sent = there.server.seen.filter(({ path }) => path.startsWith("/runs"));
    assert.isNotEmpty(sent);
    for (const { headers } of sent) {
      assert.strictEqual(headers.authorization, `Bearer ${BOX}`);
      assert.notInclude(JSON.stringify(headers), token);
    }
  });

  it("calls the app's own routes there", async () => {
    const { phone, tokenId, here } = await both("use");
    const reached = await phone.machines.connect("box");
    const response = await reached.fetch("/api/projects?a=1", { method: "POST", body: "hi" });
    assert.deepInclude(await response.json(), {
      at: "box",
      pathname: "/api/projects",
      body: "hi",
      caller: {
        via: (await here.nest.environment()).id,
        access: "use",
        id: tokenId,
        label: "phone",
      },
    });
    assert.strictEqual(response.headers.get("x-app"), "box");
    assert.isNull(response.headers.get("set-cookie"));
    assert.isNull(response.headers.get("access-control-allow-origin"));
    // The main Nest's own app is asked as before.
    assert.deepInclude(await (await phone.fetch("/api/x")).json(), { at: "hub" });
  });

  it("sends bytes, and reads them back", async () => {
    const { phone, there } = await both();
    const reached = await phone.machines.connect("box");
    const data = new Uint8Array(300_000).map((_, at) => at % 251);
    const kept = await reached.attachments.put({
      bytes: data,
      mediaType: "image/png",
      name: "a.png",
    });
    assert.isDefined(await there.nest.attachments.meta(kept.id));
    const back = await reached.attachments.get(kept.id);
    assert.isTrue(Buffer.from(data).equals(Buffer.from(back?.bytes ?? [])));
  });

  it("does what its token lets it", async () => {
    const { here, there } = await both();
    const as = async (access: "read" | "use" | "full") => {
      const { token } = await here.nest.tokens.create({ label: access, access, machines: "all" });
      const client = await connectNest({ url: here.server.url, token });
      ending.push(() => client.close());
      return client;
    };
    const reader = await as("read");
    const refused = await errorOf(reader.dispatch({ message: "x" }));
    assert.match(refused[2] ?? "", /only read/);
    const readerThere = await reader.machines.connect("box");
    assert.isArray(await readerThere.runs.list());
    assert.match((await errorOf(readerThere.dispatch({ message: "x" })))[2] ?? "", /only read/);

    const user = await as("use");
    const run = await (await user.machines.connect("box")).dispatch({ message: "x" });
    assert.include(await run.wait(), { status: "succeeded" });
    // Where a machine is, and what may be changed of it, is for `full`.
    assert.isUndefined((await user.machines.list())[0]?.settings);
    assert.isDefined((await (await as("full")).machines.list())[0]?.settings);
    assert.match((await errorOf(user.machines.remove("box")))[2] ?? "", /not manage/);

    // The box holds a request to it itself, whatever the Nest before it let through.
    const straight = (access: string) =>
      fetch(`${there.server.url}/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${BOX}`,
          "content-type": "application/json",
          "nest-caller": encodeURIComponent(access),
        },
        body: JSON.stringify({ message: "x" }),
      });
    assert.strictEqual((await straight('{"via":"env_a","access":"read"}')).status, 403);
    assert.strictEqual((await straight("nonsense")).status, 403);
    assert.strictEqual((await straight('{"via":"env_a","access":"use"}')).status, 202);
  });

  it("reaches those of its token alone", async () => {
    const { here } = await both();
    const { token } = await here.nest.tokens.create({ label: "guest" });
    const guest = await connectNest({ url: here.server.url, token });
    ending.push(() => guest.close());
    assert.deepStrictEqual(await guest.machines.list(), []);
    assert.isUndefined(await guest.machines.read("box"));
    assert.strictEqual((await errorOf(guest.machines.connect("box")))[1], "not_found");
    assert.strictEqual((await errorOf(guest.machines.status("box")))[1], "not_found");
    assert.strictEqual(
      (await errorOf(here.nest.tokens.create({ label: "x", machines: ["nowhere"] })))[1],
      "not_found",
    );
    for (const path of ["nest/runs", "app/api/x"]) {
      const response = await guest.fetch(`/machines/box/${path}`);
      assert.strictEqual(response.status, 404);
      const bare = await fetch(`${here.server.url}/machines/box/${path}`);
      assert.strictEqual(bare.status, 401);
    }
  });

  it("is told which of the two is down, and goes on when it is back", async () => {
    const { there, here, phone } = await both();
    const reached = await phone.machines.connect("box");
    const run = await reached.dispatch({ message: "hold" });
    const waiting = run.wait();
    await until(async () => (await there.nest.runs.read(run.id))?.state === "running");

    await there.server.stop();
    assert.strictEqual((await errorOf(reached.runs.list()))[1], "machine_unreachable");
    assert.strictEqual((await phone.machines.status("box")).state, "unreachable");
    assert.isArray(await phone.runs.list());

    await there.server.start();
    there.release();
    assert.include(await waiting, { status: "succeeded" });
    assert.strictEqual((await phone.machines.status("box")).state, "ready");

    await here.server.stop();
    assert.strictEqual((await errorOf(reached.runs.list()))[1], "unreachable");
  });

  it("is let go when its token is revoked, or the machine removed", async () => {
    const { here, there, phone, tokenId } = await both();
    const reached = await phone.machines.connect("box");
    const run = await reached.dispatch({ message: "wait" });
    const reading = errorOf(
      (async () => {
        for await (const _ of run.events()) {
          // Until it is refused.
        }
      })(),
    );
    await until(async () => (await there.nest.runs.read(run.id))?.state === "running");
    await here.nest.tokens.revoke(tokenId);
    assert.strictEqual((await reading)[1], "unauthorized");

    const { token } = await here.nest.tokens.create({ label: "laptop", machines: "all" });
    const laptop = await connectNest({ url: here.server.url, token });
    ending.push(() => laptop.close());
    const again = await (await laptop.machines.connect("box")).runs.handle(run.id);
    assert.isDefined(again);
    const following = errorOf(
      (async () => {
        for await (const _ of again?.events() ?? []) {
          // Until it is not there.
        }
      })(),
    );
    await laptop.machines.remove("box");
    assert.strictEqual((await following)[1], "not_found");
    // What runs there goes on.
    assert.strictEqual((await there.nest.runs.read(run.id))?.state, "running");
  });

  it("goes one step, and stays within the machine", async () => {
    const { here, there, added } = await both();
    const third = await machine("third", { http: { token: "third-secret" } });
    const secrets = keychain();
    const middle = await machine("middle", { http: { token: "middle-secret" }, secrets });
    await middle.nest.machines.add("third", {
      settings: { url: third.server.url },
      token: { secretValue: "third-secret" },
    });
    await here.nest.machines.add("middle", {
      settings: { url: middle.server.url },
      token: { secretValue: "middle-secret" },
    });
    const main = await connectNest({ url: here.server.url, token: HOST });
    ending.push(() => main.close());
    const reached = await main.machines.connect("middle");
    assert.match((await errorOf(reached.machines.connect("third")))[2] ?? "", /not passed on/);
    assert.isFalse(third.server.seen.some(({ headers }) => "nest-caller" in headers));

    // A path no `fetch` would send.
    const status = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const { hostname, port } = new URL(here.server.url);
        rawRequest(
          { hostname, port, path, headers: { authorization: `Bearer ${HOST}` } },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        )
          .on("error", reject)
          .end();
      });
    const before = there.server.seen.length;
    assert.strictEqual(await status(`/machines/${added.id}/nest//other.example/x`), 404);
    for (const { path } of there.server.seen.slice(before)) {
      assert.match(path, /^\/other\.example/);
    }
  });

  it("adds and removes a machine where the server lets it", async () => {
    const there = await box();
    const here = await hub();
    const main = await connectNest({ url: here.server.url, token: HOST });
    ending.push(() => main.close());
    assert.deepStrictEqual(
      (await main.machines.kinds()).map(({ id }) => id),
      here.nest.machines.kinds().map(({ id }) => id),
    );
    const added = await main.machines.add("box", {
      settings: { url: there.server.url },
      token: { secretValue: BOX },
    });
    assert.strictEqual(added.id, (await there.nest.environment()).id);
    assert.strictEqual((await errorOf(main.machines.update("box")))[1], "not_updatable");
    await main.machines.remove("box");
    assert.deepStrictEqual(await main.machines.list(), []);

    const closed = await machine("closed", { http: { token: HOST } });
    const client = await connectNest({ url: closed.server.url, token: HOST });
    ending.push(() => client.close());
    assert.match(
      (await errorOf(client.machines.add("box", { settings: {} })))[2] ?? "",
      /http\.manage/,
    );
  });
});

describe("a kind of the host's", () => {
  // Good test. Caught: a connection was compared with the wrong one when dropped.
  it("opens the way once, again when it closes, and is closed at the end", async () => {
    const there = await box();
    const log: Array<string> = [];
    let shut = () => {};
    const tunnel: MachineKind = {
      label: "Tunnel",
      fields: [{ name: "host", label: "Host", required: true }],
      open: async ({ settings, progress }) => {
        log.push(`open ${settings["host"]}`);
        progress("digging");
        return {
          url: there.server.url,
          token: BOX,
          closed: new Promise<void>((resolve) => {
            shut = resolve;
          }),
          close: () => void log.push("close"),
        };
      },
      update: async ({ force }) => {
        if (!force) {
          throw new MachineProblem("setup_failed", "1 run is at work there.");
        }
        log.push("update");
      },
    };
    const here = await hub({ machineKinds: { tunnel } });
    const { machines } = here.nest;
    const progress: Array<string> = [];
    const added = await machines.add(
      "box",
      { kind: "tunnel", settings: { host: "box" } },
      { onProgress: (message) => void progress.push(message) },
    );
    assert.deepStrictEqual(progress, ["digging"]);
    assert.deepStrictEqual(added.settings, { host: "box" });
    const reached = await machines.connect("box");
    await Promise.all([reached.runs.list(), reached.runs.list(), machines.status("box")]);
    assert.deepStrictEqual(log, ["open box"]);

    shut();
    await until(() => log.includes("close"));
    await Promise.all([reached.runs.list(), reached.runs.list()]);
    assert.deepStrictEqual(log, ["open box", "close", "open box"]);

    assert.deepStrictEqual((await errorOf(machines.update("box"))).slice(1), [
      "setup_failed",
      "1 run is at work there.",
    ]);
    await machines.update("box", { force: true });
    await reached.runs.list();
    assert.deepStrictEqual(log.slice(3), ["update", "close", "open box"]);
    await here.nest.close();
    assert.strictEqual(log.at(-1), "close");
  });
});
