"use client";

// The color one thing of several is told apart by, such as a second account: some to press, or
// any other by its hex. What is tried out is given once, when the panel closes.
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const COLORS = [
  ["Blue", "#2563eb"],
  ["Teal", "#0d9488"],
  ["Green", "#16a34a"],
  ["Yellow", "#ca8a04"],
  ["Orange", "#ea580c"],
  ["Red", "#dc2626"],
  ["Pink", "#db2777"],
  ["Violet", "#7c3aed"],
] as const;

/** `#rrggbb`, of what a person typed; `undefined` where it is no color. */
export const colorOf = (text: string): string | undefined => {
  const digits = /^#?([0-9a-f]{6})$/i.exec(text.trim())?.[1];
  return digits === undefined ? undefined : `#${digits.toLowerCase()}`;
};

export function AccentColor({
  value,
  onValueChange,
  label = "Accent color",
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "value" | "children"> & {
  /** `#rrggbb`; none where nothing was picked. */
  value: string | undefined;
  onValueChange: (color: string | undefined) => void;
  /** What it is the color of, for who does not see it. */
  label?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string>();
  const tried = typed === undefined ? undefined : colorOf(typed);
  const shown = tried ?? value;
  const close = (color: string | undefined) => {
    setOpen(false);
    setTyped(undefined);
    if (color !== value) {
      onValueChange(color);
    }
  };
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close(shown))}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          data-slot="accent-color"
          aria-label={value === undefined ? `${label}: none` : `${label}: ${value}`}
          title={label}
          className={cn("shrink-0 text-muted-foreground", className)}
          {...props}
        >
          {shown === undefined ? (
            <PlusIcon aria-hidden />
          ) : (
            <span
              aria-hidden
              className="size-4 rounded-full forced-color-adjust-none"
              style={{ backgroundColor: shown }}
            />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} className="flex w-auto flex-col gap-3 p-3">
        <div role="group" aria-label="Colors" className="grid grid-cols-8 gap-1">
          {COLORS.map(([name, color]) => (
            <button
              key={color}
              type="button"
              aria-label={name}
              title={name}
              aria-pressed={shown === color}
              onClick={() => close(color)}
              className="grid size-7 cursor-pointer place-items-center rounded-full ring-foreground/60 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2"
            >
              <span
                aria-hidden
                className="size-5 rounded-full forced-color-adjust-none"
                style={{ backgroundColor: color }}
              />
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <input
            type="color"
            aria-label="Any other color"
            value={shown ?? COLORS[0][1]}
            onChange={(event) => setTyped(event.target.value)}
            className="size-8 shrink-0 cursor-pointer appearance-none rounded-lg border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-moz-color-swatch]:rounded-lg [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:rounded-lg [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
          />
          <Input
            aria-label="Its hex"
            placeholder="#rrggbb"
            value={typed ?? value ?? ""}
            aria-invalid={typed !== undefined && typed.trim() !== "" && tried === undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                close(shown);
              }
            }}
            className="w-24 flex-1 font-mono text-xs md:text-xs"
          />
          <Button
            type="button"
            variant="ghost"
            disabled={value === undefined && typed === undefined}
            onClick={() => close(undefined)}
          >
            None
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
