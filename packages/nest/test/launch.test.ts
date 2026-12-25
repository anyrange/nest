// What a person starts Claude Code and Codex with (`launchArgs`), and a Codex account with a home of
// its own (`accountHomeDir`): that the program gets it, and what is refused.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, it, vi } from "vite-plus/test";

import type { Nest } from "@nest/core";
import * as CodexHome from "@nest/provider-acp/CodexHome";
import * as LaunchArgs from "@nest/provider-acp/LaunchArgs";
import { claude, codex } from "../src/acp.ts";
import type { HarnessDefinition } from "../src/acp.ts";
import { createNest } from "../src/index.ts";
import { FAKE_ACP, FIXTURES } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

const folder = () => mkdtempSync(join(tmpdir(), "nest-launch-"));

/** A program that is one of the fixtures, or `script`. */
const program = (script: string) => {
  const path = join(folder(), "program");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};
const fixture = (name: string) =>
  program(`exec '${process.execPath}' '${join(FIXTURES, name)}' "$@"`);

const using = async (
  harnesses: Readonly<Record<string, HarnessDefinition>>,
  body: (nest: Nest) => Promise<void>,
) => {
  const nest = await createNest({
    providers: { claude: false, codex: false, antigravity: false, pi: false, ...harnesses },
  });
  try {
    await body(nest);
  } finally {
    await nest.close();
  }
};

const linesOf = (path: string): ReadonlyArray<string> =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

describe("launch arguments", () => {
  it("are Claude Code's flags, each with its value", () => {
    const given = ["--chrome", "--plugin-dir", "/a", "--plugin-dir=/b", "--betas", "x", "y"];
    assert.deepStrictEqual(LaunchArgs.claudeExtra(given), {
      chrome: null,
      "plugin-dir=/a": null,
      "plugin-dir=/b": null,
      "betas=x": null,
      "betas=y": null,
    });
    assert.isUndefined(LaunchArgs.claudeProblem(given));
  });

  it("are refused where a run or Nest decides", () => {
    for (const args of [
      ["--dangerously-skip-permissions"],
      ["--permission-mode=bypassPermissions"],
      ["--allowedTools", "Bash"],
      ["--settings", "{}"],
      ["--model", "opus"],
      ["--continue"],
      ["-p"],
      ["--output-format=text"],
      ["hello"],
    ]) {
      assert.isString(LaunchArgs.claudeProblem(args), args.join(" "));
    }
    for (const args of [["--listen", "ws://x"], ["--sandbox=x"], ["--help"], ["exec"]]) {
      assert.isString(LaunchArgs.codexProblem(args), args.join(" "));
    }
    assert.isUndefined(LaunchArgs.codexProblem(["-c", "a=b", "--enable", "x"]));
  });
});

describe.skipIf(process.platform === "win32")("claude({ launchArgs })", () => {
  it("reach the program through its adapter, and when it is asked what it is", async () => {
    const log = join(folder(), "log");
    const said = join(folder(), "args");
    const fake = fixture("fake-claude.ts");
    // The real adapter, which starts what stands for `claude`: it notes its arguments, and goes on
    // only where Nest asks it itself.
    const path = program(
      `printf '%s\\n' "$*" >> '${said}'\ncase "$*" in *--replay-user-messages*) exit 1;; esac\nexec '${fake}' "$@"`,
    );
    const launched = claude({
      launchArgs: ["--chrome", "--plugin-dir", "/a b"],
      env: { CLAUDE_CODE_EXECUTABLE: path, FAKE_CLAUDE_LOG: log },
      homeDir: folder(),
    });
    await using({ claude: launched }, async (nest) => {
      assert.isTrue((await nest.catalog())[0]?.available);
      assert.isTrue(linesOf(said).some((line) => line.includes("--chrome --plugin-dir=/a b")));
      const run = await nest.dispatch({
        message: "Hi",
        model: { provider: "claude", model: "default" },
        access: "read",
      });
      await run.wait();
      const session = linesOf(said).find((line) => line.includes("--replay-user-messages"));
      assert.include(session, "--chrome");
      assert.include(session, "--plugin-dir=/a b");
    });
  }, 60_000);

  it("keep it from starting where they are refused, and say so", async () => {
    const fake = fixture("fake-claude.ts");
    const harness = claude({
      launchArgs: ["--resume=x"],
      env: { CLAUDE_CODE_EXECUTABLE: fake },
    });
    await using({ claude: harness }, async (nest) => {
      assert.match((await nest.catalog())[0]?.unavailable?.message ?? "", /--resume/);
      const settled = await (
        await nest.dispatch({ message: "Hi", model: { provider: "claude", model: "default" } })
      ).wait();
      assert.strictEqual(settled.status, "failed");
    });
  });
});

