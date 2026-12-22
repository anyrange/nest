"use client";

// Which model answers, and which one next if it cannot. The order is the setting: drag a row by
// its grip, or move it with the arrow keys while the grip has focus.
import { GripVerticalIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ComponentProps, PointerEvent, ReactNode } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { cn } from "@/lib/utils";

export interface LineupModel {
  /** `harness/model`, or the model alone. */
  readonly id: string;
  readonly name: string;
  readonly effort?: string | undefined;
  /** Why it is passed over now: "Limit until 18:40". */
  readonly unavailable?: string | undefined;
}

const moved = <T,>(list: ReadonlyArray<T>, from: number, to: number): ReadonlyArray<T> => {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
};

export function ModelLineup({
  models,
  onModelsChange,
  onRemove,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  models: ReadonlyArray<LineupModel>;
  onModelsChange: (models: ReadonlyArray<LineupModel>) => void;
  onRemove?: ((model: LineupModel) => void) | undefined;
  /** What stands under the list: a picker that adds one. */
  children?: ReactNode;
}) {
  const list = useRef<HTMLOListElement>(null);
  const [dragging, setDragging] = useState<string>();
  const [said, setSaid] = useState("");
  const answers = models.findIndex((model) => model.unavailable === undefined);
  const move = (from: number, to: number) => {
    const model = models[from];
    if (model === undefined || to < 0 || to >= models.length || to === from) {
      return;
    }
    onModelsChange(moved(models, from, to));
    setSaid(`${model.name} is now ${to + 1} of ${models.length}`);
  };
  const drag = (event: PointerEvent<HTMLElement>) => {
    const from = models.findIndex((model) => model.id === dragging);
    if (from === -1 || list.current === null) {
      return;
    }
    // The row whose middle the pointer has crossed is the place it takes.
    const middles = [...list.current.children].map((row) => {
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    const above = middles.filter((middle, index) => index !== from && event.clientY > middle);
    move(from, above.length);
  };
  return (
    <div
      data-slot="model-lineup"
      className={cn("flex min-w-0 flex-col gap-2", className)}
      {...props}
    >
      <ol ref={list} className="flex min-w-0 flex-col gap-1">
        {models.map((model, index) => (
          <li
            key={model.id}
            className={cn(
              "flex h-11 min-w-0 items-center gap-2.5 rounded-xl border border-border bg-card pr-2 pl-1 text-[13px] text-card-foreground",
              dragging === model.id && "relative z-10 border-ring shadow-md",
            )}
          >
            <button
              type="button"
              aria-label={`Move ${model.name}, ${index + 1} of ${models.length}`}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                setDragging(model.id);
              }}
              onPointerMove={dragging === undefined ? undefined : drag}
              onPointerUp={() => setDragging(undefined)}
              onPointerCancel={() => setDragging(undefined)}
              onKeyDown={(event) => {
                if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                  event.preventDefault();
                  move(index, index + (event.key === "ArrowUp" ? -1 : 1));
                }
              }}
              className="grid h-8 w-6 shrink-0 cursor-grab touch-none place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
            >
              <GripVerticalIcon aria-hidden className="size-4" />
            </button>
            <ProviderIcon
              of={model.id}
              className={cn(model.unavailable !== undefined && "opacity-40 grayscale")}
            />
            <span
              className={cn(
                "min-w-0 truncate",
                model.unavailable !== undefined && "text-muted-foreground",
              )}
            >
              <ModelName>{model.name}</ModelName>
              {model.effort === undefined ? null : (
                <span className="pl-1.5 text-muted-foreground">{model.effort}</span>
              )}
            </span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">
              {model.unavailable ??
                (index === answers ? <span className="text-foreground">Answers now</span> : null)}
            </span>
            {onRemove === undefined || models.length === 1 ? null : (
              <button
                type="button"
                aria-label={`Remove ${model.name}`}
                onClick={() => onRemove(model)}
                className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            )}
          </li>
        ))}
      </ol>
      {children}
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
}
