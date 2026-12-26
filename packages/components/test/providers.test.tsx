import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { colorOf } from "../src/components/nestcn/accent-color.tsx";
import { stepTo } from "../src/components/blocks/add-provider.tsx";
import { DataView, toJson } from "../src/components/nestcn/data-view.tsx";
import { EnvEditor } from "../src/components/nestcn/env-editor.tsx";
import { ProviderForm } from "../src/components/nestcn/provider-form.tsx";
import { ProviderModels } from "../src/components/nestcn/provider-models.tsx";
import { ProviderRow } from "../src/components/nestcn/provider-row.tsx";
import { ProviderSignIn } from "../src/components/nestcn/provider-sign-in.tsx";
import { ProvidersSettings } from "../src/components/blocks/providers-settings.tsx";
import { RedactedText, standInFor } from "../src/components/nestcn/redacted-text.tsx";
import { samplePage } from "../src/demos/providers.ts";
import {
  applyChange,
  formOf,
  idProblem,
  orderWith,
  providerId,
  resetOf,
  savedModels,
  updatesOf,
} from "../src/lib/providers-page.ts";
import type { ProvidersChange, ProvidersPage, SignInState } from "../src/lib/providers-page.ts";
import { joinArgs, splitArgs } from "../src/lib/shell-args.ts";

const nothing = () => {};

const named = ({ providers }: ProvidersPage, id: string) => {
  const provider = providers.find((each) => each.id === id);
  if (provider === undefined) {
    throw new Error(`The page has no provider ${id}.`);
  }
  return provider;
};

const after = (...changes: ReadonlyArray<ProvidersChange>) =>
  changes.reduce(applyChange, samplePage);

const opened = (page: Omit<ProvidersPage, "cooldowns">) =>
  html(
    <ProvidersSettings.Root {...page} onChange={nothing}>
      <ProvidersSettings.Providers defaultOpen="claude" />
    </ProvidersSettings.Root>,
  );

const row = (status: "ready" | "signed_out" | "off", busy?: string) =>
  html(
    <ProviderRow.Root provider="claude" status={status} busy={busy}>
      <ProviderRow.Status>Asleep</ProviderRow.Status>
      <ProviderRow.Toggle aria-label="Use it" />
    </ProviderRow.Root>,
  );

