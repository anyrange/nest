// The workbench's server: one Nest on a SQLite file (the store is the record of every thread and
// run), the app's own JSON routes under `/api`, and Nest's own routes under `/nest`, which the
// browser reaches through this server: it adds the bearer token, which never leaves the process.
// The browser's live view is Nest's `GET /events` feed, as server-sent events.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import * as Schema from "effect/Schema";
import { createNest, NestError } from "nest";
import type { HarnessDefinition, Nest, RunInfo } from "nest";
import { claude, codex } from "nest/acp";
import { pi } from "nest/pi";
import { sqlite } from "nest/storage/sqlite";

import {
  AddProjectBody,
  MessageBody,
  NewThreadBody,
  ScenarioBody,
  ScenarioResult,
  ThreadData,
} from "../shared/api.ts";
import type {
  BenchResponse,
  DiffResponse,
  DispatchResponse,
  Settings,
  StateResponse,
  ThreadResponse,
} from "../shared/api.ts";
import { AGENT, coder, dispatchOptionsOf, settingsOf } from "./agent.ts";
import { fakeHarness } from "./fake.ts";
import { diffOf } from "./git.ts";
import { openProjects, ProjectError } from "./projects.ts";
import type { Projects } from "./projects.ts";
import { openRecorder } from "./recorder.ts";
import type { Recorder } from "./recorder.ts";
import { runScenario } from "./scenarios.ts";

export interface WorkbenchOptions {
  /** Where the store, the projects and the worktrees are. */
  readonly dataDir: string;
  /** Harnesses beside or instead of the built-ins (`false` turns one off). */
  readonly harnesses?: Readonly<Record<string, HarnessDefinition | false>>;
  /** Whether to offer the scripted harness as `fake`. Default true. */
  readonly fake?: boolean;
  /** The worker lease, in ms: how soon a new process takes over from one that died. */
  readonly lease?: number;
}

export interface Workbench {
  readonly nest: Nest;
  readonly projects: Projects;
  readonly recorder: Recorder;
  /** Answers `/api/*` and `/nest/*`; `false` for any other path. */
  readonly handle: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
  readonly close: () => Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SCENARIO_FILE = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ScenarioResult)));

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > 1024 * 1024) {
      throw new HttpError(413, "The body is over 1 MiB.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const decodeBody = async <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  request: IncomingMessage,
): Promise<S["Type"]> => {
  const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(schema))(await readBody(request));
  if (decoded._tag === "Failure") {
    throw new HttpError(400, "The body is not what this route takes.");
  }
  return decoded.value;
};

const isLoopbackHost = (host: string | undefined) =>
  host !== undefined && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);

/**
 * The same checks Nest's own routes make, for the app's routes: a loopback `Host` (against DNS
 * rebinding), an `Origin`, when there is one, of this server (so another page cannot drive it),
 * and JSON bodies (which a page cannot send without asking).
 */
const guard = (request: IncomingMessage) => {
  const host = request.headers.host;
  if (!isLoopbackHost(host)) {
    throw new HttpError(403, "The workbench answers on a loopback host only.");
  }
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) {
    throw new HttpError(403, "Requests from another origin are refused.");
  }
  if (request.method !== "GET" && request.method !== "DELETE") {
    const type = request.headers["content-type"] ?? "";
    if (!type.startsWith("application/json")) {
      throw new HttpError(415, "Send JSON.");
    }
  }
};

/** The run a thread's settings come from: its last asked for, not a schedule's or a retry's. */
const lastRunOf = (runs: ReadonlyArray<RunInfo>) =>
  runs.findLast((run) => run.origin.kind === "caller" || run.origin.kind === "agent") ??
  runs.at(-1);

/** The thread's latest run's settings, for the composer to start from. */
const DEFAULT_SETTINGS: Settings = { mode: "auto", delegate: true };

