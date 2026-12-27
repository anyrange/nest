# AI SDK

`toUIMessageStream(run)` of `@anyrange/nest/ai-sdk` gives a run as the UI message stream of the
[AI SDK](https://ai-sdk.dev), which `useChat` and the components built on it read. It works with versions 5, 6
and 7, and imports nothing of them.

```ts
import { createUIMessageStreamResponse, type UIMessage } from "ai";
import { toUIMessageStream } from "@anyrange/nest/ai-sdk";

export async function POST(request: Request) {
  const { id, messages }: { id: string; messages: Array<UIMessage> } = await request.json();
  const message = (messages.at(-1)?.parts ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  // The chat is a thread, by its key: Nest has what came before, so only the last message is sent.
  const run = await nest.dispatch({ key: id, message });
  return createUIMessageStreamResponse({ stream: toUIMessageStream(run) });
}
```

Check who asks before you take a chat's `id` as a key: whoever knows it may read and go on with the thread.

| Of the run                | In the message                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| Its id and thread         | The message's `id`, and `run` and `thread` in its `metadata` (at the end, `model` and `usage` too) |
| Text and reasoning        | `text` and `reasoning` parts, as they come; `sendReasoning: false` leaves the reasoning out        |
| A tool call               | A `dynamic-tool` part, with its input and output, and its `title` from version 6 on                |
| A try of a model          | A step                                                                                             |
| An approval or a question | A `data-request` part (`{ request, kind, status, payload }`), changed in place once it is answered |
| The agent's plan          | A `data-plan` part (`{ steps?, markdown? }`), changed in place                                     |
| A typed result            | A `data-output` part                                                                               |
| Failed, cancelled         | An error, whose text `onError(message)` may change; an abort                                       |

- **The run is not the request's.** A client that goes away ends the stream, and the run goes on. To
  stop it, call `run.cancel()`. To show it again, get it by its id (`nest.runs.handle(id)`) and stream it: the
  message is the same, from its start.
- An approval is answered with `run.requests.answer(request, { outcome: "allow_once" })`, in a route of your
  own: it is not the AI SDK's tool approval, which sends the whole message back.
- What a subagent of the provider does is left out; the tool call that launched it is there.
- A run of [a Nest on another machine](remote.md) streams too.