describe("a page of providers while a change is made", () => {
  it("has what was set, and `null` takes it away", () => {
    const [claude] = after({
      type: "update",
      id: "claude",
      changes: {
        label: "Mine",
        hiddenModels: ["claude-opus-5-6"],
        customModels: [{ id: "claude-next" }],
        env: { TOKEN: { secretValue: "s3cr3t" }, REGION: "eu" },
      },
    }).providers;
    expect(claude).toMatchObject({
      name: "Mine",
      env: { REGION: { value: "eu" } },
    });
    expect(JSON.stringify(claude)).not.toContain("s3cr3t");
    expect(claude?.models.map(({ id, hidden, custom }) => [id, hidden, custom])).toEqual([
      ["claude-opus-5-6", true, undefined],
      ["claude-sonnet-5-6", false, undefined],
      ["claude-haiku-5-5", false, undefined],
      ["claude-next", false, true],
    ]);
    const cleared = after({ type: "update", id: "claude-work", changes: { home: null } });
    expect(cleared.providers[1]?.home).toBeUndefined();
  });

  it("is off at once, in its new order, and without what was removed", () => {
    const page = after(
      { type: "update", id: "codex", changes: { enabled: false } },
      { type: "order", ids: ["codex", "pi"] },
      { type: "remove", id: "claude-work" },
    );
    expect(page.providers.map(({ id, status }) => [id, status])).toEqual([
      ["codex", "off"],
      ["pi", "off"],
      ["claude", "ready"],
      ["antigravity", "signed_out"],
    ]);
  });

  it("goes back to its defaults, and only where something was set", () => {
    const page = after(
      { type: "update", id: "claude", changes: { hiddenModels: null } },
      { type: "update", id: "codex", changes: { env: { TOKEN: { secretValue: "x" } } } },
    );
    const claude = named(page, "claude");
    expect(resetOf({ ...claude, color: undefined }, page)).toBeUndefined();
    expect(resetOf({ ...claude, name: "Mine" }, page)).toBeDefined();
    // One that was added has no default.
    expect(resetOf(named(page, "claude-work"), page)).toBeUndefined();
    const changes = resetOf(named(page, "codex"), page);
    expect(changes).toMatchObject({ home: null, env: { TOKEN: null } });
    const reset = applyChange(page, { type: "update", id: "codex", changes: changes ?? {} });
    expect(reset.providers[2]).toMatchObject({ home: undefined, env: {}, enabled: true });
  });

  it("keeps the new settings, and takes them away again", () => {
    const settings = {
      color: "#16a34a",
      accountHome: "~/.codex-b",
      args: ["--x"],
    };
    const page = after({ type: "update", id: "codex", changes: settings });
    expect(page.providers[2]).toMatchObject(settings);
    const changes = resetOf(named(page, "codex"), page);
    expect(changes).toMatchObject({
      color: null,
      accountHome: null,
      modelOrder: null,
    });
    // It has no such field.
    expect(changes).not.toHaveProperty("signInMethod");
    const reset = applyChange(page, { type: "update", id: "codex", changes: changes ?? {} });
    expect(reset.providers[2]).toMatchObject({
      color: undefined,
      accountHome: undefined,
      args: undefined,
    });
  });

  it("keeps the models that are saved and not listed now", () => {
    const page: ProvidersPage = {
      ...samplePage,
      providers: [
        {
          ...named(samplePage, "claude"),
          status: "checking",
          models: [],
          hiddenModels: ["old"],
          customModels: [{ id: "mine" }],
        },
      ],
    };
    const before = named(page, "claude");
    expect(savedModels(before)).toEqual({ hidden: ["old"], custom: [{ id: "mine" }] });
    expect(resetOf({ ...before, color: undefined }, page)).toBeDefined();
    const customModels = [...savedModels(before).custom, { id: "next" }];
    const added = applyChange(page, { type: "update", id: "claude", changes: { customModels } });
    expect(savedModels(named(added, "claude"))).toEqual({ hidden: ["old"], custom: customModels });
    // An older host says of neither: they are read from what is listed.
    expect(savedModels(named(samplePage, "claude"))).toEqual({
      hidden: ["claude-haiku-5-5"],
      custom: [],
    });
  });

  it("asks a host that has not heard of a setting for none", () => {
    const { takes: _takes, ...older } = samplePage;
    const changes = resetOf({ ...named(samplePage, "claude"), name: "Mine" }, older);
    expect(Object.keys(changes ?? {}).toSorted()).toEqual([
      "args",
      "command",
      "customModels",
      "env",
      "hiddenModels",
      "home",
      "label",
    ]);
  });

  it("has its models in the order given, and keeps it as one is added", () => {
    const claude = named(samplePage, "claude");
    const modelOrder = orderWith(claude, "claude-haiku-5-5", -1);
    expect(modelOrder).toEqual(["claude-opus-5-6", "claude-haiku-5-5", "claude-sonnet-5-6"]);
    expect(orderWith(claude, "claude-opus-5-6", -1)).toBeUndefined();
    expect(orderWith(claude, "claude-haiku-5-5", 1)).toBeUndefined();
    const page = after(
      { type: "update", id: "claude", changes: { modelOrder } },
      { type: "update", id: "claude", changes: { customModels: [{ id: "next" }] } },
    );
    expect(page.providers[0]?.models.map(({ id }) => id)).toEqual([
      "claude-opus-5-6",
      "claude-haiku-5-5",
      "claude-sonnet-5-6",
      "next",
    ]);
  });

  it("updates each program once, and none that is off", () => {
    const behind = { ...named(samplePage, "claude"), update: "3" };
    const updates = updatesOf([
      behind,
      { ...behind, id: "claude-work" },
      { ...behind, id: "claude-own", command: "~/claude" },
      { ...named(samplePage, "pi"), update: "2" },
    ]);
    expect(updates.map(({ id }) => id)).toEqual(["claude", "claude-own"]);
  });

  it("keeps lists by name, and drops an empty one", () => {
    const models = [{ provider: "codex", model: "default" }];
    expect(after({ type: "lineup", name: "router", models }).lineups).toContainEqual({
      name: "router",
      models,
    });
    expect(after({ type: "lineup", name: "default", models: [] }).lineups).toEqual([]);
    expect(after({ type: "retry", provider: "codex" }).cooldowns).toEqual([]);
  });
});

