// Which of a run's tool calls started the threads it started. Each provider words a call and wraps
// its result in its own way, so it goes by the thread's id: the first call to name one started it.
import type { TimelineItem, TimelineToolCall } from "nest/schemas";

const THREAD = /thr_[\w-]+/g;

const namesIn = (value: unknown): ReadonlyArray<string> => [
  ...new Set((JSON.stringify(value) ?? "").match(THREAD)),
];

/** The threads a call was about, by what it was given. */
export const threadsAsked = (tool: TimelineToolCall): ReadonlyArray<string> => namesIn(tool.input);

// A call the feed did not touch is the same object, so its output, which may be long, is read once.
const answered = new WeakMap<TimelineToolCall, ReadonlyArray<string>>();

const threadsAnswered = (tool: TimelineToolCall): ReadonlyArray<string> => {
  const known = answered.get(tool);
  if (known !== undefined) {
    return known;
  }
  const names = namesIn([tool.output, tool.content, tool.outputStream]);
  answered.set(tool, names);
  return names;
};

export interface Started {
  /** The threads each call started, by the call's id. */
  readonly byCall: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Those no call names, as when its provider keeps the result to itself. */
  readonly rest: ReadonlyArray<string>;
}

export const startedBy = (
  items: ReadonlyArray<TimelineItem>,
  threads: ReadonlyArray<string>,
): Started => {
  const left = new Set(threads);
  const byCall = new Map<string, ReadonlyArray<string>>();
  for (const item of items) {
    if (left.size === 0) {
      break;
    }
    if (item.kind !== "tool") {
      continue;
    }
    const names = threadsAnswered(item.tool).filter((name) => left.has(name));
    if (names.length > 0) {
      byCall.set(item.tool.id, names);
      for (const name of names) {
        left.delete(name);
      }
    }
  }
  return { byCall, rest: [...left] };
};
