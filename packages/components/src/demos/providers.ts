// A page of sample providers, and a host that answers as a real one would: for the demos.
import { useState } from "react";

import { applyChange } from "@/lib/providers-page";
import type { ProvidersChange, ProvidersPage } from "@/lib/providers-page";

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
      account: { email: "ada@example.com", plan: "Max" },
      limits: [
        { id: "5h", label: "Session", usedPercent: 38, resetsAt: soon(2.2), lengthMs: 5 * HOUR },
        { id: "7d", label: "Weekly", usedPercent: 61, resetsAt: soon(78), lengthMs: 168 * HOUR },
      ],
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
        methods: [{ id: "account", name: "Sign in with Claude" }],
        canSignOut: true,
      },
      fields: ["command", "home", "env"],
      env: {},
      switchAt: 10,
    },
    {
      id: "claude-work",
      name: "Claude, work",
      kind: "claude",
      source: "added",
      enabled: true,
      status: "signed_out",
      limits: [],
      models: [],
      signIn: {
        phase: "waiting",
        methods: [{ id: "account", name: "Sign in with Claude" }],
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
      env: { API_TOKEN: { secret: "claude-work/API_TOKEN" }, REGION: { value: "eu" } },
    },
    {
      id: "codex",
      name: "Codex",
      kind: "codex",
      source: "built-in",
      enabled: true,
      status: "ready",
      version: "0.179.0",
      account: { email: "ada@example.com", plan: "Pro" },
      limits: [
        { id: "7d", label: "Weekly", usedPercent: 100, resetsAt: soon(9), lengthMs: 168 * HOUR },
      ],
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
      fields: ["command", "home", "env"],
      env: {},
    },
    {
      id: "pi",
      name: "Pi",
      kind: "pi",
      source: "built-in",
      enabled: false,
      status: "off",
      limits: [],
      models: [],
      fields: ["command", "args", "home", "env"],
      env: {},
    },
  ],
  kinds: [
    { id: "claude", label: "Claude Code", fields: ["command", "home", "env"], required: [] },
    { id: "codex", label: "Codex", fields: ["command", "home", "env"], required: [] },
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
        { model: "claude/claude-sonnet-5-5" },
      ],
    },
  ],
  favorites: ["claude/claude-opus-5-5"],
  cooldowns: [{ ref: "codex", until: soon(9) }],
};

const pause = async (ms: number) => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/** What only the host can say of a change: it is signed in, there is one more. */
const answered = (page: ProvidersPage, change: ProvidersChange): ProvidersPage => {
  if (change.type === "add") {
    const { kind, label, home, command } = change.settings;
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
          limits: [],
          models: [],
          signIn: {
            phase: "idle",
            methods: [{ id: "account", name: "Sign in" }],
            canSignOut: true,
          },
          fields: known?.fields ?? [],
          home: home ?? undefined,
          command: command ?? undefined,
          env: {},
        },
      ],
    };
  }
  if (!("id" in change) || change.id === undefined) {
    return page;
  }
  const { id, type } = change;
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
            account: { email: "ada@work.example", plan: "Team" },
            signIn: { ...idle, phase: "succeeded" },
          };
        case "cancel":
          return { ...provider, signIn: { ...idle, phase: "cancelled" } };
        case "sign-out":
          return { ...rest, status: "signed_out", limits: [], signIn: { ...idle, phase: "idle" } };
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
    await pause(change.type === "check" ? 1200 : 250);
    setPage((was) => answered(applyChange(was, change), change));
  };
  return { page, save };
};
