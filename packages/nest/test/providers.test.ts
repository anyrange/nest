// The providers a person sets up (`nest.providers`), kept in the store: more of a kind, how each
// runs, its secrets by reference, which are off, their order, and what of their models is shown.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import * as Schema from "effect/Schema";
import { assert, describe, it } from "vite-plus/test";

import type { DispatchOptions, Nest, NestError, NestOptions, SettingsChange } from "@nest/core";
import type { Discovery } from "@nest/core/Harness";
import type { Connection, KindDefinition } from "@nest/core/Providers";
import { createNest, secret } from "../src/index.ts";
import { ProvidersPage } from "../src/schemas.ts";
import { sqlite } from "../src/storage/sqlite.ts";
import { scripted } from "../src/testing.ts";
import { FAKE_ACP } from "./helpers.ts";
import { untilWithin } from "./plain.ts";

const listing = (account: string | undefined, ...models: Array<string>): Discovery => ({
  installed: true,
  auth: "signed_in",
  ...(account === undefined ? {} : { account: { email: account, plan: "max" } }),
  models: models.map((id) => ({ id, label: id, options: [] })),
  source: "listing",
});

/** A kind that takes every setting there is, with its own words and its own refusal. */
const wholeKind = (made: Array<Connection> = []): KindDefinition => ({
  ...kindOf(made),
  fields: ["command", "args", "home", "accountHome", "signInMethod", "env"],
  form: [
    { field: "home", label: "Home", placeholder: "~/.fake" },
    {
      field: "signInMethod",
      label: "Sign-in method",
      options: [
        { id: "google", label: "Google" },
        { id: "key", label: "A key" },
      ],
    },
  ],
  check: async ({ home, accountHome }) =>
    accountHome !== undefined && accountHome === home ? "They are one home." : undefined,
});

/** A kind whose harness says how it was made: its home, and what is in its environment. */
const kindOf = (made: Array<Connection> = []): KindDefinition => ({
  label: "Fake",
  fields: ["command", "home", "env"],
  make: (connection) => {
    made.push(connection);
    const { command = "fake", home = "-", env = {} } = connection;
    return scripted(async () => `${command} ${home} ${JSON.stringify(env)}`, {
      label: "Fake",
      discovery: listing(`${home}@example.com`, "one", "two"),
    }).harness;
  },
});

const off = { claude: false, codex: false, antigravity: false, pi: false } as const;

const text = async (nest: Nest, options: DispatchOptions) => {
  const settled = await (await nest.dispatch(options)).wait();
  return settled.status === "succeeded" ? settled.text : settled.status;
};
const failure = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    const { reason, message } = error as NestError;
    return `${reason}: ${message}`;
  }
  throw new Error("It did not reject.");
};

const keychain = () => {
  const kept = new Map<string, string>();
  return {
    kept,
    secrets: {
      get: async (reference: string) => kept.get(reference),
      set: async (reference: string, value: string) => {
        kept.set(reference, value);
      },
      remove: (reference: string) => {
        kept.delete(reference);
      },
    },
  };
};

const file = () => join(mkdtempSync(join(tmpdir(), "nest-providers-")), "nest.db");

const using = async (options: NestOptions, body: (nest: Nest) => Promise<void>) => {
  const nest = await createNest({
    harnesses: off,
    providerKinds: { fake: kindOf() },
    ...options,
  });
  try {
    await body(nest);
  } finally {
    await nest.close();
  }
};

