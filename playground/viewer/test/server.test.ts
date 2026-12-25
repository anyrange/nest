// The page as a service: its files under its policy, and of the Nest the telemetry alone, asked with
// the reader's token.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request as ask } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createViewer } from "../server.ts";

const open: Array<Server> = [];
afterEach(() => {
  for (const server of open.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

const listen = async (server: Server) => {
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  open.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const built = () => {
  const root = mkdtempSync(join(tmpdir(), "nest-viewer-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Telemetry</title>");
  writeFileSync(join(root, "assets", "index-abc.js"), "export {}");
  return root;
};

/** A Nest behind `/box`, and a viewer of it. */
const viewer = async () => {
  const asked: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }> =
    [];
  const ended: Array<string> = [];
  const nest = await listen(
    createServer((request, response) => {
      const url = request.url ?? "";
      const got = { url, method: request.method ?? "", headers: request.headers, body: "" };
      asked.push(got);
      request.on("data", (chunk: Buffer) => {
        got.body += chunk.toString();
      });
      if (url.endsWith("/stream")) {
        response.once("close", () => ended.push(url));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: one\n\n");
        return;
      }
      const known = request.headers.authorization === "Bearer read";
      response.writeHead(known ? 200 : 401, {
        "content-type": "application/json",
        "set-cookie": "a=b",
      });
      response.end(JSON.stringify(known ? { items: [] } : { error: "Unauthorized" }));
    }),
  );
  const url = await listen(createViewer({ nest: `${nest}/box`, root: built() }));
  return { url, nest, asked, ended };
};

/** The status of a request whose path is sent as it is, which `fetch` would tidy. */
const raw = (url: string, path: string) =>
  new Promise<number | undefined>((done, failed) => {
    ask(url, { path }, (response) => {
      response.resume();
      done(response.statusCode);
    })
      .on("error", failed)
      .end();
  });

describe("the viewer's server", () => {
  it("serves the page to anyone, under its policy, and no file but its own", async () => {
    const { url, asked } = await viewer();
    const index = await fetch(`${url}/?view=issues`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("<title>Telemetry</title>");
    expect(index.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    const script = await fetch(`${url}/assets/index-abc.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    for (const path of ["/nope.js", "/../package.json", "/assets/../../server.ts", "/runs"]) {
      expect(await raw(url, path), path).toBe(404);
    }
    expect(asked).toEqual([]);
  });

  it("asks the Nest with the reader's token, and tells it of no origin", async () => {
    const { url, asked } = await viewer();
    const got = await fetch(`${url}/telemetry/spans?limit=1`, {
      headers: { authorization: "Bearer read", origin: "http://elsewhere", cookie: "c=d" },
    });
    expect(await got.json()).toEqual({ items: [] });
    expect(got.headers.get("set-cookie")).toBeNull();
    expect(asked[0]?.url).toBe("/box/telemetry/spans?limit=1");
    expect(asked[0]?.headers).not.toHaveProperty("origin");
    expect(asked[0]?.headers).not.toHaveProperty("cookie");
    expect((await fetch(`${url}/telemetry/spans`)).status).toBe(401);
    await fetch(`${url}/telemetry/scores`, {
      method: "POST",
      headers: { authorization: "Bearer read", "content-type": "application/json" },
      body: '{"name":"good"}',
    });
    expect(asked.at(-1)).toMatchObject({ method: "POST", body: '{"name":"good"}' });
  });

  it("reaches nothing of the Nest but its telemetry", async () => {
    const { url, asked } = await viewer();
    for (const path of [
      "/telemetry/../dispatch",
      "/telemetry/%2e%2e/dispatch",
      "/telemetry/..%5cdispatch/../../runs",
      "/telemetry",
      "//evil.example/telemetry/",
    ]) {
      expect(await raw(url, path), path).toBe(404);
    }
    expect((await fetch(`${url}/telemetry/spans`, { method: "DELETE" })).status).toBe(405);
    expect(asked).toEqual([]);
  });

  it("passes a stream on as it is written, and ends it once the reader is gone", async () => {
    const { url, ended } = await viewer();
    const controller = new AbortController();
    const response = await fetch(`${url}/telemetry/stream`, { signal: controller.signal });
    const first = await response.body?.getReader().read();
    expect(new TextDecoder().decode(first?.value)).toBe("data: one\n\n");
    controller.abort();
    await expect.poll(() => ended).toEqual(["/box/telemetry/stream"]);
  });

  it("says that the Nest does not answer", async () => {
    const gone = createServer();
    const nest = await listen(gone);
    await new Promise((done) => {
      gone.close(done);
    });
    const url = await listen(createViewer({ nest, root: built() }));
    const response = await fetch(`${url}/telemetry/status`);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: `The Nest at ${nest} does not answer.` });
  });
});