describe("arguments on one line", () => {
  it("come apart at spaces outside quotes, and go back together", () => {
    expect(splitArgs(`--acp  --name "my \\"own\\" work" 'a b' ""`)).toEqual([
      "--acp",
      "--name",
      'my "own" work',
      "a b",
      "",
    ]);
    expect(splitArgs(`--config="my dir/a.toml" -c 'a b'"c" it's`)).toEqual([
      "--config=my dir/a.toml",
      "-c",
      "a bc",
      "it's",
    ]);
    const args = ["--dir", String.raw`C:\my files`, `it's`, 'say "hi"', ""];
    expect(splitArgs(joinArgs(args))).toEqual(args);
  });
});

describe("a new provider's id", () => {
  const claude = { id: "claude", label: "Claude Code" };
  const codex = { id: "codex", label: "Codex" };

  it("says its kind and its name, and is free", () => {
    expect(providerId(claude, "Work", ["claude"])).toBe("claude_work");
    expect(providerId(claude, "Work", ["claude_work"])).toBe("claude_work_2");
    expect(providerId(claude, "Claude, work", [])).toBe("claude_work");
    expect(providerId(claude, "Claude Code", ["claude"])).toBe("claude_2");
    expect(providerId(codex, "Codex", ["codex", "codex_2"])).toBe("codex_3");
    expect(providerId(codex, "", ["codex"])).toBe("codex_2");
    expect(providerId({ id: "pi", label: "Pi" }, "Работа", [])).toBe("pi");
    const long = "a".repeat(80);
    const first = providerId(codex, long, []);
    expect(idProblem(first, [])).toBeUndefined();
    expect(idProblem(providerId(codex, long, [first]), [first])).toBeUndefined();
  });

  it("is refused in words where it cannot be", () => {
    expect(idProblem("codex_2", ["codex"])).toBeUndefined();
    expect(idProblem("codex", ["codex"])).toContain("already");
    expect(idProblem("", [])).toContain("needs an id");
    expect(idProblem("a/b", [])).toContain("letters");
    expect(idProblem("_a", [])).toContain("start with");
    expect(idProblem("a".repeat(65), [])).toContain("64");
  });

  it("stands in the way of the steps after its own alone", () => {
    expect(stepTo(1, [undefined, "taken"])).toBe(1);
    expect(stepTo(2, [undefined, "taken"])).toBe(1);
    expect(stepTo(0, [undefined, "taken"])).toBe(0);
    expect(stepTo(2, [undefined, undefined])).toBe(2);
  });
});

describe("the fields of a kind", () => {
  const codex = samplePage.kinds.find(({ id }) => id === "codex");

  it("are in its words and its order, and in others where it has none", () => {
    expect(formOf(codex?.fields ?? [], codex?.form).map(({ label }) => label)).toEqual([
      "Binary path",
      "CODEX_HOME",
      "Account home",
      "Launch arguments",
      "Variables",
    ]);
    expect(formOf(["home", "command"]).map(({ field }) => field)).toEqual(["command", "home"]);
    // Which ways to sign in there are, nobody said.
    expect(formOf(["signInMethod"])).toEqual([]);
  });

  it("are a list where there is a choice, and named for who does not see them", () => {
    const antigravity = samplePage.kinds.find(({ id }) => id === "antigravity");
    const shown = html(
      <ProviderForm
        named={false}
        fields={antigravity?.fields ?? []}
        words={antigravity?.form}
        onSave={nothing}
      />,
    );
    expect(shown).toContain("Gemini API key</option>");
    expect(shown).not.toContain(">Name</label>");
    const [, id] = /<label for="([^"]+)"[^>]*>Sign-in method/.exec(shown) ?? [];
    expect(shown).toMatch(new RegExp(`<select [^>]*id="${id}"`));
  });
});

describe("an accent color", () => {
  it("is six hex digits, however they were typed", () => {
    expect(colorOf(" 2563EB ")).toBe("#2563eb");
    expect(colorOf("#2563eb")).toBe("#2563eb");
    expect(colorOf("blue")).toBeUndefined();
    expect(colorOf("#25e")).toBeUndefined();
  });
});

