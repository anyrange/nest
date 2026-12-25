// Perch's backend process: `node server/main.ts [--dev] [--port 0] [--data DIR] [--no-demo]`.
// On another machine, `nest/remote/ssh` starts it and says where by `PORT`, `NEST_DATA` and `NEST_TOKEN`.
// Electron starts it with its own Node (`ELECTRON_RUN_AS_NODE`), and it runs in a terminal too,
// for a browser. One process: the Nest that is the store's worker, the app's routes, and the
// window's page (Vite's dev server with `--dev`, else the built `web/dist`). Once it listens it
// prints one line, `PERCH_READY {"url","token"}`, which Electron reads.
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";
import { parseArgs } from "node:util";

import { openPerch } from "./app.ts";
import { serveStatic } from "./static.ts";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string", default: process.env["PORT"] ?? "0" },
    data: {
      type: "string",
      default: process.env["PERCH_DATA"] ?? process.env["NEST_DATA"] ?? ".perch",
    },
    token: { type: "string", default: process.env["NEST_TOKEN"] },
    "no-demo": { type: "boolean", default: false },
  },
});

const here = NodePath.dirname(import.meta.dirname);
const web = NodePath.join(here, "web");
const host = "127.0.0.1";

const perch = await openPerch({
  dataDir: values.data,
  ...(values.token === undefined ? {} : { token: values.token }),
  demo: !values["no-demo"],
});

let viteMiddlewares:
  | ((request: IncomingMessage, response: ServerResponse, next: () => void) => void)
  | undefined;
let closeVite = async () => {};
const answer = async (request: IncomingMessage, response: ServerResponse) => {
  if (await perch.handle(request, response)) {
    return;
  }
  if (viteMiddlewares === undefined) {
    await serveStatic(request, response);
    return;
  }
  viteMiddlewares(request, response, () => {
    response.writeHead(404);
    response.end();
  });
};
const server = createServer((request, response) => {
  // One request's failure is never the end of the process, and of the runs in it.
  void answer(request, response).catch((error: unknown) => {
    console.error("[perch]", error);
    if (response.headersSent) {
      response.destroy();
    } else {
      response.writeHead(500).end();
    }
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
