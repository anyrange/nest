// What is written as it is written.
import { useState } from "react";

import { LiveTail } from "@/components/nestcn/live-tail";
import type { TailEvent } from "@/components/nestcn/live-tail";
import { useTail } from "@/hooks/use-tail";
import { cn } from "@/lib/utils";
import type { LiveEvent } from "@nest/observability/Schemas";

import { filterOf, viewOf, writePlace } from "../place.ts";
import type { Place } from "../place.ts";
import { useFollow, useSession } from "../session.tsx";
import { Problem } from "../ui.tsx";

const TYPES = [
  ["span", "Spans"],
  ["log", "Logs"],
  ["issue", "Issues"],
] as const;
type Type = LiveEvent["type"];

const placeOf = (place: Place, event: TailEvent): Place | undefined => {
  switch (event.type) {
    case "span": {
      return viewOf(place, "trace", { id: event.span.traceId, span: event.span.spanId });
    }
    case "log": {
      const { traceId, spanId } = event.log;
      return traceId === undefined
        ? undefined
        : viewOf(place, "trace", {
            id: traceId,
            ...(spanId === undefined ? {} : { span: spanId }),
          });
    }
    case "issue": {
      return viewOf(place, "issue", { id: event.issue.id });
    }
  }
};

export const Live = () => {
  const { place, go, reload } = useSession();
  const [types, setTypes] = useState<ReadonlyArray<Type>>(["span", "log", "issue"]);
  const { rows, push, clear, ...tail } = useTail<LiveEvent>(1000);
  const { from: _from, to: _to, ...filter } = filterOf(place);
  const { connection, error } = useFollow({ filter, types, hidden: true, onEvent: push });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div role="group" aria-label="What to follow" className="flex flex-wrap gap-1.5 text-[13px]">
        {TYPES.map(([type, label]) => {
          const on = types.includes(type);
          return (
            <button
              key={type}
              type="button"
              aria-pressed={on}
              onClick={() =>
                setTypes(on ? types.filter((each) => each !== type) : [...types, type])
              }
              className={cn(
                "h-8 rounded-lg px-2.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:h-10",
                on && "bg-accent text-foreground",
              )}
            >
              {label}
            </button>
          );
        })}
      </div>
      <Problem error={error} onRetry={reload} />
      <LiveTail
        events={rows}
        {...tail}
        stream={connection}
        onClear={clear}
        hrefOf={(event) => {
          const next = placeOf(place, event);
          return next === undefined ? undefined : writePlace(next);
        }}
        onOpen={(event) => {
          const next = placeOf(place, event);
          if (next !== undefined) {
            go(next);
          }
        }}
        empty={types.length === 0 ? "Choose what to follow." : undefined}
        className="h-[calc(100dvh-14rem)] min-h-72 lg:h-[calc(100dvh-10rem)]"
      />
    </div>
  );
};