describe("the slots of a provider", () => {
  it("follow what the row's root was given", () => {
    expect(row("ready")).toContain("Asleep");
    expect(row("signed_out")).toContain("Sign-in needed");
    expect(row("signed_out")).not.toContain("Asleep");
    expect(row("ready", "Checking")).toContain("Checking");
    expect(row("ready")).toContain('aria-checked="true"');
    expect(row("off")).toContain('aria-checked="false"');
  });

  it("say which root they go in", () => {
    expect(() => html(<ProviderRow.Title />)).toThrow("within ProviderRow.Root");
    expect(() => html(<ProviderSignIn.Methods />)).toThrow("within ProviderSignIn.Root");
    expect(() => html(<EnvEditor.List />)).toThrow("within EnvEditor.Root");
    expect(() => html(<ProviderModels.List />)).toThrow("within ProviderModels.Root");
    expect(() => html(<ProvidersSettings.Providers />)).toThrow("within ProvidersSettings.Root");
  });

  it("ask for one thing at a time to sign in", () => {
    const idle: SignInState = {
      phase: "idle",
      methods: [{ id: "account", name: "Claude subscription" }],
      canSignOut: true,
    };
    const at = (state: Partial<SignInState>, signedIn = false) =>
      html(
        <ProviderSignIn
          state={{ ...idle, ...state }}
          signedIn={signedIn}
          onSignIn={nothing}
          onAnswer={nothing}
          onCancel={nothing}
          onSignOut={nothing}
        />,
      );
    expect(at({})).toContain("Sign in with Claude subscription");
    expect(at({})).not.toContain("Sign out");
    expect(at({}, true)).toContain("Sign out");
    expect(at({ phase: "starting" })).not.toContain("Sign in with Claude subscription");
    expect(at({ phase: "failed", message: "No." })).toContain("No.");
    expect(at({ methods: [] })).toContain("Use its own program");
    const waiting = at({
      phase: "waiting",
      flow: "1",
      interaction: {
        type: "deviceCode",
        id: "1",
        url: "https://example.com/device",
        userCode: "WDJB-MJHT",
      },
    });
    expect(waiting).toContain("WDJB-MJHT");
    expect(waiting).toContain('href="https://example.com/device"');
    expect(waiting).toContain("Cancel");
  });

  it("never have a secret to show", () => {
    const shown = html(
      <EnvEditor
        env={{ KEY: { secret: "vault/KEY" }, REGION: { value: "eu" } }}
        onSave={nothing}
      />,
    );
    expect(shown).toContain("Kept secret");
    expect(shown).not.toContain("vault/KEY");
    expect(shown).toContain("eu");
  });
});

describe("the page of providers", () => {
  it("is not in the page until it is shown", () => {
    const hidden = html(<RedactedText value="ada@example.com" label="email" />);
    expect(hidden).toContain('aria-label="Show email"');
    expect(hidden).not.toContain("example");
    expect(standInFor("ada@example.com")).toMatch(/^[a-z]{3}@[a-z]{7}\.[a-z]{3}$/u);
    expect(html(<RedactedText value="ada@example.com" label="email" defaultShown />)).toContain(
      "ada@example.com",
    );
  });

  it("names the model a provider runs on by itself, with no list saved", () => {
    expect(
      html(
        <ProvidersSettings.Root {...samplePage} lineups={[]} onChange={nothing}>
          <ProvidersSettings.Lineups />
        </ProvidersSettings.Root>,
      ),
    ).toContain("Opus 5.6");
  });

  it("offers what its host keeps, and nothing more", () => {
    const { takes: _takes, checkedAt: _checkedAt, ...older } = samplePage;
    const full = opened(samplePage);
    const page = opened(older);
    for (const words of ["Accent color of", "Move Opus 5.6 down"]) {
      expect(full).toContain(words);
      expect(page).not.toContain(words);
    }
    expect(full).toContain("Authenticated · Claude Max");
    expect(full).toContain("Checked 4m ago");
    expect(page).toContain("Check all");
  });

  it("shows what there is to set of one only once it is opened", () => {
    const closed = html(<ProvidersSettings {...samplePage} onChange={nothing} />);
    expect(closed).toContain("Authenticated · Claude Max");
    expect(closed).not.toContain("Display name");
    expect(opened(samplePage).match(/Display name/g)).toHaveLength(1);
  });

  it("hides whose account a provider is signed in with", () => {
    const page = opened(samplePage);
    expect(page).toContain("Signed in as");
    expect(page).not.toContain("ada@example.com");
  });
});

describe("a value as a tree", () => {
  it("copies whole, with a note where it holds itself", () => {
    const shared = { a: 1 };
    const value: Record<string, unknown> = { big: 10n, one: shared, two: [shared] };
    value["self"] = value;
    expect(JSON.parse(toJson(value))).toEqual({
      big: "10",
      one: { a: 1 },
      two: [{ a: 1 }],
      self: "[itself again]",
    });
    expect(toJson(undefined)).toBe("undefined");
  });

  it("shows an empty one as it is", () => {
    expect(html(<DataView value={{}} />)).toContain("{}");
    expect(html(<DataView value={[]} />)).toContain("[]");
  });
});
