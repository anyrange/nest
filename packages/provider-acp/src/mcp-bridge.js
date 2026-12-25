#!/usr/bin/env node
// Nest's tools for an agent that speaks MCP only over stdio: each line it
// writes is POSTed to Nest's HTTP endpoint (NEST_MCP_URL, with the headers in
// NEST_MCP_HEADERS), and each answer is written back as a line, when it comes:
// the calls of an agent run side by side. Lines are split on LF only:
// node:readline also splits on U+2028 and U+2029, which JSON.stringify leaves
// raw inside strings (as t3code's AcpMcpStdioBridge notes). Plain JavaScript,
// so it runs from node_modules too, where Node does not strip types.
import { request } from "node:http";

const url = process.env.NEST_MCP_URL;
const headers = JSON.parse(process.env.NEST_MCP_HEADERS ?? "{}");

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/**
 * What Nest answers to a line, however long its tool takes: `fetch` gives up
 * on an answer that has not begun after five minutes.
 */
const post = (line) =>
  new Promise((resolve, reject) => {
    const sent = request(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(line),
          accept: "application/json, text/event-stream",
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode, body }));
      },
    );
    sent.on("error", reject);
    sent.end(line);
  });

const forward = async (line) => {
  let id;
  const fail = (message) => {
    if (id !== undefined) {
      write({ jsonrpc: "2.0", id, error: { code: -32_603, message } });
    }
  };

  try {
    ({ id } = JSON.parse(line));
  } catch {
    // Not a message.
    return;
  }

  let answer;
  try {
    answer = await post(line);
  } catch (error) {
    fail(`Nest is unreachable: ${String(error)}`);
    return;
  }

  if (answer.body.trim() !== "") {
    try {
      write(JSON.parse(answer.body));
    } catch {
      fail(`Nest answered with ${answer.status} and something that is not MCP.`);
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
      void forward(line);
    }
  }
});
