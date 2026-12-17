// Nest's tools for a Pi session. Pi loads this extension (`--extension`) and connects the MCP
// server it registers with its own built-in MCP support. Plain JavaScript, so Pi loads it from
// node_modules too. Its tools reach the model as `mcp__nest__<tool>`.
export default function nest(pi) {
  const url = process.env.NEST_MCP_URL;

  if (url === undefined || url === "") {
    return;
  }

  pi.registerMcpServer("nest", {
    url,
    headers: JSON.parse(process.env.NEST_MCP_HEADERS ?? "{}"),
    // Direct: the model sees every tool without searching, and the first prompt waits for them.
    exposure: "direct",
    description: "The tools of the application that runs this agent",
  });
}
