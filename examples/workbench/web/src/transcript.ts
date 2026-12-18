// A thread's transcript, folded from Nest's events: each run a user's message and the turn items
// that answered it (text, reasoning, tool calls, approvals, steers, children, errors). Stored
// events give the order and what is done; live deltas the text a turn is saying now.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Partial, ThreadResponse } from "../../shared/api.ts";
import { typed } from "./api.ts";
import type { Feed } from "./api.ts";

type Stored = ThreadResponse["events"][number];

export type Item =
  | {
      readonly kind: "message" | "reasoning";
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly agent?: string | undefined;
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly title: string;
      readonly toolKind: string;
      readonly status: "running" | "completed" | "failed";
      readonly input?: unknown;
      readonly output?: unknown;
      readonly agent?: string | undefined;
    }
  | {
      readonly kind: "request";
      readonly id: string;
      readonly title: string;
      readonly toolKind: string;
      readonly status: "open" | "resolved" | "cancelled";
      readonly outcome?: string | undefined;
    }
  | { readonly kind: "steer"; readonly id: string; readonly text: string }
  | {
      readonly kind: "note";
      readonly id: string;
      readonly text: string;
      readonly tone: "soft" | "warn" | "error";
    }
  | { readonly kind: "children"; readonly id: string; readonly runs: ReadonlyArray<string> };

export interface RunBlock {
  readonly run: string;
  state: string;
  /** What the user sees as the message: the text, or what started it. */
  prompt: { readonly text: string; readonly kind: "message" | "steer" | "children" | "system" };
  model?: string | undefined;
  modelName?: string | undefined;
  effortName?: string | undefined;
  readonly startedAt: string;
  endedAt?: string | undefined;
  items: Array<Item>;
  /** Files its edit tools named. */
  edits: Array<string>;
  outputTokens?: number | undefined;
  error?: string | undefined;
}

/** Text a turn is saying, by run and item. */
export type LiveTexts = ReadonlyMap<string, Partial>;

const keyOf = (run: string, item: string) => `${run}/${item}`;

// The parts of a tool's input, a request's payload and response, and a run's error that the
// transcript shows. Each harness says them in its own shape, so all are optional.
const ToolInput = Schema.Struct({
  file_path: Schema.optional(Schema.String),
  filePath: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  notebook_path: Schema.optional(Schema.String),
});
const RequestPayload = Schema.Struct({
  title: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
});
const RequestResponse = Schema.Struct({ outcome: Schema.optional(Schema.String) });
const RunError = Schema.Struct({ message: Schema.optional(Schema.String) });
const decodeInput = Schema.decodeUnknownOption(ToolInput);
const decodePayload = Schema.decodeUnknownOption(RequestPayload);
const decodeResponse = Schema.decodeUnknownOption(RequestResponse);
const decodeError = Schema.decodeUnknownOption(RunError);

const pathOf = (input: unknown): string | undefined => {
  const fields = Option.getOrUndefined(decodeInput(input));
  return [fields?.file_path, fields?.filePath, fields?.path, fields?.notebook_path].find(
    (value) => value !== undefined && value !== "",
  );
};

const titleOfRequest = (payload: unknown): { title: string; kind: string } => {
  const fields = Option.getOrUndefined(decodePayload(payload));
  return { title: fields?.title ?? "Permission", kind: fields?.kind ?? "other" };
};

const errorText = (error: unknown): string =>
  Option.getOrUndefined(decodeError(error))?.message ?? "The run failed.";

