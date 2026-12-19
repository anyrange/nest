// Perch's backend: one Nest on a SQLite file (the store is the record of every thread and run),
// Nest's own routes under `/nest`, and the app's few routes of its own under `/api`. The window
// reaches Nest only through Nest's HTTP routes, as any client would: this server checks the
// window's token on every request, so Nest's routes take none of their own (`token: false`).
import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import * as Schema from "effect/Schema";
import { createNest } from "nest";
import type { HarnessDefinition, Nest } from "nest";
import { acp, claude, codex } from "nest/acp";
import { pi } from "nest/pi";
import { sqlite } from "nest/storage/sqlite";

import {
  AddAgentBody,
  AddProjectBody,
  CheckoutBody,
  OpenBody,
  RenameProjectBody,
} from "../shared/api.ts";
import type { Boot, CustomAgent, Places } from "../shared/api.ts";
import { AGENT, coder } from "./agent.ts";
import { AgentError, openAgents } from "./agents.ts";
import { demoHarness } from "./demo.ts";
import { checkout, GitError, gitInfo, searchFiles } from "./git.ts";
import { findIcon } from "./icon.ts";
import { openProjects, ProjectError } from "./projects.ts";
import type { Projects } from "./projects.ts";

/** An ACP agent the person added in Settings, as a harness. */
const acpOf = (agent: CustomAgent) =>
  acp({
    command: agent.command,
    args: agent.args,
    label: agent.label,
    ...(agent.env === undefined ? {} : { env: agent.env }),
  });
export interface PerchOptions {
  /** Where the store, the projects and the worktrees are. */
  readonly dataDir: string;
  /** The window's token; a new one when not given. */
  readonly token?: string;
  /** Whether to offer the demo harness. Default true. */
  readonly demo?: boolean;
  /** Harnesses beside or instead of the built-ins (`false` turns one off). */
  readonly harnesses?: Readonly<Record<string, HarnessDefinition | false>>;
  /** The worker lease, in ms. */
  readonly lease?: number;
}

export interface Perch {
  readonly nest: Nest;
  readonly projects: Projects;
  /** The token the window sends as `Authorization: Bearer`. */
  readonly token: string;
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

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};

const readBytes = async (request: IncomingMessage, limit: number): Promise<Buffer> => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) {
      throw new HttpError(413, "The body is too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

const decodeBody = async <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  request: IncomingMessage,
): Promise<S["Type"]> => {
  const text = (await readBytes(request, 1024 * 1024)).toString("utf8");
  const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(schema))(text);
  if (decoded._tag === "Failure") {
    throw new HttpError(400, "The body is not what this route takes.");
  }
  return decoded.value;
};

const isLoopbackHost = (host: string | undefined) =>
  host !== undefined && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);

const sameToken = (given: string, token: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The headers of a request Nest's routes read, passed on as they came. */
const FORWARDED = ["content-type", "last-event-id", "idempotency-key", "x-attachment-name"];

const VERSION = await readFile(NodePath.join(import.meta.dirname, "..", "package.json"), "utf8")
  .then(
    (text) =>
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))(
        text,
      ).version,
  )
  .catch(() => "0.0.0");

