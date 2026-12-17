// Codex's app-server JSON-RPC without a model, for testing the plan usage probe. FAKE_CODEX_USAGE
// says how it answers `account/rateLimits/read`: `ok` (the default) with a Free plan's monthly
// window, `api_key` as under an API key, `unsupported` as a Codex without it, `exit` by exiting.
// FAKE_CODEX_LOG, when set, gets its arguments and every method it is sent, as JSON lines. For
// discovery it prints a version for `--version`, lists two models over two pages, pins a third in
// its config, and is signed in unless FAKE_CODEX_ACCOUNT is `none`.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env["FAKE_CODEX_USAGE"] ?? "ok";
const log = process.env["FAKE_CODEX_LOG"];
const note = (value: unknown) => {
  if (log !== undefined) {
    appendFileSync(log, `${JSON.stringify(value)}\n`);
  }
};
note({ args: process.argv.slice(2) });
if (process.argv[2] === "--version") {
  process.stdout.write("codex-cli 0.9.1\n");
  process.exit(0);
}

const effort = (reasoningEffort: string) => ({
  reasoningEffort,
  description: `${reasoningEffort}!`,
});
const PAGES: Record<string, unknown> = {
  first: {
    data: [
      {
        id: "gpt-luna",
        displayName: "GPT-Luna",
        description: "Fast.",
        hidden: false,
        supportedReasoningEfforts: [effort("low"), effort("medium")],
        defaultReasoningEffort: "medium",
        isDefault: true,
      },
      { id: "gpt-hidden", displayName: "Hidden", hidden: true, isDefault: false },
    ],
    nextCursor: "second",
  },
  second: {
    data: [
      {
        id: "gpt-sol",
        displayName: "GPT-Sol",
        hidden: false,
        supportedReasoningEfforts: [effort("low"), effort("high")],
        defaultReasoningEffort: "high",
        isDefault: false,
      },
    ],
    nextCursor: null,
  },
};

const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

const SNAPSHOT = {
  limitId: "codex",
  primary: { usedPercent: 29, windowDurationMins: 43_200, resetsAt: 1_797_506_529 },
  secondary: null,
  planType: "free",
};

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line) as { id?: number; method: string };
  note({ method: message.method });
  if (message.id === undefined) {
    continue;
  }
  if (message.method === "initialize") {
    write({ id: message.id, result: { userAgent: "codex/0.0.0", codexHome: "/nowhere" } });
  } else if (message.method === "model/list") {
    const { cursor } = (message as { params?: { cursor?: string } }).params ?? {};
    write({ id: message.id, result: PAGES[cursor ?? "first"] });
  } else if (message.method === "config/read") {
    write({
      id: message.id,
      result: { config: { model: "gpt-pinned", model_reasoning_effort: "low" } },
    });
  } else if (message.method === "account/read") {
    write({
      id: message.id,
      result:
        process.env["FAKE_CODEX_ACCOUNT"] === "none"
          ? { account: null, requiresOpenaiAuth: true }
          : {
              account: { type: "chatgpt", email: "someone@example.com" },
              requiresOpenaiAuth: true,
            },
    });
  } else if (message.method === "account/rateLimits/read") {
    if (mode === "exit") {
      process.exit(1);
    }
    write(
      mode === "unsupported"
        ? { id: message.id, error: { code: -32_601, message: "unknown method" } }
        : {
            id: message.id,
            result: {
              rateLimits: mode === "api_key" ? null : SNAPSHOT,
              rateLimitsByLimitId: mode === "api_key" ? null : { codex: SNAPSHOT },
              accountId: "account-secret",
            },
          },
    );
  }
}
