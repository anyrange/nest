// Codex's app-server JSON-RPC without a model, for testing the plan usage probe. FAKE_CODEX_USAGE
// says how it answers `account/rateLimits/read`: `ok` (the default) with a Free plan's monthly
// window, `api_key` as under an API key, `unsupported` as a Codex without it, `exit` by exiting.
// FAKE_CODEX_LOG, when set, gets its arguments and every method it is sent, as JSON lines. For
// discovery it prints a version for `--version`, lists two models over two pages, pins a third in
// its config, and is signed in unless FAKE_CODEX_ACCOUNT is `none`.
// `account/login/start` signs in: an API key `sk-good` at once, another is refused with the key in
// the error; a browser or a device code as FAKE_CODEX_LOGIN says: `ok` (the default) finishes by
// itself soon after, after the end of another login; `wait` never does; `fail` ends without an
// account; `disabled` refuses to start. FAKE_CODEX_STATE, a file, then holds whether it is signed in,
// for `account/read` and `account/logout`. `mcp list` prints FAKE_CODEX_SERVERS, or an empty list.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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

if (process.argv.slice(2, 4).join(" ") === "mcp list") {
  process.stdout.write(process.env["FAKE_CODEX_SERVERS"] ?? "[]");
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

const state = process.env["FAKE_CODEX_STATE"];
const signedIn = () =>
  state === undefined
    ? process.env["FAKE_CODEX_ACCOUNT"] !== "none"
    : existsSync(state) && readFileSync(state, "utf8") === "in";
const sign = (way: "in" | "out") => {
  if (state !== undefined) {
    writeFileSync(state, way);
  }
};
const completed = (loginId: string | null, error: string | null) =>
  write({
    method: "account/login/completed",
    params: { loginId, success: error === null, error },
  });

/** Answers `account/login/start`. */
const login = (id: number, params: { type: string; apiKey?: string }) => {
  if (params.type === "apiKey") {
    if (params.apiKey !== "sk-good") {
      write({ id, error: { code: -32_600, message: `bad key ${params.apiKey}` } });
      return;
    }
    sign("in");
    write({ id, result: { type: "apiKey" } });
    completed(null, null);
    return;
  }
  const how = process.env["FAKE_CODEX_LOGIN"] ?? "ok";
  if (how === "disabled") {
    const message = "Device code login is not enabled for this Codex server.";
    write({ id, error: { code: -32_603, message } });
    return;
  }
  write({
    id,
    result:
      params.type === "chatgpt"
        ? { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/authorize?s=1" }
        : {
            type: "chatgptDeviceCode",
            loginId: "login-1",
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
          },
  });
  if (how !== "wait") {
    setTimeout(() => {
      completed("login-0", "an older one");
      if (how === "ok") {
        sign("in");
      }
      completed("login-1", how === "ok" ? null : "secret-of-the-program");
    }, 300);
  }
};

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line) as {
    id?: number;
    method: string;
    params?: { type: string; apiKey?: string; cursor?: string };
  };
  note({ method: message.method });
  if (message.id === undefined) {
    continue;
  }
  if (message.method === "initialize") {
    write({ id: message.id, result: { userAgent: "codex/0.0.0", codexHome: "/nowhere" } });
  } else if (message.method === "model/list") {
    write({ id: message.id, result: PAGES[message.params?.cursor ?? "first"] });
  } else if (message.method === "config/read") {
    write({
      id: message.id,
      result: { config: { model: "gpt-pinned", model_reasoning_effort: "low" } },
    });
  } else if (message.method === "account/read") {
    write({
      id: message.id,
      result: signedIn()
        ? {
            account: { type: "chatgpt", email: "someone@example.com", planType: "plus" },
            requiresOpenaiAuth: true,
          }
        : { account: null, requiresOpenaiAuth: true },
    });
  } else if (message.method === "account/login/start") {
    login(message.id, message.params ?? { type: "" });
  } else if (message.method === "account/login/cancel") {
    write({ id: message.id, result: { status: "canceled" } });
  } else if (message.method === "account/logout") {
    sign("out");
    write({ id: message.id, result: {} });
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
