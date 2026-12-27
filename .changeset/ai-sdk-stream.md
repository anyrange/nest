---
"@anyrange/nest": minor
---

`toUIMessageStream(run)`, from the new entry `@anyrange/nest/ai-sdk`, gives a run as the AI SDK's UI message stream, for `useChat` (AI SDK 5, 6 and 7). It holds nothing of the run: a client that goes away leaves it running, and the same message can be streamed again.
