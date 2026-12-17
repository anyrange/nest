// Pi's RPC mode without a model, for testing the Pi harness: the prompt says what to do. Sessions
// are files in FAKE_PI_DIR holding the prompts so far, as Pi's are JSONL files.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: false,
  options: {
    mode: { type: "string" },
    session: { type: "string" },
    model: { type: "string" },
    "append-system-prompt": { type: "string" },
    tools: { type: "string" },
    extension: { type: "string" },
    thinking: { type: "string" },
    skill: { type: "string", multiple: true },
  },
});

if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\n");
  process.exit(0);
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const model = str(values.model) ?? "fake/default";

if (model.startsWith("bogus/")) {
  process.stderr.write(`Model "${model}" not found.\n`);
  process.exit(1);
}

const sessionFile =
  str(values.session) ?? join(process.env["FAKE_PI_DIR"] ?? ".", `session-${process.pid}.jsonl`);
const history = (): Array<string> =>
  existsSync(sessionFile)
    ? readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as string)
    : [];

const send = (record: unknown) => process.stdout.write(`${JSON.stringify(record)}\n`);
const say = (
  text: string,
  stopReason = "stop",
  errorMessage?: string,
  usage?: Record<string, unknown>,
) => {
  send({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: text },
  });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason,
      ...(errorMessage === undefined ? {} : { errorMessage }),
      ...(usage === undefined ? {} : { usage }),
    },
  });
};

const callMcp = async (name: string, input: unknown) => {
  const url = process.env["NEST_MCP_URL"];
  if (url === undefined || str(values.extension) === undefined) {
    throw new Error("no MCP server");
  }
  const rpc = async (method: string, params: unknown, id: number) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(JSON.parse(process.env["NEST_MCP_HEADERS"] ?? "{}") as Record<string, string>),
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return ((await response.json()) as { result: { content: Array<{ text: string }> } }).result;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} }, 1);
  const result = await rpc("tools/call", { name, arguments: input }, 2);
  return result.content[0]?.text ?? "";
};

let aborted: (() => void) | undefined;
/** While an `await-steer` run waits: takes the steer's text. */
let steered: ((text: string) => void) | undefined;
/** Steers that came while no run waited for one, as Pi queues them. */
let queued: Array<string> = [];
const dialogs = new Map<string, (value: Record<string, unknown>) => void>();

