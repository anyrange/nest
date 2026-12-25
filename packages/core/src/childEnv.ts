// What Nest keeps out of the environment of every process it starts (agents, Pi, sandbox
// commands, git, docker): its own credentials. An agent with them could call Nest's `/mcp` with
// the operator's token, or reach another session's tools. A child that needs an MCP address
// gets its own, set explicitly after this. So are the variables that point git at a repository or
// an index, or change how it reads paths: a git hook, and `git rebase --exec`, set them for the
// Nest they start, and no child of Nest's is about that repository.
const REMOVED = [
  "NEST_TOKEN",
  "NEST_MCP_TOKEN",
  "NEST_MCP_URL",
  "NEST_MCP_HEADERS",
  "NEST_EXTRA_MCP_SERVERS",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_INDEX_FILE",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NAMESPACE",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_WORK_TREE",
] as const;

/** `env` for a child that also inherits Nest's environment, with Nest's own variables and git's removed. */
export const childEnv = (
  env: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> => ({
  ...Object.fromEntries(REMOVED.map((name) => [name, undefined])),
  ...env,
});
