// The Antigravity preset, on a fake `agy`: a profile of Nest's own, whose sign-in is never the
// machine's.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, it, vi } from "vite-plus/test";

import { z } from "zod";

import type { Nest } from "@nest/core";
import { pastedCode, signInPage } from "@nest/provider-acp/AntigravityAuth";
import { antigravity } from "../src/acp.ts";
import type { AntigravityOptions } from "../src/acp.ts";
import { createNest, defineTool } from "../src/index.ts";
import { FIXTURES } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

const setUp = (
  env: Readonly<Record<string, string>> = {},
  signInMethod?: AntigravityOptions["signInMethod"],
) => {
  const directory = mkdtempSync(join(tmpdir(), "nest-agy-"));
  const command = join(directory, "agy");
  const log = join(directory, "log");
  const homeDir = join(directory, "home");
  const token = join(homeDir, "antigravity-acp", "antigravity-oauth-token");
  writeFileSync(
    command,
    `#!/bin/sh\nexec '${process.execPath}' '${join(FIXTURES, "fake-agy.ts")}' "$@"\n`,
  );
  chmodSync(command, 0o755);
  writeFileSync(log, "");
  const signIn = () => {
    mkdirSync(join(homeDir, "antigravity-acp"), { recursive: true });
    writeFileSync(token, "token");
  };
  return {
    homeDir,
    token,
    signIn,
    harness: antigravity({ command, homeDir, signInMethod, env: { FAKE_AGY_LOG: log, ...env } }),
    /** The runs of it that were not for its version. */
    runs: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "" && !line.includes('"--version"')),
  };
};
const using = async (
  { harness }: Pick<ReturnType<typeof setUp>, "harness">,
  body: (nest: Nest) => Promise<void>,
) => {
  const nest = await createNest({
    providers: { claude: false, codex: false, pi: false, antigravity: harness },
  });
  try {
    await body(nest);
  } finally {
    await nest.close();
  }
};
const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const phaseIs = (nest: Nest, phase: string) =>
  until(async () => {
    assert.strictEqual((await nest.auth.state("antigravity")).phase, phase);
  });

/** Answers what the sign-in under way asks with a code. */
const answer = async (nest: Nest, code: string) => {
  const { flow = "", interaction } = await nest.auth.state("antigravity");
  await nest.auth.respond("antigravity", {
    flow,
    interaction: interaction?.id ?? "",
    response: { type: "code", code },
  });
};

