---
"@anyrange/nest": minor
---

What Claude Code does once a command it left running in the background ends is no longer lost: the turn it begins by itself is a run of its thread (origin `background`), with its events, cost and answer. Its session is kept open while something runs, past `sessionIdleTimeout`.
