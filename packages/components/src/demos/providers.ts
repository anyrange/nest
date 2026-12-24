// A page of sample providers, and a host that answers as a real one would: for the demos.
import { useState } from "react";

import { applyChange } from "@/lib/providers-page";
import type { ListedAgent, ProvidersChange, ProvidersPage } from "@/lib/providers-page";

const HOUR = 3_600_000;
const soon = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const levels = (...ids: ReadonlyArray<string>) =>
  ids.map((id) => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1) }));

export const samplePage: ProvidersPage = {
  providers: [
    {
      id: "claude",
      name: "Claude Code",
      kind: "claude",
      source: "built-in",
      enabled: true,
      status: "ready",
      version: "2.1.358",
      defaultModel: "claude/claude-opus-5-5",
      account: { email: "ada@example.com", plan: "Claude Max" },
      models: [
        {
          id: "claude/claude-opus-5-5",
          name: "Opus 5.5",
          contextWindow: 1_000_000,
          efforts: levels("low", "medium", "high"),
          defaultEffort: "high",
        },
        {
          id: "claude/claude-sonnet-5-5",
          name: "Sonnet 5.5",
          contextWindow: 1_000_000,
          efforts: levels("low", "medium", "high"),
          defaultEffort: "medium",
        },
        {
          id: "claude/claude-haiku-5-5",
          name: "Haiku 5.5",
          contextWindow: 200_000,
          hidden: true,
        },
      ],
      signIn: {
        phase: "idle",
        methods: [{ id: "account", name: "Claude subscription" }],
        canSignOut: true,
      },
      fields: ["command", "home", "env"],
      env: {},
    },
    {
      id: "claude-work",
      name: "Claude, work",
      kind: "claude",
      source: "added",
      enabled: true,
      status: "signed_out",
      models: [],
      signIn: {
        phase: "waiting",
        methods: [{ id: "account", name: "Claude subscription" }],
        canSignOut: true,
        flow: "1",
        interaction: {
          type: "browser",
          id: "1",
          url: "https://example.com/sign-in",
          requiresConsent: false,
          acceptsCode: true,
        },
      },
      fields: ["command", "home", "env"],
      home: "~/.claude-work",
      color: "#7c3aed",
      env: { API_TOKEN: { secret: "claude-work/API_TOKEN" }, REGION: { value: "eu" } },
    },
    {
      id: "codex",
      name: "Codex",
      kind: "codex",
      source: "built-in",
      enabled: true,
      status: "ready",
      version: "0.178.2",
      canInstall: true,
      update: "0.179.0",
      installCommand: "npm install --global @openai/codex@latest",
      account: { email: "ada@example.com", plan: "ChatGPT Plus" },
      switchAt: 10,
      models: [
        {
          id: "codex/gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          contextWindow: 400_000,
          efforts: levels("low", "medium", "high"),
          defaultEffort: "medium",
        },
      ],
      signIn: { phase: "idle", methods: [], canSignOut: false },
      fields: ["command", "home", "accountHome", "args", "env"],
      accountHome: "~/.codex-ada",
      env: {},
    },
    {
      id: "antigravity",
      name: "Antigravity",
      kind: "antigravity",
      source: "built-in",
      enabled: true,
      status: "signed_out",
      version: "1.6.4",
      canInstall: true,
      models: [],
      signIn: {
        phase: "idle",
        methods: [{ id: "google", name: "Google account" }],
        canSignOut: true,
      },
      fields: ["signInMethod", "command", "home", "env"],
      env: {},
    },
    {
      id: "pi",
      name: "Pi",
      kind: "pi",
      source: "built-in",
      enabled: false,
      status: "off",
      models: [],
      fields: ["command", "args", "home", "env"],
      env: {},
    },
  ],
  kinds: [
    { id: "claude", label: "Claude Code", fields: ["command", "home", "env"], required: [] },
    {
      id: "codex",
      label: "Codex",
      fields: ["command", "home", "accountHome", "args", "env"],
      required: [],
      form: [
        {
          field: "command",
          label: "Binary path",
          description: "The Codex program it runs.",
          placeholder: "codex",
        },
        {
          field: "home",
          label: "CODEX_HOME",
          description: "Its settings, sessions and sign-in.",
          placeholder: "~/.codex",
        },
        {
          field: "accountHome",
          label: "Account home",
          description: "Its sign-in alone. The rest is shared with CODEX_HOME.",
          placeholder: "~/.codex-work",
        },
        {
          field: "args",
          label: "Launch arguments",
          description: "Given to codex app-server when a session starts.",
        },
      ],
    },
    {
      id: "antigravity",
      label: "Antigravity",
      fields: ["signInMethod", "command", "home", "env"],
      required: [],
      form: [
        {
          field: "signInMethod",
          label: "Sign-in method",
          description: "An account uses your plan. A key is charged by use.",
          placeholder: "Google account",
          options: [
            { id: "api-key", label: "Gemini API key" },
            { id: "vertex", label: "Google Cloud project" },
          ],
        },
        {
          field: "command",
          label: "Binary path",
          description: "Empty, it is found or installed.",
          placeholder: "Automatic",
        },
      ],
    },
    { id: "pi", label: "Pi", fields: ["command", "args", "home", "env"], required: [] },
    {
      id: "acp",
      label: "An agent that speaks ACP",
      fields: ["command", "args", "env"],
      required: ["command"],
    },
  ],
  lineups: [
    {
      name: "default",
      models: [
        { model: "codex/gpt-6.3-astra", effort: "medium" },
        { model: "claude/claude-opus-5-5", effort: "high" },
        { model: "antigravity/gemini-4-carbon" },
        { model: "claude-work/claude-sonnet-5-5" },
      ],
    },
  ],
  favorites: ["claude/claude-opus-5-5"],
  cooldowns: [{ ref: "codex", until: soon(9) }],
  takes: ["color", "modelOrder", "switchAt"],
  checkedAt: soon(-0.07),
};

