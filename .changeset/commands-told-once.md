---
"@anyrange/nest": patch
---

An ACP agent that announces the same slash commands again no longer adds a `commands.updated` event each time: a session tells them once, and again when they change.
