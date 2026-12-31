---
"@anyrange/nest": patch
---

An ACP agent may send a JSON-RPC batch (an array of messages). A response in one now ends its request, where before the whole batch was dropped and the request waited until the agent's process ended; the requests in one are answered together, in one array.
