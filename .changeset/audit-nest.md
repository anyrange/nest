---
"@anyrange/nest": minor
---

Gone:

- `nest serve` and `nest/mcp` no longer read `NEST_MCP_TOKEN`: set `NEST_TOKEN`. `LEGACY_TOKEN_VARIABLE` is gone with it.

Changed:

- `nest run` refuses `--worktree` with `--workspace`, and `nest machine add` `--directory` without `--ssh`, where one was ignored.
- `nest provider set --unset` takes the names of the flags (`arg`, `account-home`, `sign-in-method`, `model-order`).
- `nest.config.ts`, `app.ts` or an `agent.ts` without a default export is an error, where it was taken as not there.
- `resolve` of a `providerRegistry` is also given the commands in use, so that it keeps the versions they are of.

Fixed:

- The providers page no longer stops Nest for seconds while it looks at how Claude Code or Antigravity was installed.
- Providers can be installed and updated with npm on Windows, and registry agents that come as a zip unpacked.
- Updating a registry agent no longer removes the version another provider of it runs.
- A key that a program prints in colour is kept out of the failure, and launch arguments out of the catalog.
- The tools of an agent that speaks MCP over stdio run side by side, and one may take longer than five minutes.
- An ACP agent that answers with `error: null`, or an error without a code, no longer leaves a run waiting.
- Codex with launch arguments starts again after the system cleared its temporary files, and says so where only the adapter's own `codex` is there.
- A server set up over SSH: its secrets are in no program's arguments, a corrected build of the same version is taken, and an update that fails says whether the version before runs again.
- What went wrong is told: signing out of a Codex that cannot start, an account's home that cannot be made, a Pi that does not say its version, and an error in a GitHub handler.
- The links of the package's README work on npm.
