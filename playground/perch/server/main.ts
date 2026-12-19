// Perch's backend process: `node server/main.ts [--dev] [--port 0] [--data DIR] [--no-demo]`.
// Electron starts it with its own Node (`ELECTRON_RUN_AS_NODE`), and it runs in a terminal too,
// for a browser. One process: the Nest that is the store's worker, the app's routes, and the
// window's page (Vite's dev server with `--dev`, else the built `web/dist`). Once it listens it
// prints one line, `PERCH_READY {"url","token"}`, which Electron reads.
import { createReadStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";

import { openPerch } from "./app.ts";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string", default: process.env["PERCH_PORT"] ?? "0" },
    data: { type: "string", default: process.env["PERCH_DATA"] ?? ".perch" },
    token: { type: "string", default: process.env["PERCH_TOKEN"] },
    "no-demo": { type: "boolean", default: false },
  },
});

const here = NodePath.dirname(import.meta.dirname);
const web = NodePath.join(here, "web");
const host = "127.0.0.1";

const dataDir = NodePath.resolve(values.data);
await mkdir(dataDir, { recursive: true });
const perch = await openPerch({
  dataDir,
  ...(values.token === undefined ? {} : { token: values.token }),
  demo: !values["no-demo"],
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** The built page, with `index.html` for any path that is not a file. */
const serveStatic = async (request: IncomingMessage, response: ServerResponse) => {
  const root = NodePath.join(web, "dist");
  const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
  const wanted = NodePath.join(root, NodePath.normalize(pathname));
  const inside = wanted.startsWith(root + NodePath.sep);
  const file =
    inside && (await stat(wanted).catch(() => undefined))?.isFile() === true
      ? wanted
      : NodePath.join(root, "index.html");
  if (!(await stat(file).catch(() => undefined))?.isFile()) {
    response.writeHead(503, { "content-type": "text/plain" });
    response.end("The window is not built: run `pnpm --filter perch build`, or start with --dev.");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[NodePath.extname(file)] ?? "application/octet-stream",
  });
  createReadStream(file).pipe(response);
};

let viteMiddlewares:
  | ((request: IncomingMessage, response: ServerResponse, next: () => void) => void)
  | undefined;
let closeVite = async () => {};
const server = createServer((request, response) => {
  void perch.handle(request, response).then((handled) => {
    if (handled) {
      return;
    }
    if (viteMiddlewares !== undefined) {
      viteMiddlewares(request, response, () => {
        response.writeHead(404);
        response.end();
      });
      return;
    }
    void serveStatic(request, response);
  });
});

if (values.dev) {
  const { createServer: createVite } = await import("vite-plus");
  const vite = await createVite({
    root: web,
    configFile: NodePath.join(web, "vite.config.ts"),
    server: { middlewareMode: true, hmr: { server } },
    appType: "spa",
  });
  viteMiddlewares = vite.middlewares;
  closeVite = () => vite.close();
}

server.listen(Number(values.port), host, () => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://${host}:${port}`;
  console.log(`PERCH_READY ${JSON.stringify({ url, token: perch.token })}`);
  if (process.stdout.isTTY) {
    console.log(`[perch] open ${url}/#token=${perch.token}`);
  }
});

let stopping = false;
const stop = async () => {
  if (stopping) {
    process.exit(1);
  }
  stopping = true;
  server.closeAllConnections();
  server.close();
  await closeVite();
  await perch.close();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
// Under Electron, its pipe closing means the app is gone.
if (process.env["PERCH_PARENT"] === "electron") {
  process.stdin.on("end", () => void stop());
  process.stdin.resume();
}
