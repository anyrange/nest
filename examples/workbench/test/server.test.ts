// The workbench's server on the scripted harness, driven as the browser drives it: its own routes
// under /api and Nest's under /nest, over HTTP. No login, no network but loopback.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import * as Schema from "effect/Schema";
import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";

import {
  BenchResponse,
  DiffResponse,
  DispatchResponse,
  StateResponse,
  ThreadResponse,
} from "../shared/api.ts";
import type { Settings } from "../shared/api.ts";
import { openWorkbench } from "../server/app.ts";
import type { Workbench } from "../server/app.ts";

const exec = promisify(execFile);
const OFF = { claude: false, codex: false, pi: false } as const;
const FAKE: Settings = { model: "fake/swift", mode: "auto", delegate: false };

let dir: string;
let repo: string;

const repository = async () => {
  const root = NodePath.join(dir, "repo");
  await exec("git", ["init", "-q", root]);
  await writeFile(NodePath.join(root, "README.md"), "# Repo\n");
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", [
    "-C",
    root,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "s",
  ]);
  return root;
};

const serve = async (workbench: Workbench) => {
  const server = createServer((request, response) => {
    void workbench.handle(request, response).then((handled) => {
      if (!handled) {
        response.writeHead(404);
        response.end();
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
};

const stop = async (server: Server, workbench: Workbench) => {
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await workbench.close();
};

const client = (base: string) => {
  const call = async <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<S["Type"]> => {
    const response = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      ...(init.body === undefined
        ? {}
        : { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${response.status} ${text}`);
    }
    return Schema.decodeUnknownSync(schema)(text === "" ? {} : JSON.parse(text));
  };
  const thread = (id: string) => call(ThreadResponse, `/api/threads/${id}`);
  const until = async <A>(what: string, check: () => Promise<A | undefined>, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value !== undefined) {
        return value;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${what}`);
      }
      await sleep(25);
    }
  };
  const runEnded = (thread_: string, run: string) =>
    until(`run ${run} to end`, async () => {
      const found = (await thread(thread_)).runs.find((r) => r.id === run);
      return found !== undefined && found.endedAt !== undefined ? found : undefined;
    });
  return { call, thread, until, runEnded };
};

beforeAll(async () => {
  dir = await mkdtemp(NodePath.join(tmpdir(), "workbench-test-"));
  repo = await repository();
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("workbench server", () => {
  let workbench: Workbench;
  let server: Server;
  let api: ReturnType<typeof client>;
  let base: string;
  let project: string;

  beforeAll(async () => {
    workbench = await openWorkbench({ dataDir: NodePath.join(dir, "data"), harnesses: OFF });
    ({ server, base } = await serve(workbench));
    api = client(base);
    const added = await api.call(
      Schema.Struct({ id: Schema.String, git: Schema.Boolean }),
      "/api/projects",
      {
        body: { path: repo },
      },
    );
    assert.isTrue(added.git);
    project = added.id;
  });

  afterAll(async () => {
    await stop(server, workbench);
  });

  it("offers the scripted harness in Nest's catalog, through the proxy", async () => {
    const catalog = await api.call(
      Schema.Array(Schema.Struct({ name: Schema.String, available: Schema.Boolean })),
      "/nest/catalog",
    );
    assert.deepInclude(catalog, { name: "fake", available: true });
  });

  it("starts a thread, streams its reply on Nest's feed, and takes a follow-up", async () => {
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: { project, message: "Hello there", workspace: "local", settings: FAKE },
    });
    // The browser's view: Nest's event feed as server-sent events, through the server.
    const feed = await fetch(`${base}/nest/events?thread=${started.thread}&after=0`);
    assert.strictEqual(feed.headers.get("content-type"), "text/event-stream");
    const reader = feed.body!.getReader();
    let seen = "";
    while (!seen.includes("event: run.succeeded")) {
      const chunk = await reader.read();
      assert.isFalse(chunk.done);
      seen += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    assert.include(seen, "event: message.delta");
    assert.include(seen, "event: tool.completed");

    const second = await api.call(DispatchResponse, `/api/threads/${started.thread}/messages`, {
      body: {
        message: "And again",
        settings: { ...FAKE, model: "fake/steady", effort: undefined },
      },
    });
    await api.runEnded(started.thread, second.run);
    const detail = await api.thread(started.thread);
    assert.strictEqual(detail.runs.length, 2);
    assert.strictEqual(detail.settings.model, "fake/steady");
    assert.deepStrictEqual(detail.data, { root: repo, workspace: "local" });
    const replies = detail.events.filter((item) => item.event.type === "message.completed");
    assert.strictEqual(replies.length, 2);

    const state = await api.call(StateResponse, "/api/state");
    assert.isTrue(state.threads.some((thread) => thread.id === started.thread));
    assert.isAtLeast(state.cursor, detail.events.at(-1)?.gseq ?? 0);
  });

  it("waits for an approval, then edits the project, which shows in the diff", async () => {
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: {
        project,
        message: "/edit Write it down",
        workspace: "local",
        settings: { ...FAKE, mode: "ask" },
      },
    });
    const request = await api.until(
      "a request",
      async () => (await api.thread(started.thread)).requests[0],
    );
    const answered = await fetch(`${base}/nest/requests/${request.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "allow_once" }),
    });
    assert.strictEqual(answered.status, 204);
    await api.runEnded(started.thread, started.run);
    const diff = await api.call(DiffResponse, `/api/threads/${started.thread}/diff`);
    const file = diff.files.find((f) => f.path === "WORKBENCH.md");
    assert.strictEqual(file?.status, "untracked");
    assert.strictEqual(file?.additions, 1);
    await rm(NodePath.join(repo, "WORKBENCH.md"));
  });

  it("works in a worktree of the thread's own", async () => {
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: { project, message: "/edit In a worktree", workspace: "worktree", settings: FAKE },
    });
    await api.runEnded(started.thread, started.run);
    const detail = await api.thread(started.thread);
    assert.isDefined(detail.workspace);
    assert.notStrictEqual(detail.workspace?.path, repo);
    const diff = await api.call(DiffResponse, `/api/threads/${started.thread}/diff`);
    assert.strictEqual(diff.cwd, detail.workspace?.path);
    assert.isTrue(diff.files.some((f) => f.path === "WORKBENCH.md"));
    // The project's own checkout is untouched.
    const inCheckout = await readFile(NodePath.join(repo, "WORKBENCH.md")).then(
      () => true,
      () => false,
    );
    assert.isFalse(inCheckout);
  });

  it("interrupts a streaming turn through Nest's cancel route", async () => {
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: { project, message: "/slow Go on and on", workspace: "local", settings: FAKE },
    });
    await api.until(
      "the first words",
      async () => workbench.recorder.metric(started.run)?.firstTokenMs,
    );
    const partial = await api.until("a partial message", async () =>
      (await api.thread(started.thread)).partials.find((p) => p.kind === "message"),
    );
    assert.isAbove(partial.text.length, 0);
    const cancelled = await fetch(`${base}/nest/runs/${started.run}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.strictEqual(cancelled.status, 204);
    const run = await api.runEnded(started.thread, started.run);
    assert.strictEqual(run.state, "cancelled");
  });

  it("delegates to child threads, which are threads of the project with their parent", async () => {
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: {
        project,
        message: "/children 2 Split it",
        workspace: "local",
        settings: { ...FAKE, delegate: true },
      },
    });
    await api.runEnded(started.thread, started.run);
    const state = await api.call(StateResponse, "/api/state");
    const children = state.threads.filter(
      (thread) => thread.origin.kind === "agent" && thread.origin.parentThread === started.thread,
    );
    assert.strictEqual(children.length, 2);
    const parent = await api.thread(started.thread);
    assert.isTrue(parent.events.some((item) => item.event.type === "run.resumed"));
  });

  it("refuses a request from another origin", async () => {
    const refused = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ path: repo }),
    });
    assert.strictEqual(refused.status, 403);
    const notJson = await fetch(`${base}/api/projects`, { method: "POST", body: "x" });
    assert.strictEqual(notJson.status, 415);
  });
});