export const openPerch = async (options: PerchOptions): Promise<Perch> => {
  const dataDir = NodePath.resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true });
  const home = process.env["HOME"] ?? dataDir;
  const token = options.token ?? randomBytes(24).toString("base64url");
  const projects = await openProjects(dataDir, home);
  const demo = options.demo !== false;
  const agents = await openAgents(dataDir);
  /** The harnesses Perch comes with, by name; the demo one is a scripted harness of Perch's own. */
  const builtIns = (): Record<string, HarnessDefinition | false> => ({
    // Named so that they come before the demo one: a dispatch with no model takes the first
    // available harness's default.
    ...(options.harnesses ?? { claude: claude(), codex: codex(), pi: pi() }),
    ...(demo ? { demo: demoHarness().harness } : {}),
  });
  const nest = await createNest({
    storage: sqlite(NodePath.join(dataDir, "nest.db")),
    agents: [coder(dataDir)],
    harnesses: {
      ...builtIns(),
      // The built-ins the person removed in Settings: Nest leaves a harness given as false out.
      ...Object.fromEntries(agents.removed().map((name) => [name, false as const])),
      // The ACP agents the person added in Settings, after the built-ins.
      ...Object.fromEntries(agents.list().map((agent) => [agent.id, acpOf(agent)])),
    },
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    cwd: dataDir,
    // The window is the person at this machine: what it dispatches may raise the agent's access
    // and choose a workspace, as a dispatch in this process could.
    // Every request is checked against the window's token before it reaches Nest's routes.
    http: { token: false, raiseAccess: true, sseHeartbeatMillis: 10_000 },
  });
  // The catalog's first read asks every harness, which takes a while: start it now, so the
  // window's model picker has it by the time it opens. Again after each change in Settings.
  const warm = () => void nest.catalog({ refresh: true }).catch(() => {});
  warm();

  const projectOrFail = (id: string) => {
    const project = projects.get(id);
    if (project === undefined) {
      throw new HttpError(404, "There is no such project.");
    }
    return project;
  };

  /** Passes a request, once checked, on to Nest's own routes, and its answer back. */
  const toNest = async (request: IncomingMessage, response: ServerResponse, path: string) => {
    const headers = new Headers();
    for (const name of FORWARDED) {
      const value = request.headers[name];
      if (typeof value === "string") {
        headers.set(name, value);
      }
    }
    const method = request.method ?? "GET";
    const body =
      method === "GET" || method === "HEAD"
        ? undefined
        : await readBytes(request, 30 * 1024 * 1024);
    const aborted = new AbortController();
    response.on("close", () => aborted.abort());
    const answer = await nest.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers,
        ...(body === undefined || body.length === 0 ? {} : { body }),
        signal: aborted.signal,
      }),
    );
    const out: Record<string, string> = {};
    answer.headers.forEach((value, name) => {
      if (!name.startsWith("access-control-")) {
        out[name] = value;
      }
    });
    response.writeHead(answer.status, out);
    if (answer.body === null) {
      response.end();
      return;
    }
    response.flushHeaders();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the Web stream Node's own `fetch` types and `stream/web`'s differ only in name
    Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>)
      .on("error", () => response.destroy())
      .pipe(response);
  };

  const api = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const method = request.method ?? "GET";
    const parts = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .slice(1);
    const [resource, id, sub] = parts;
    if (resource === "boot" && method === "GET") {
      const boot: Boot = { version: VERSION, dataDir, home, fake: demo, agent: AGENT };
      return json(response, 200, boot);
    }
    if (resource === "places" && method === "GET") {
      const places: Places = { parent: await projects.parent() };
      return json(response, 200, places);
    }
    if (resource === "projects") {
      if (id === undefined && method === "GET") {
        return json(response, 200, projects.list());
      }
      if (id === undefined && method === "POST") {
        const body = await decodeBody(AddProjectBody, request);
        const project =
          "path" in body
            ? await projects.add(body.path)
            : "create" in body
              ? await projects.create(body.create, body.parent)
              : await projects.clone(body.clone, body.parent);
        return json(response, 201, project);
      }
      if (id !== undefined && sub === undefined && method === "PATCH") {
        const { name } = await decodeBody(RenameProjectBody, request);
        return json(response, 200, await projects.rename(id, name));
      }
      if (id !== undefined && sub === undefined && method === "DELETE") {
        await projects.remove(id);
        response.writeHead(204).end();
        return;
      }
      if (id !== undefined && sub === "icon" && method === "GET") {
        const icon = await findIcon(projectOrFail(id).path);
        if (icon === undefined) {
          response.writeHead(404).end();
          return;
        }
        response
          .writeHead(200, { "content-type": icon.type, "cache-control": "max-age=300" })
          .end(icon.bytes);
        return;
      }
      if (id !== undefined && sub === "checkout" && method === "POST") {
        const { branch } = await decodeBody(CheckoutBody, request);
        const dir = projectOrFail(id).path;
        await checkout(dir, branch);
        return json(response, 200, await gitInfo(dir));
      }
      if (id !== undefined && sub === "git" && method === "GET") {
        const dir = url.searchParams.get("path") ?? projectOrFail(id).path;
        return json(response, 200, await gitInfo(dir));
      }
      if (id !== undefined && sub === "files" && method === "GET") {
        const dir = url.searchParams.get("path") ?? projectOrFail(id).path;
        return json(response, 200, await searchFiles(dir, url.searchParams.get("q") ?? ""));
      }
    }
    if (resource === "agents") {
      if (id === undefined && method === "GET") {
        return json(response, 200, agents.list());
      }
      if (id === "registry" && method === "GET") {
        return json(response, 200, await agents.registry());
      }
      if (id === "removed" && method === "GET") {
        return json(response, 200, agents.removed());
      }
      if (id === undefined && method === "POST") {
        const body = await decodeBody(AddAgentBody, request);
        if ("builtin" in body) {
          await agents.restore(body.builtin);
          const definition = builtIns()[body.builtin];
          if (definition !== undefined && definition !== false) {
            await nest.harnesses.set(body.builtin, definition);
          }
          warm();
          response.writeHead(204).end();
          return;
        }
        const agent =
          "registry" in body
            ? await agents.addFromRegistry(body.registry)
            : await agents.addCommand(body.label, body.command, body.args ?? []);
        await nest.harnesses.set(agent.id, acpOf(agent));
        warm();
        return json(response, 201, agent);
      }
      if (id !== undefined && method === "DELETE") {
        await agents.remove(id);
        await nest.harnesses.remove(id);
        warm();
        response.writeHead(204).end();
        return;
      }
    }
    if (resource === "open" && method === "POST") {
      const body = await decodeBody(OpenBody, request);
      await openPath(body.path, body.with ?? "finder");
      response.writeHead(204).end();
      return;
    }
    throw new HttpError(404, "There is no such route.");
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const isApi = url.pathname.startsWith("/api/");
    const isNest = url.pathname.startsWith("/nest/");
    if (!isApi && !isNest) {
      return false;
    }
    try {
      if (!isLoopbackHost(request.headers.host)) {
        throw new HttpError(403, "Perch answers on a loopback host only.");
      }
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== `http://${request.headers.host}`) {
        throw new HttpError(403, "Requests from another origin are refused.");
      }
      const auth = request.headers.authorization ?? "";
      const given = auth.startsWith("Bearer ")
        ? auth.slice(7)
        : (url.searchParams.get("token") ?? "");
      if (!sameToken(given, token)) {
        throw new HttpError(401, "This needs Perch's token.");
      }
      if (isNest) {
        url.searchParams.delete("token");
        await toNest(request, response, `${url.pathname.slice("/nest".length)}${url.search}`);
      } else {
        await api(request, response, url);
      }
    } catch (error) {
      if (!response.headersSent) {
        const status =
          error instanceof HttpError
            ? error.status
            : error instanceof ProjectError ||
                error instanceof GitError ||
                error instanceof AgentError
              ? 400
              : 500;
        if (status === 500) {
          console.error("[perch]", error);
        }
        json(response, status, {
          error: status === 500 ? "Internal error" : error instanceof Error ? error.message : "",
        });
      } else {
        response.destroy();
      }
    }
    return true;
  };

  return {
    get nest() {
      return nest;
    },
    projects,
    token,
    handle,
    close: () => nest.close(),
  };
};

/** Opens a path in Finder, the person's editor or a terminal. */
const openPath = async (path: string, app: "finder" | "editor" | "terminal") => {
  if (process.platform !== "darwin") {
    spawn(process.platform === "win32" ? "explorer" : "xdg-open", [path], { detached: true });
    return;
  }
  if (app === "finder") {
    execFile("open", [path]);
    return;
  }
  if (app === "terminal") {
    execFile("open", ["-a", "Terminal", path]);
    return;
  }
  // The first editor that is installed: Cursor, then VS Code, then Zed, else the default app.
  for (const editor of ["Cursor", "Visual Studio Code", "Zed"]) {
    const opened = await new Promise<boolean>((resolve) => {
      execFile("open", ["-a", editor, path], (error) => resolve(error === null));
    });
    if (opened) {
      return;
    }
  }
  execFile("open", [path]);
};
