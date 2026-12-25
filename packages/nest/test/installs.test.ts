// Installing and updating the programs providers run, and adding agents from the registry of them.
// No test reaches a network or a package manager: the registry, the downloads and what is run are
// given.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, assert, describe, it, vi } from "vite-plus/test";

import type { Nest, NestError, NestOptions } from "@nest/core";
import type { Discovery } from "@nest/core/Harness";
import * as Installs from "@nest/core/Installs";
import type { Program, Registry } from "@nest/core/Providers";
import { acpRegistry } from "@nest/provider-acp/Registry";
import { createNest } from "../src/index.ts";
import { registry as builtInRegistry } from "../src/Builtins.ts";
import { installOf, program, shownOf, spawnOf, TOOLS, updateOf } from "../src/Programs.ts";
import { scripted } from "../src/testing.ts";

const temporary = () => mkdtempSync(join(tmpdir(), "nest-installs-"));

const message = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("It did not reject.");
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the registry of ACP agents", () => {
  const here = `${process.platform}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
  const PROGRAM = "#!/bin/sh\n";
  const sum = createHash("sha256").update(PROGRAM).digest("hex");
  const build = (version: string, changes: Readonly<Record<string, string>> = {}) => ({
    id: "acme-acp",
    name: "Acme",
    version,
    distribution: {
      binary: {
        [here]: {
          archive: `https://example.com/${version}/agent`,
          cmd: "./bin/agent",
          args: ["acp"],
          sha256: sum,
          ...changes,
        },
      },
    },
  });
  const agents = [
    {
      id: "auggie",
      name: "Auggie CLI",
      version: "1.0.0",
      distribution: { npx: { package: "@augmentcode/auggie@1.0.0", args: ["--acp"] } },
    },
    {
      id: "fast",
      name: "fast-agent",
      distribution: { uvx: { package: "fast-agent-acp==1", args: ["-x"], env: { A: "1" } } },
    },
    {
      id: "nowhere",
      name: "Nowhere",
      distribution: { binary: { "plan9-mips": { archive: "https://example.com/x", cmd: "./x" } } },
    },
    { id: "../../etc", name: "Out", distribution: {} },
    { id: "broken" },
  ];
  const of = (dir: string, ...more: ReadonlyArray<object>) =>
    acpRegistry({ dir, read: async () => JSON.stringify({ agents: [...agents, ...more] }) });
  const serve = () => {
    const asked: Array<string> = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(PROGRAM);
    });
    return asked;
  };

  it("lists what there is, without what it cannot read, and what each is run by", async () => {
    assert.deepStrictEqual(
      (await of(temporary()).list()).map(({ id, by }) => [id, by]),
      [
        ["auggie", "npx"],
        ["fast", "uvx"],
        ["nowhere", undefined],
      ],
    );
  });

  it("runs a package at the version the registry has", async () => {
    const registry = of(temporary());
    const { command, args } = (await registry.resolve("auggie")) ?? {};
    assert.deepStrictEqual([command, args], ["npx", ["-y", "@augmentcode/auggie@1.0.0", "--acp"]]);
    const fast = await registry.resolve("fast");
    assert.deepStrictEqual([fast?.command, fast?.args], ["uvx", ["fast-agent-acp==1", "-x"]]);
    assert.deepStrictEqual(fast?.env, { A: "1" });
    assert.isUndefined(await registry.resolve("ghost"));
    assert.match(await message(registry.resolve("nowhere")), /no build for this machine/);
  });

  it("downloads a program once, keeps the version before, and takes all of it away", async () => {
    const dir = temporary();
    const asked = serve();
    const at = (version: string) => join(dir, "acme-acp", version, "bin", "agent");
    const found = await of(dir, build("1.0.0")).resolve("acme-acp");
    assert.deepStrictEqual([found?.command, found?.args], [at("1.0.0"), ["acp"]]);
    assert.strictEqual(readFileSync(at("1.0.0"), "utf8"), PROGRAM);
    await of(dir, build("1.0.0")).resolve("acme-acp");
    assert.lengthOf(asked, 1);
    await of(dir, build("2.0.0")).resolve("acme-acp");
    assert.isTrue(existsSync(at("1.0.0")));
    const registry = of(dir, build("3.0.0"));
    await registry.resolve("acme-acp");
    assert.deepStrictEqual(
      ["1.0.0", "2.0.0", "3.0.0"].map((version) => existsSync(at(version))),
      [false, true, true],
    );
    // One that another provider still runs stays too, however old.
    await of(dir, build("4.0.0")).resolve("acme-acp", [at("2.0.0")]);
    await of(dir, build("5.0.0")).resolve("acme-acp", [at("2.0.0")]);
    assert.deepStrictEqual(
      ["2.0.0", "3.0.0", "4.0.0", "5.0.0"].map((version) => existsSync(at(version))),
      [true, false, true, true],
    );
    await registry.remove?.("acme-acp");
    assert.isFalse(existsSync(join(dir, "acme-acp")));
  });

  it.skipIf(process.platform === "win32")("says which program it needs to unpack one", async () => {
    const dir = temporary();
    serve();
    vi.stubEnv("PATH", "/nowhere");
    const zipped = of(dir, build("1.0.0", { archive: "https://example.com/agent.zip" }));
    assert.match(await message(zipped.resolve("acme-acp")), /unpacked: unzip is not installed/);
  });

  it("keeps nothing of a download that is not what it says, or would be outside its folder", async () => {
    const dir = temporary();
    serve();
    const wrong = of(dir, build("1.0.0", { sha256: "0".repeat(64) }));
    assert.match(await message(wrong.resolve("acme-acp")), /not what the registry says/);
    const outside = of(dir, build("1.0.0", { cmd: "../../../agent" }));
    assert.match(await message(outside.resolve("acme-acp")), /outside its folder/);
    const plain = of(dir, build("1.0.0", { archive: "http://example.com/agent" }));
    assert.match(await message(plain.resolve("acme-acp")), /not at a safe address/);
    assert.isFalse(existsSync(join(dir, "acme-acp")));
  });
});

