// Perch's backend on the demo provider, driven as the window drives it: its own routes under /api
// and Nest's under /nest, over HTTP on loopback. No login and no network.
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as NodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import * as Schema from "effect/Schema";
import { createNest, definePreset } from "nest";
import { ThreadTimeline } from "nest/schemas";
import { sqlite } from "nest/storage/sqlite";
import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";

import { openPerch } from "../server/app.ts";
import type { Perch } from "../server/app.ts";
import { bundle, ENTRY } from "../server/bundle.ts";
import { demoHarness } from "../server/demo.ts";
import { gitInfo, searchFiles } from "../server/git.ts";
import { cloneUrl } from "../server/projects.ts";
import { serveStatic } from "../server/static.ts";
import { cloneName, PRESET, ThreadData } from "../shared/api.ts";
import { startedBy } from "../web/src/lib/started.ts";

const run = promisify(execFile);

const SWIFT = { provider: "demo", model: "swift" } as const;
/** None of the machine's own: a test needs no sign-in. */
const NO_PROVIDERS = { claude: false, codex: false, antigravity: false, pi: false } as const;

let dir: string;
let repo: string;
let perch: Perch;
let server: Server;
let base: string;

// What the tests read of the answers: each route's JSON, as the test expects it to be.
interface Started {
  readonly run: string;
  readonly thread: string;
}
interface ThreadRow {
  readonly id: string;
  readonly title: string;
  readonly origin: { readonly kind: string; readonly parentThread?: string };
  readonly workspace?: { readonly kind: string; readonly path: string };
}
interface Decision {
  readonly outcome: "allow_once" | "reject";
}
interface Named {
  readonly id: string;
  readonly path: string;
}

const call = async <T = Record<string, never>>(
  path: string,
  init: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: T }> => {
  const token = init.token === undefined ? perch.token : init.token;
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, json: (text === "" ? undefined : JSON.parse(text)) as T };
};

/** Waits for a run to end: `GET /runs/:id` answers 202 until it has. */
const settled = async (id: string, answer?: Decision): Promise<number> => {
  // Under the suite's load a run of the demo provider can take seconds; the test allows 30.
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const { status } = await call(`/nest/runs/${id}`);
    if (status !== 202) {
      return status;
    }
    if (answer !== undefined) {
      const open = await call<ReadonlyArray<{ id: string }>>(`/nest/requests?run=${id}`);
      for (const request of open.json) {
        await call(`/nest/requests/${request.id}`, { body: answer });
      }
    }
    await sleep(50);
  }
  throw new Error(`run ${id} did not end`);
};

/** A registry of one agent, which says no more than its name. */
const goose = { id: "goose", name: "goose", version: "1.0.0", by: "npx" } as const;
const registry = {
  list: async () => [goose],
  resolve: async (id: string) =>
    id === goose.id
      ? { agent: goose, command: "/no/such/goose", args: ["acp"], env: {} }
      : undefined,
};

const firstProject = async () => {
  const projects = await call<ReadonlyArray<Named>>("/api/projects");
  return projects.json[0]?.id ?? "";
};

const dispatch = (message: string, project: string, extra: Record<string, unknown> = {}) =>
  call<Started>("/nest/runs", {
    body: {
      preset: PRESET,
      message,
      project,
      data: { project, root: repo, workspace: "local" },
      model: SWIFT,
      access: "workspace",
      permissions: "auto",
      toolkits: { delegation: false },
      ...extra,
    },
  });