export const openWorkbench = async (options: WorkbenchOptions): Promise<Workbench> => {
  const dataDir = NodePath.resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true });
  const opening = Date.now();
  const token = randomBytes(24).toString("base64url");
  const projects = await openProjects(dataDir);
  const recorder = await openRecorder(NodePath.join(dataDir, "bench-live.json"));
  const fake = options.fake !== false;
  const nest = await createNest({
    storage: sqlite(NodePath.join(dataDir, "nest.db")),
    agents: [coder(dataDir)],
    // The built-ins are named so that they come before the fake one: a run with no model of its
    // own (a child thread: Nest does not pass the parent's model on) takes the first available.
    harnesses: {
      ...(options.harnesses ?? { claude: claude(), codex: codex(), pi: pi() }),
      ...(fake ? { fake: fakeHarness().harness } : {}),
    },
    lease: options.lease ?? 5000,
    cwd: dataDir,
    http: { token },
  });
  const openMs = Date.now() - opening;
  const bootAt = Date.now();

  // The server follows the whole feed: for the bench, the partial messages, and the cursor a
  // browser's feed starts from. Nest's feed has no "now", so it reads every stored event first.
  const following = new AbortController();
  const followed = (async () => {
    for (;;) {
      try {
        for await (const item of nest.events({
          after: recorder.cursor(),
          signal: following.signal,
        })) {
          recorder.observe(item);
        }
        return;
      } catch (error) {
        if (following.signal.aborted) {
          return;
        }
        console.error("[workbench] the feed stopped, following it again:", error);
        await sleep(500);
      }
    }
  })();
  const flushing = setInterval(() => void recorder.flush().catch(() => {}), 2000);

  const scenariosFile = NodePath.join(dataDir, "scenarios.json");
  let scenarios: Array<ScenarioResult> = await readFile(scenariosFile, "utf8")
    .then((text) => [...SCENARIO_FILE(text)])
    .catch(() => []);
  let scenarioRunning = false;

  const threadOrFail = async (id: string) => {
    const detail = await nest.threads.read(id);
    if (detail === undefined) {
      throw new HttpError(404, "There is no such thread.");
    }
    return detail;
  };

  const state = async (): Promise<StateResponse> => {
    const cursor = recorder.cursor();
    const threads = (
      await Promise.all(
        projects.list().map((project) => nest.threads.list({ project: project.id, limit: 200 })),
      )
    ).flat();
    return { projects: projects.list(), threads, cursor, fake };
  };

  const thread = async (id: string): Promise<ThreadResponse> => {
    const detail = await threadOrFail(id);
    const [events, requests, workspaces] = await Promise.all([
      nest.export({ thread: id }),
      nest.requests.list({ thread: id }),
      nest.workspaces.list({ thread: id }),
    ]);
    const data = Schema.decodeUnknownOption(ThreadData)(detail.thread.data);
    const last = lastRunOf(detail.runs);
    const workspace = workspaces[0];
    return {
      thread: detail.thread,
      runs: detail.runs,
      events,
      partials: recorder.partials(id),
      requests,
      ...(workspace === undefined ? {} : { workspace }),
      ...(data._tag === "Some" ? { data: data.value } : {}),
      settings: last === undefined ? DEFAULT_SETTINGS : settingsOf(last),
    };
  };

  /** Where a thread's runs work: its worktree, or its creation data's directory. */
  const cwdOf = async (id: string) => {
    const detail = await threadOrFail(id);
    const [workspace] = await nest.workspaces.list({ thread: id });
    if (workspace !== undefined) {
      return { cwd: workspace.path, base: workspace.details["baseCommit"] ?? "HEAD" };
    }
    const data = Schema.decodeUnknownOption(ThreadData)(detail.thread.data);
    if (data._tag === "Some" && data.value.workspace === "local") {
      return { cwd: data.value.root, base: "HEAD" };
    }
    return undefined;
  };

  const diff = async (id: string): Promise<DiffResponse> => {
    const where = await cwdOf(id);
    if (where === undefined) {
      return { files: [], note: "The thread's worktree is made when its first run starts." };
    }
    try {
      const { files, base } = await diffOf(where.cwd, where.base);
      return { cwd: where.cwd, base, files };
    } catch {
      return { cwd: where.cwd, files: [], note: "Not a git checkout: there is no diff to show." };
    }
  };

  const bench = (): BenchResponse => ({
    runs: recorder.metrics(),
    scenarios,
    boot: {
      startedAt: new Date(bootAt).toISOString(),
      openMs,
      recoveredRuns: recorder.recoveredSince(bootAt),
    },
  });

  /** Nest's own routes, with the token added: the browser never holds it. */
  const proxy = async (request: IncomingMessage, response: ServerResponse, path: string) => {
    const allowed =
      (request.method === "GET" && (path === "/events" || path === "/catalog")) ||
      (request.method === "POST" &&
        (/^\/runs\/[\w-]+\/(steer|cancel)$/.test(path) || /^\/requests\/[\w-]+$/.test(path)));
    if (!allowed) {
      throw new HttpError(404, "Not one of the Nest routes the workbench passes on.");
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const controller = new AbortController();
    // The request's own `close` comes once its body is read: the response's says the browser went.
    response.on("close", () => controller.abort());
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const lastEventId = request.headers["last-event-id"];
    if (typeof lastEventId === "string") {
      headers.set("last-event-id", lastEventId);
    }
    let body: string | undefined;
    if (request.method === "POST") {
      headers.set("content-type", "application/json");
      body = await readBody(request);
    }
    const answer = await nest.fetch(
      new Request(`http://127.0.0.1${path}${url.search}`, {
        method: request.method ?? "GET",
        headers,
        signal: controller.signal,
        ...(body === undefined ? {} : { body }),
      }),
    );
    response.writeHead(answer.status, {
      "content-type": answer.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      ...(path === "/events" ? { "x-accel-buffering": "no" } : {}),
    });
    if (answer.body === null) {
      response.end();
      return;
    }
    // A feed does not end by itself: it stops when the browser goes.
    if (path === "/events") {
      response.write(": connected\n\n");
    }
    const reader = answer.body.getReader();
    controller.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), {
      once: true,
    });
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        response.write(chunk.value);
      }
    } catch {
      // the browser went
    }
    response.end();
  };

  const route = async (request: IncomingMessage, response: ServerResponse, path: string) => {
    const method = request.method ?? "GET";
    const segments = path.split("/").filter((segment) => segment !== "");
    const [, resource, id, action] = segments;
    if (method === "GET" && resource === "state") {
      return json(response, 200, await state());
    }
    if (resource === "projects") {
      if (method === "POST" && id === undefined) {
        const body = await decodeBody(AddProjectBody, request);
        return json(response, 201, await projects.add(body.path));
      }
      if (method === "DELETE" && id !== undefined) {
        await projects.remove(id);
        return json(response, 200, {});
      }
    }
    if (resource === "threads") {
      if (method === "POST" && id === undefined) {
        const body = await decodeBody(NewThreadBody, request);
        const project = projects.get(body.project);
        if (project === undefined) {
          throw new HttpError(404, "There is no such project.");
        }
        if (body.workspace === "worktree" && !project.git) {
          throw new HttpError(400, `${project.path} is not a git checkout: it has no worktrees.`);
        }
        const run = await nest.dispatch(AGENT, {
          project: project.id,
          message: body.message,
          data: { root: project.path, workspace: body.workspace },
          ...dispatchOptionsOf(body.settings),
        });
        const answer: DispatchResponse = { thread: run.thread, run: run.id };
        return json(response, 201, answer);
      }
      if (id === undefined) {
        throw new HttpError(404, "Name a thread.");
      }
      if (method === "GET" && action === undefined) {
        return json(response, 200, await thread(id));
      }
      if (method === "GET" && action === "diff") {
        return json(response, 200, await diff(id));
      }
      if (method === "POST" && action === "messages") {
        const body = await decodeBody(MessageBody, request);
        const detail = await threadOrFail(id);
        const run = await nest.dispatch(AGENT, {
          thread: id,
          project: detail.thread.project,
          message: body.message,
          ...dispatchOptionsOf(body.settings),
        });
        const answer: DispatchResponse = { thread: run.thread, run: run.id };
        return json(response, 201, answer);
      }
      if (method === "POST" && action === "archive") {
        await nest.threads.archive(id);
        return json(response, 200, {});
      }
      if (method === "POST" && action === "unarchive") {
        await nest.threads.unarchive(id);
        return json(response, 200, {});
      }
      if (method === "DELETE" && action === undefined) {
        await nest.threads.remove(id, { force: true });
        return json(response, 200, {});
      }
    }
    if (resource === "bench") {
      if (method === "GET" && id === undefined) {
        return json(response, 200, bench());
      }
      if (method === "POST" && id === "scenarios") {
        const body = await decodeBody(ScenarioBody, request);
        if (scenarioRunning) {
          throw new HttpError(409, "A scenario is running.");
        }
        scenarioRunning = true;
        try {
          const result = await runScenario(body.scenario, {
            model: body.model,
            ...(options.harnesses === undefined ? {} : { harnesses: options.harnesses }),
          });
          scenarios = [result, ...scenarios].slice(0, 100);
          await writeFile(scenariosFile, JSON.stringify(scenarios));
          return json(response, 200, result);
        } finally {
          scenarioRunning = false;
        }
      }
    }
    throw new HttpError(404, "No such route.");
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const api = path.startsWith("/api/");
    const nestRoute = path.startsWith("/nest/");
    if (!api && !nestRoute) {
      return false;
    }
    try {
      guard(request);
      if (nestRoute) {
        await proxy(request, response, path.slice("/nest".length));
      } else {
        await route(request, response, path);
      }
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return true;
      }
      if (error instanceof HttpError) {
        json(response, error.status, { error: error.message });
      } else if (error instanceof ProjectError) {
        json(response, 400, { error: error.message });
      } else if (error instanceof NestError) {
        const status =
          error.tag === "UnknownRun" || error.reason === "not_found"
            ? 404
            : error.reason === "busy" || error.reason === "deleted"
              ? 409
              : 400;
        json(response, status, { error: error.message, tag: error.tag });
      } else {
        console.error("[workbench]", error);
        json(response, 500, { error: "Internal error" });
      }
    }
    return true;
  };

  return {
    nest,
    projects,
    recorder,
    handle,
    close: async () => {
      clearInterval(flushing);
      following.abort();
      await followed;
      await recorder.flush().catch(() => {});
      await nest.close();
    },
  };
};