describe("a provider's program", () => {
  const { claude, codex, antigravity, pi } = TOOLS;
  const module = `lib/node_modules/${codex.npm}/bin/codex.js`;

  it("is updated by what installed it, and left alone where that is not known", () => {
    const step = (origin: string, tool = codex) => {
      const found = updateOf(tool, "/bin/it", origin);
      return found === undefined ? undefined : [found.command, ...found.args].join(" ");
    };
    assert.strictEqual(
      step("/home/a/.local/share/claude/versions/2.1.0", claude),
      "/bin/it update",
    );
    assert.strictEqual(step("/opt/homebrew/Caskroom/codex/0.1/codex"), "brew upgrade --cask codex");
    assert.strictEqual(step("/opt/homebrew/Cellar/codex/0.1/bin/codex"), "brew upgrade codex");
    assert.strictEqual(step(`/usr/local/${module}`), "npm install --global @openai/codex@latest");
    assert.strictEqual(
      step(`/home/a/.local/share/pnpm/global/5/node_modules/@openai/codex/bin/codex.js`),
      "pnpm add --global @openai/codex@latest",
    );
    assert.strictEqual(
      step(`/home/a/.bun/install/global/node_modules/@openai/codex/bin/codex.js`),
      "bun add --global @openai/codex@latest",
    );
    assert.isUndefined(step("/work/app/node_modules/@openai/codex/bin/codex.js"));
    assert.isUndefined(step("/usr/bin/codex"));
    assert.strictEqual(step("/home/a/.local/bin/agy", antigravity), "/bin/it update");
    assert.isUndefined(step("/usr/bin/agy", antigravity));
  });

  it("is installed as its maker says to, or by npm", () => {
    assert.include(installOf(claude).args.at(-1), "claude.ai/install");
    assert.include(installOf(antigravity).args.at(-1), "antigravity.google/cli/install");
    assert.deepStrictEqual(installOf(pi).args, [
      "install",
      "--global",
      "@earendil-works/pi-coding-agent@latest",
    ]);
  });

  it("says in the error what a person can run, and never replaces a command they gave", async () => {
    const bin = join(temporary(), "lib", "node_modules", "@openai", "codex", "bin");
    mkdirSync(bin, { recursive: true });
    const path = join(bin, "codex");
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    const ran: Array<string> = [];
    const of = (fails: boolean) =>
      program(codex, {
        run: async ({ command, args }) => {
          ran.push([command, ...args].join(" "));
          if (fails) {
            throw new Error("EACCES");
          }
        },
        read: async (url) => (url.includes("registry.npmjs.org") ? '{"version":"9.9.9"}' : ""),
      });
    await of(false).install(path);
    assert.deepStrictEqual(ran, ["npm install --global @openai/codex@latest"]);
    assert.strictEqual(await of(false).latest(path), "9.9.9");
    assert.match(
      await message(of(true).install(path)),
      /could not be updated\. Run it yourself to see why: npm install --global/,
    );
    assert.match(await message(of(false).install("/no/such/codex")), /There is no program at/);
    assert.lengthOf(ran, 2);
    assert.strictEqual(await of(false).manual?.(path), "npm install --global @openai/codex@latest");
    assert.isUndefined(await of(false).manual?.("/no/such/codex"));
  });

  it("is started by cmd.exe where it is a .cmd, as npm is on Windows", async () => {
    const step = { command: String.raw`C:\Program Files\nodejs\npm.cmd`, args: ["install", "it"] };
    assert.deepStrictEqual(spawnOf(step), {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `""${step.command}" "install" "it""`],
      verbatim: true,
    });
    assert.include(spawnOf({ command: "/bin/npm", args: [] }), { command: "/bin/npm" });
    // The script npm puts there on Windows names the file it runs from its own folder.
    const path = join(temporary(), "npm", "codex");
    mkdirSync(dirname(path));
    writeFileSync(path, `"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`);
    chmodSync(path, 0o755);
    const host = { run: async () => {}, read: async () => undefined };
    assert.strictEqual(
      await program(codex, host).manual?.(path),
      "npm install --global @openai/codex@latest",
    );
  });

  it("is told of by the name a terminal finds it by, else by its path", () => {
    const dir = temporary();
    const path = join(dir, "agy");
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    const step = { command: path, args: ["update"] };
    vi.stubEnv("PATH", "/nowhere");
    assert.strictEqual(shownOf(antigravity, step, path), `${path} update`);
    vi.stubEnv("PATH", dir);
    assert.strictEqual(shownOf(antigravity, step, path), "agy update");
    assert.include(shownOf(claude, installOf(claude), undefined), "claude.ai/install");
  });

  it("reads the newest Antigravity from its maker, who has it on no package manager", async () => {
    const path = join(temporary(), ".local", "bin", "agy");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    const asked: Array<string> = [];
    const agy = program(antigravity, {
      run: async () => {},
      read: async (url) => {
        asked.push(url);
        return '{"version":"1.6.4","url":"https://example.com"}';
      },
    });
    assert.strictEqual(await agy.latest(path), "1.6.4");
    assert.match(asked.join(" "), /^https:\/\/antigravity-cli-auto-updater[^ ]*\.json$/);
  });

  it("is newer by its numbers alone", () => {
    assert.isTrue(Installs.isNewer("2.1.10", "2.1.9 (Claude Code)"));
    assert.isTrue(Installs.isNewer("1.1", "1.0.9"));
    assert.isFalse(Installs.isNewer("1.0.0", "v1.0"));
    assert.isFalse(Installs.isNewer("0.9", "1.0"));
  });
});

