import { useEffect } from "react";

import { LiveTail } from "@/components/nestcn/live-tail";
import type { TailEvent } from "@/components/nestcn/live-tail";
import { useTail } from "@/hooks/use-tail";

import { issues, logs, nanos, trace } from "./telemetry.ts";

/** The nth thing to happen, `agoMs` ago: mostly spans, some logs, now and then an issue. */
const eventAt = (index: number, agoMs = 0): TailEvent => {
  const at = nanos(Date.now() - agoMs);
  const log = logs[index % logs.length];
  const span = trace[(index * 7) % trace.length];
  const [issue] = issues;
  if (index % 23 === 22 && issue !== undefined) {
    return { type: "issue", issue: { ...issue, lastSeenNs: at } };
  }
  return index % 3 === 0 && log !== undefined
    ? { type: "log", log: { ...log, id: index, timeNs: at, body: log.body.split("\n")[0] ?? "" } }
    : {
        type: "span",
        span: {
          ...(span ?? { traceId: "", name: "chat", service: "nest", status: "ok" }),
          spanId: String(index),
          startNs: at,
        },
      };
};

/** The first `count` things, at uneven times up to now. */
const eventsBefore = (count: number): ReadonlyArray<TailEvent> =>
  Array.from({ length: count }, (_, index) =>
    eventAt(index, (count - index) * 640 - ((index * 137) % 410)),
  );

function Following() {
  const { rows, push, clear, ...tail } = useTail<TailEvent>(500);
  useEffect(() => {
    let index = 30;
    push(...eventsBefore(index));
    const timer = setInterval(() => push(eventAt(index++)), 700);
    return () => clearInterval(timer);
  }, [push]);
  return <LiveTail events={rows} onClear={clear} {...tail} />;
}

const Waiting = () => (
  <LiveTail events={[]} following onFollowingChange={() => {}} className="h-48" />
);

const Lost = () => (
  <LiveTail
    events={eventsBefore(6)}
    following
    onFollowingChange={() => {}}
    stream="closed"
    className="h-64"
  />
);

export default { "Following a stream": Following, "Nothing yet": Waiting, Disconnected: Lost };
