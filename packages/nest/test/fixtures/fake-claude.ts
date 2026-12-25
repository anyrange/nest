// Claude Code's stream-JSON control protocol without a model, for testing the plan usage probe and
// discovery. FAKE_CLAUDE_ACCOUNT says what `initialize` tells of the account: `max` (the default)
// a subscription, `none` no credential, after which `auth status --json` says FAKE_CLAUDE_LOGGED_IN
// (`true` or `false`); `--version` prints a version.
// FAKE_CLAUDE_USAGE says how it answers `get_usage`: `ok` (the default) with a Max plan's usage,
// `no_plan` as under an API key, `unsupported` as a Claude Code without it, `exit` by exiting,
// `hang` by never answering. FAKE_CLAUDE_LOG, when set, gets its arguments, its environment's
// Nest variables and every message it is sent, as JSON lines.
// FAKE_CLAUDE_SETTINGS says how it answers `apply_flag_settings`, which puts it on a model for
// `get_settings` to tell the effort of: `ok` (the default), `unsupported`, `exit` by exiting.
// `auth login` signs in: it opens its page with BROWSER and prints it, takes the code `good#code` on
// stdin, and complains of any other; with FAKE_CLAUDE_LOGIN `callback` it finishes by itself soon
// after the page opened, with `refuse` it exits with 1 on the code, with `mute` it exits at once.
// FAKE_CLAUDE_STATE, a file, then holds whether it is signed in, for `status` and `logout`.
import { spawnSync } from "node:child_process";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const mode = process.env["FAKE_CLAUDE_USAGE"] ?? "ok";
const settings = process.env["FAKE_CLAUDE_SETTINGS"] ?? "ok";
let model = "default";
const args = process.argv.slice(2);
const log = process.env["FAKE_CLAUDE_LOG"];
const note = (value: unknown) => {
  if (log !== undefined) {
    appendFileSync(log, `${JSON.stringify(value)}\n`);
  }
};
note({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  nestToken: process.env["NEST_MCP_TOKEN"] ?? null,
});

const state = process.env["FAKE_CLAUDE_STATE"];
if (args[0] === "auth" && args[1] === "status") {
  const loggedIn =
    state === undefined
      ? process.env["FAKE_CLAUDE_LOGGED_IN"] === "true"
      : existsSync(state) && readFileSync(state, "utf8") === "in";
  process.stdout.write(`${JSON.stringify({ loggedIn })}\n`);
  process.exit(loggedIn ? 0 : 1);
}
if (args[0] === "auth" && args[1] === "logout") {
  if (state === undefined) {
    process.stderr.write("secret-of-the-program\n");
    process.exit(1);
  }
  writeFileSync(state, "out");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  await login();
}

function page(where: string) {
  return `https://claude.ai/oauth/authorize?state=s&to=${where}`;
}

function done() {
  if (state !== undefined) {
    writeFileSync(state, "in");
  }
  process.exit(0);
}

async function login() {
  const how = process.env["FAKE_CLAUDE_LOGIN"];
  if (how === "mute") {
    process.stderr.write("secret-of-the-program\n");
    process.exit(1);
  }
  note({ pid: process.pid });
  spawnSync(process.env["BROWSER"] ?? "true", [page("localhost")]);
  process.stdout.write(`Opening browser…\nIf the browser didn't open, visit:\n${page("code")}\n`);
  process.stdout.write("Paste code here if prompted > ");
  if (how === "callback") {
    setTimeout(done, 300);
  }
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const given = String(chunk);
    note({ stdin: given });
    if (how === "refuse") {
      process.stderr.write("secret-of-the-program\n");
      process.exit(1);
    }
    if (given === "good#code\n") {
      done();
    }
    process.stderr.write("That doesn't look like the full code.\n");
  }
  // Its input ended: the real one waits for its page all the same.
  await setTimeoutPromise(60_000);
}

const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const success = (id: string, response: unknown) =>
  write({ type: "control_response", response: { subtype: "success", request_id: id, response } });

const USAGE = {
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, model_usage: {} },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 16, resets_at: "2026-12-10T18:00:00.000+00:00", used_dollars: null },
    seven_day: { utilization: 26.4, resets_at: "2026-12-16T09:00:00Z" },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null, resets_at: null },
    model_scoped: [{ display_name: "Fable", utilization: 11, resets_at: "2026-12-16T09:00:00Z" }],
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25 },
    spend: {
      enabled: true,
      used: { amount_minor: 1250, currency: "USD", exponent: 2 },
      limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
    },
  },
  behaviors: null,
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    const message = JSON.parse(line) as {
      type: string;
      request_id: string;
      request: { subtype: string; settings?: { model: string } };
    };
    note({ message });
    if (message.type !== "control_request") {
      continue;
    }
    if (message.request.subtype === "initialize") {
      success(message.request_id, {
        claude_code_version: "2.1.0",
        account:
          process.env["FAKE_CLAUDE_ACCOUNT"] === "none"
            ? { apiProvider: "firstParty" }
            : { email: "someone@example.com", subscriptionType: "Claude Max" },
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-5",
            displayName: "Default (recommended)",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh"],
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-5",
            displayName: "Opus 5.5",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh"],
          },
          {
            value: "haiku",
            resolvedModel: "claude-haiku-5-5",
            displayName: "Haiku 5.5",
            description: "Fastest",
            supportsEffort: false,
          },
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5-5",
            displayName: "Sonnet 5.5",
            supportsEffort: true,
            supportedEffortLevels: ["low", "high"],
          },
          { value: "claude-opus-5", resolvedModel: "claude-opus-5", displayName: "Opus 5" },
        ],
      });
    } else if (message.request.subtype === "apply_flag_settings") {
      if (settings === "exit") {
        process.exit(1);
      } else if (settings === "unsupported") {
        write({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: message.request_id,
            error: "Unsupported control request subtype: apply_flag_settings",
          },
        });
      } else {
        model = message.request.settings?.model ?? model;
        success(message.request_id, {});
      }
    } else if (message.request.subtype === "get_settings") {
      success(message.request_id, {
        applied:
          model === "sonnet"
            ? { model: "claude-sonnet-5-5", effort: "high" }
            : { model: "claude-opus-5-5", effort: "medium" },
      });
    } else if (message.request.subtype === "get_usage") {
      switch (mode) {
        case "exit":
          process.exit(1);
          break;
        case "hang":
          break;
        case "unsupported":
          write({
            type: "control_response",
            response: {
              subtype: "error",
              request_id: message.request_id,
              error: "Unsupported control request subtype: get_usage",
            },
          });
          break;
        case "no_plan":
          success(message.request_id, {
            ...USAGE,
            subscription_type: null,
            rate_limits_available: false,
            rate_limits: null,
          });
          break;
        default:
          success(message.request_id, USAGE);
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