describe("antigravity()", () => {
  it("does not start without a sign-in of its own, which would be on the machine's", async () => {
    const agy = setUp();
    await using(agy, async (nest) => {
      const [entry] = await nest.catalog();
      assert.deepInclude(entry, { auth: "signed_out", version: "1.6.3" });
      assert.strictEqual(entry?.unavailable?.reason, "signed_out");
      const settled = await (
        await nest.dispatch({ message: "Hi", model: { provider: "antigravity", model: "default" } })
      ).wait();
      assert.strictEqual(settled.status, "failed");
      assert.deepStrictEqual(agy.runs(), []);
    });
  });

  it("signs in by the code of Google's page, runs in its profile, and signs out of it alone", async () => {
    vi.stubEnv("GEMINI_API_KEY", "the-machine's");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "the-machine's");
    const agy = setUp({ FAKE_ACP_CAPS: "{}" });
    await using(agy, async (nest) => {
      await nest.auth.signIn("antigravity");
      await phaseIs(nest, "waiting");
      const asked = (await nest.auth.state("antigravity")).interaction;
      assert.strictEqual(asked?.type, "browser");
      // What cannot be the code is asked for again: `agy` would end the sign-in over it.
      await answer(nest, "https://example.com/?code=4/good");
      await until(async () => {
        const state = await nest.auth.state("antigravity");
        assert.match(state.message ?? "", /That is not the code/);
      });
      await answer(nest, "4/good");
      await phaseIs(nest, "succeeded");
      assert.isTrue(existsSync(agy.token));

      const [entry] = await nest.catalog();
      assert.strictEqual(entry?.auth, "signed_in");
      const settled = await (
        await nest.dispatch({ message: "Hi", model: { provider: "antigravity", model: "default" } })
      ).wait();
      assert.strictEqual(settled.status, "succeeded");
      const last = JSON.parse(agy.runs().at(-1) ?? "{}") as { args: Array<string>; env: object };
      assert.deepStrictEqual(last, {
        args: ["acp", "--gemini-dir", agy.homeDir, "--app-data-dir", "antigravity-acp"],
        env: {
          GEMINI_API_KEY: null,
          GOOGLE_CLOUD_PROJECT: null,
          GEMINI_HOME: agy.homeDir,
          BROWSER: "true",
          DISPLAY: process.env["DISPLAY"] ?? null,
        },
      });

      await nest.auth.signOut("antigravity");
      assert.isFalse(existsSync(agy.token));
      assert.strictEqual((await nest.catalog())[0]?.auth, "signed_out");
    });
  });

  it("ends a sign-in whose code `agy` refuses, and says nothing of the code", async () => {
    const agy = setUp();
    await using(agy, async (nest) => {
      await nest.auth.signIn("antigravity");
      await phaseIs(nest, "waiting");
      await answer(nest, "4/s3cr3t");
      await phaseIs(nest, "failed");
      assert.notInclude(JSON.stringify(await nest.auth.state("antigravity")), "s3cr3t");
    });
  });

  it("gives a tool its input's keys without the quotes Antigravity sends them in", async () => {
    const agy = setUp({ FAKE_ACP_CAPS: "{}" });
    agy.signIn();
    const seen: Array<unknown> = [];
    const tool = defineTool({
      name: "set_options",
      description: "Sets options",
      input: z.object({ options: z.record(z.string(), z.unknown()) }),
      run: async (input) => {
        seen.push(input);
        return "set";
      },
    });
    await using(agy, async (nest) => {
      const run = await nest.dispatch({
        message: `tool:set_options:${JSON.stringify({ options: { '"effort"': "high" } })}`,
        model: { provider: "antigravity", model: "default" },
        tools: [tool],
        access: "full",
      });
      assert.strictEqual((await run.wait()).status, "succeeded");
      assert.deepStrictEqual(seen, [{ options: { effort: "high" } }]);
    });
  });

  it("runs on a key its provider was given, with no sign-in", async () => {
    const agy = setUp({ GEMINI_API_KEY: "its-own" });
    await using(agy, async (nest) => {
      assert.strictEqual((await nest.catalog())[0]?.auth, "signed_in");
      assert.deepInclude(await nest.auth.state("antigravity"), { methods: [], canSignOut: false });
      const settings = readFileSync(join(agy.homeDir, "antigravity-acp", "settings.json"), "utf8");
      assert.deepStrictEqual(JSON.parse(settings), { auth: { type: "gemini-api-key" } });
    });
  });

  it("is signed in the way that was chosen, whatever keys it was given", async () => {
    const agy = setUp({ GEMINI_API_KEY: "a-key" }, "google");
    await using(agy, async (nest) => {
      assert.strictEqual((await nest.catalog())[0]?.unavailable?.reason, "signed_out");
      assert.deepStrictEqual(
        (await nest.auth.state("antigravity")).methods.map(({ id }) => id),
        ["google"],
      );
      agy.signIn();
      assert.strictEqual((await nest.catalog({ refresh: true }))[0]?.auth, "signed_in");
      assert.include(agy.runs().at(-1), '"GEMINI_API_KEY":null');
    });
    const keyed = setUp({ GEMINI_API_KEY: "a-key", GOOGLE_API_KEY: "b" }, "agent-platform");
    await using(keyed, async (nest) => {
      assert.strictEqual((await nest.catalog())[0]?.auth, "signed_in");
      assert.include(keyed.runs().at(-1), '"GEMINI_API_KEY":null');
      const settings = readFileSync(
        join(keyed.homeDir, "antigravity-acp", "settings.json"),
        "utf8",
      );
      assert.deepStrictEqual(JSON.parse(settings), { auth: { type: "agent-platform" } });
    });
    const keyless = setUp({}, "gemini-api-key");
    await using(keyless, async (nest) => {
      const [entry] = await nest.catalog();
      assert.strictEqual(entry?.auth, "signed_out");
      assert.match(entry?.unavailable?.message ?? "", /set GEMINI_API_KEY/);
      assert.deepStrictEqual(keyless.runs(), []);
    });
  });

  it("asks for an update of one that serves some editors only", async () => {
    const agy = setUp({ FAKE_AGY_VERSION: "1.4.9" });
    agy.signIn();
    await using(agy, async (nest) => {
      assert.match((await nest.catalog())[0]?.unavailable?.message ?? "", /update it to 1\.5\.1/);
    });
  });
});

describe("Google's page for Antigravity", () => {
  const address =
    "https://accounts.google.com/o/oauth2/auth?response_type=code&state=s1&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";

  it("is Google's, and comes back to Antigravity", () => {
    assert.deepStrictEqual(signInPage(`  ${address}`), { url: address, state: "s1" });
    for (const other of [
      address.replace("accounts.google.com", "accounts.google.com.example.com"),
      address.replace("antigravity.google", "example.com"),
      address.replace("https://accounts", "http://accounts"),
      `${address}&state=s2`,
      "Open this link in a browser",
    ]) {
      assert.isUndefined(signInPage(other), other);
    }
  });

  it("gives a code, or an address of this sign-in", () => {
    const page = { url: address, state: "s1" };
    const last = "https://antigravity.google/oauth-callback?state=s1&code=4/a";
    assert.strictEqual(pastedCode(page, " 4/0Ab_c-d \n"), "4/0Ab_c-d");
    assert.strictEqual(pastedCode(page, last), last);
    assert.isUndefined(pastedCode(page, last.replace("s1", "s2")));
    assert.isUndefined(pastedCode(page, "https://example.com/?state=s1&code=4/a"));
    assert.isUndefined(pastedCode(page, "4/a\nrm -rf"));
  });
});
