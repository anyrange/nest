"use client";

// Messages that wait for the run in progress, over the composer. Each can jump the queue as a
// steer, go back to the composer to be changed, or be dropped.
import { ArrowUpIcon, Clock3Icon, PencilIcon, XIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export interface QueuedMessage {
  readonly id: string;
  readonly text: string;
}

export function Queue({
  messages,
  onSendNow,
  onEdit,
  onRemove,
  visible = 3,
  className,
  ...props
}: Omit<ComponentProps<"ul">, "children"> & {
  messages: ReadonlyArray<QueuedMessage>;
  /** Gives it to the run in progress now. */
  onSendNow?: ((message: QueuedMessage) => void) | undefined;
  onEdit?: ((message: QueuedMessage) => void) | undefined;
  onRemove: (message: QueuedMessage) => void;
  /** How many show before "Show more". */
  visible?: number | undefined;
}) {
  const [all, setAll] = useState(false);
  if (messages.length === 0) {
    return null;
  }
  const shown = all ? messages : messages.slice(0, visible);
  const action =
    "grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 [&_svg]:size-3.5";
  return (
    <ul
      aria-label="Queued messages"
      data-slot="queue"
      className={cn(
        // Tucked under the composer's top edge, which stands over its last 12 pixels.
        "mx-3 -mb-3 flex min-w-0 flex-col rounded-t-2xl border border-b-0 border-border bg-background px-1.5 pt-1.5 pb-4.5 text-[13px]",
        className,
      )}
      {...props}
    >
      {shown.map((message, index) => (
        <li
          key={message.id}
          className="group/queued flex h-8 min-w-0 items-center gap-0.5 rounded-lg pr-1 pl-2 hover:bg-accent/60"
        >
          <Clock3Icon aria-hidden className="mr-2 size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{message.text}</span>
          {index === 0 ? (
            <span className="shrink-0 px-1 text-xs text-muted-foreground group-focus-within/queued:hidden group-hover/queued:hidden">
              Next
            </span>
          ) : null}
          <span className="flex w-0 shrink-0 overflow-hidden group-focus-within/queued:w-auto group-hover/queued:w-auto pointer-coarse:w-auto">
            {onSendNow === undefined ? null : (
              <button
                type="button"
                aria-label="Send now"
                title="Send now, to the run in progress"
                onClick={() => onSendNow(message)}
                className={action}
              >
                <ArrowUpIcon aria-hidden />
              </button>
            )}
            {onEdit === undefined ? null : (
              <button
                type="button"
                aria-label="Edit"
                title="Edit"
                onClick={() => onEdit(message)}
                className={action}
              >
                <PencilIcon aria-hidden />
              </button>
            )}
            <button
              type="button"
              aria-label="Remove"
              title="Remove"
              onClick={() => onRemove(message)}
              className={action}
            >
              <XIcon aria-hidden />
            </button>
          </span>
        </li>
      ))}
      {messages.length > visible ? (
        <li>
          <button
            type="button"
            onClick={() => setAll((was) => !was)}
            className="rounded-md px-2 py-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            {all ? "Show less" : `Show ${messages.length - visible} more`}
          </button>
        </li>
      ) : null}
    </ul>
  );
}
