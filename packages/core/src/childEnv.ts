// What Nest keeps out of the environment of every process it starts (agents, Pi, sandbox
// commands, git, docker): its own credentials. An agent with them could call Nest's `/mcp` with
// the operator's token, or reach another session's tools. A child that needs an MCP address
// gets its own, set explicitly after this.
const OWN = [
  "NEST_TOKEN",
  "NEST_MCP_TOKEN",
  "NEST_MCP_URL",
  "NEST_MCP_HEADERS",
  "NEST_EXTRA_MCP_SERVERS",
] as const;

/** `env` for a child that also inherits Nest's environment, with Nest's own variables removed. */
export const childEnv = (
  env: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> => ({
  ...Object.fromEntries(OWN.map((name) => [name, undefined])),
  ...env,
});
