// The console as a Nest serves it (`ui`): the page to anyone at the door, the telemetry it reads to
// a token alone, and nothing of it in a Nest that was not asked for it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as HttpRouter from "effect/http/HttpRouter";
import { afterEach, assert, describe, it } from "vite-plus/test";

import * as Page from "@nest/observability/Page";
import { createNest } from "../../src/index.ts";
import type { NestOptions } from "../../src/index.ts";
import { observability } from "../../src/observability/index.ts";
import { off } from "../serving.ts";

const ending: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(ending.splice(0).map((end) => end()));
});

const HOST = "http://localhost:3000";

const built = () => {
  const root = mkdtempSync(join(tmpdir(), "nest-console-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Nest console</title>");
  writeFileSync(join(root, "assets", "index-abc.js"), "export {};");
  writeFileSync(join(root, "..", "beside.txt"), "not of the page");
  return `${root}/`;
};

const page = (root: string | undefined) => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    Page.routesOf(() => root),
    { disableLogger: true },
  );
  ending.push(dispose);
  return (path: string) => handler(new Request(`${HOST}${path}`));
};

const make = async (options: NestOptions) => {
  const nest = await createNest({ providers: off, ...options });
  ending.push(() => nest.close());
  return (path: string, headers: Readonly<Record<string, string>> = {}) =>
    nest.fetch(new Request(`${HOST}${path}`, { headers }));
};

describe("the console", () => {
  it("is served under a policy that lets it load nothing from elsewhere", async () => {
    const get = page(built());
    const index = await get("/console/");
    assert.strictEqual(index.status, 200);
    assert.match(await index.text(), /Nest console/);
    assert.match(index.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.strictEqual(index.headers.get("cache-control"), "no-cache");

    const script = await get("/console/assets/index-abc.js");
    assert.match(script.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.match(script.headers.get("cache-control") ?? "", /immutable/);
  });

  it("sends whoever leaves out the slash there, by a way that holds behind a path", async () => {
    const response = await page(built())("/console?view=issues");
    assert.strictEqual(response.status, 302);
    assert.strictEqual(response.headers.get("location"), "console/?view=issues");
  });

  it("has only its own files", async () => {
    const get = page(built());
    for (const path of ["nope.js", "../beside.txt", "%2e%2e/beside.txt", "..%2fbeside.txt"]) {
      const response = await get(`/console/${path}`);
      assert.strictEqual(response.status, 404, path);
      await response.text();
    }
  });

  it("says so where it was not built", async () => {
    const response = await page(undefined)("/console/");
    assert.strictEqual(response.status, 503);
    assert.match(await response.text(), /not built/);
  });

  it("needs no token, where what it reads does, and is not there unless asked for", async () => {
    const http = { token: "host-token", ui: true } as const;
    const get = await make({ observability: observability(), http });
    // Whether it was built or not, it is there.
    assert.notInclude([401, 404], (await get("/console/")).status);
    assert.strictEqual((await get("/console/", { host: "evil.example" })).status, 403);
    assert.strictEqual((await get("/telemetry/status")).status, 401);
    // A browser names the page's own origin with its scripts, and with what they change.
    const own = { origin: HOST, host: "localhost:3000" };
    assert.notInclude([401, 403, 404], (await get("/console/", own)).status);
    assert.strictEqual((await get("/telemetry/status", own)).status, 401);
    for (const origin of ["http://localhost:5173", "http://localhost", "https://evil.example"]) {
      assert.strictEqual((await get("/console/", { ...own, origin })).status, 403, origin);
    }

    const without = await make({ observability: observability(), http: { token: "host-token" } });
    assert.strictEqual((await without("/console/")).status, 404);
    assert.strictEqual((await without("/telemetry/status", own)).status, 403);
    const none = await make({ http });
    assert.strictEqual((await none("/console/")).status, 404);
  });
});
