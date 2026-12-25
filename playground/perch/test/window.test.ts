// The window's store and actions over a real backend, on a connection that loses and delays
// answers: what the person sent, starred and opened stays as they left it. No page is drawn.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, assert, beforeAll, describe, it, vi } from "vite-plus/test";

import { openPerch } from "../server/app.ts";
import type { Perch } from "../server/app.ts";
import type * as Actions from "../web/src/actions.ts";
import { machineName } from "../web/src/lib/model.ts";
import type * as Store from "../web/src/lib/store.ts";

/** What the connection does with an answer, by its path; it passes when this gives nothing. */
let between: ((path: string, answer: Response) => Promise<void> | undefined) | undefined;

let dir: string;
let perch: Perch;
let server: Server;
let store: typeof Store;
let actions: typeof Actions;

const settings = {
  model: { provider: "demo", model: "swift" },
  access: "auto",
  plan: false,
} as const;

const until = async (what: string, holds: () => boolean) => {
  const deadline = Date.now() + 15_000;
  while (!holds()) {
    assert.isBelow(Date.now(), deadline, what);
    await sleep(20);
  }
};

beforeAll(async () => {
  dir = await mkdtemp(NodePath.join(tmpdir(), "perch-window-"));
  perch = await openPerch({
    dataDir: NodePath.join(dir, "data"),
    providers: { claude: false, codex: false, antigravity: false, pi: false },
    providerRegistry: false,
    token: "secret",
  });
  server = createServer((request, response) => void perch.handle(request, response));
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const answer = await real(`${base}${path}`, init);
    await between?.(path, answer);
    return answer;
  });
  vi.stubGlobal("window", { perch: { token: "secret" }, addEventListener: () => {} });
  vi.stubGlobal("document", { hasFocus: () => true, querySelector: () => null });
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => setTimeout(draw, 5));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  store = await import("../web/src/lib/store.ts");
  actions = await import("../web/src/actions.ts");
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await perch.close();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("the window's store", { timeout: 30_000 }, () => {
  it("reads what it starts with again where a first read fails", async () => {
    await perch.projects.create("app", dir);
    let failures = 0;
    between = async (path) => {
      if (path === "/api/projects" && failures === 0) {
        failures++;
        throw new Error("lost");
      }
    };
    await store.start();
    await until("the projects", () => store.getState().projects.length === 1);
    assert.strictEqual(failures, 1);
    await until("the feed", () => store.getState().feed === "live");
    between = undefined;
  });

  it("starts a thread once, though the answer to its first message was lost", async () => {
    const project = store.getState().projects[0];
    assert.isDefined(project);
    const data = { project: project.id, root: project.path, workspace: "local" } as const;
    between = async (path) => {
      if (path === "/nest/runs") {
        between = undefined;
        throw new Error("lost");
      }
    };
    const start = () => actions.startThread("Hello", data, settings, []);
    let lost: unknown;
    await start().catch((error: unknown) => {
      lost = error;
    });
    assert.instanceOf(lost, Error);
    await start();
    assert.strictEqual((await perch.nest.threads.list()).length, 1);

    // What was sent goes once its run is there, so undoing the run does not bring it back.
    const { route } = store.getState();
    assert.strictEqual(route.kind, "thread");
    const thread = route.kind === "thread" ? route.thread : "";
    await until(
      "the run's end",
      () => store.getState().timelines[thread]?.runs[0]?.state === "succeeded",
    );
    assert.deepEqual(store.getState().outgoing[thread], []);
    await actions.rollbackThread(thread);
    assert.deepEqual(store.getState().timelines[thread]?.runs, []);
    assert.deepEqual(store.getState().outgoing[thread], []);
  });

  it("keeps the last of two reads, in whatever order they are answered", async () => {
    const [project] = store.getState().projects;
    assert.isDefined(project);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    between = (path) => {
      if (path !== "/api/projects") {
        return undefined;
      }
      between = undefined;
      return held;
    };
    const early = store.refreshProjects();
    await until("the first read", () => between === undefined);
    await perch.projects.rename(project.id, "renamed");
    await store.refreshProjects();
    release();
    await early;
    assert.strictEqual(store.getState().projects[0]?.name, "renamed");
  });

  it("saves every star of a few quick ones", async () => {
    await until("the providers", () => store.getState().providers !== undefined);
    between = (path) => (path === "/nest/providers-page" ? sleep(50) : undefined);
    const models = ["swift", "steady", "other"].map((model) => ({ provider: "demo", model }));
    for (const { model } of models) {
      store.toggleFavorite(`demo/${model}`);
      await sleep(20);
    }
    const saved = async () => (await perch.nest.providers.page()).favorites;
    const deadline = Date.now() + 10_000;
    while ((await saved()).length < 3 && Date.now() < deadline) {
      await sleep(20);
    }
    between = undefined;
    assert.deepEqual(await saved(), models);
    assert.deepEqual(store.getState().providers?.favorites, models);
  });
});

describe("a machine's name", () => {
  it("is its host's first part, or an address whole", () => {
    assert.strictEqual(machineName("me@box.example.com:22"), "box");
    assert.strictEqual(machineName("me@192.168.1.20"), "192.168.1.20");
    assert.strictEqual(machineName("ssh://me@[fe80::1]:22"), "fe80-1");
    assert.strictEqual(machineName(""), "");
  });
});
