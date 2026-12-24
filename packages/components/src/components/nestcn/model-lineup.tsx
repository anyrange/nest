"use client";

// Which model answers, and which one next if it cannot. The order is the setting: drag a row by
// its grip, or move it with the arrow keys while the grip has focus.
import { XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { ReorderGrip } from "@/components/nestcn/reorder-grip";
import { useReorder } from "@/hooks/use-reorder";
import { cn } from "@/lib/utils";

export interface LineupModel {
  /** `harness/model`, or the model alone. */
  readonly id: string;
  readonly name: string;
  /** Whose icon it gets, where its id does not say: `claude`. */
  readonly provider?: string | undefined;
  readonly effort?: string | undefined;
  /** What else its row says, before how it stands. */
  readonly detail?: ReactNode;
  /** Why it is passed over now: "Limit until 18:40". */
  readonly unavailable?: string | undefined;
}

export function ModelLineup({
  models: saved,
  onModelsChange,
  onRemove,
  keepOne = true,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  models: ReadonlyArray<LineupModel>;
  /** Called once for a move: when the row is let go. */
  onModelsChange: (models: ReadonlyArray<LineupModel>) => void;
  onRemove?: ((model: LineupModel) => void) | undefined;
  /** Whether the last one stays. */
  keepOne?: boolean | undefined;
  /** What stands under the list: a picker that adds one. */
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
  const answers = models.findIndex((model) => model.unavailable === undefined);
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
              isHeld(model) && "relative z-10 border-ring shadow-md",
            )}
          >
            <ReorderGrip {...gripProps(index)} />
            <ProviderIcon
              of={model.provider ?? model.id}
              className={cn(model.unavailable !== undefined && "opacity-40 grayscale")}
            />
            <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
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
              {model.detail}
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {model.unavailable ??
                  (index === answers ? <span className="text-foreground">Answers now</span> : null)}
              </span>
            </span>
            {onRemove === undefined || (keepOne && models.length === 1) ? null : (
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
