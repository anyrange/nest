// Perch's backend: one Nest on a SQLite file (the store is the record of every thread and run),
// Nest's own routes under `/nest`, and the app's few routes of its own under `/api`. The window
// reaches Nest only through Nest's HTTP routes, as any client would, with one token for both: Nest
// checks it on its routes, and says who calls for the app's (`nest.tokens.caller`).
//
// The same server runs on the other machines a person adds: the Perch at their own reaches it over
// SSH and passes the window's requests on to it, so what is here is written once for both.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import * as Schema from "effect/Schema";
import { createNest } from "nest";
import type { HarnessDefinition, MachineKind, Nest, NestOptions } from "nest";
import { ssh } from "nest/remote/ssh";
import { sqlite } from "nest/storage/sqlite";

import { AddProjectBody, CheckoutBody, OpenBody, RenameProjectBody } from "../shared/api.ts";
import type { Boot, Places } from "../shared/api.ts";
import { DEMO, demoHarness } from "./demo.ts";
import { bundle, ENTRY } from "./bundle.ts";
import { checkout, GitError, gitInfo, searchFiles } from "./git.ts";
import { findIcon } from "./icon.ts";
import { shared } from "./preset.ts";
import { openProjects, ProjectError } from "./projects.ts";
import type { Projects } from "./projects.ts";
import { usageReport, usageSince } from "./usage.ts";

export interface PerchOptions {
  /** Where the store, the projects and the worktrees are. */
  readonly dataDir: string;
  /** The window's token; a new one when not given. */
  readonly token?: string;
  /** Whether to offer the demo provider. Default true. */
  readonly demo?: boolean;
  /** Providers beside or instead of Nest's own (`false` turns one off). */
  readonly providers?: Readonly<Record<string, HarnessDefinition | false>>;
  /** Where agents to add are looked up. Default: the official ACP registry. */
  readonly providerRegistry?: NestOptions["providerRegistry"];
  /** The ways to reach other machines. Default: SSH, which puts this server there. */
  readonly machineKinds?: Readonly<Record<string, MachineKind>>;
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

const readBytes = async (request: IncomingMessage, limit: number): Promise<Buffer<ArrayBuffer>> => {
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

/** The headers of a request Nest's routes read, passed on as they came. */
const FORWARDED = [
  "authorization",
  "content-type",
  "last-event-id",
  "idempotency-key",
  "x-attachment-name",
  "nest-environment",
  // Whose request it is, when another Perch passed it on.
  "nest-caller",
];

const headersOf = (request: IncomingMessage): Headers => {
  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = request.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  return headers;
};

/** Other machines by their SSH host, each given this very server. */
const perchOver = (dataDir: string): MachineKind => {
  const kind = ssh({
    name: "perch",
    path: "/nest",
    args: ["--no-demo"],
    server: async () => {
      const files = NodePath.join(dataDir, "server");
      await bundle(files);
      return { files, entry: ENTRY };
    },
  });
  // Where it works is each project's to say.
  return { ...kind, fields: kind.fields.filter((field) => field.required === true) };
};

export const openPerch = async (options: PerchOptions): Promise<Perch> => {
  const dataDir = NodePath.resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true });
  const home = process.env["HOME"] ?? dataDir;
  const token = options.token ?? randomBytes(24).toString("base64url");
  const projects = await openProjects(dataDir, home);
  const demo = options.demo !== false;
  const nest = await createNest({
    storage: sqlite(NodePath.join(dataDir, "nest.db")),
    presets: [shared(dataDir)],
    // Beside these are the ones Nest has built in, and those the person added in Settings.
    providers: { ...options.providers, ...(demo ? { [DEMO]: demoHarness().harness } : {}) },
    ...(options.providerRegistry === undefined
      ? {}
      : { providerRegistry: options.providerRegistry }),
    cwd: dataDir,
    machineKinds: options.machineKinds ?? { ssh: perchOver(dataDir) },
    // The window is the person at this machine: what it dispatches has the access the composer
    // says, above the `read` of one that says none (`raiseAccess`), and it sets up the providers and
    // the other machines (`manage`).
    http: { token, raiseAccess: true, manage: true, sseHeartbeatMillis: 10_000 },
  });
  // One the code gives comes before Nest's own, and a dispatch with no model takes the first
  // that is available: the demo one is for when there is no other.
  const order = (await nest.providers.list()).map(({ id }) => id);
  if (order.length > 1 && order[0] === DEMO) {
    await nest.providers.reorder([...order.slice(1), DEMO]);
  }
  // The catalog's first read asks every provider, which takes a while: start it now, so the
  // window's model picker has it by the time it opens.
  void nest.catalog({ refresh: true }).catch(() => {});