describe.skipIf(process.platform === "win32")("codex({ launchArgs, accountHomeDir })", () => {
  /** An adapter that runs `CODEX_PATH` as the real one does, notes what comes of it, and is the fake. */
  const adapter = (said: string) =>
    program(
      `"$CODEX_PATH" app-server -c own=1 </dev/null >/dev/null\nprintf '%s\\n' "$CODEX_HOME" "$CODEX_SQLITE_HOME" > '${said}'\nexec '${process.execPath}' '${FAKE_ACP}'`,
    );

  it("has codex started with them, by its adapter and when Nest asks it", async () => {
    const log = join(folder(), "log");
    const env = { CODEX_PATH: fixture("fake-codex.ts"), FAKE_CODEX_LOG: log };
    const launchArgs = ["-c", 'note=it\'s "here"'];
    const argsSeen = () =>
      linesOf(log).flatMap((line) => {
        const { args } = JSON.parse(line) as { args?: ReadonlyArray<string> };
        return args === undefined ? [] : [args];
      });
    await using({ codex: codex({ launchArgs, env }) }, async (nest) => {
      assert.isTrue((await nest.catalog())[0]?.available);
      assert.deepInclude(argsSeen(), ["app-server", ...launchArgs]);
      assert.strictEqual((await nest.catalog())[0]?.account?.plan, "ChatGPT Plus");
    });
    const command = adapter(join(folder(), "said"));
    await using({ codex: codex({ launchArgs, env, command }) }, async (nest) => {
      const settled = await (
        await nest.dispatch({ message: "Hi", model: { provider: "codex", model: "default" } })
      ).wait();
      assert.strictEqual(settled.status, "succeeded");
      assert.deepInclude(argsSeen(), ["app-server", "-c", "own=1", ...launchArgs]);
    });
  });

  it("are not repeated in what the catalog says of a codex that fails", async () => {
    const failing = program('case "$*" in *--version*) echo codex-cli 1.0.0;; *) exit 1;; esac');
    const harness = codex({
      launchArgs: ["-c", "key=s3cret"],
      env: { CODEX_PATH: failing },
      homeDir: folder(),
    });
    await using({ codex: harness }, async (nest) => {
      const [entry] = await nest.catalog();
      assert.match(entry?.unavailable?.message ?? "", /with its launch arguments/);
      assert.notInclude(JSON.stringify(entry), "s3cret");
    });
  });

  it("are refused where only the adapter's own codex is there, with why", async () => {
    vi.stubEnv("PATH", "/nowhere");
    vi.stubEnv("HOME", folder());
    vi.stubEnv("CODEX_PATH", undefined);
    const command = adapter(join(folder(), "said"));
    await using({ codex: codex({ launchArgs: ["-c", "a=b"], command }) }, async (nest) => {
      const run = await nest.dispatch({
        message: "Hi",
        model: { provider: "codex", model: "default" },
      });
      assert.match(JSON.stringify(await run.wait()), /only where `codex` is on PATH/);
    });
  });

  it("shares all of a home but the account's sign-in", async () => {
    const root = folder();
    const [homeDir, accountHomeDir] = [join(root, "shared"), join(root, "mine")];
    mkdirSync(homeDir);
    for (const name of ["auth.json", "config.toml", "state_5.sqlite", "models_cache.json"]) {
      writeFileSync(join(homeDir, name), name);
    }
    const said = join(root, "said");
    const env = { CODEX_PATH: fixture("fake-codex.ts") };
    const harness = codex({ homeDir, accountHomeDir, env, command: adapter(said) });
    await using({ codex: harness }, async (nest) => {
      await (
        await nest.dispatch({ message: "Hi", model: { provider: "codex", model: "default" } })
      ).wait();
      assert.deepStrictEqual(linesOf(said), [accountHomeDir, homeDir]);
      assert.strictEqual(
        readlinkSync(join(accountHomeDir, "config.toml")),
        join(homeDir, "config.toml"),
      );
      assert.isTrue(lstatSync(join(accountHomeDir, "sessions")).isSymbolicLink());
      for (const name of ["auth.json", "state_5.sqlite", "models_cache.json"]) {
        assert.isFalse(existsSync(join(accountHomeDir, name)), name);
      }
    });
  });

  it("says why an account's home cannot be one", async () => {
    const root = folder();
    const homeDir = join(root, "shared");
    mkdirSync(homeDir);
    const env = { CODEX_PATH: fixture("fake-codex.ts") };
    await using({ codex: codex({ homeDir, accountHomeDir: homeDir, env }) }, async (nest) => {
      const [entry] = await nest.catalog();
      assert.strictEqual(entry?.unavailable?.reason, "failed");
      assert.match(entry?.unavailable?.message ?? "", /is the home it shares/);
      // Signing out says so too, not that Codex could not.
      const signedOut = await nest.auth.signOut("codex").then(() => "signed out", String);
      assert.match(signedOut, /is the home it shares/);
      const usage = (await nest.usage.limits())[0]?.usage;
      assert.include(usage, { available: false, reason: "failed" });
    });
  });
});

