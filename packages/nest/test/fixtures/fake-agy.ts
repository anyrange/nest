// Antigravity's `agy`, without Google: `--version`, and `acp`, which is the fake ACP agent, or with
// `--login` a sign-in whose code is `4/good`. As the real one, `acp` keeps its sign-in in the folder
// it is given, if it is told to: else it would be in the keychain, and here nowhere. FAKE_AGY_LOG gets its arguments and the environment a test asks after; FAKE_AGY_VERSION
// is its version.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const version = process.env["FAKE_AGY_VERSION"] ?? "1.6.3";
const log = process.env["FAKE_AGY_LOG"];
if (log !== undefined) {
  const seen = ["GEMINI_API_KEY", "GOOGLE_CLOUD_PROJECT", "GEMINI_HOME", "BROWSER", "DISPLAY"];
  const env = Object.fromEntries(seen.map((name) => [name, process.env[name] ?? null]));
  appendFileSync(log, `${JSON.stringify({ args, env })}\n`);
}
if (args.includes("--version")) {
  process.stdout.write(`${version}\n`);
} else if (args.includes("--login")) {
  const page = new URL("https://accounts.google.com/o/oauth2/auth");
  page.searchParams.set("response_type", "code");
  page.searchParams.set("redirect_uri", "https://antigravity.google/oauth-callback");
  page.searchParams.set("state", "s1");
  process.stdout.write(`Open this link in a browser to log in with Google:\n\n  ${page.href}\n\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (line !== "4/good") {
      process.stderr.write(`couldn't log in with ${line}\n`);
      process.exit(1);
    }
    if (process.env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] === undefined) {
      process.exit(0);
    }
    const data = join(args[args.indexOf("--gemini-dir") + 1] ?? "", "antigravity-acp");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "antigravity-oauth-token"), "token");
    process.exit(0);
  }
} else {
  process.env["FAKE_ACP_VERSION"] = version;
  await import("./fake-acp-agent.ts");
}