describe("nest.providers", () => {
  it("adds one of a kind, which runs by its name, here and the next time", async () => {
    const storage = file();
    await using({ storage: sqlite(storage) }, async (nest) => {
      const added = await nest.providers.add("work", { kind: "fake", home: "/work" });
      assert.deepStrictEqual(added, {
        id: "work",
        kind: "fake",
        source: "added",
        enabled: true,
        fields: ["command", "home", "env"],
        label: "Fake",
        env: {},
        hiddenModels: [],
        customModels: [],
        home: "/work",
      });
      await nest.providers.add("home", { kind: "fake", label: "Mine", home: "/home" });
      assert.strictEqual(await text(nest, { message: "x", model: "work" }), "fake /work {}");
      assert.strictEqual(await text(nest, { message: "x", model: "home/one" }), "fake /home {}");
      const [work, home] = await nest.catalog();
      assert.deepInclude(work, { name: "work", label: "Fake", kind: "fake" });
      assert.strictEqual(work?.account?.email, "/work@example.com");
      assert.deepInclude(home, { name: "home", label: "Mine" });
    });
    await using({ storage: sqlite(storage) }, async (nest) => {
      assert.deepStrictEqual(await nest.harnesses.names(), ["work", "home"]);
      assert.strictEqual(await text(nest, { message: "x", model: "work" }), "fake /work {}");
      await nest.providers.remove("work");
      assert.deepStrictEqual(await nest.harnesses.names(), ["home"]);
      assert.match(await failure(nest.dispatch({ message: "x", model: "work" })), /harness "work"/);
    });
  });

  it("is changed, switched off and on, and put in order, each run as the store says then", async () => {
    await using({}, async (nest) => {
      for (const id of ["a", "b"]) {
        await nest.providers.add(id, { kind: "fake" });
      }
      await nest.providers.update("a", { command: "other", env: { REGION: "eu" } });
      assert.strictEqual(await text(nest, { message: "x", model: "a" }), 'other - {"REGION":"eu"}');
      const cleared = await nest.providers.update("a", { command: null, env: { REGION: null } });
      assert.notProperty(cleared, "command");
      assert.strictEqual(await text(nest, { message: "x", model: "a" }), "fake - {}");
      // The first in order is what a dispatch that names no model runs on.
      await nest.providers.update("b", { home: "/b" });
      await nest.providers.reorder(["b"]);
      assert.deepStrictEqual(await nest.harnesses.names(), ["b", "a"]);
      assert.strictEqual(await text(nest, { message: "x" }), "fake /b {}");
      assert.isFalse((await nest.providers.disable("b")).enabled);
      assert.deepStrictEqual(await nest.harnesses.names(), ["a"]);
      assert.strictEqual(await text(nest, { message: "x" }), "fake - {}");
      assert.isUndefined(await nest.providers.check("b"));
      await nest.providers.enable("b");
      assert.deepStrictEqual(
        (await nest.providers.list()).map(({ id, enabled }) => [id, enabled]),
        [
          ["b", true],
          ["a", true],
        ],
      );
      assert.strictEqual((await nest.providers.check("b"))?.name, "b");
    });
  });

  it("goes over a built-in one, which is as it was once that is taken away", async () => {
    await using(
      {
        harnesses: { codex: false, antigravity: false, pi: false },
        providerKinds: { claude: kindOf() },
      },
      async (nest) => {
        const [builtin] = await nest.providers.list();
        assert.deepInclude(builtin, { id: "claude", source: "built-in", kind: "claude" });
        await nest.providers.update("claude", { home: "/other" });
        assert.strictEqual(await text(nest, { message: "x", model: "claude" }), "fake /other {}");
        // One that was added comes after those that were there, and a built-in one stays one.
        await nest.providers.add("more", { kind: "claude" });
        assert.deepStrictEqual(await nest.harnesses.names(), ["claude", "more"]);
        await nest.providers.disable("claude");
        assert.deepStrictEqual(await nest.harnesses.names(), ["more"]);
        await nest.providers.remove("claude");
        assert.deepStrictEqual(await nest.harnesses.names(), ["claude", "more"]);
        assert.notProperty((await nest.providers.list())[0], "home");
      },
    );
  });

  it("leaves one the host gave in code as it is, but for what is shown of it", async () => {
    const mine = scripted(async () => "mine", { discovery: listing(undefined, "one") }).harness;
    await using({ harnesses: { ...off, mine } }, async (nest) => {
      assert.match(
        await failure(nest.providers.update("mine", { command: "x" })),
        /^invalid: mine is set up in the host's code/,
      );
      await nest.providers.update("mine", { label: "Ours", hiddenModels: ["one"] });
      const [entry] = await nest.catalog();
      assert.strictEqual(entry?.label, "Ours");
      assert.isTrue(entry?.models[0]?.hidden);
      assert.deepInclude((await nest.providers.list())[0], { source: "code", fields: [] });
      // The host replaces it, and what a person set is still over it.
      await nest.harnesses.set("mine", scripted(async () => "another").harness);
      assert.strictEqual(await text(nest, { message: "x", model: "mine" }), "another");
      assert.strictEqual((await nest.catalog())[0]?.label, "Ours");
    });
  });

  it("hides models, takes ones its harness does not list, and says what a model holds", async () => {
    const harness = scripted(
      async (turn) => {
        turn.emit({ type: "usage", contextUsed: 10, contextSize: 200_000 });
        return turn.model ?? "?";
      },
      { discovery: listing(undefined, "one", "two") },
    ).harness;
    await using({ harnesses: { ...off, mine: harness } }, async (nest) => {
      assert.match(await failure(nest.dispatch({ message: "x", model: "mine/new" })), /new/);
      await nest.providers.update("mine", {
        hiddenModels: ["two"],
        customModels: [{ id: "new", label: "New" }],
      });
      assert.strictEqual(await text(nest, { message: "x", model: "mine/new" }), "new");
      // A hidden one still runs when it is named.
      assert.strictEqual(await text(nest, { message: "x", model: "mine/two" }), "two");
      const [entry] = await nest.catalog();
      assert.deepStrictEqual(
        entry?.models.map(({ options: _options, ...model }) => model),
        [
          { id: "one", label: "one" },
          { id: "two", label: "two", contextWindow: 200_000, hidden: true },
          { id: "new", label: "New", custom: true, contextWindow: 200_000 },
        ],
      );
    });
  });

  it("says what is wrong with what it is given", async () => {
    await using({}, async (nest) => {
      await nest.providers.add("a", { kind: "fake" });
      assert.match(await failure(nest.providers.add("a", { kind: "fake" })), /^taken: /);
      assert.match(await failure(nest.providers.add("a/b", { kind: "fake" })), /^bad_name: /);
      assert.match(
        await failure(nest.providers.add("b", { kind: "nope" })),
        /^unknown_kind: .*Kinds: .*fake/,
      );
      assert.match(await failure(nest.providers.add("b", { kind: "acp" })), /needs a command/);
      assert.match(
        await failure(nest.providers.update("a", { args: ["--x"] })),
        /^invalid: Fake takes no args/,
      );
      assert.match(await failure(nest.providers.update("a", { env: { "a b": "c" } })), /variable/);
      assert.match(await failure(nest.providers.update("gone", {})), /^not_found: /);
      assert.match(await failure(nest.providers.remove("gone")), /^not_found: /);
      assert.lengthOf(await nest.providers.list(), 1);
    });
  });

  it("keeps every setting of an account, tells its harness, and has them the next time", async () => {
    const storage = file();
    const made: Array<Connection> = [];
    const options = { storage: sqlite(storage), providerKinds: { fake: wholeKind(made) } };
    const set = {
      color: "#d97757",
      home: "/shared",
      accountHome: "/mine",
      signInMethod: "key",
      args: ["--fast"],
      modelOrder: ["two"],
    };
    await using(options, async (nest) => {
      assert.deepInclude(await nest.providers.add("a", { kind: "fake", ...set }), set);
      await nest.catalog();
      const { color: _color, modelOrder: _order, ...connection } = set;
      assert.deepStrictEqual(made.at(-1), connection);
    });
    await using(options, async (nest) => {
      const [again] = await nest.providers.list();
      assert.deepInclude(again, set);
      assert.deepStrictEqual(
        (await nest.catalog())[0]?.models.map(({ id }) => id),
        ["two", "one"],
      );
      const cleared = await nest.providers.update("a", {
        color: null,
        accountHome: null,
        signInMethod: null,
        args: null,
        modelOrder: null,
      });
      for (const name of ["color", "accountHome", "signInMethod", "args", "modelOrder"]) {
        assert.notProperty(cleared, name);
      }
      assert.deepStrictEqual(
        (await nest.catalog())[0]?.models.map(({ id }) => id),
        ["one", "two"],
      );
      assert.deepStrictEqual(made.at(-1), { home: "/shared" });
    });
  });

  it("colors one the host gave, and leaves its harness as it was", async () => {
    let built = 0;
    const harness = scripted(
      async () => {
        built += 1;
        return "ok";
      },
      { discovery: listing(undefined, "one", "two", "three") },
    ).harness;
    await using({ harnesses: { ...off, mine: harness } }, async (nest) => {
      await nest.providers.update("mine", { color: "#00aaff", modelOrder: ["three", "gone"] });
      assert.include((await nest.providers.list())[0], { source: "code", color: "#00aaff" });
      assert.deepStrictEqual(
        (await nest.catalog())[0]?.models.map(({ id }) => id),
        ["three", "one", "two"],
      );
      assert.strictEqual(await text(nest, { message: "x", model: "mine" }), "ok");
      assert.strictEqual(built, 1);
    });
  });

  it("refuses a color that is none, a way to sign in there is not, and what its kind does", async () => {
    await using({ providerKinds: { fake: wholeKind() } }, async (nest) => {
      await nest.providers.add("a", { kind: "fake", home: "/one" });
      const refusal = (changes: Parameters<Nest["providers"]["update"]>[1]) =>
        failure(nest.providers.update("a", changes));
      assert.match(await refusal({ color: "red" }), /^invalid: A color is/);
      assert.match(await refusal({ signInMethod: "sso" }), /by sso\. Ways: google, key\./);
      assert.strictEqual(await refusal({ accountHome: "/one" }), "invalid: They are one home.");
      assert.notProperty((await nest.providers.list())[0], "accountHome");
    });
  });

  it("has words for every setting of every built-in kind", async () => {
    const nest = await createNest();
    try {
      for (const { id, fields, form = [] } of nest.providers.kinds()) {
        assert.sameMembers(
          form.map(({ field }) => field),
          [...fields],
          id,
        );
      }
      const codex = nest.providers.add("codex-work", {
        kind: "codex",
        home: "/x/codex",
        accountHome: "/x/codex",
      });
      assert.match(await failure(codex), /^invalid: .*is the home it shares/);
      const claude = nest.providers.add("claude-work", { kind: "claude", args: ["--resume", "x"] });
      assert.match(await failure(claude), /^invalid: .*--resume/);
      const agy = nest.providers.add("agy", { kind: "antigravity", signInMethod: "enterprise" });
      assert.match(await failure(agy), /Ways: google, gemini-api-key, agent-platform/);
    } finally {
      await nest.close();
    }
  });

  it("is made of the built-in kinds with nothing said", async () => {
    const nest = await createNest();
    try {
      assert.deepStrictEqual(
        nest.providers.kinds().map(({ id, required }) => [id, ...required]),
        [["claude"], ["codex"], ["antigravity"], ["pi"], ["acp", "command"]],
      );
      await nest.providers.add("goose", {
        kind: "acp",
        command: process.execPath,
        args: [FAKE_ACP],
      });
      assert.isTrue((await nest.providers.check("goose"))?.available);
    } finally {
      await nest.close();
    }
  });
});

