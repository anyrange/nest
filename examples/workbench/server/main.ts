// Starts the workbench: `node server/main.ts [--dev] [--port 4400] [--data .workbench] [--no-fake]`.
// One process: the Nest that is the store's worker, the app's routes, and the UI (Vite's dev
// server in `--dev`, else the built `web/dist`).
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";

import { openWorkbench } from "./app.ts";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string", default: process.env["PORT"] ?? "4400" },
    data: { type: "string", default: process.env["WORKBENCH_DATA"] ?? ".workbench" },
    "no-fake": { type: "boolean", default: false },
  },
});

const here = NodePath.dirname(import.meta.dirname);
const web = NodePath.join(here, "web");
const port = Number(values.port);
const host = "127.0.0.1";

const workbench = await openWorkbench({
  dataDir: NodePath.resolve(here, values.data),
  fake: !values["no-fake"],
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** The built UI, with `index.html` for any path that is not a file. */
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
    response.end(
      "The UI is not built: run `pnpm --filter workbench-example build`, or start with --dev.",
    );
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
  void workbench.handle(request, response).then((handled) => {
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

server.listen(port, host, () => {
  console.log(`[workbench] http://${host}:${port}${values.dev ? " (dev)" : ""}`);
  console.log(`[workbench] data in ${NodePath.resolve(here, values.data)}`);
});

let stopping = false;
const stop = async () => {
  if (stopping) {
    process.exit(1);
  }
  stopping = true;
  console.log("[workbench] stopping: runs in progress stay in the store for the next start");
  server.closeAllConnections();
  server.close();
  await closeVite();
  await workbench.close();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
