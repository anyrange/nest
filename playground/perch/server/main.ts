// Perch's backend process: `node server/main.ts [--dev] [--port 0] [--data DIR] [--no-demo]`.
// On another machine, `nest/ssh` starts it and says where by `PORT`, `NEST_DATA` and `NEST_TOKEN`.
// Electron starts it with its own Node (`ELECTRON_RUN_AS_NODE`), and it runs in a terminal too,
// for a browser. One process: the Nest that is the store's worker, the app's routes, and the
// window's page (Vite's dev server with `--dev`, else the built `web/dist`). Once it listens it
// prints one line, `PERCH_READY {"url","token"}`, which Electron reads.
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";

import { openPerch } from "./app.ts";
import { serveStatic } from "./static.ts";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string", default: process.env["PERCH_PORT"] ?? process.env["PORT"] ?? "0" },
    data: {
      type: "string",
      default: process.env["PERCH_DATA"] ?? process.env["NEST_DATA"] ?? ".perch",
    },
    token: { type: "string", default: process.env["PERCH_TOKEN"] ?? process.env["NEST_TOKEN"] },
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
