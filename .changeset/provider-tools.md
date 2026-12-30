---
"@anyrange/nest": minor
---

Tools reach each provider's agent as they were meant to:

- A tool takes a `timeout` (`defineTool`, `Tool.make`, a toolkit's tools): a call over it is stopped and the agent is told so. Claude Code no longer gives up on a tool after a minute.
- Below `full` access, a Codex session no longer gets the machine user's own MCP servers, apps and plugins, which run outside its sandbox. A `CODEX_CONFIG` in the provider's `env` can leave one on.
- Antigravity's quoted keys in a tool's input (`"\"effort\""`) are read as the keys they are, so a `delegate` with model options works.
