---
"@anyrange/nest": patch
---

An ACP agent that takes no MCP servers from its client now fails with a message that says so (`<agent> failed: it takes no MCP servers from its client, and Nest's tools reach it by one.`) instead of a bare `<agent> failed.`. The agent's own words stay in the cause.