const run = async (message: string) => {
  appendFileSync(sessionFile, `${JSON.stringify(message)}\n`);
  const command = message.split("\n").at(-1) ?? "";
  send({ type: "agent_start" });
  if (command === "fail:rate_limit") {
    say("", "error", "429 Too Many Requests: rate limit reached");
  } else if (command === "fail:retry") {
    send({ type: "auto_retry_end", success: false, finalError: "overloaded_error: provider down" });
  } else if (command === "wait") {
    // `abort` settles it.
    await new Promise<void>((resolve) => {
      aborted = resolve;
    });
    return;
  } else if (command === "await-steer") {
    const steer = await new Promise<string>((resolve) => {
      steered = resolve;
    });
    steered = undefined;
    say(`steered: ${steer}`);
  } else if (command === "confirm") {
    send({ type: "extension_ui_request", id: "ui-1", method: "setWidget" });
    send({
      type: "extension_ui_request",
      id: "ui-2",
      method: "confirm",
      title: "Run rm?",
      message: "rm -rf build",
    });
    const answer = await new Promise<Record<string, unknown>>((resolve) => {
      dialogs.set("ui-2", resolve);
    });
    say(`confirmed: ${String(answer["confirmed"])}`);
  } else if (command === "events") {
    send({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "pondering" },
    });
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Let me " },
    });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "look." } });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Let me look." }],
        stopReason: "toolUse",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 0,
          totalTokens: 17,
          cost: { total: 0.002 },
        },
      },
    });
    send({
      type: "tool_execution_start",
      toolCallId: "t2",
      toolName: "read",
      args: { path: "README.md" },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "t2",
      toolName: "read",
      result: { content: [{ type: "text", text: "# Nest" }] },
      isError: false,
    });
    say("Done.", "stop", undefined, {
      input: 3,
      output: 1,
      totalTokens: 4,
      cost: { total: 0.001 },
    });
  } else if (command.startsWith("tool:")) {
    const [, name = "", json = "{}"] = /^tool:([a-z_]+):(.*)$/.exec(command) ?? [];
    send({ type: "tool_execution_start", toolCallId: "t1", toolName: `mcp__nest__${name}` });
    const output = await callMcp(name, JSON.parse(json));
    send({ type: "tool_execution_end", toolCallId: "t1", toolName: `mcp__nest__${name}` });
    say(`tool said: ${output}`);
  } else {
    say("thinking...");
    send({ type: "tool_execution_start", toolCallId: "t0", toolName: "read" });
    send({ type: "tool_execution_end", toolCallId: "t0", toolName: "read" });
    say(
      JSON.stringify({
        systemPrompt: str(values["append-system-prompt"]) ?? null,
        model,
        tools: str(values.tools) ?? null,
        /** The `--no-...` flags it was started with. */
        off: process.argv
          .slice(2)
          .filter((arg) => arg.startsWith("--no-"))
          .map((arg) => arg.slice(5)),
        thinking: str(values.thinking) ?? null,
        skills: Array.isArray(values.skill) ? values.skill : [],
        extension: str(values.extension) !== undefined,
        prompts: history(),
      }),
    );
  }
  send({ type: "agent_settled" });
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
    if (line.trim() === "") {
      continue;
    }
    const record = JSON.parse(line) as Record<string, unknown>;
    const respond = (data?: unknown) =>
      send({ type: "response", id: record["id"], command: record["type"], success: true, data });
    switch (record["type"]) {
      case "get_state":
        respond({
          sessionFile,
          sessionId: `id-${process.pid}`,
          model: { provider: model.split("/")[0], id: model.split("/").slice(1).join("/") },
          thinkingLevel: "medium",
        });
        break;
      case "get_available_models":
        respond({
          models: [
            {
              provider: "anthropic",
              id: "claude-haiku",
              name: "Claude Haiku",
              reasoning: true,
              thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
            },
            { provider: "openrouter", id: "z-ai/glm-5", reasoning: false },
          ],
        });
        break;
      case "prompt":
        respond({ disposition: "started" });
        void run(String(record["message"]));
        break;
      case "abort": {
        // As Pi does: the run settles before abort answers.
        if (aborted !== undefined) {
          aborted();
          aborted = undefined;
          say("", "aborted");
          send({ type: "agent_settled", aborted: true });
        }
        respond();
        // As Pi does: abort goes on with the steers still queued.
        const next = queued.shift();
        if (next !== undefined) {
          void run(next);
        }
        break;
      }
      case "steer":
        // `crash` ends Pi before it answers; `refuse` is refused.
        if (record["message"] === "crash") {
          process.exit(1);
        }
        if (record["message"] === "refuse") {
          send({
            type: "response",
            id: record["id"],
            command: "steer",
            success: false,
            error: "no",
          });
          break;
        }
        respond({ disposition: "queued" });
        if (steered === undefined) {
          queued.push(String(record["message"]));
        } else {
          steered(String(record["message"]));
        }
        break;
      case "clear_queue":
        respond({ steering: queued, followUp: [] });
        queued = [];
        break;
      case "extension_ui_response":
        dialogs.get(String(record["id"]))?.(record);
        break;
      default:
        send({
          type: "response",
          id: record["id"],
          command: record["type"],
          success: false,
          error: `unknown command ${String(record["type"])}`,
        });
    }
  }
});
// FAKE_PI_EXIT_LOG records how the process was told to stop.
const exitLog = (how: string) => {
  const file = process.env["FAKE_PI_EXIT_LOG"];
  if (file !== undefined) {
    appendFileSync(file, `${how}\n`);
  }
};
process.stdin.on("end", () => {
  exitLog("eof");
  process.exit(0);
});
process.on("SIGTERM", () => {
  exitLog("sigterm");
  process.exit(0);
});