describe("a provider's secrets", () => {
  it("go to the host's store, and Nest's has their reference alone", async () => {
    const { kept, secrets } = keychain();
    const storage = file();
    await using({ secrets, storage: sqlite(storage) }, async (nest) => {
      const added = await nest.providers.add("a", {
        kind: "fake",
        env: { TOKEN: secret("s3cr3t-value"), REGION: "eu" },
      });
      const { TOKEN: token } = added.env;
      assert.isTrue(token !== undefined && "secret" in token && token.secret === "nest/a/TOKEN");
      assert.deepStrictEqual([...kept], [["nest/a/TOKEN", "s3cr3t-value"]]);
      assert.include(await text(nest, { message: "x", model: "a" }), '"TOKEN":"s3cr3t-value"');
      // Another value is another connection: the next run has it.
      await nest.providers.update("a", { env: { TOKEN: secret("newer") } });
      assert.include(await text(nest, { message: "x", model: "a" }), '"TOKEN":"newer"');
      assert.notInclude(JSON.stringify(await nest.providers.list()), "newer");
      await nest.providers.update("a", { env: { TOKEN: null } });
      assert.strictEqual(kept.size, 0);
      await nest.providers.update("a", { env: { KEY: secret("never-run-with") } });
    });
    // The runs before said their own as their answers, which a store does keep; this one never ran.
    const directory = join(storage, "..");
    const written = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => readFileSync(join(directory, name), "latin1"))
      .join("");
    assert.include(written, "nest/a/KEY");
    assert.notInclude(written, "never-run-with");
    await using({ secrets, storage: sqlite(storage) }, async (nest) => {
      assert.include(await text(nest, { message: "x", model: "a" }), '"KEY":"never-run-with"');
      await nest.providers.remove("a");
      assert.strictEqual(kept.size, 0);
    });
  });

  it("are left as they were by a change that is refused", async () => {
    const { kept, secrets } = keychain();
    const needy = { ...kindOf(), required: ["command"] as const };
    await using({ secrets, providerKinds: { needy } }, async (nest) => {
      const env = { TOKEN: secret("newer") };
      assert.match(await failure(nest.providers.add("a", { kind: "needy", env })), /^invalid/);
      assert.strictEqual(kept.size, 0);
      await nest.providers.add("a", { kind: "needy", command: "x", env: { TOKEN: secret("old") } });
      assert.match(await failure(nest.providers.update("a", { command: null, env })), /^invalid/);
      assert.deepStrictEqual([...kept.values()], ["old"]);
    });
  });

  it("may be variables of Nest's own process, and are read again when it is checked", async () => {
    await using({}, async (nest) => {
      assert.match(
        await failure(nest.providers.add("a", { kind: "fake", env: { TOKEN: secret("x") } })),
        /^no_secrets: /,
      );
      delete process.env["NEST_TEST_TOKEN"];
      const added = await nest.providers.add("a", {
        kind: "fake",
        env: { TOKEN: { secret: "env:NEST_TEST_TOKEN" } },
      });
      // It does not run without it, as who knows whom.
      assert.match(added.problem ?? "", /NEST_TEST_TOKEN, which is not set/);
      assert.deepStrictEqual(await nest.harnesses.names(), []);
      process.env["NEST_TEST_TOKEN"] = "from-env";
      try {
        assert.strictEqual((await nest.providers.check("a"))?.name, "a");
        assert.notProperty((await nest.providers.list())[0], "problem");
        assert.include(await text(nest, { message: "x", model: "a" }), '"TOKEN":"from-env"');
      } finally {
        delete process.env["NEST_TEST_TOKEN"];
      }
    });
  });

  it("say so when the host's store fails, and not with what", async () => {
    const secrets = {
      get: () => undefined,
      set: () => {
        throw new Error("the keychain is locked: s3cr3t");
      },
    };
    await using({ secrets }, async (nest) => {
      const said = await failure(
        nest.providers.add("a", { kind: "fake", env: { TOKEN: secret("s3cr3t") } }),
      );
      assert.strictEqual(said, "secret_failed: The secret could not be kept.");
      assert.deepStrictEqual(await nest.providers.list(), []);
    });
  });
});

