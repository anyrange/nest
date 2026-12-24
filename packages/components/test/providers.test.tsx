import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { providerId } from "../src/components/nestcn/add-provider.tsx";
import { EnvEditor } from "../src/components/nestcn/env-editor.tsx";
import { ProviderModels } from "../src/components/nestcn/provider-models.tsx";
import { ProviderRow } from "../src/components/nestcn/provider-row.tsx";
import { ProviderSignIn } from "../src/components/nestcn/provider-sign-in.tsx";
import { ProvidersSettings } from "../src/components/nestcn/providers-settings.tsx";
import { RedactedText, standInFor } from "../src/components/nestcn/redacted-text.tsx";
import { samplePage } from "../src/demos/providers.ts";
import { applyChange, resetOf, updatesOf } from "../src/lib/providers-page.ts";
import type { ProvidersChange, SignInState } from "../src/lib/providers-page.ts";
import { joinArgs, splitArgs } from "../src/lib/shell-args.ts";

const html = (node: ReactNode) => renderToStaticMarkup(node);
const nothing = () => {};

const after = (...changes: ReadonlyArray<ProvidersChange>) =>
  changes.reduce(applyChange, samplePage);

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
        hiddenModels: ["claude-opus-5-5"],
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
      ["claude/claude-opus-5-5", true, undefined],
      ["claude/claude-sonnet-5-5", false, undefined],
      ["claude/claude-haiku-5-5", false, undefined],
      ["claude/claude-next", false, true],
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
    ]);
  });

  it("goes back to its defaults, and only where something was set", () => {
    const page = after(
      { type: "update", id: "claude", changes: { hiddenModels: null } },
      { type: "update", id: "codex", changes: { env: { TOKEN: { secretValue: "x" } } } },
    );
    const [claude, work, codex] = page.providers;
    if (claude === undefined || work === undefined || codex === undefined) {
      throw new Error("The sample has too few providers.");
    }
    expect(resetOf(claude, page.kinds)).toBeUndefined();
    expect(resetOf({ ...claude, name: "Mine" }, page.kinds)).toBeDefined();
    // One that was added has no default.
    expect(resetOf(work, page.kinds)).toBeUndefined();
    const changes = resetOf(codex, page.kinds);
    expect(changes).toMatchObject({ home: null, env: { TOKEN: null } });
    const reset = applyChange(page, { type: "update", id: "codex", changes: changes ?? {} });
    expect(reset.providers[2]).toMatchObject({ home: undefined, env: {}, enabled: true });
  });

  it("updates each program once, and none that is off", () => {
    const [claude, , , , pi] = samplePage.providers;
    if (claude === undefined || pi === undefined) {
      throw new Error("The sample has too few providers.");
    }
    const behind = { ...claude, update: "3" };
    const updates = updatesOf([
      behind,
      { ...behind, id: "claude-work" },
      { ...behind, id: "claude-own", command: "~/claude" },
      { ...pi, update: "2" },
    ]);
    expect(updates.map(({ id }) => id)).toEqual(["claude", "claude-own"]);
  });

  it("keeps lists by name, and drops an empty one", () => {
    const models = [{ model: "codex" }];
    expect(after({ type: "lineup", name: "router", models }).lineups).toContainEqual({
      name: "router",
      models,
    });
    expect(after({ type: "lineup", name: "default", models: [] }).lineups).toEqual([]);
    expect(after({ type: "retry", ref: "codex" }).cooldowns).toEqual([]);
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
    const args = ["--dir", String.raw`C:\my files`, `it's`, 'say "hi"', ""];
    expect(splitArgs(joinArgs(args))).toEqual(args);
  });
});

describe("a new provider's id", () => {
  it("says its kind and its name, and is free", () => {
    expect(providerId("claude", "Work", ["claude"])).toBe("claude-work");
    expect(providerId("claude", "Work", ["claude-work"])).toBe("claude-work-2");
    expect(providerId("claude", "Claude, work", [])).toBe("claude-work");
    expect(providerId("codex", "", ["codex"])).toBe("codex-2");
    expect(providerId("pi", "Работа", [])).toBe("pi");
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
    const [claude] = samplePage.providers;
    if (claude === undefined) {
      throw new Error("The sample has no provider.");
    }
    const page = {
      ...samplePage,
      lineups: [],
      providers: [{ ...claude, models: claude.models, defaultModel: "claude/claude-opus-5-5" }],
    };
    expect(
      html(
        <ProvidersSettings.Root {...page} onChange={nothing}>
          <ProvidersSettings.Lineups />
        </ProvidersSettings.Root>,
      ),
    ).toContain("Opus 5.5");
  });

  it("hides whose account a provider is signed in with", () => {
    expect(html(<ProvidersSettings {...samplePage} onChange={nothing} />)).not.toContain(
      "ada@example.com",
    );
  });
});
