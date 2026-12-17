#!/usr/bin/env node
// Nest's tools for an agent that speaks MCP only over stdio: each line it
// writes is POSTed to Nest's HTTP endpoint (NEST_MCP_URL, with the headers in
// NEST_MCP_HEADERS), and each answer is written back as a line. Lines are split
// on LF only: node:readline also splits on U+2028 and U+2029, which
// JSON.stringify leaves raw inside strings (as t3code's AcpMcpStdioBridge
// notes). Plain JavaScript, so it runs from node_modules too, where Node does
// not strip types.
const url = process.env.NEST_MCP_URL ?? process.argv[2];
const headers = JSON.parse(process.env.NEST_MCP_HEADERS ?? "{}");
let queue = Promise.resolve();

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const forward = async (line) => {
  let message;

  try {
    message = JSON.parse(line);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: line,
    });
    const body = await response.text();

    if (body.trim() !== "") {
      write(JSON.parse(body));
    }
  } catch (error) {
    if (message?.id !== undefined) {
      write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32_603, message: `Nest is unreachable: ${String(error)}` },
      });
    }
  }
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (line.trim() !== "") {
      queue = queue.then(() => forward(line));
    }
  }
});
