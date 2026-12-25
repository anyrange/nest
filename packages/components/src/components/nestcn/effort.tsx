"use client";

// How hard a model thinks: one bar per level, filled up to the one set.
import { useId, useRef } from "react";
import type { ComponentProps, PointerEvent } from "react";

import { cn } from "@/lib/utils";

export interface EffortLevel {
  readonly id: string;
  readonly label: string;
}

/** The levels as bars to drag across. It is a range input, with its keys and its name. */
export function EffortSlider({
  levels,
  value,
  onValueChange,
  label = "Reasoning",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** From the least to the most. */
  levels: ReadonlyArray<EffortLevel>;
  value: string | undefined;
  onValueChange: (id: string) => void;
  label?: string | undefined;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const at = Math.max(
    0,
    levels.findIndex((level) => level.id === value),
  );
  const current = levels[at];
  if (current === undefined) {
    return null;
  }
  // A native range counts from its thumb's middle; the bars are equal parts of the width.
  const slide = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const part = Math.floor(((event.clientX - box.left) / box.width) * levels.length);
    const level = levels[Math.min(levels.length - 1, Math.max(0, part))];
    if (level !== undefined && level.id !== value) {
      onValueChange(level.id);
    }
  };
  return (
    <div data-slot="effort-slider" className={cn("min-w-0 text-[13px]", className)} {...props}>
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-muted-foreground">
          {label}
        </label>
        <span aria-hidden>{current.label}</span>
      </div>
      <div
        // Or the press would take the focus the input is given.
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          input.current?.focus({ preventScroll: true });
          slide(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            slide(event);
          }
        }}
        className="relative mt-2 flex h-10 cursor-ew-resize touch-none items-end gap-1 rounded-md has-focus-visible:ring-2 has-focus-visible:ring-ring/70 has-focus-visible:ring-offset-4 has-focus-visible:ring-offset-background"
      >
        {levels.map((level, index) => (
          <span
            key={level.id}
            aria-hidden
            className={cn(
              "flex-1 rounded-[4px] transition-[background-color,height] duration-200",
              index <= at ? "bg-primary" : "bg-foreground/10",
            )}
            style={{ height: `${30 + (70 * (index + 1)) / levels.length}%` }}
          />
        ))}
        <input
          ref={input}
          id={id}
          type="range"
          min={0}
          max={levels.length - 1}
          step={1}
          value={at}
          aria-valuetext={current.label}
          onChange={(event) => {
            const level = levels[Number(event.target.value)];
            if (level !== undefined) {
              onValueChange(level.id);
            }
          }}
          className="pointer-events-none absolute inset-0 size-full opacity-0"
        />
      </div>
    </div>
  );
}