describe("providers across processes", () => {
  it("are what another process on the store made of them, by the next dispatch and run", async () => {
    const storage = file();
    await using({ storage: sqlite(storage) }, async (worker) => {
      await using({ storage: sqlite(storage), role: "client" }, async (client) => {
        const abort = new AbortController();
        const seen: Array<SettingsChange["kind"]> = [];
        const listening = (async () => {
          for await (const { kind } of worker.changes({ signal: abort.signal })) {
            seen.push(kind);
          }
        })().catch(() => undefined);
        await sleep(100);
        await client.providers.add("a", { kind: "fake", home: "/a" });
        assert.strictEqual(await text(client, { message: "x", model: "a" }), "fake /a {}");
        assert.deepStrictEqual(await worker.harnesses.names(), ["a"]);
        await worker.providers.update("a", { home: "/b" });
        assert.strictEqual(await text(client, { message: "x", model: "a" }), "fake /b {}");
        await client.providers.disable("a");
        assert.match(await failure(worker.dispatch({ message: "x", model: "a" })), /harness "a"/);
        for (let waited = 0; !seen.includes("providers") && waited < 5000; waited += 50) {
          await sleep(50);
        }
        abort.abort();
        await listening;
        assert.include(seen, "providers");
      });
    });
  });
});

describe("a provider's record", () => {
  it("has both changes two processes make at once", async () => {
    const storage = sqlite(file());
    let meanwhile = async () => {};
    const slow: KindDefinition = {
      ...kindOf(),
      check: async () => {
        const once = meanwhile;
        meanwhile = async () => {};
        await once();
        return undefined;
      },
    };
    await using({ storage, providerKinds: { slow } }, async (one) => {
      await using({ storage, providerKinds: { slow }, role: "client" }, async (other) => {
        await one.providers.add("a", { kind: "slow" });
        meanwhile = async () => {
          await other.providers.update("a", { label: "Mine" });
        };
        const changed = await one.providers.update("a", { home: "/b" });
        assert.deepInclude(changed, { label: "Mine", home: "/b" });
        meanwhile = async () => {
          await other.providers.remove("a");
        };
        assert.match(await failure(one.providers.update("a", { home: "/c" })), /^not_found/);
        assert.deepStrictEqual(await one.providers.list(), []);
      });
    });
  });

  it("is no provider once the host's code gives none of its name, and makes way", async () => {
    const storage = file();
    const { harness } = scripted(async () => "ok");
    await using(
      { storage: sqlite(storage), harnesses: { ...off, mine: harness } },
      async (nest) => {
        await nest.providers.update("mine", { label: "Mine" });
      },
    );
    await using({ storage: sqlite(storage) }, async (nest) => {
      assert.deepStrictEqual(await nest.providers.list(), []);
      const added = await nest.providers.add("mine", { kind: "fake" });
      assert.deepInclude(added, { source: "added", label: "Fake" });
    });
  });
});

