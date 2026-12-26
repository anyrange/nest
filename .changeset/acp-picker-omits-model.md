---
"@anyrange/nest": patch
---

An ACP session asked for the model it already runs on keeps it, even when the agent's model picker leaves that model out, instead of failing with `unknown_model`.
