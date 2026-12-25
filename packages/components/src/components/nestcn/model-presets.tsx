"use client";

// Model and effort as one choice: a few presets by how long they think, named for that and not
// for the model behind them.
import { CheckIcon, LockIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ModelTrigger } from "@/components/nestcn/model-picker";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface ModelPreset {
  readonly id: string;
  /** "Instant", "High". */
  readonly name: string;
  /** What it is for, in a few words. */
  readonly note?: string | undefined;
  /** The model behind it, for its icon. */
  readonly model: string;
  /** The model and effort as a person reads them: "Opus 5.6, high". */
  readonly runs?: string | undefined;
  /** Why it cannot be picked: "On the Pro plan". */
  readonly locked?: string | undefined;
}

export function ModelPresets({
  presets,
  value,
  onValueChange,
  children,
  align = "start",
  ...props
}: Omit<ComponentProps<typeof ModelTrigger>, "value" | "children" | "model" | "name"> & {
  presets: ReadonlyArray<ModelPreset>;
  value: string;
  onValueChange: (id: string) => void;
  /** What stands under the presets, such as a way to every model. */
  children?: ReactNode;
  align?: "start" | "center" | "end" | undefined;
}) {
  const name = useId();
  const [open, setOpen] = useState(false);
  const current = presets.find(({ id }) => id === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ModelTrigger model={current?.model} name={current?.name ?? "Pick a model"} {...props} />
      <PopoverContent align={align} className="w-72 gap-0 p-0">
        <fieldset className="flex flex-col gap-0.5 p-1.5">
          <legend className="sr-only">How hard to think</legend>
          {presets.map((preset) => (
            <label
              key={preset.id}
              // The arrow keys move the choice and leave it open; a click is an answer.
              onClick={(event) => {
                if (event.detail > 0 && preset.locked === undefined) {
                  setOpen(false);
                }
              }}
              className={cn(
                "flex items-start gap-3 rounded-lg px-2.5 py-2 text-[13px] has-checked:bg-accent has-focus-visible:ring-2 has-focus-visible:ring-ring/70",
                preset.locked === undefined ? "cursor-pointer hover:bg-accent/60" : "opacity-60",
              )}
            >
              <input
                type="radio"
                name={name}
                value={preset.id}
                checked={preset.id === value}
                disabled={preset.locked !== undefined}
                onChange={() => onValueChange(preset.id)}
                className="sr-only"
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline gap-2">
                  <span className="font-medium">{preset.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{preset.runs}</span>
                </span>
                {(preset.locked ?? preset.note) === undefined ? null : (
                  <span className="text-xs text-muted-foreground">
                    {preset.locked ?? preset.note}
                  </span>
                )}
              </span>
              {preset.locked === undefined ? (
                <CheckIcon
                  aria-hidden
                  className={cn("mt-0.5 size-3.5 shrink-0", preset.id !== value && "invisible")}
                />
              ) : (
                <LockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              )}
            </label>
          ))}
        </fieldset>
        {children === undefined ? null : <div className="border-t p-1.5">{children}</div>}
      </PopoverContent>
    </Popover>
  );
}
