"use client";

// The providers something runs on, in order, each with the model picked for it. Drag a row by its
// grip, or move it with the arrow keys while the grip has focus.
import { XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { ReorderGrip } from "@/components/nestcn/reorder-grip";
import { useReorder } from "@/hooks/use-reorder";
import { cn } from "@/lib/utils";

export interface LineupModel {
  /** Its own in the list, such as `claude/claude-opus-5-6`. Its icon is found by it. */
  readonly id: string;
  /** Whose model it is: "Claude Code". */
  readonly name: string;
  /** Its icon, in place of the one found by its id. */
  readonly icon?: ReactNode;
  /** The model, or what picks it: a `ModelPicker`. */
  readonly model: ReactNode;
  /** Why it is passed over now: "Limit until 18:40". */
  readonly unavailable?: string | undefined;
}

export function ModelLineup({
  models: saved,
  onModelsChange,
  onRemove,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  models: ReadonlyArray<LineupModel>;
  /** Called once for a move: when the row is let go. */
  onModelsChange: (models: ReadonlyArray<LineupModel>) => void;
  /** Takes one out. The last one stays. */
  onRemove?: ((model: LineupModel) => void) | undefined;
  /** What stands under the rows: a picker that adds one. */
  children?: ReactNode;
}) {
  const {
    items: models,
    list,
    isHeld,
    gripProps,
    said,
  } = useReorder<LineupModel, HTMLOListElement>({
    items: saved,
    idOf: ({ id }) => id,
    nameOf: ({ name }) => name,
    onReorder: onModelsChange,
  });
  return (
    <div
      data-slot="model-lineup"
      className={cn(
        "flex min-w-0 flex-col rounded-2xl bg-card p-1 text-[13px] text-card-foreground",
        className,
      )}
      {...props}
    >
      <ol ref={list} className="flex min-w-0 flex-col">
        {models.map((model, index) => (
          <li
            key={model.id}
            className={cn(
              "group/lineup flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl px-1.5",
              isHeld(model) && "relative z-10 bg-accent shadow-md",
            )}
          >
            <span
              aria-hidden
              className="w-3.5 shrink-0 text-right text-xs text-muted-foreground tabular-nums"
            >
              {index + 1}
            </span>
            <ReorderGrip {...gripProps(index)} />
            <span
              className={cn(
                "mr-1 grid shrink-0 place-items-center",
                model.unavailable !== undefined && "opacity-40 grayscale",
              )}
            >
              {model.icon ?? <ProviderIcon of={model.id} />}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{model.name}</span>
              {model.unavailable === undefined ? null : (
                <span className="truncate text-xs text-muted-foreground">{model.unavailable}</span>
              )}
            </span>
            {onRemove === undefined || models.length === 1 ? null : (
              <button
                type="button"
                aria-label={`Take ${model.name} out`}
                onClick={() => onRemove(model)}
                className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 outline-none group-hover/lineup:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:opacity-100"
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            )}
            {model.model}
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
