// `nest` as a user runs it, in an empty directory: no config, no agent. Claude Code and Codex are not
// on its PATH; Pi is, as the fake Pi. Each command is a process of its own, so each test has a home
// of its own and they run side by side.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { assert, describe, it } from "vite-plus/test";

import { FAKE_PI } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const start = promisify(execFile);

/** A new home with an empty project in it, and `nest` there: what it prints. */
const install = () => {
  const dir = mkdtempSync(join(tmpdir(), "nest-empty-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  mkdirSync(bin);
  mkdirSync(project);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PI}" "$@"\n`);
  chmodSync(join(bin, "pi"), 0o755);
  return async (...args: Array<string>) => {
    const { stdout } = await start(process.execPath, [BIN, ...args], {
      cwd: project,
      env: {
        HOME: dir,
        PATH: bin,
        FAKE_PI_DIR: dir,
        NODE_COMPILE_CACHE: process.env["NODE_COMPILE_CACHE"],
      },
    });
    return stdout;
  };
};

/** A command that fails, saying so on stderr. */
const rejects = async (command: Promise<string>, said: RegExp) => {
  const failed = await command.then(
    () => undefined,
    (error: unknown) => error as { readonly stderr: string },
  );
  assert.match(failed?.stderr ?? "", said);
};

describe.concurrent("cli with no config", { timeout: 60_000 }, () => {
  it("lists the built-in harnesses, and runs a message on the one that is there", async () => {
    const nest = install();
    const table = await nest("catalog");
    assert.match(table, /^claude \(Claude Code\) {2}unavailable: Claude Code is not installed/m);
    assert.match(table, /^codex \(Codex\) {2}unavailable/m);
    assert.match(table, /^pi \(Pi 1\.8\.0\) {2}available/m);
    assert.match(table, /pi\/anthropic\/claude-haiku {2}Claude Haiku/);
    const entries = JSON.parse(await nest("catalog", "--json")) as Array<{
      name: string;
      available: boolean;
      models: Array<{ id: string }>;
    }>;
    assert.deepStrictEqual(
      entries.map((entry) => [entry.name, entry.available]),
      [
        ["claude", false],
        ["codex", false],
        ["antigravity", false],
        ["pi", true],
      ],
    );
    const said = await nest("run", "hello", "there");
    assert.match(said, /hello there/);
  });

  it("saves a default model, which the next run goes to", async () => {
    const nest = install();
    assert.strictEqual((await nest("model", "get", "--json")).trim(), "null");
    assert.strictEqual(
      (await nest("model", "set", "pi/anthropic/claude-haiku")).trim(),
      "pi/anthropic/claude-haiku",
    );
    assert.strictEqual((await nest("model", "get")).trim(), "pi/anthropic/claude-haiku");
    assert.match(await nest("catalog"), /^saved default: pi\/anthropic\/claude-haiku$/m);
    const ran = JSON.parse(await nest("run", "hello", "--json")) as { model: unknown };
    assert.deepStrictEqual(ran.model, { provider: "pi", model: "anthropic/claude-haiku" });
    await nest("model", "clear");
    assert.strictEqual((await nest("model", "get", "--json")).trim(), "null");
  });

  it("sets providers up, with a secret by its reference alone", async () => {
    const nest = install();
    const added = await nest(
      "provider",
      "add",
      "work",
      "--kind=pi",
      "--home=/work",
      "--env=REGION=eu=1",
      "--secret=TOKEN=env:WORK_TOKEN",
    );
    assert.match(added, /^work \(Pi\) {2}home \/work; env REGION, TOKEN/);
    assert.match(added, /WORK_TOKEN, which is not set/);
    const changed = await nest(
      "provider",
      "set",
      "work",
      "--unset=TOKEN",
      "--unset=home",
      "--label=W",
    );
    assert.strictEqual(changed.trim(), "work (W)  env REGION");
    assert.match(await nest("provider", "disable", "work"), /; off/);
    assert.match(await nest("provider", "order", "pi"), /^pi\n/);
    const listed: Array<{ id: string; env: unknown }> = JSON.parse(
      await nest("provider", "list", "--json"),
    );
    assert.deepStrictEqual(listed.find(({ id }) => id === "work")?.env, {
      REGION: { value: "eu=1" },
    });
    assert.strictEqual((await nest("provider", "remove", "work")).trim(), "removed work");
  });

  it("sets a provider's color, account home, sign-in method and order of models", async () => {
    const nest = install();
    const codex = await nest(
      "provider",
      "add",
      "cx",
      "--kind=codex",
      "--home=/x/shared",
      "--account-home=/x/mine",
      "--arg=-c",
      "--arg=a=b",
      "--color=#10a37f",
      "--model-order=gpt-b",
      "--model-order=gpt-a",
    );
    assert.strictEqual(
      codex.trim(),
      "cx (Codex)  args -c a=b; home /x/shared; account home /x/mine; color #10a37f; models gpt-b, gpt-a",
    );
    const cleared = await nest(
      "provider",
      "set",
      "cx",
      ...["arg", "accountHome", "color", "model-order"].map((name) => `--unset=${name}`),
    );
    assert.strictEqual(cleared.trim(), "cx (Codex)  home /x/shared");
    const agy = await nest("provider", "add", "g", "--kind=antigravity", "--sign-in-method=google");
    assert.match(agy, /signs in by google/);
    const unset = await nest("provider", "set", "g", "--unset=sign-in-method");
    assert.notMatch(unset, /signs in/);
    await nest("provider", "remove", "cx");
    await nest("provider", "remove", "g");
  });

  it("saves a list of models by a name, and tells limits and usage", async () => {
    const nest = install();
    assert.strictEqual((await nest("models", "list", "--json")).trim(), "{}");
    const list = "router: pi/anthropic/claude-haiku";
    assert.strictEqual(
      (await nest("models", "set", "router", "pi/anthropic/claude-haiku")).trim(),
      list,
    );
    assert.strictEqual((await nest("models", "list")).trim(), list);
    await nest("models", "clear", "router");
    assert.strictEqual((await nest("models", "list", "--json")).trim(), "{}");
    assert.match(await nest("limits"), /^pi: /m);
    await nest("limits", "--clear", "all");
    assert.match(await nest("usage", "--since", "7 days"), /^total: [\d,]+ tokens in \d+ run/m);
  });

  it("makes a client's token, lists it without the token, and revokes it", async () => {
    const nest = install();
    const token = (await nest("token", "add", "laptop")).trim();
    assert.match(token, /^nest_[\w-]{43}$/);
    const listed = await nest("token", "ls", "--json");
    assert.notInclude(listed, token);
    const [made] = JSON.parse(listed) as Array<{ id: string; label: string }>;
    assert.strictEqual(made?.label, "laptop");
    await nest("token", "rm", made?.id ?? "");
    assert.strictEqual((await nest("token", "ls", "--json")).trim(), "[]");
  });

  it("says what a client's token lets it do, and which machines it reaches", async () => {
    const nest = install();
    await nest("token", "add", "phone", "--access", "read", "--machine", "all");
    const [made] = JSON.parse(await nest("token", "ls", "--json")) as Array<{
      id: string;
      access?: string;
      machines?: string;
    }>;
    assert.deepInclude(made, { access: "read", machines: "all" });
    assert.match(await nest("token", "ls"), /read {2}phone {2}machines: all/);
    await nest("token", "rm", made?.id ?? "");
    await rejects(nest("token", "add", "x", "--machine", "nowhere"), /no machine nowhere/);
    await rejects(
      nest("machine", "add", "box", "--url", "http://127.0.0.1:1"),
      /box: .*127\.0\.0\.1:1/,
    );
    assert.strictEqual((await nest("machine", "ls", "--json")).trim(), "[]");
  });

  it("refuses nest serve with an empty --token", async () => {
    await rejects(install()("serve", "--host", "0.0.0.0", "--token", ""), /empty/i);
  });
});