/** The blocks of a thread, oldest first. */
export const fold = (events: ReadonlyArray<Stored>, live: LiveTexts): Array<RunBlock> => {
  const blocks = new Map<string, RunBlock>();
  const done = new Set<string>();
  const index = new Map<string, number>();
  const put = (block: RunBlock, item: Item) => {
    const key = keyOf(block.run, item.id);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, block.items.length);
      block.items.push(item);
    } else {
      block.items[at] = item;
    }
  };
  for (const stored of events) {
    const run = stored.run;
    const event = typed(stored.event);
    if (run === undefined || event === undefined) {
      continue;
    }
    if (event.type === "run.started") {
      const input = event.input;
      blocks.set(run, {
        run,
        state: "queued",
        prompt:
          input.kind === "message" || input.kind === "steer"
            ? { text: input.text, kind: input.kind }
            : input.kind === "children"
              ? { text: `${input.settled.length} child thread(s) reported back`, kind: "children" }
              : { text: "text" in input ? input.text : "", kind: "system" },
        startedAt: stored.at,
        items: [],
        edits: [],
      });
      continue;
    }
    const block = blocks.get(run);
    if (block === undefined) {
      continue;
    }
    switch (event.type) {
      case "attempt.started":
        block.state = "running";
        block.model = event.model;
        break;
      case "session.updated":
        block.modelName = event.modelName ?? block.modelName;
        block.effortName = event.effortName ?? block.effortName;
        if ("notice" in event && event.notice !== undefined) {
          put(block, {
            kind: "note",
            id: `notice-${stored.gseq}`,
            text: event.notice,
            tone: "warn",
          });
        }
        break;
      case "message.completed":
      case "reasoning.completed":
        done.add(keyOf(run, event.item));
        put(block, {
          kind: event.type === "message.completed" ? "message" : "reasoning",
          id: event.item,
          text: event.text,
          streaming: false,
          agent: event.agent,
        });
        break;
      case "tool.started":
        put(block, {
          kind: "tool",
          id: event.item,
          title: event.title,
          toolKind: event.kind,
          status: "running",
          input: event.input,
          agent: event.agent,
        });
        break;
      case "tool.completed": {
        put(block, {
          kind: "tool",
          id: event.item,
          title: event.title,
          toolKind: event.kind,
          status: event.status,
          input: event.input,
          output: event.output,
          agent: event.agent,
        });
        const path = event.kind === "edit" ? pathOf(event.input) : undefined;
        if (path !== undefined && event.status === "completed" && !block.edits.includes(path)) {
          block.edits.push(path);
        }
        break;
      }
      case "request.opened": {
        const { title, kind } = titleOfRequest(event.payload);
        put(block, { kind: "request", id: event.request, title, toolKind: kind, status: "open" });
        break;
      }
      case "request.resolved":
      case "request.cancelled": {
        const at = index.get(keyOf(run, event.request));
        const before = at === undefined ? undefined : block.items[at];
        if (before?.kind === "request") {
          const response = event.type === "request.resolved" ? event.response : undefined;
          const outcome = Option.getOrUndefined(decodeResponse(response))?.outcome;
          put(block, {
            ...before,
            status: event.type === "request.resolved" ? "resolved" : "cancelled",
            outcome,
          });
        }
        break;
      }
      case "turn.steered":
        put(block, { kind: "steer", id: `steer-${stored.gseq}`, text: event.input.text ?? "" });
        break;
      case "run.wait_armed":
        put(block, { kind: "children", id: `children-${stored.gseq}`, runs: event.targets });
        break;
      case "run.waiting":
        block.state = "waiting_children";
        break;
      case "run.resumed":
        block.state = "running";
        if (event.reason === "recovery") {
          put(block, {
            kind: "note",
            id: `resumed-${stored.gseq}`,
            text: "The server restarted during this turn; Nest took the run up again.",
            tone: "soft",
          });
        }
        break;
      case "run.paused":
        block.state = "paused";
        put(block, {
          kind: "note",
          id: `paused-${stored.gseq}`,
          text: `Paused at a usage limit${event.until === undefined ? "" : ` until ${new Date(event.until).toLocaleTimeString()}`}.`,
          tone: "warn",
        });
        break;
      case "context.handoff":
        put(block, {
          kind: "note",
          id: `handoff-${stored.gseq}`,
          text:
            event.scope === "thread"
              ? `Told ${event.model} the thread so far (${event.runs.length} earlier run${event.runs.length === 1 ? "" : "s"}).`
              : `Told ${event.model} what it missed.`,
          tone: "soft",
        });
        break;
      case "attempt.failed":
        put(block, {
          kind: "note",
          id: `attempt-${stored.gseq}`,
          text: `${event.model}: ${event.error.message}`,
          tone: "warn",
        });
        break;
      case "attempt.skipped":
        put(block, {
          kind: "note",
          id: `skipped-${stored.gseq}`,
          text: `Skipped ${event.model}: ${event.reason}`,
          tone: "soft",
        });
        break;
      case "problem.reported":
        put(block, {
          kind: "note",
          id: `problem-${stored.gseq}`,
          text: `Problem reported: ${event.problem}`,
          tone: "warn",
        });
        break;
      case "usage":
        block.outputTokens = event.outputTokens ?? block.outputTokens;
        break;
      case "run.succeeded":
        block.state = "succeeded";
        block.endedAt = stored.at;
        block.model = event.model;
        break;
      case "run.failed":
        block.state = "failed";
        block.endedAt = stored.at;
        block.error = errorText(event.error);
        break;
      case "run.cancelled":
        block.state = "cancelled";
        block.endedAt = stored.at;
        break;
      case "run.interrupted":
        block.state = "interrupted";
        block.endedAt = stored.at;
        break;
      default:
        // Deltas, starts and the thread's own events add nothing a finished item does not.
        break;
    }
  }
  // What turns are saying now, from the live deltas, where the stored message has not come yet.
  for (const partial of live.values()) {
    const block = blocks.get(partial.run);
    if (block === undefined || done.has(keyOf(partial.run, partial.item))) {
      continue;
    }
    // A turn stopped mid-message stores none of it: what was seen stays until the page reloads.
    put(block, {
      kind: partial.kind,
      id: partial.item,
      text: partial.text,
      streaming: block.endedAt === undefined,
      agent: partial.agent,
    });
  }
  return [...blocks.values()];
};

/** A thread view's live texts, with one more live item of the feed. */
export const withLive = (live: LiveTexts, item: Feed): LiveTexts => {
  if (!("live" in item)) {
    return live;
  }
  const event = typed(item.event);
  if (event === undefined) {
    return live;
  }
  if (event.type !== "message.delta" && event.type !== "reasoning.delta") {
    return live;
  }
  const key = keyOf(item.run, event.item);
  const before = live.get(key);
  const next = new Map(live);
  next.set(key, {
    run: item.run,
    item: event.item,
    kind: event.type === "message.delta" ? "message" : "reasoning",
    ...(event.agent === undefined ? {} : { agent: event.agent }),
    text: `${before?.text ?? ""}${event.text}`,
    after: item.after,
  });
  return next;
};

export const liveOf = (partials: ReadonlyArray<Partial>): LiveTexts =>
  new Map(partials.map((partial) => [keyOf(partial.run, partial.item), partial]));

/**
 * Whether a delta seen before a snapshot came is already in the snapshot's text for its item. A
 * live delta has no sequence of its own, so one that is cannot be told from one that is not: one
 * of an item the snapshot has is taken to be in it, and the stored message mends what is lost.
 */
export const inSnapshot = (live: LiveTexts, item: Feed): boolean => {
  if (!("live" in item)) {
    return false;
  }
  const event = typed(item.event);
  return (
    event !== undefined &&
    (event.type === "message.delta" || event.type === "reasoning.delta") &&
    live.has(keyOf(item.run, event.item))
  );
};

/** Whether a run is still going. */
export const isActive = (state: string) =>
  state === "queued" || state === "running" || state === "waiting_children" || state === "paused";