const listen = async (backend: Perch) => {
  const listening = createServer((request, response) => {
    void backend
      .handle(request, response)
      .then((handled) => (handled ? undefined : serveStatic(request, response)));
  });
  await new Promise<void>((resolve) => {
    listening.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listening.address() as AddressInfo;
  return { server: listening, base: `http://127.0.0.1:${port}` };
};

beforeAll(async () => {
  dir = await mkdtemp(NodePath.join(tmpdir(), "perch-test-"));
  repo = NodePath.join(dir, "repo");
  await run("git", ["init", "-q", "-b", "main", repo]);
  await writeFile(NodePath.join(repo, "README.md"), "# Demo\n");
  await run("git", ["-C", repo, "add", "."]);
  await run("git", [
    "-C",
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  perch = await openPerch({
    dataDir: NodePath.join(dir, "data"),
    providers: NO_PROVIDERS,
    providerRegistry: registry,
    token: "secret",
  });
  ({ server, base } = await listen(perch));
});

afterAll(async () => {
  server.close();
  await perch.close();
  await rm(dir, { recursive: true, force: true });
});

// The demo provider streams its answers a word at a time, so a run with tools takes seconds.
describe("Perch's backend", { timeout: 20_000 }, () => {
  it("answers only with its token", async () => {
    assert.strictEqual((await call("/api/boot", { token: null })).status, 401);
    assert.strictEqual((await call("/nest/threads", { token: "wrong" })).status, 401);
    assert.strictEqual((await call("/api/boot")).status, 200);
  });

  it("answers 400 to an address that is none, and goes on", async () => {
    assert.strictEqual((await fetch(`${base}//`)).status, 400);
    assert.strictEqual((await fetch(`${base}/%E0`)).status, 400);
    assert.strictEqual((await call("/api/boot")).status, 200);
  });

  it("adds a project by its repository and reads its git", async () => {
    const added = await call<{ id: string; git: boolean }>("/api/projects", {
      body: { path: repo },
    });
    assert.strictEqual(added.status, 201);
    assert.isTrue(added.json.git);
    const git = await call<{ branch: string; branches: ReadonlyArray<string> }>(
      `/api/projects/${added.json.id}/git`,
    );
    assert.strictEqual(git.json.branch, "main");
    assert.include(git.json.branches, "main");
    const files = await call<{ files: ReadonlyArray<string> }>(
      `/api/projects/${added.json.id}/files?q=read`,
    );
    assert.strictEqual(files.json.files[0], "README.md");
    const again = await call<{ id: string }>("/api/projects", { body: { path: repo } });
    assert.strictEqual(again.json.id, added.json.id);
  });

  it("reads a project's own folder and no other", async () => {
    const project = await firstProject();
    for (const sub of ["git", "files"]) {
      const at = (id: string, path: string) =>
        call(`/api/projects/${id}/${sub}?path=${encodeURIComponent(path)}`);
      assert.strictEqual((await at(project, repo)).status, 200);
      assert.strictEqual((await at(project, dir)).status, 403);
      assert.strictEqual((await at("none", repo)).status, 404);
    }
  });

  it("settles a thread through Nest's route", async () => {
    const started = await dispatch("Settle me", await firstProject());
    assert.strictEqual(await settled(started.json.run), 200);
    const settling = await call<{ archived: boolean }>(`/nest/threads/${started.json.thread}`, {
      method: "PATCH",
      body: { archived: true },
    });
    assert.strictEqual(settling.status, 200);
    assert.isTrue(settling.json.archived);
  });

  it("lists the demo provider in Nest's catalog", async () => {
    const catalog =
      await call<
        ReadonlyArray<{ name: string; available: boolean; models: ReadonlyArray<{ id: string }> }>
      >("/nest/catalog");
    const demo = catalog.json.find((entry) => entry.name === "demo");
    assert.isTrue(demo?.available);
    assert.include(
      demo?.models.map((model) => model.id),
      "swift",
    );
  });

  it("sets providers up as Settings does, with the page Nest answers with", async () => {
    interface Page {
      readonly providers: ReadonlyArray<{ id: string; enabled: boolean; from?: { agent: string } }>;
      readonly favorites: ReadonlyArray<typeof SWIFT>;
    }
    const change = (body: unknown) => call<Page>("/nest/providers-page", { body });
    const names = async () =>
      (await call<ReadonlyArray<{ name: string }>>("/nest/catalog")).json.map(({ name }) => name);
    const off = await change({ type: "update", id: "demo", changes: { enabled: false } });
    assert.strictEqual(off.status, 200);
    assert.isFalse(off.json.providers.find(({ id }) => id === "demo")?.enabled);
    assert.notInclude(await names(), "demo");
    await change({ type: "update", id: "demo", changes: { enabled: true } });
    assert.include(await names(), "demo");

    const listed = await call<ReadonlyArray<Named>>("/nest/provider-registry");
    assert.deepEqual(
      listed.json.map(({ id }) => id),
      ["goose"],
    );
    const added = await change({ type: "add-from-registry", agent: "goose" });
    assert.strictEqual(added.json.providers.find(({ id }) => id === "goose")?.from?.agent, "goose");
    const removed = await change({ type: "remove", id: "goose" });
    assert.isUndefined(removed.json.providers.find(({ id }) => id === "goose"));

    const starred = await change({ type: "favorites", models: [SWIFT] });
    assert.deepEqual(starred.json.favorites, [SWIFT]);
    assert.strictEqual((await call("/nest/providers-page", { token: null })).status, 401);
  });

  it("runs an approved edit and shows it in the thread's diff", async () => {
    const project = await firstProject();
    const started = await dispatch("Note it /edit", project, { permissions: "ask" });
    assert.strictEqual(started.status, 202);
    assert.strictEqual(await settled(started.json.run, { outcome: "allow_once" }), 200);
    assert.include(await readFile(NodePath.join(repo, "PERCH.md"), "utf8"), "Note it /edit");
    const diff = await call<{ files: ReadonlyArray<Named> }>(
      `/nest/threads/${started.json.thread}/diff?includeUntracked=1`,
    );
    assert.include(
      diff.json.files.map((file) => file.path),
      "PERCH.md",
    );
    const timeline = await call<{
      runs: ReadonlyArray<{ items: ReadonlyArray<{ kind: string }> }>;
    }>(`/nest/threads/${started.json.thread}/timeline`);
    const kinds = timeline.json.runs[0]?.items.map((item) => item.kind) ?? [];
    assert.include(kinds, "tool");
    assert.include(kinds, "request");
  });

  it("starts child threads that point back at their parent", async () => {
    const project = await firstProject();
    const started = await dispatch("Split it /children 2", project, { toolkits: {} });
    assert.strictEqual(await settled(started.json.run), 200);
    const threads = await call<ReadonlyArray<ThreadRow>>("/nest/threads?limit=50");
    const children = threads.json.filter(
      (thread) =>
        thread.origin.kind === "agent" && thread.origin.parentThread === started.json.thread,
    );
    assert.strictEqual(children.length, 2);
    // What the window calls them by: their titles, and the model each one's run has.
    assert.sameMembers(
      children.map(({ title }) => title),
      ["Part 1 of 2", "Part 2 of 2"],
    );
    const runs = await call<ReadonlyArray<{ thread: string; model: typeof SWIFT }>>(
      `/nest/runs?parentRun=${started.json.run}`,
    );
    assert.sameMembers(
      runs.json.map(({ thread }) => thread),
      children.map(({ id }) => id),
    );
    assert.deepEqual(
      runs.json.map(({ model }) => model),
      [SWIFT, SWIFT],
    );
    // Its message is its parent's, which the transcript says.
    const timeline = await call<{ runs: ReadonlyArray<{ origin: ThreadRow["origin"] }> }>(
      `/nest/threads/${children[0]?.id}/timeline`,
    );
    assert.deepInclude(timeline.json.runs[0]?.origin, {
      kind: "agent",
      parentThread: started.json.thread,
    });
  });

  it("shows a started thread at the call that started it, and how it ended", async () => {
    const id = await firstProject();
    const started = await call<Started>("/nest/runs", {
      body: {
        preset: PRESET,
        message: "/thread check the names",
        project: id,
        data: { project: id, root: repo, workspace: "local" },
        model: SWIFT,
        access: "workspace",
      },
    });
    assert.strictEqual(await settled(started.json.run), 200);
    const threads = await call<ReadonlyArray<ThreadRow>>("/nest/threads");
    const child = threads.json.find(({ origin }) => origin.parentThread === started.json.thread);
    assert.isDefined(child);
    const read = async () =>
      Schema.decodeUnknownSync(ThreadTimeline)(
        (await call(`/nest/threads/${started.json.thread}/timeline`)).json,
      );
    const [run] = (await read()).runs;
    assert.isDefined(run);
    const { byCall, rest } = startedBy(run.items, [child.id]);
    assert.deepStrictEqual([[...byCall.values()], rest], [[[child.id]], []]);
    assert.include(run.text, `](#${child.id})`);
    const deadline = Date.now() + 20_000;
    let told: ThreadTimeline["runs"][number]["children"];
    while (told === undefined && Date.now() < deadline) {
      await sleep(50);
      told = (await read()).runs[1]?.children;
    }
    assert.deepStrictEqual(
      told?.settled.map(({ thread, state }) => [thread, state]),
      [[child.id, "succeeded"]],
    );
  });

  it("goes on with another model while one waits out its limit", async () => {
    const id = await firstProject();
    const paused = await call<Started>("/nest/runs", {
      body: {
        preset: PRESET,
        message: "/limit fix the names",
        project: id,
        data: { project: id, root: repo, workspace: "local" },
        model: SWIFT,
      },
    });
    const read = async () =>
      Schema.decodeUnknownSync(ThreadTimeline)(
        (await call(`/nest/threads/${paused.json.thread}/timeline`)).json,
      ).runs;
    const deadline = Date.now() + 20_000;
    let [first] = await read();
    while (first?.state !== "paused" && Date.now() < deadline) {
      await sleep(50);
      [first] = await read();
    }
    try {
      assert.isAbove(Date.parse(first?.pausedUntil ?? ""), Date.now());
      const next = await call<Started>("/nest/runs", {
        body: {
          preset: PRESET,
          thread: paused.json.thread,
          message: "You handle the rest",
          model: { provider: "demo", model: "steady" },
        },
      });
      await call(`/nest/runs/${paused.json.run}/cancel`, { body: {} });
      assert.strictEqual(await settled(next.json.run), 200);
      const [before, after] = await read();
      assert.deepStrictEqual([before?.state, after?.model?.model], ["cancelled", "steady"]);
    } finally {
      await perch.nest.cooldowns.clear();
    }
  });

  it("keeps a worktree thread's edits out of the checkout", async () => {
    const project = await firstProject();
    const before = await readFile(NodePath.join(repo, "PERCH.md"), "utf8");
    const started = await dispatch("In a worktree /edit", project, {
      data: { project, root: repo, workspace: "worktree", base: "main" },
    });
    assert.strictEqual(await settled(started.json.run), 200);
    assert.strictEqual(await readFile(NodePath.join(repo, "PERCH.md"), "utf8"), before);
    const threads = await call<ReadonlyArray<ThreadRow>>("/nest/threads?limit=50");
    const workspace = threads.json.find((each) => each.id === started.json.thread)?.workspace;
    assert.strictEqual(workspace?.kind, "worktree");
    assert.include(
      await readFile(NodePath.join(workspace?.path ?? "", "PERCH.md"), "utf8"),
      "In a worktree",
    );
    const files = await call<{ files: ReadonlyArray<string> }>(
      `/api/projects/${project}/files?q=perch&path=${encodeURIComponent(workspace?.path ?? "")}`,
    );
    assert.deepEqual(files.json.files, ["PERCH.md"]);
  });
});

describe("a thread of an older Perch", { timeout: 20_000 }, () => {
  // Its runs name `coder`, the preset every thread had: Nest's migration keeps the name.
  it("opens, and goes on with the next message", async () => {
    const dataDir = NodePath.join(dir, "older");
    await mkdir(dataDir);
    const data = { project: "app", root: repo, workspace: "local" } as const;
    const older = await createNest({
      storage: sqlite(NodePath.join(dataDir, "nest.db")),
      providers: { ...NO_PROVIDERS, demo: demoHarness().harness },
      presets: [
        definePreset({
          name: "coder",
          data: Schema.toStandardSchemaV1(ThreadData),
          workspace: ({ root }) => ({ path: root }),
        }),
      ],
    });
    const before = await older.dispatch("coder", {
      message: "Before",
      project: "app",
      data,
      model: SWIFT,
    });
    await before.wait();
    const { thread } = before;
    await older.close();

    const now = await openPerch({ dataDir, providers: NO_PROVIDERS, token: "secret" });
    const here = await listen(now);
    try {
      const ask = async (path: string, body?: unknown) => {
        const response = await fetch(`${here.base}/nest${path}`, {
          headers: { authorization: "Bearer secret", "content-type": "application/json" },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });
        return { status: response.status, json: await response.json() };
      };
      const next = await ask("/runs", {
        preset: PRESET,
        thread,
        message: "After",
        model: SWIFT,
        access: "workspace",
      });
      assert.strictEqual(next.status, 202);
      const { run: id } = next.json as Started;
      while ((await ask(`/runs/${id}`)).status === 202) {
        await sleep(50);
      }
      const timeline = (await ask(`/threads/${thread}/timeline`)).json as {
        runs: ReadonlyArray<{ prompt: string; preset: string; state: string }>;
      };
      assert.deepEqual(
        timeline.runs.map(({ prompt, preset, state }) => [prompt, preset, state]),
        [
          ["Before", "coder", "succeeded"],
          ["After", PRESET, "succeeded"],
        ],
      );
    } finally {
      here.server.closeAllConnections();
      here.server.close();
      await now.close();
    }
  });
});

describe("adding a project", () => {
  it("creates a repository, clones one and finds a project's icon", async () => {
    const places = NodePath.join(dir, "places");
    const made = await call<Named & { git: boolean }>("/api/projects", {
      body: { create: "fresh", parent: places },
    });
    assert.strictEqual(made.status, 201);
    assert.strictEqual(made.json.path, NodePath.join(places, "fresh"));
    assert.isTrue(made.json.git);
    const again = await call("/api/projects", { body: { create: "fresh", parent: places } });
    assert.strictEqual(again.status, 400);
    assert.strictEqual(
      (await call("/api/projects", { body: { create: "a/b", parent: places } })).status,
      400,
    );

    const cloned = await call<Named>("/api/projects", {
      body: { clone: `file://${repo}`, parent: places },
    });
    assert.strictEqual(cloned.status, 201);
    assert.strictEqual(cloned.json.path, NodePath.join(places, "repo"));
    assert.strictEqual(
      await readFile(NodePath.join(cloned.json.path, "README.md"), "utf8"),
      "# Demo\n",
    );
    const missing = await call("/api/projects", {
      body: { clone: `file://${dir}/nowhere`, parent: places },
    });
    assert.strictEqual(missing.status, 400);

    // New projects go beside the last one added, unless told otherwise.
    const where = await call<{ parent: string }>("/api/places");
    assert.strictEqual(where.json.parent, places);

    const none = await fetch(`${base}/api/projects/${made.json.id}/icon`, {
      headers: { authorization: `Bearer ${perch.token}` },
    });
    assert.strictEqual(none.status, 404);
    await writeFile(NodePath.join(made.json.path, "favicon.svg"), "<svg/>");
    const icon = await fetch(`${base}/api/projects/${made.json.id}/icon`, {
      headers: { authorization: `Bearer ${perch.token}` },
    });
    assert.strictEqual(icon.status, 200);
    assert.strictEqual(icon.headers.get("content-type"), "image/svg+xml");
  });
});

describe("another machine", { timeout: 60_000 }, () => {
  it("is worked on through this one, with the same routes and this one's token", async () => {
    const near = await openPerch({
      dataDir: NodePath.join(dir, "near"),
      providers: NO_PROVIDERS,
      token: "near-token",
      machineKinds: {
        ssh: {
          label: "SSH",
          fields: [],
          open: async () => ({ url: `${base}/nest`, token: perch.token }),
        },
      },
    });
    const here = await listen(near);
    const ask = (path: string, token: string, body?: unknown) =>
      fetch(`${here.base}${path}`, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
    try {
      const box = await near.nest.machines.add("box", { kind: "ssh", settings: {} });
      const at = `/nest/machines/${box.id}/app`;
      assert.strictEqual((await ask(`${at}/api/boot`, "wrong")).status, 401);
      // The far one's own token opens nothing here.
      assert.strictEqual((await ask(`${at}/api/boot`, perch.token)).status, 401);

      const made = await ask(`${at}/api/projects`, "near-token", {
        create: "over there",
        parent: NodePath.join(dir, "far-places"),
      });
      assert.strictEqual(made.status, 201);
      const project = (await made.json()) as Named;
      const theirs = await call<ReadonlyArray<Named>>("/api/projects");
      assert.include(
        theirs.json.map(({ id }) => id),
        project.id,
      );
      assert.deepEqual(await (await ask("/api/projects", "near-token")).json(), []);

      // An `<img>` sends no header: its token is in the address.
      await writeFile(NodePath.join(project.path, "favicon.svg"), "<svg/>");
      const icon = await fetch(
        `${here.base}${at}/api/projects/${project.id}/icon?token=near-token`,
      );
      assert.strictEqual(icon.status, 200);
      assert.strictEqual(await icon.text(), "<svg/>");

      const catalog = await ask(`${at}/nest/catalog`, "near-token");
      assert.strictEqual(catalog.status, 200);

      // A run there, and the feed of it, as the transcript reads them.
      const started = await ask(`${at}/nest/runs`, "near-token", {
        preset: PRESET,
        message: "/run",
        project: project.id,
        data: { project: project.id, root: project.path, workspace: "local" },
        model: SWIFT,
        access: "workspace",
        permissions: "auto",
        toolkits: { delegation: false },
      });
      const { run: id, thread } = (await started.json()) as Started;
      assert.strictEqual(await settled(id), 200);
      const threads = await ask(`${at}/nest/threads`, "near-token");
      assert.include(
        ((await threads.json()) as ReadonlyArray<ThreadRow>).map((row) => row.id),
        thread,
      );
      assert.deepEqual(await (await ask("/nest/threads", "near-token")).json(), []);

      // Someone who may only read reads there too, and changes nothing.
      const reader = await near.nest.tokens.create({
        label: "reader",
        access: "read",
        machines: "all",
      });
      assert.strictEqual((await ask(`${at}/api/projects`, reader.token)).status, 200);
      assert.strictEqual(
        (await ask(`${at}/api/projects`, reader.token, { create: "no" })).status,
        403,
      );
    } finally {
      here.server.closeAllConnections();
      here.server.close();
      await near.close();
    }
  });

  // Good test. Caught: the bundle needed packages a bare machine lacks.
  it("gets this backend as files a bare Node runs", async () => {
    const files = NodePath.join(dir, "bundle");
    await bundle(files);
    const child = spawn(process.execPath, [NodePath.join(files, ENTRY), "--no-demo"], {
      cwd: files,
      env: {
        PATH: process.env["PATH"],
        HOME: dir,
        PORT: "0",
        NEST_DATA: NodePath.join(dir, "bare"),
        NEST_TOKEN: "bare",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      const ready = await new Promise<string>((resolve, reject) => {
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (line.startsWith("PERCH_READY ")) {
            resolve(line.slice("PERCH_READY ".length));
          }
        });
        child.once("exit", (code) => reject(new Error(`it ended with ${code}`)));
      });
      const { url } = JSON.parse(ready) as { url: string };
      const boot = await fetch(`${url}/api/boot`, { headers: { authorization: "Bearer bare" } });
      assert.strictEqual(boot.status, 200);
    } finally {
      child.kill();
    }
  });
});

describe("a project's git", () => {
  const git = (at: string, ...args: ReadonlyArray<string>) =>
    run("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);

  // Not quoted, repeated or `heads/<name>`, and with a git hook's GIT_DIR set.
  it("lists files and branches as they are, whatever they are called", async () => {
    const at = NodePath.join(dir, "named");
    await run("git", ["init", "-q", "-b", "main", at]);
    await writeFile(NodePath.join(at, "файл.ts"), "one\n");
    await writeFile(NodePath.join(at, "gone.ts"), "");
    await git(at, "add", ".");
    await git(at, "commit", "-q", "-m", "one");
    await git(at, "tag", "side");
    await git(at, "switch", "-q", "-c", "side");
    await writeFile(NodePath.join(at, "файл.ts"), "two\n");
    await git(at, "commit", "-q", "-am", "two");
    await git(at, "switch", "-q", "main");
    await writeFile(NodePath.join(at, "файл.ts"), "three\n");
    await git(at, "commit", "-q", "-am", "three");
    await git(at, "merge", "-q", "refs/heads/side").catch(() => {});
    await rm(NodePath.join(at, "gone.ts"));
    const many = Array.from({ length: 60 }, (_, index) => `HEAD:refs/heads/b${index}`);
    await git(at, "fetch", "-q", ".", ...many);

    process.env["GIT_DIR"] = NodePath.join(repo, ".git");
    try {
      assert.deepEqual((await searchFiles(at, "")).files, ["файл.ts"]);
      const { branches } = await gitInfo(at);
      assert.strictEqual(branches.length, 62);
      assert.include(branches, "side");
    } finally {
      delete process.env["GIT_DIR"];
    }
  });
});

describe("the demo provider", { timeout: 20_000 }, () => {
  it("takes every steer of a turn", async () => {
    const started = await dispatch("Take these /slow", await firstProject());
    const { run: id } = started.json;
    for (const message of ["first", "second"]) {
      let outcome = "";
      while (outcome !== "accepted") {
        await sleep(50);
        const { status, json } = await call<{ outcome: string }>(`/nest/runs/${id}/steer`, {
          body: { message, queue: false },
        });
        assert.isBelow(status, 500);
        outcome = json.outcome;
      }
    }
    const seen = async () =>
      JSON.stringify((await call(`/nest/threads/${started.json.thread}/timeline`)).json);
    while (!/Noted: “second”/.test(await seen())) {
      await sleep(100);
    }
    assert.match(await seen(), /Noted: “first”/);
    await call(`/nest/runs/${id}/interrupt`, { body: {} });
  });
});

describe("clone URLs", () => {
  it("reads GitHub's owner/repo and names the folder", () => {
    assert.strictEqual(cloneUrl("pingdotgg/t3code"), "https://github.com/pingdotgg/t3code.git");
    assert.strictEqual(cloneUrl("git@github.com:a/b.git"), "git@github.com:a/b.git");
    assert.strictEqual(cloneName("git@github.com:a/b.git"), "b");
    assert.strictEqual(cloneName("https://example.com/x/y/"), "y");
  });
});
