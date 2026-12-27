// `nest/ai-sdk`: a run as the AI SDK's UI message stream, for `useChat` and what is built on it.
//
// ```ts
// import { createUIMessageStreamResponse } from "ai";
// import { toUIMessageStream } from "nest/ai-sdk";
//
// const run = await nest.dispatch({ key: chatId, message });
// return createUIMessageStreamResponse({ stream: toUIMessageStream(run) });
// ```
//
// It is a reader of the run's events and holds nothing of the run: a client that goes away ends the
// stream, and the run goes on. Read again, it is the same message from its start. Nothing of the AI
// SDK is imported: the chunks here are those its versions 5, 6 and 7 all read.
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Events from "@nest/core/Events";
import * as Harness from "@nest/core/Harness";
import type { FeedEvent, Run } from "@nest/core";

/** A piece of a UI message: of `UIMessageChunk` of the AI SDK, those a run has. */
export type NestUIMessageChunk =
  | { type: "start"; messageId: string; messageMetadata: NestMessageMetadata }
  | { type: "start-step" }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | {
      type: "tool-input-available";
      toolCallId: string;
      toolName: string;
      input: unknown;
      title: string;
      dynamic: true;
      providerExecuted: true;
    }
  | {
      type: "tool-output-available";
      toolCallId: string;
      output: unknown;
      dynamic: true;
      providerExecuted: true;
    }
  | {
      type: "tool-output-error";
      toolCallId: string;
      errorText: string;
      dynamic: true;
      providerExecuted: true;
    }
  | { type: "data-request"; id: string; data: RequestData }
  | { type: "data-plan"; id: string; data: PlanData }
  | { type: "data-output"; id: string; data: unknown }
  | { type: "finish-step" }
  | { type: "error"; errorText: string }
  | { type: "abort"; reason?: string }
  | {
      type: "finish";
      finishReason: "error" | "other" | "stop";
      messageMetadata: NestMessageMetadata;
    };

/** What the message says of its run: enough to cancel it, answer it or go on with its thread. */
export interface NestMessageMetadata {
  run: string;
  thread: string;
  /** On the last chunk: the model that answered, and what the run used. */
  model?: (typeof Events.RunSucceeded.Type)["model"];
  usage?: (typeof Events.RunSucceeded.Type)["usage"];
}

/** A request of the agent's, as `data-request`: answered with `run.requests.answer(request, ...)`. */
export interface RequestData {
  request: string;
  kind: string;
  status: "open" | "answered" | "cancelled";
  /** What it asks: a `PermissionRequest`, or a `QuestionRequest`. */
  payload: unknown;
}

/** The agent's plan as it is now, as `data-plan`: a later one takes the place of it. */
export interface PlanData {
  steps?: ReadonlyArray<Harness.PlanStep>;
  markdown?: string;
}

export interface UIMessageStreamOptions {
  /** Whether the model's reasoning is in it. True by default. */
  readonly sendReasoning?: boolean;
  /** What a client is told of a run that failed, from Nest's message. By default, that message. */
  readonly onError?: (message: string) => string;
}

// --- one event after another ---------------------------------------------------------------------

const decode = Schema.decodeUnknownExit(
  Schema.Union([
    Harness.MessageStarted,
    Harness.MessageDelta,
    Harness.MessageCompleted,
    Harness.ReasoningStarted,
    Harness.ReasoningDelta,
    Harness.ReasoningCompleted,
    Harness.ToolStarted,
    Harness.ToolCompleted,
    Harness.PlanUpdated,
    Events.AttemptStarted,
    Events.RequestOpened,
    Events.RequestResolved,
    Events.RequestCancelled,
    Events.RunSucceeded,
    Events.RunCancelled,
  ]),
);

const TOOL = { dynamic: true, providerExecuted: true } as const;

/** What a tool call gave, as the message shows it: JSON of whatever shape the tool has. */
// oxlint-disable-next-line quality/no-unknown-returns -- the AI SDK's own type of a tool's output.
const outputOf = ({ output, content }: typeof Harness.ToolCompleted.Type): unknown =>
  output ?? (content === undefined ? null : Harness.contentText(content));

const errorTextOf = (output: unknown): string =>
  typeof output === "string" ? output : (JSON.stringify(output) ?? "The tool failed.");