  const projectOrFail = (id: string) => {
    const project = projects.get(id);
    if (project === undefined) {
      throw new HttpError(404, "There is no such project.");
    }
    return project;
  };

  /** The folder of a project a request reads: its own, or a worktree of one of its threads. */
  const folderOf = async (id: string, given: string | null) => {
    const { path } = projectOrFail(id);
    if (given === null || given === path) {
      return path;
    }
    const worktrees = await nest.workspaces.list({ project: id });
    if (!worktrees.some((each) => each.path === given)) {
      throw new HttpError(403, "That folder is not one of the project's.");
    }
    return given;
  };

  /** Passes a request on to Nest's own routes, which check it, and its answer back. */
  const toNest = async (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    headers: Headers,
  ) => {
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
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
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
      const boot: Boot = { dataDir, fake: demo };
      return json(response, 200, boot);
    }
    if (resource === "places" && method === "GET") {
      const places: Places = { parent: await projects.parent() };
      return json(response, 200, places);
    }
    if (resource === "usage" && method === "GET") {
      const days = Number(url.searchParams.get("days") ?? 30);
      const timeZone = url.searchParams.get("timeZone") ?? "UTC";
      if (!Number.isInteger(days) || days < 1 || days > 366) {
        throw new HttpError(400, "`days` is a number of days, from 1 to 366.");
      }
      const now = Date.now();
      const runs = await nest.runs.list({ since: usageSince(days, now) });
      try {
        return json(response, 200, usageReport(runs, days, timeZone, now));
      } catch (error) {
        throw error instanceof RangeError
          ? new HttpError(400, "`timeZone` is not one there is.")
          : error;
      }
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
        return json(response, 200, await gitInfo(await folderOf(id, url.searchParams.get("path"))));
      }
      if (id !== undefined && sub === "files" && method === "GET") {
        const dir = await folderOf(id, url.searchParams.get("path"));
        return json(response, 200, await searchFiles(dir, url.searchParams.get("q") ?? ""));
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
    const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
    if (url === null) {
      json(response, 400, { error: "That is not an address." });
      return true;
    }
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
      const headers = headersOf(request);
      // An `<img>` cannot send a header.
      const given = url.searchParams.get("token");
      if (given !== null && !headers.has("authorization")) {
        headers.set("authorization", `Bearer ${given}`);
        url.searchParams.delete("token");
      }
      if (isNest) {
        await toNest(
          request,
          response,
          `${url.pathname.slice("/nest".length)}${url.search}`,
          headers,
        );
        return true;
      }
      const caller = await nest.tokens.caller(new Request(url, { headers }));
      if (caller === undefined) {
        throw new HttpError(401, "This needs Perch's token.");
      }
      if (caller.access === "read" && request.method !== "GET") {
        throw new HttpError(403, "This token may only read.");
      }
      await api(request, response, url);
    } catch (error) {
      if (!response.headersSent) {
        const status =
          error instanceof HttpError
            ? error.status
            : error instanceof ProjectError || error instanceof GitError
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
    nest,
    projects,
    token,
    handle,
    close: () => nest.close(),
  };
};

/** Opens a path in Finder, the person's editor or a terminal. */
const openPath = async (path: string, app: "finder" | "editor" | "terminal") => {
  if (process.platform !== "darwin") {
    const opener = process.platform === "win32" ? "explorer" : "xdg-open";
    await once(spawn(opener, [path], { detached: true, stdio: "ignore" }), "spawn").catch(() => {
      throw new HttpError(501, "Nothing on this machine could open the folder.");
    });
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