describe("a page from another Nest", () => {
  it("is read with the settings this one knows, whatever others it keeps", () => {
    const page = { providers: [], kinds: [], lineups: [], favorites: [], cooldowns: [] };
    const read = Schema.decodeUnknownSync(ProvidersPage);
    assert.deepStrictEqual(read({ ...page, takes: ["color", "switchAt"] }).takes, ["color"]);
    assert.notProperty(read(page), "takes");
  });
});

describe("providers over HTTP", () => {
  const ask = async (nest: Nest, method: string, path: string, body?: unknown) => {
    const response = await nest.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const said = await response.text();
    return { status: response.status, body: said === "" ? undefined : JSON.parse(said) };
  };

  it("are not there, nor is who is signed in, unless the host says so", async () => {
    await using({ http: { token: "t" } }, async (nest) => {
      await nest.providers.add("a", { kind: "fake" });
      for (const [method, path] of [
        ["GET", "/providers"],
        ["GET", "/provider-kinds"],
        ["PATCH", "/providers/a"],
        ["GET", "/auth/a"],
        ["POST", "/auth/a/sign-out"],
      ] as const) {
        assert.strictEqual(
          (await ask(nest, method, path, method === "PATCH" ? {} : undefined)).status,
          404,
        );
      }
      const { body } = await ask(nest, "GET", "/catalog");
      assert.deepInclude(body[0], { name: "a", kind: "fake" });
      assert.notInclude(JSON.stringify(body), "@example.com");
    });
  });

  it("are set up with `manage`, and an error never quotes what may be a secret", async () => {
    const { kept, secrets } = keychain();
    await using({ secrets, http: { token: "t", manage: true } }, async (nest) => {
      const kinds: ReadonlyArray<{ id: string }> = (await ask(nest, "GET", "/provider-kinds")).body;
      assert.include(
        kinds.map(({ id }) => id),
        "fake",
      );
      const added = await ask(nest, "POST", "/providers", {
        id: "a",
        kind: "fake",
        env: { TOKEN: { secretValue: "s3cr3t" } },
      });
      assert.strictEqual(added.status, 201);
      assert.notInclude(JSON.stringify(added.body), "s3cr3t");
      assert.strictEqual(kept.get("nest/a/TOKEN"), "s3cr3t");
      assert.strictEqual(
        (await ask(nest, "GET", "/catalog")).body[0].account.email,
        "-@example.com",
      );
      const again = await ask(nest, "POST", "/providers", { id: "a", kind: "fake" });
      assert.deepInclude(again.body, { tag: "ProviderError" });
      assert.strictEqual(again.status, 409);
      const wrong = await ask(nest, "PATCH", "/providers/a", {
        env: { TOKEN: { secretValue: ["s3cr3t"] } },
      });
      assert.strictEqual(wrong.status, 400);
      assert.notInclude(JSON.stringify(wrong.body), "s3cr3t");
      assert.strictEqual(
        (await ask(nest, "PATCH", "/providers/a", { label: "A" })).body.label,
        "A",
      );
      assert.strictEqual((await ask(nest, "POST", "/providers/a/check", {})).body.entry.name, "a");
      assert.strictEqual(
        (await ask(nest, "PUT", "/provider-order", { providers: ["a"] })).status,
        204,
      );
      assert.lengthOf((await ask(nest, "GET", "/providers")).body, 1);
      assert.strictEqual((await ask(nest, "DELETE", "/providers/a")).status, 204);
      assert.strictEqual((await ask(nest, "DELETE", "/providers/a")).status, 404);
    });
  });

  it("are signed in and out", async () => {
    const signedIn: Array<string> = [];
    const mine = scripted(async () => "x", {
      auth: {
        signIn: async (flow) => {
          const answer = await flow.ask({
            type: "browser",
            url: "https://example.com/sign-in",
            requiresConsent: false,
            acceptsCode: true,
          });
          signedIn.push(answer.type === "code" ? answer.code : answer.type);
        },
      },
    }).harness;
    await using(
      { harnesses: { ...off, mine }, http: { token: "t", manage: true } },
      async (nest) => {
        const started = await ask(nest, "POST", "/auth/mine/sign-in", { method: "account" });
        assert.strictEqual(started.status, 200);
        let state = started.body;
        for (let tries = 0; state.phase !== "waiting" && tries < 100; tries += 1) {
          await sleep(20);
          state = (await ask(nest, "GET", "/auth/mine")).body;
        }
        const answer = {
          flow: state.flow,
          interaction: state.interaction.id,
          response: { type: "code", code: "1234" },
        };
        assert.strictEqual((await ask(nest, "POST", "/auth/mine/respond", answer)).status, 200);
        for (let tries = 0; state.phase !== "succeeded" && tries < 100; tries += 1) {
          await sleep(20);
          state = (await ask(nest, "GET", "/auth/mine")).body;
        }
        assert.strictEqual(state.phase, "succeeded");
        assert.deepStrictEqual(signedIn, ["1234"]);
        assert.strictEqual((await ask(nest, "GET", "/auth/nope")).status, 404);
        assert.strictEqual((await ask(nest, "GET", "/auth/nope/watch")).status, 404);
        assert.strictEqual((await ask(nest, "POST", "/auth/mine/sign-out", {})).status, 200);
      },
    );
  });
});

