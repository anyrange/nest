---
"@anyrange/nest": patch
---

Codex can call Nest's tools again below `full` access. Codex asks leave for an MCP tool call by the call's ID alone, without its name, so Nest did not know it for one of its own tools, asked the run's caller, and a run with nobody to ask was refused: every tool call, `submit_result` included, failed with "user cancelled MCP tool call". A permission request now takes what it leaves out from the tool call the agent already reported.
