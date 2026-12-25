// The window's page as `vp build` made it, from `web/dist`.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as NodePath from "node:path";

const root = NodePath.join(import.meta.dirname, "..", "web", "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** The built page, with `index.html` for any path that is not a file. */
export const serveStatic = async (request: IncomingMessage, response: ServerResponse) => {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
  } catch {
    response.writeHead(400).end();
    return;
  }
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