const pause = async (ms: number) => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/** Some of what a registry of agents has. */
const listed: ReadonlyArray<ListedAgent> = [
  { id: "opencode", name: "OpenCode", version: "2.6.7", by: "download" },
  { id: "goose", name: "goose", version: "1.64.0", by: "download", description: "Local and open" },
  { id: "elsewhere", name: "Elsewhere", description: "Has no build for this machine" },
];
export const browse = async (): Promise<ReadonlyArray<ListedAgent>> => {
  await pause(500);
  return listed;
};

/** What only the host can say of a change: it is signed in, there is one more. */
const answered = (page: ProvidersPage, change: ProvidersChange): ProvidersPage => {
  if (change.type === "add") {
    const { kind, label, home, command, args, accountHome, signInMethod, color } = change.settings;
    const known = page.kinds.find(({ id }) => id === kind);
    return {
      ...page,
      providers: [
        ...page.providers,
        {
          id: change.id,
          name: label ?? known?.label ?? kind,
          kind,
          source: "added",
          enabled: true,
          status: "signed_out",
          models: [],
          signIn: {
            phase: "idle",
            methods: [{ id: "account", name: "your account" }],
            canSignOut: true,
          },
          fields: known?.fields ?? [],
          home: home ?? undefined,
          args: args ?? undefined,
          accountHome: accountHome ?? undefined,
          signInMethod: signInMethod ?? undefined,
          color: color ?? undefined,
          command: command ?? undefined,
          env: {},
        },
      ],
    };
  }
  if (change.type === "add-from-registry") {
    const agent = listed.find(({ id }) => id === change.agent);
    return {
      ...page,
      providers: [
        ...page.providers,
        {
          id: change.agent,
          name: agent?.name ?? change.agent,
          kind: "acp",
          source: "added",
          from: { agent: change.agent },
          enabled: true,
          status: "ready",
          version: agent?.version,
          canInstall: true,
          models: [],
          fields: ["command", "args", "env"],
          env: {},
        },
      ],
    };
  }
  if (change.type === "check" && change.id === undefined) {
    return { ...page, checkedAt: soon(0) };
  }
  if (!("id" in change) || change.id === undefined) {
    return page;
  }
  const { id, type } = change;
  if (type === "install") {
    return {
      ...page,
      providers: page.providers.map((provider) =>
        provider.id === id && provider.update !== undefined
          ? { ...provider, version: provider.update, update: undefined }
          : provider,
      ),
    };
  }
  return {
    ...page,
    providers: page.providers.map((provider) => {
      if (provider.id !== id || provider.signIn === undefined) {
        return provider;
      }
      const { signIn, account: _account, ...rest } = provider;
      const { interaction: _interaction, flow: _flow, ...idle } = signIn;
      switch (type) {
        case "sign-in":
          return {
            ...provider,
            signIn: {
              ...signIn,
              phase: "waiting",
              flow: "2",
              interaction: {
                type: "browser",
                id: "2",
                url: "https://example.com/sign-in",
                requiresConsent: false,
                acceptsCode: true,
              },
            },
          };
        case "answer":
          return {
            ...provider,
            status: "ready",
            account: { email: "ada@work.example" },
            signIn: { ...idle, phase: "succeeded" },
          };
        case "cancel":
          return { ...provider, signIn: { ...idle, phase: "cancelled" } };
        case "sign-out":
          return { ...rest, status: "signed_out", signIn: { ...idle, phase: "idle" } };
        default:
          return provider;
      }
    }),
  };
};

/** The sample page, kept as a host would keep it. */
export const useSamplePage = () => {
  const [page, setPage] = useState(samplePage);
  const save = async (change: ProvidersChange) => {
    const long = ["check", "install", "add-from-registry"].includes(change.type);
    await pause(long ? 1200 : 250);
    setPage((was) => answered(applyChange(was, change), change));
  };
  return { page, save };
};
