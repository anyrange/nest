---
"@anyrange/nest": patch
---

An ACP agent that declines a model change and keeps its own model is now reported as running on that model. The session's `model` and its `session.updated` events name the model the agent kept, and a notice says which model it didn't change to. Before, the session reported the model that was asked for.
