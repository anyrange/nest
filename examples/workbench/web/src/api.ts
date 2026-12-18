// The browser's side of the wire: the app's routes, decoded with the shared schemas, and Nest's own
// event feed, read as server-sent events through the server, which adds Nest's token.
import * as Schema from "effect/Schema";
import { FeedEvent, SessionEvent } from "nest/schemas";
import { Event } from "nest/schemas";

import {
  AttemptFailed,
  AttemptSkipped,
  BenchResponse,
  CatalogEntry,
  ContextHandoff,
  DiffResponse,
  DispatchResponse,
  ErrorResponse,
  Project,
  ScenarioResult,
  StateResponse,
  ThreadResponse,
  TurnSteered,
  WaitArmed,
} from "../../shared/api.ts";
import type { NewThreadBody, ScenarioBody, Settings } from "../../shared/api.ts";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorResponse));

const call = async <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  path: string,
  init: { readonly method?: string; readonly body?: unknown } = {},
): Promise<S["Type"]> => {
  const response = await fetch(path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    ...(init.body === undefined
      ? {}
      : { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } }),
  });
  const text = await response.text();
  if (!response.ok) {
    const error = decodeError(text);
    throw new ApiError(
      response.status,
      error._tag === "Some" ? error.value.error : `${response.status} ${response.statusText}`,
    );
  }
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text === "" ? "{}" : text);
};

const Empty = Schema.Struct({});
const SteerAnswer = Schema.Struct({
  outcome: Schema.String,
  steer: Schema.String,
  run: Schema.optional(Schema.String),
});

export const api = {
  state: () => call(StateResponse, "/api/state"),
  catalog: (refresh = false) =>
    call(Schema.Array(CatalogEntry), `/nest/catalog${refresh ? "?refresh=1" : ""}`),
  addProject: (path: string) => call(Project, "/api/projects", { body: { path } }),
  removeProject: (id: string) => call(Empty, `/api/projects/${id}`, { method: "DELETE" }),
  thread: (id: string) => call(ThreadResponse, `/api/threads/${id}`),
  diff: (id: string) => call(DiffResponse, `/api/threads/${id}/diff`),
  newThread: (body: NewThreadBody) => call(DispatchResponse, "/api/threads", { body }),
  send: (thread: string, message: string, settings: Settings) =>
    call(DispatchResponse, `/api/threads/${thread}/messages`, { body: { message, settings } }),
  archive: (thread: string) => call(Empty, `/api/threads/${thread}/archive`, { body: {} }),
  unarchive: (thread: string) => call(Empty, `/api/threads/${thread}/unarchive`, { body: {} }),
  remove: (thread: string) => call(Empty, `/api/threads/${thread}`, { method: "DELETE" }),
  // Nest's own routes, through the server.
  steer: (run: string, message: string, key: string) =>
    call(SteerAnswer, `/nest/runs/${run}/steer`, { body: { message, idempotencyKey: key } }),
  cancel: (run: string) =>
    call(Empty, `/nest/runs/${run}/cancel`, { body: { reason: "interrupted" } }),
  answer: (request: string, outcome: "allow_once" | "allow_always" | "reject") =>
    call(Empty, `/nest/requests/${request}`, { body: { outcome } }),
  bench: () => call(BenchResponse, "/api/bench"),
  scenario: (body: ScenarioBody) => call(ScenarioResult, "/api/bench/scenarios", { body }),
};

/** Every event a transcript reads: Nest's, the harness's, and the few `nest/schemas` lacks. */
export const TypedEvent = Schema.Union([
  Event,
  SessionEvent,
  TurnSteered,
  AttemptFailed,
  AttemptSkipped,
  ContextHandoff,
  WaitArmed,
]);
export type TypedEvent = typeof TypedEvent.Type;
const decodeTyped = Schema.decodeUnknownOption(TypedEvent);

/** An event's fields as one of the types a transcript reads, or `undefined`. */
export const typed = (fields: unknown): TypedEvent | undefined => {
  const decoded = decodeTyped(fields);
  return decoded._tag === "Some" ? decoded.value : undefined;
};

const decodeFeed = Schema.decodeUnknownOption(Schema.fromJsonString(FeedEvent));

export type Feed = typeof FeedEvent.Type;

/**
 * Follows Nest's `GET /events` after `cursor`, reconnecting after the last stored event it had.
 * A browser's `EventSource` gives only the event names it was told to listen for, and Nest names
 * each by its type, so the stream is read with `fetch` and parsed here.
 */
export const follow = (
  cursor: number,
  onEvent: (item: Feed) => void,
  onStatus: (connected: boolean) => void,
): (() => void) => {
  let last = cursor;
  let stopped = false;
  let controller = new AbortController();
  const connect = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const response = await fetch(`/nest/events?after=${last}`, { signal: controller.signal });
        if (!response.ok || response.body === null) {
          throw new Error(`The feed answered ${response.status}.`);
        }
        onStatus(true);
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          buffer += chunk.value;
          let end = buffer.indexOf("\n\n");
          while (end !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            end = buffer.indexOf("\n\n");
            const data = block
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .map((line) => line.slice(6))
              .join("\n");
            if (data === "") {
              continue;
            }
            const item = decodeFeed(data);
            if (item._tag === "None") {
              continue;
            }
            if (!("live" in item.value)) {
              last = Math.max(last, item.value.gseq);
            }
            onEvent(item.value);
          }
        }
      } catch {
        // dropped: try again
      }
      if (!stopped) {
        onStatus(false);
        await new Promise((resolve) => {
          setTimeout(resolve, 1000);
        });
      }
    }
  };
  void connect();
  return () => {
    stopped = true;
    controller.abort();
  };
};
