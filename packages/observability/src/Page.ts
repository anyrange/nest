// The console, a page that reads the telemetry (`apps/console`), as the files it was built to. It
// asks `/telemetry` with the token of whoever opened it, so what is served here is the same for
// everyone and tells nothing: it needs no token.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** Where the page may be: beside the published package's code, or where this repository builds it. */
const PLACES = ["./console/", "../console/", "../../../apps/console/dist/"];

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

interface File {
  readonly bytes: Uint8Array;
  readonly type: string;
  /** Its name changes with what is in it. */
  readonly hashed: boolean;
}

/** The files, by their path from `/console/`: none where the page was not built. */
const filesOf = (root: string): ReadonlyMap<string, File> =>
  new Map(
    readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile()) {
        return [];
      }
      const file = join(entry.parentPath, entry.name);
      const path = file.slice(root.length).split(sep).join("/");
      return [
        [
          path,
          {
            bytes: readFileSync(file),
            type: TYPES[extname(file)] ?? "application/octet-stream",
            hashed: path.startsWith("assets/"),
          },
        ] as const,
      ];
    }),
  );

const found = (): string | undefined =>
  PLACES.map((place) => fileURLToPath(new URL(place, import.meta.url))).find((place) =>
    existsSync(join(place, "index.html")),
  );

const text = (body: string, status: number) => HttpServerResponse.text(body, { status });

/** `GET /console/*`, of the page in `root` (it ends with a slash), read once as it is mounted. */
export const routesOf = (
  root: () => string | undefined,
): Layer.Layer<never, never, HttpRouter.HttpRouter> =>
  Layer.unwrap(
    Effect.sync(() => {
      const place = root();
      const files = place === undefined ? new Map<string, File>() : filesOf(place);
      const serve = Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = params["*"] ?? "";
        if (files.size === 0) {
          return text("The console is not built: pnpm --filter @nest/console build", 503);
        }
        // What the page asks for is beside it, so its address ends with a slash. The way there is a
        // relative one: a Nest may be behind a path.
        const [address = "", ...query] = request.originalUrl.split("?");
        if (path === "" && !address.endsWith("/")) {
          return HttpServerResponse.redirect(["console/", ...query].join("?"), { status: 302 });
        }
        const file = files.get(path === "" ? "index.html" : path);
        return file === undefined
          ? text("There is no such file.", 404)
          : HttpServerResponse.uint8Array(file.bytes, {
              contentType: file.type,
              headers: {
                ...HEADERS,
                "cache-control": file.hashed ? "public, max-age=31536000, immutable" : "no-cache",
              },
            });
      }).pipe(HttpMiddleware.withLoggerDisabled, Effect.withTracerEnabled(false));
      return Layer.mergeAll(
        HttpRouter.add("GET", "/console", serve),
        HttpRouter.add("GET", "/console/*", serve),
      );
    }),
  );

export const routes = routesOf(found);