describe("a restart in the middle of a turn", () => {
  it("is recovered by the next server from the store", async () => {
    const dataDir = NodePath.join(dir, "restart");
    const first = await openWorkbench({ dataDir, harnesses: OFF, lease: 1000 });
    const one = await serve(first);
    const api = client(one.base);
    const added = await api.call(Schema.Struct({ id: Schema.String }), "/api/projects", {
      body: { path: repo },
    });
    const started = await api.call(DispatchResponse, "/api/threads", {
      body: { project: added.id, message: "/slow Keep going", workspace: "local", settings: FAKE },
    });
    await api.until(
      "the first words",
      async () => first.recorder.metric(started.run)?.firstTokenMs,
    );
    await stop(one.server, first);

    const second = await openWorkbench({ dataDir, harnesses: OFF, lease: 1000 });
    const two = await serve(second);
    try {
      const again = client(two.base);
      const run = await again.runEnded(started.thread, started.run);
      assert.strictEqual(run.state, "succeeded");
      const bench = await again.call(BenchResponse, "/api/bench");
      const metric = bench.runs.find((m) => m.run === started.run);
      assert.strictEqual(metric?.recovered, 1);
      assert.isFalse(metric?.firstTokenApprox);
      assert.strictEqual(bench.boot.recoveredRuns, 1);
    } finally {
      await stop(two.server, second);
    }
  });
});