describe("the registry with the built-in harnesses", () => {
  it("does not offer another build of what Nest runs itself", async () => {
    const distribution = { npx: { package: "it@1" } };
    const agents = ["claude-acp", "codex-acp", "antigravity-acp", "pi-acp", "goose"].map((id) => ({
      id,
      name: id,
      distribution,
    }));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ agents })));
    const registry = builtInRegistry();
    assert.deepStrictEqual(
      (await registry.list()).map(({ id }) => id),
      ["goose"],
    );
    assert.match(await message(registry.resolve("antigravity-acp")), /has antigravity built in/);
  });
});

describe("nest.providers.install and the registry", () => {
  /** A kind whose program is at `state.version`, and none where it is not installed. */
  const fake = () => {
    const state = { version: undefined as string | undefined, fails: false };
    const own: Program = {
      latest: async () => "2.0.0",
      manual: async () => "fake update",
      install: async () => {
        if (state.fails) {
          throw new Error("Fake could not be installed. Run it yourself: fake");
        }
        state.version = "2.0.0";
      },
    };
    const kind = {
      label: "Fake",
      fields: ["home"] as const,
      program: own,
      make: () =>
        scripted(async () => "x", {
          discovery: (): Discovery =>
            state.version === undefined
              ? {
                  installed: false,
                  auth: "unknown",
                  models: [],
                  source: "none",
                  unavailable: { reason: "not_installed", message: "It is not installed." },
                }
              : {
                  installed: true,
                  auth: "signed_in",
                  models: [],
                  source: "none",
                  version: state.version,
                },
        }).harness,
    };
    return { state, kind };
  };
  /** A registry with one agent, at the version that is set. */
  const registryOf = () => {
    const state = {
      version: "1.0.0",
      removed: [] as Array<string>,
      inUse: [] as ReadonlyArray<string>,
    };
    const agent = () => ({
      id: "acme-acp",
      name: "Acme",
      version: state.version,
      by: "npx" as const,
    });
    const registry: Registry = {
      list: async () => [agent()],
      resolve: async (id, inUse = []) => {
        state.inUse = inUse;
        return id === "acme-acp"
          ? { agent: agent(), command: "agent", args: [state.version], env: { MODE: "acp" } }
          : undefined;
      },
      remove: async (id) => {
        state.removed.push(id);
      },
    };
    return { state, registry };
  };
  const acp = {
    label: "ACP agent",
    fields: ["command", "args", "env"] as const,
    make: () => scripted(async () => "x").harness,
  };
  const using = async (options: NestOptions, body: (nest: Nest) => Promise<void>) => {
    const nest = await createNest({
      harnesses: { claude: false, codex: false, antigravity: false, pi: false },
      ...options,
    });
    try {
      await body(nest);
    } finally {
      await nest.close();
    }
  };
  const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 20 });

  it("installs what is not there, for every account of it, and says what is newer", async () => {
    const { state, kind } = fake();
    await using({ providerKinds: { fake: kind } }, async (nest) => {
      await nest.providers.add("a", { kind: "fake" });
      await nest.providers.add("b", { kind: "fake", home: "/b" });
      const before = await nest.providers.page();
      assert.deepStrictEqual(
        before.providers.map(({ status, canInstall, installCommand }) => [
          status,
          canInstall,
          installCommand,
        ]),
        [
          ["not_installed", true, "fake update"],
          ["not_installed", true, "fake update"],
        ],
      );
      const after = await nest.providers.save({ type: "install", id: "a" });
      assert.deepStrictEqual(
        after.providers.map(({ status, version, installCommand }) => [
          status,
          version,
          installCommand,
        ]),
        [
          ["ready", "2.0.0", undefined],
          ["ready", "2.0.0", undefined],
        ],
      );
      // One that is behind: the newest version is read meanwhile, and told of.
      state.version = "1.0.0";
      await nest.providers.check("a");
      await until(async () => {
        assert.strictEqual((await nest.providers.page()).providers[0]?.update, "2.0.0");
      });
      state.fails = true;
      const error = await nest.providers
        .install("a")
        .catch((error_: unknown) => error_ as NestError);
      assert.deepInclude(error, {
        reason: "install_failed",
        message: "Fake could not be installed. Run it yourself: fake",
      });
    });
  });

  it("adds an agent by a short name that is free, updates it, and cleans up after the last", async () => {
    const { state, registry } = registryOf();
    await using({ providerKinds: { acp }, providerRegistry: registry }, async (nest) => {
      assert.deepStrictEqual(
        (await nest.providers.registry()).map(({ id }) => id),
        ["acme-acp"],
      );
      const added = await nest.providers.addFromRegistry("acme-acp");
      assert.deepInclude(added, {
        id: "acme",
        label: "Acme",
        command: "agent",
        args: ["1.0.0"],
        from: { agent: "acme-acp", version: "1.0.0" },
      });
      const page = await nest.providers.save({
        type: "add-from-registry",
        agent: "acme-acp",
      });
      assert.deepStrictEqual(
        page.providers.map(({ id }) => id),
        ["acme", "acme-2"],
      );
      await nest.providers.update("acme", { env: { MODE: "mine" } });
      state.version = "1.1.0";
      const updated = await nest.providers.install("acme");
      assert.deepStrictEqual(updated.args, ["1.1.0"]);
      assert.deepStrictEqual(state.inUse, ["agent", "agent"]);
      assert.deepStrictEqual(updated.env, { MODE: { value: "mine" } });
      await nest.providers.remove("acme");
      assert.deepStrictEqual(state.removed, []);
      await nest.providers.remove("acme-2");
      assert.deepStrictEqual(state.removed, ["acme-acp"]);
      assert.match(await message(nest.providers.addFromRegistry("ghost")), /has no agent ghost/);
    });
  });

  it("is on Nest's routes with `manage`, and not without a registry", async () => {
    const { registry } = registryOf();
    const headers = { authorization: "Bearer t", "content-type": "application/json" };
    const ask = (nest: Nest, method: string, path: string) =>
      nest.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers,
          ...(method === "GET" ? {} : { body: "{}" }),
        }),
      );
    const http = { token: "t", manage: true };
    const { kind } = fake();
    const kinds = { acp, fake: kind };
    await using({ http, providerKinds: kinds, providerRegistry: registry }, async (nest) => {
      assert.include(
        await (await ask(nest, "GET", "/provider-registry")).text(),
        '"id":"acme-acp"',
      );
      assert.strictEqual((await ask(nest, "POST", "/provider-registry/acme-acp")).status, 201);
      assert.strictEqual((await ask(nest, "POST", "/provider-registry/ghost")).status, 404);
      await nest.providers.add("a", { kind: "fake" });
      assert.strictEqual((await ask(nest, "POST", "/providers/a/install")).status, 200);
      assert.strictEqual((await ask(nest, "POST", "/providers/nope/install")).status, 404);
    });
    await using({ http, providerKinds: kinds, providerRegistry: false }, async (nest) => {
      assert.deepStrictEqual(await nest.providers.registry(), []);
      assert.strictEqual((await ask(nest, "POST", "/provider-registry/acme-acp")).status, 404);
    });
    await using({ http: { token: "t" }, providerRegistry: registry }, async (nest) => {
      assert.strictEqual((await ask(nest, "GET", "/provider-registry")).status, 404);
    });
  });
});