/** A tool call, with its input whole. */
const callOf = (event: {
  readonly item: string;
  readonly tool?: string | undefined;
  readonly kind: string;
  readonly title: string;
  readonly input?: unknown;
}): NestUIMessageChunk => ({
  type: "tool-input-available",
  toolCallId: event.item,
  toolName: event.tool ?? event.kind,
  input: event.input ?? {},
  title: event.title,
  ...TOOL,
});

/**
 * Folds a run's events into chunks. A text is written once: its deltas as they come, and with
 * `*.completed` the rest of it, all of it where the feed has no deltas (a Nest on another machine's
 * store, or a run that had ended).
 */
const folder = (run: { readonly id: string; readonly thread: string }, sendReasoning: boolean) => {
  const texts = new Map<string, { readonly kind: "reasoning" | "text"; sent: number }>();
  const tools = new Set<string>();
  const requests = new Map<string, RequestData>();
  let inStep = false;

  const begin = (item: string, kind: "reasoning" | "text"): Array<NestUIMessageChunk> => {
    if (texts.has(item)) {
      return [];
    }
    texts.set(item, { kind, sent: 0 });
    return [{ type: `${kind}-start`, id: item }];
  };
  /** `text` from `offset` on, less what was sent of it. */
  const write = (
    item: string,
    kind: "reasoning" | "text",
    text: string,
    offset: number | undefined,
  ): Array<NestUIMessageChunk> => {
    const started = begin(item, kind);
    const at = texts.get(item);
    const sent = at?.sent ?? 0;
    const from = offset ?? sent;
    // Pieces before it were missed: the whole text comes with `*.completed`.
    const delta = from > sent ? "" : text.slice(sent - from);
    if (at === undefined || delta === "") {
      return started;
    }
    at.sent += delta.length;
    return [...started, { type: `${kind}-delta`, id: item, delta }];
  };
  const end = (item: string): Array<NestUIMessageChunk> => {
    const at = texts.get(item);
    texts.delete(item);
    return at === undefined ? [] : [{ type: `${at.kind}-end`, id: item }];
  };
  /** Ends what is open: a text cut short, and a call nothing came of. */
  const closeStep = (): Array<NestUIMessageChunk> => {
    if (!inStep) {
      return [];
    }
    inStep = false;
    const open = [...texts.keys()].flatMap(end);
    const unanswered = [...tools].map((toolCallId): NestUIMessageChunk => ({
      type: "tool-output-error",
      toolCallId,
      errorText: "The turn ended before the tool did.",
      ...TOOL,
    }));
    tools.clear();
    return [...open, ...unanswered, { type: "finish-step" }];
  };
  const request = (id: string, status: RequestData["status"]): Array<NestUIMessageChunk> => {
    const opened = requests.get(id);
    return opened === undefined ? [] : [{ type: "data-request", id, data: { ...opened, status } }];
  };

  return {
    closeStep,
    next: (event: Events.Fields): Array<NestUIMessageChunk> => {
      const decoded = decode(event);
      if (Exit.isFailure(decoded)) {
        return [];
      }
      const { value } = decoded;
      // A subagent's own work is not the answer: the call that launched it is.
      if ("agent" in value && value.agent !== undefined) {
        return [];
      }
      switch (value.type) {
        case "attempt.started": {
          const chunks = closeStep();
          inStep = true;
          return [...chunks, { type: "start-step" }];
        }
        case "message.started":
          return begin(value.item, "text");
        case "message.delta":
          return write(value.item, "text", value.text, value.offset);
        case "message.completed":
          return [...write(value.item, "text", value.text, 0), ...end(value.item)];
        case "reasoning.started":
          return sendReasoning ? begin(value.item, "reasoning") : [];
        case "reasoning.delta":
          return sendReasoning ? write(value.item, "reasoning", value.text, value.offset) : [];
        case "reasoning.completed":
          return sendReasoning
            ? [...write(value.item, "reasoning", value.text, 0), ...end(value.item)]
            : [];
        case "tool.started":
          tools.add(value.item);
          return [callOf(value)];
        case "tool.completed": {
          const known = tools.delete(value.item);
          const output = outputOf(value);
          return [
            // Its input may have come late.
            ...(known && value.input === undefined ? [] : [callOf(value)]),
            value.status === "completed"
              ? { type: "tool-output-available", toolCallId: value.item, output, ...TOOL }
              : {
                  type: "tool-output-error",
                  toolCallId: value.item,
                  errorText: errorTextOf(output),
                  ...TOOL,
                },
          ];
        }
        case "plan.updated":
          return [
            {
              type: "data-plan",
              id: `${run.id}/plan`,
              data: {
                ...(value.steps === undefined ? {} : { steps: value.steps }),
                ...(value.markdown === undefined ? {} : { markdown: value.markdown }),
              },
            },
          ];
        case "request.opened":
          requests.set(value.request, {
            request: value.request,
            kind: value.kind,
            status: "open",
            payload: value.payload,
          });
          return request(value.request, "open");
        case "request.resolved":
          return request(value.request, "answered");
        case "request.cancelled":
          return request(value.request, "cancelled");
        case "run.succeeded":
          return [
            ...closeStep(),
            ...(value.output === undefined
              ? []
              : [{ type: "data-output", id: `${run.id}/output`, data: value.output } as const]),
            {
              type: "finish",
              finishReason: "stop",
              messageMetadata: {
                run: run.id,
                thread: run.thread,
                ...(value.model === undefined ? {} : { model: value.model }),
                ...(value.usage === undefined ? {} : { usage: value.usage }),
              },
            },
          ];
        default:
          return [
            ...closeStep(),
            {
              type: "abort",
              ...(value.reason === undefined ? {} : { reason: value.reason }),
            },
          ];
      }
    },
  };
};