describe("a settings page of providers", () => {
  const until = untilWithin(4000);

  it("has each provider whole, and takes every change the page makes as data", async () => {
    const { kept, secrets } = keychain();
    await using({ secrets }, async (nest) => {
      const added = await nest.providers.save({
        type: "add",
        id: "a",
        settings: { kind: "fake", label: "Work", home: "/work", env: { KEY: secret("s3cr3t") } },
      });
      assert.strictEqual(kept.get("nest/a/KEY"), "s3cr3t");
      assert.notInclude(JSON.stringify(added), "s3cr3t");
      const [first] = added.providers;
      assert.deepInclude(first, {
        id: "a",
        name: "Work",
        kind: "fake",
        source: "added",
        status: "ready",
        home: "/work",
        account: { email: "/work@example.com", plan: "max" },
      });
      assert.deepStrictEqual(
        first?.models.map(({ id, hidden }) => [id, hidden]),
        [
          ["a/one", false],
          ["a/two", false],
        ],
      );
      await nest.providers.save({ type: "add", id: "b", settings: { kind: "fake" } });
      await nest.providers.save({ type: "update", id: "a", changes: { hiddenModels: ["two"] } });
      await nest.providers.save({ type: "update", id: "b", changes: { enabled: false } });
      await nest.providers.save({ type: "favorites", models: ["a/one"] });
      await nest.providers.save({ type: "lineup", name: "router", models: [{ model: "a/one" }] });
      const page = await nest.providers.save({ type: "order", ids: ["b", "a"] });
      assert.deepStrictEqual(
        page.providers.map(({ id, status, models }) => [id, status, models.length]),
        [
          ["b", "off", 0],
          ["a", "ready", 2],
        ],
      );
      assert.isTrue(page.providers[1]?.models[1]?.hidden);
      assert.deepStrictEqual(page.favorites, ["a/one"]);
      assert.deepStrictEqual(page.lineups, [{ name: "router", models: [{ model: "a/one" }] }]);
      assert.deepStrictEqual(
        (await nest.providers.save({ type: "lineup", name: "router", models: [] })).lineups,
        [],
      );
      assert.deepStrictEqual(
        (await nest.providers.save({ type: "retry", ref: "a" })).cooldowns,
        [],
      );
      assert.lengthOf((await nest.providers.save({ type: "remove", id: "b" })).providers, 1);
      assert.strictEqual(
        await failure(nest.providers.save({ type: "remove", id: "b" })),
        "not_found: There is no provider b.",
      );
      const { checkedAt: before = "", ...last } = await nest.providers.page();
      const { checkedAt: after = "", ...checked } = await nest.providers.save({ type: "check" });
      assert.deepStrictEqual(last, checked);
      assert.isAtLeast(Date.parse(after), Date.parse(before));
    });
  });

  it("says what it takes of every provider, a plan's name, and when all were asked", async () => {
    const planned = scripted(async () => "ok", {
      label: "Planned",
      discovery: listing(undefined, "one"),
      planUsage: {
        available: true,
        checkedAt: new Date().toISOString(),
        plan: "Team",
        windows: [],
      },
    }).harness;
    await using({ harnesses: { ...off, planned } }, async (nest) => {
      const before = Date.now();
      const first = await nest.providers.page();
      assert.deepStrictEqual(first.takes, ["color", "modelOrder"]);
      assert.isAtLeast(Date.parse(first.checkedAt ?? ""), before);
      // The page starts nothing to read a plan's usage: once it was read, it has the plan.
      assert.isUndefined(first.providers[0]?.account);
      const checked = await nest.providers.save({ type: "check" });
      assert.strictEqual(checked.providers[0]?.account?.plan, "Team");
      const colored = await nest.providers.save({
        type: "update",
        id: "planned",
        changes: { color: "#123456", modelOrder: ["one"] },
      });
      assert.deepInclude(colored.providers[0], { color: "#123456", modelOrder: ["one"] });
      const off_ = await nest.providers.save({
        type: "update",
        id: "planned",
        changes: { enabled: false },
      });
      assert.notProperty(off_, "checkedAt");
    });
  });

  it("does not wait for one that is slow to say what it is", async () => {
    await using({ harnesses: off }, async (nest) => {
      const { harness: quick } = scripted(async () => "x");
      await nest.harnesses.set("quick", quick);
      const page = await nest.providers.save({
        type: "add",
        id: "slow",
        // It never answers.
        settings: {
          kind: "acp",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
        },
      });
      const statusOf = (id: string) => page.providers.find((each) => each.id === id)?.status;
      assert.strictEqual(statusOf("quick"), "ready");
      assert.strictEqual(statusOf("slow"), "checking");
    });
  });

  it("says how a sign-in goes, and that it went on", async () => {
    const { harness: mine } = scripted(async () => "x", {
      auth: {
        signIn: async (flow) => {
          await flow.ask({
            type: "browser",
            url: "https://example.com/sign-in",
            requiresConsent: false,
            acceptsCode: true,
          });
        },
      },
    });
    await using({ harnesses: { ...off, mine } }, async (nest) => {
      const stop = new AbortController();
      const heard = new Set<string>();
      const listening = (async () => {
        for await (const { kind } of nest.changes({ signal: stop.signal })) {
          heard.add(kind);
        }
      })();
      const read = async () => (await nest.providers.page()).providers[0];
      const before = await read();
      assert.strictEqual(before?.name, "Scripted");
      const [method] = before?.signIn?.methods ?? [];
      await nest.providers.save({ type: "sign-in", id: "mine", method: method?.id });
      await until(async () => (await read())?.signIn?.phase === "waiting");
      const waiting = (await read())?.signIn;
      const { flow, interaction } = waiting ?? {};
      if (flow === undefined || interaction === undefined) {
        throw new Error("It asks for nothing.");
      }
      await nest.providers.save({
        type: "answer",
        id: "mine",
        flow,
        interaction: interaction.id,
        response: { type: "code", code: "1234" },
      });
      await until(async () => (await read())?.signIn?.phase === "succeeded");
      assert.isTrue(heard.has("auth"));
      stop.abort();
      await listening.catch(() => {});
    });
  });

  it("is one address over HTTP, with `manage`", async () => {
    const address = "http://localhost/providers-page";
    const headers = { authorization: "Bearer t", "content-type": "application/json" };
    await using({ http: { token: "t" } }, async (nest) => {
      assert.strictEqual((await nest.fetch(new Request(address, { headers }))).status, 404);
    });
    await using({ http: { token: "t", manage: true } }, async (nest) => {
      const change = { type: "add", id: "a", settings: { kind: "fake" } };
      const saved = await nest.fetch(
        new Request(address, { method: "POST", headers, body: JSON.stringify(change) }),
      );
      assert.strictEqual(saved.status, 200);
      const page = await (await nest.fetch(new Request(address, { headers }))).json();
      assert.deepStrictEqual(page, await saved.json());
      const wrong = await nest.fetch(
        new Request(address, { method: "POST", headers, body: '{"type":"nope","key":"s3cr3t"}' }),
      );
      assert.strictEqual(wrong.status, 400);
      assert.notInclude(await wrong.text(), "s3cr3t");
    });
  });
});
