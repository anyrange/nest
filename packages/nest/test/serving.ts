// A `fetch` handler on a port of this machine, for the tests of what goes over HTTP. The plain
// API's tests use it: it imports nothing from Effect.
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { assert } from "vite-plus/test";

import { NestError } from "@nest/core";
import type { DispatchOptions, Nest, Preset } from "@nest/core";

/** `providers` with none of the built-in ones. */
export const off = { claude: false, codex: false, antigravity: false, pi: false } as const;

/** Dispatches, with a preset where one is given: what the run said, or how else it ended. */
export const text = async (nest: Nest, options: DispatchOptions, preset?: Preset | string) => {
  const run = await (preset === undefined
    ? nest.dispatch(options)
    : typeof preset === "string"
      ? nest.dispatch(preset, options)
      : nest.dispatch(preset, options));
  const settled = await run.wait();
  return settled.status === "succeeded" ? settled.text : settled.status;
};

/**
 * Serves `handle` on a port of this machine. `cut` breaks every connection, `stop` and `start` are
 * the server's, and `seen` has each request it got.
 */
export const serve = async (handle: (request: Request) => Promise<Response>, at = 0) => {
  const seen: Array<{ method: string; path: string; headers: IncomingHttpHeaders }> = [];
  const server: Server = createServer((incoming, outgoing) => {
    seen.push({
      method: incoming.method ?? "",
      path: incoming.url ?? "",
      headers: incoming.headers,
    });
    const gone = new AbortController();
    outgoing.on("close", () => gone.abort());
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    const request = new Request(`http://${incoming.headers.host}${incoming.url}`, {
      method: incoming.method ?? "GET",
      headers: new Headers(
        Object.entries(incoming.headers).flatMap(([name, value]) =>
          typeof value === "string" ? [[name, value] as [string, string]] : [],
        ),
      ),
      ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
      signal: gone.signal,
    });
    void handle(request).then(
      (response) => {
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body === null) {
          outgoing.end();
          return;
        }
        const body = Readable.fromWeb(response.body as never);
        body.on("error", () => outgoing.destroy());
        outgoing.on("close", () => body.destroy());
        body.pipe(outgoing);
      },
      () => outgoing.destroy(),
    );
  });
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  const port = await listen(at);
  const stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    cut: () => server.closeAllConnections(),
    stop,
    start: () => listen(port),
  };
};

export const pause = (millis: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, millis);
  });

/** The error a call throws, as its tag, its reason and its message. */
export const errorOf = async (
  promise: Promise<unknown>,
): Promise<readonly [tag: string, reason: string | undefined, message: string]> => {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, NestError);
    return [error.tag, error.reason, error.message];
  }
  throw new Error("It did not throw.");
};