// --- the stream ----------------------------------------------------------------------------------

/** What is read of a run: of one here, or of one of `connectNest`. */
export type StreamedRun = Pick<Run, "events" | "id" | "thread" | "wait">;

/**
 * A run as one assistant message, for `createUIMessageStreamResponse` of the AI SDK: its texts, its
 * reasoning and its tool calls (`dynamic-tool` parts), with the run's `run` and `thread` in the
 * message's metadata. What the agent asks a person is a `data-request` part, its plan a `data-plan`, and
 * a typed result a `data-output`. Cancelling the stream leaves the run as it is.
 */
export const toUIMessageStream = (
  run: StreamedRun,
  { onError = (message) => message, sendReasoning = true }: UIMessageStreamOptions = {},
): ReadableStream<NestUIMessageChunk> => {
  const stop = new AbortController();
  const fold = folder(run, sendReasoning);
  const metadata: NestMessageMetadata = { run: run.id, thread: run.thread };
  let events: AsyncIterator<FeedEvent> | undefined;
  let waiting: Array<NestUIMessageChunk> = [
    { type: "start", messageId: run.id, messageMetadata: metadata },
  ];
  let over = false;

  /** What ends the message of a run that came to nothing. */
  const failed = (message: string): Array<NestUIMessageChunk> => [
    ...fold.closeStep(),
    { type: "error", errorText: onError(message) },
    { type: "finish", finishReason: "error", messageMetadata: metadata },
  ];
  /** The chunks of the next event: none for most that are not of the message. */
  const read = async (): Promise<Array<NestUIMessageChunk>> => {
    events ??= run.events({ signal: stop.signal });
    const next = await events.next();
    if (next.done === true) {
      over = true;
      return [];
    }
    const { value } = next;
    if (!Events.endsRun(value)) {
      return fold.next(value.event);
    }
    over = true;
    if (value.event.type === "run.failed" || value.event.type === "run.interrupted") {
      const settled = await run.wait({ signal: stop.signal });
      return failed("message" in settled ? settled.message : "The run was interrupted.");
    }
    return fold.next(value.event);
  };

  return new ReadableStream<NestUIMessageChunk>({
    pull: async (controller) => {
      while (waiting.length === 0 && !over) {
        try {
          waiting = await read();
        } catch (error) {
          over = true;
          if (stop.signal.aborted) {
            return;
          }
          waiting = failed(error instanceof Error ? error.message : String(error));
        }
      }
      for (const chunk of waiting) {
        controller.enqueue(chunk);
      }
      waiting = [];
      if (over) {
        controller.close();
      }
    },
    cancel: () => {
      over = true;
      stop.abort();
    },
  });
};