describe.skipIf(process.platform === "win32")("a Codex account's home", () => {
  const homes = () => {
    const root = folder();
    const made = { shared: join(root, "shared"), account: join(root, "mine") };
    mkdirSync(made.shared);
    mkdirSync(made.account);
    writeFileSync(join(made.shared, "config.toml"), "shared");
    return made;
  };

  it("is refused, and left as it was, where it has things of its own", () => {
    const { shared, account } = homes();
    writeFileSync(join(account, "config.toml"), "mine");
    assert.match(CodexHome.prepare({ shared, account }) ?? "", /is there already/);
    assert.strictEqual(readFileSync(join(account, "config.toml"), "utf8"), "mine");
    assert.isFalse(existsSync(join(account, "sessions")));
    rmSync(join(account, "config.toml"));
    // A link of the person's to somewhere else is theirs too.
    symlinkSync(join(shared, "elsewhere"), join(account, "config.toml"));
    assert.match(CodexHome.prepare({ shared, account }) ?? "", /is there already/);
  });

  it("is refused with a linked sign-in, and within the other", () => {
    const { shared, account } = homes();
    symlinkSync(join(shared, "auth.json"), join(account, "auth.json"));
    assert.match(CodexHome.problem({ shared, account }) ?? "", /is a link/);
    assert.match(
      CodexHome.problem({ shared, account: join(shared, "mine") }) ?? "",
      /within the other/,
    );
    symlinkSync(shared, join(account, "same"));
    assert.match(
      CodexHome.problem({ shared, account: join(account, "same") }) ?? "",
      /is the home it shares/,
    );
  });

  it("goes over to another shared home, and keeps a file Codex wrote in place of its link", () => {
    const { shared, account } = homes();
    writeFileSync(join(account, "auth.json"), "signed in");
    assert.isUndefined(CodexHome.prepare({ shared, account }));
    assert.isUndefined(CodexHome.prepare({ shared, account }));
    rmSync(join(account, "config.toml"));
    writeFileSync(join(account, "config.toml"), "mine");
    // Codex made it here first, and in the shared home later.
    mkdirSync(join(account, ".tmp"));
    const other = join(shared, "..", "other");
    mkdirSync(join(other, ".tmp"), { recursive: true });
    writeFileSync(join(other, "config.toml"), "other");
    assert.isUndefined(CodexHome.prepare({ shared: other, account }));
    assert.strictEqual(readlinkSync(join(account, "sessions")), join(other, "sessions"));
    assert.strictEqual(readFileSync(join(account, "config.toml"), "utf8"), "mine");
    assert.strictEqual(readFileSync(join(account, "auth.json"), "utf8"), "signed in");
  });
});
