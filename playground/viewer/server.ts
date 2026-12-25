// The page as a service of its own, beside the Nest it reads: it serves the files `vp build` made and
// passes `/telemetry` on to that Nest, and nothing else of it. It keeps nothing and has no token: the
// reader's goes through with each request, and the Nest says what it may.
//
//   node server.ts --nest http://127.0.0.1:3000 [--port 3080] [--host 127.0.0.1]
//
// It takes all it needs from Node, so that `dist/` and this file are the whole service.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, request as askHttp } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { request as askHttps } from "node:https";
import { extname, join, sep } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const HEADERS = {
  // It loads nothing from elsewhere, runs no script but its own, and is in no other page's frame.
  "content-security-policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** The headers of these names. */
const only = (names: ReadonlyArray<string>, { headers }: IncomingMessage) =>
  Object.fromEntries(
    names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])),
  );

/** What of a request the Nest is told. Not its `Origin`: to the Nest this is no browser. */
const PASSED_ON = ["authorization", "accept", "content-type", "last-event-id"];
/** What of an answer the reader is told. */
const PASSED_BACK = ["content-type", "cache-control", "retry-after"];

interface File {
  readonly bytes: Uint8Array;
  readonly type: string;
}

/** The files of the page, by their path from it. */
const filesOf = (root: string): ReadonlyMap<string, File> =>
  new Map(
    readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile()) {
        return [];
      }
      const file = join(entry.parentPath, entry.name);
      const path = file.slice(join(root, sep).length).split(sep).join("/");
      const type = TYPES[extname(file)] ?? "application/octet-stream";
      return [[path, { bytes: readFileSync(file), type }] as const];
    }),
  );

const say = (response: ServerResponse, status: number, error: string) => {
  response.writeHead(status, { ...HEADERS, "content-type": "application/json" });
  response.end(JSON.stringify({ error }));
};

export interface ViewerOptions {
  /** Where the Nest is, with its path if it is behind one. */
  readonly nest: string;
  /** Where the built page is. */
  readonly root: string;
}

export const createViewer = ({ nest, root }: ViewerOptions): Server => {
  const base = new URL(nest.endsWith("/") ? nest : `${nest}/`);
  const telemetry = new URL("telemetry/", base);
  const files = filesOf(root);

  const ask = base.protocol === "https:" ? askHttps : askHttp;

  const pass = (request: IncomingMessage, response: ServerResponse, path: string) => {
    const target = new URL(path, base);
    // As it is once `..` is taken out of it: the rest of the Nest is not to be had from here.
    if (target.origin !== base.origin || !target.pathname.startsWith(telemetry.pathname)) {
      say(response, 404, "There is no such route.");
      return;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      say(response, 405, "It takes GET and POST.");
      return;
    }
    const asking = ask(target, { method: request.method, headers: only(PASSED_ON, request) });
    asking.once("response", (answer) => {
      response.writeHead(answer.statusCode ?? 502, { ...HEADERS, ...only(PASSED_BACK, answer) });
      // A stream has nothing to say yet, and the reader is to know that it is open.
      response.flushHeaders();
      // Either may go away while it lasts, which ends the other.
      pipeline(answer, response, () => {});
    });
    asking.once("error", () => {
      if (response.headersSent) {
        response.destroy();
      } else {
        say(response, 502, `The Nest at ${base.origin} does not answer.`);
      }
    });
    response.once("close", () => {
      asking.destroy();
    });
    request.pipe(asking);
  };

  return createServer((request, response) => {
    const path = (request.url ?? "/").replace(/^\/+/, "");
    if (/^telemetry(?:[/?]|$)/.test(path)) {
      pass(request, response, path);
      return;
    }
    const name = path.split("?")[0] ?? "";
    const file = files.get(name === "" ? "index.html" : name);
    if (file === undefined || (request.method !== "GET" && request.method !== "HEAD")) {
      say(response, 404, "There is no such file.");
      return;
    }
    response.writeHead(200, {
      ...HEADERS,
      "content-type": file.type,
      "content-length": file.bytes.byteLength,
      // A name in `assets/` changes with what is in it.
      "cache-control": name.startsWith("assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    response.end(request.method === "HEAD" ? undefined : file.bytes);
  });
};

const main = () => {
  const { values } = parseArgs({
    options: {
      nest: { type: "string", default: process.env["NEST_URL"] ?? "http://127.0.0.1:3000" },
      port: { type: "string", default: process.env["PORT"] ?? "3080" },
      host: { type: "string", default: process.env["HOST"] ?? "127.0.0.1" },
    },
  });
  const root = fileURLToPath(new URL("dist", import.meta.url));
  if (!existsSync(join(root, "index.html"))) {
    console.error("The page is not built: pnpm --filter @nest/viewer build");
    process.exit(1);
  }
  const server = createViewer({ nest: values.nest, root });
  server.listen(Number(values.port), values.host, () => {
    console.log(`http://${values.host}:${values.port}, reading the Nest at ${values.nest}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  }
};

if (import.meta.main) {
  main();
}
