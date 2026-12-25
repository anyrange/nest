"use client";

// Speed against intelligence as one slider, with a stop for each model and effort worth having.
// It is a range input, with its keys.
import { useRef } from "react";
import type { ComponentProps, PointerEvent } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { cn } from "@/lib/utils";

export interface ModelStop {
  readonly id: string;
  /** The model, for its icon. */
  readonly model: string;
  readonly name: string;
  readonly effort?: string | undefined;
  /** What to expect of it: "About 10 seconds". */
  readonly note?: string | undefined;
}

export function ModelSlider({
  stops,
  value,
  onValueChange,
  from = "Faster",
  to = "Smarter",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** From the fastest to the smartest. */
  stops: ReadonlyArray<ModelStop>;
  value: string;
  onValueChange: (id: string) => void;
  from?: string | undefined;
  to?: string | undefined;
}) {
  const input = useRef<HTMLInputElement>(null);
  const at = Math.max(
    0,
    stops.findIndex(({ id }) => id === value),
  );
  const current = stops[at];
  if (current === undefined) {
    return null;
  }
  const last = Math.max(1, stops.length - 1);
  // The first and last stops are half a thumb in from the ends.
  const placeOf = (index: number) => `calc(1rem + (100% - 2rem) * ${index / last})`;
  const slide = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const part = (event.clientX - box.left - 16) / Math.max(1, box.width - 32);
    const stop = stops[Math.round(Math.min(1, Math.max(0, part)) * last)];
    if (stop !== undefined && stop.id !== value) {
      onValueChange(stop.id);
    }
  };
  return (
    <div data-slot="model-slider" className={cn("min-w-0 text-[13px]", className)} {...props}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="truncate font-medium">{current.name}</span>
        {current.effort === undefined ? null : (
          <span className="shrink-0 text-muted-foreground">{current.effort}</span>
        )}
        {current.note === undefined ? null : (
          <span className="ml-auto truncate text-xs text-muted-foreground">{current.note}</span>
        )}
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
        className="relative mt-3 h-8 cursor-ew-resize touch-none rounded-full bg-foreground/8 has-focus-visible:ring-2 has-focus-visible:ring-ring/70"
      >
        <span
          aria-hidden
          className="absolute inset-y-0 left-0 rounded-full bg-foreground/10 transition-[width] duration-200 motion-reduce:transition-none"
          style={{ width: `calc(2rem + (100% - 2rem) * ${at / last})` }}
        />
        {stops.map((stop, index) => (
          <span
            key={stop.id}
            aria-hidden
            className="absolute top-1/2 size-1 -translate-1/2 rounded-full bg-foreground/35"
            style={{ left: placeOf(index) }}
          />
        ))}
        <span
          aria-hidden
          className="absolute top-0.5 grid size-7 -translate-x-1/2 place-items-center rounded-full bg-background shadow-sm ring-1 ring-foreground/15 transition-[left] duration-200 motion-reduce:transition-none"
          style={{ left: placeOf(at) }}
        >
          <ProviderIcon of={current.model} className="size-3.5" />
        </span>
        <input
          ref={input}
          type="range"
          aria-label={`Model, from ${from.toLowerCase()} to ${to.toLowerCase()}`}
          aria-valuetext={[current.name, current.effort].filter(Boolean).join(", ")}
          min={0}
          max={last}
          step={1}
          value={at}
          onChange={(event) => {
            const stop = stops[Number(event.target.value)];
            if (stop !== undefined) {
              onValueChange(stop.id);
            }
          }}
          className="pointer-events-none absolute inset-0 size-full opacity-0"
        />
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-muted-foreground">
        <span>{from}</span>
        <span>{to}</span>
      </div>
    </div>
  );
}
